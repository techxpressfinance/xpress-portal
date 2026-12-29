from __future__ import annotations

import contextvars
import html
import logging
import threading
from email.mime.application import MIMEApplication
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from typing import Optional

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from app.config import CLIENT_EMAILS_ENABLED, EMAIL_ENABLED, FRONTEND_URL, REFERRER_EMAILS_ENABLED, SES_CONFIGURATION_SET, SES_FROM_EMAIL, SES_REGION


def _esc(value: str) -> str:
    """HTML-escape a string for safe interpolation into HTML email templates."""
    return html.escape(value, quote=True)


def _fmt_amount(amount: str) -> str:
    """Add thousands separators to a numeric amount string. e.g. "50000" → "50,000"."""
    try:
        return f"{float(amount):,.0f}"
    except (TypeError, ValueError):
        return amount

logger = logging.getLogger(__name__)

STATUS_MESSAGES = {
    "application_received": {
        "subject": "Application Received - Xpress Finance Portal",
        "body": "Your loan application has been received and is now pending assessment. Our team will review your application shortly.",
    },
    "application_assessed": {
        "subject": "Application Assessed - Xpress Finance Portal",
        "body": "Your loan application has been assessed by our team. We will be in touch with the next steps.",
    },
    "submitted": {
        "subject": "Application Submitted to Lender - Xpress Finance Portal",
        "body": "Your loan application has been submitted to a lender for consideration.",
    },
    "approval": {
        "subject": "Application Approved - Xpress Finance Portal",
        "body": "Congratulations! Your loan application has been approved. Our team will reach out with the settlement steps.",
    },
    "settled": {
        "subject": "Loan Settled - Xpress Finance Portal",
        "body": "Your loan has settled. Thank you for choosing Xpress Finance.",
    },
    "rejected": {
        "subject": "Application Update - Xpress Finance Portal",
        "body": "We regret to inform you that your loan application has not been approved at this time. Please contact us for more details.",
    },
}


def _sanitize_header(value: str) -> str:
    """Strip characters that could enable email header injection."""
    return value.replace("\r", "").replace("\n", "")


def _get_base_html(content: str) -> str:
    """Wrap email content in a premium, modern HTML template."""
    return f"""
    <!DOCTYPE html>
    <html>
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="margin: 0; padding: 0; background-color: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; color: #18181b;">
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #f4f4f5; padding: 40px 20px;">
            <tr>
                <td align="center">
                    <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 600px; background-color: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e4e4e7; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05);">
                        <!-- Header -->
                        <tr>
                            <td style="padding: 32px 40px; background-color: #09090b; text-align: center;">
                                <h1 style="margin: 0; font-size: 24px; font-weight: 700; color: #ffffff; letter-spacing: -0.5px;">Xpress Finance</h1>
                            </td>
                        </tr>
                        <!-- Content -->
                        <tr>
                            <td style="padding: 40px;">
                                {content}
                            </td>
                        </tr>
                        <!-- Footer -->
                        <tr>
                            <td style="padding: 24px 40px 32px; background-color: #fafafa; border-top: 1px solid #e4e4e7; text-align: center;">
                                <p style="margin: 0; font-size: 13px; color: #71717a; line-height: 1.5;">
                                    This is an automated message from Xpress Finance.
                                </p>
                            </td>
                        </tr>
                    </table>
                </td>
            </tr>
        </table>
    </body>
    </html>
    """

_STAFF_ROLES = ("admin", "broker", "super_admin")


def _allowed_recipients(emails: list[str]) -> list[str]:
    """Keep outside recipients out while their emails are paused.

    Staff (admin/broker/super_admin) always get their mail. Referral partners
    need REFERRER_EMAILS_ENABLED; everyone else — clients, contacts, parties,
    guarantors, borrowers — needs CLIENT_EMAILS_ENABLED. With both off the
    portal emails internal staff only.

    Allowlist, not blocklist: while clients are paused only addresses belonging
    to an active allowed account pass, so contacts/parties/borrowers with no
    account are blocked too. Fails closed — if the lookup errors, nothing is sent.
    """
    emails = [e for e in emails if e]
    if (CLIENT_EMAILS_ENABLED and REFERRER_EMAILS_ENABLED) or not emails:
        return emails
    try:
        from sqlalchemy import func, select

        from app.database import SessionLocal
        from app.models.user import User

        lowered = {e.strip().lower() for e in emails}
        db = SessionLocal()
        try:
            rows = db.execute(
                select(func.lower(User.email), User.role).where(
                    func.lower(User.email).in_(lowered),
                    User.is_active.is_(True),
                    User.deleted_at.is_(None),
                )
            ).all()
        finally:
            db.close()
    except Exception:
        logger.exception("Email recipient filter lookup failed; suppressing send to %s", emails)
        return []
    roles: dict[str, set[str]] = {}
    for email, role in rows:
        roles.setdefault(email, set()).add(role.value if hasattr(role, "value") else str(role))

    def allowed(email: str) -> bool:
        held = roles.get(email.strip().lower(), set())
        if held & set(_STAFF_ROLES):
            return True
        if "referrer" in held:
            return REFERRER_EMAILS_ENABLED
        # A client account, or no account at all (contacts, parties, borrowers).
        return CLIENT_EMAILS_ENABLED

    kept = [e for e in emails if allowed(e)]
    blocked = [e for e in emails if not allowed(e)]
    if blocked:
        logger.info("Outside emails paused (CLIENT_EMAILS_ENABLED=%s, REFERRER_EMAILS_ENABLED=%s); not sending to %s",
                    CLIENT_EMAILS_ENABLED, REFERRER_EMAILS_ENABLED, blocked)
    return kept


def recipient_paused(email: str) -> bool:
    """True when email is set up but this address is held back by the
    client / referral-partner pause — so a caller that reports "sent" can say
    why it wasn't instead."""
    return EMAIL_ENABLED and bool(email) and not _allowed_recipients([email])


def _send_email(to_email: str, subject: str, body: str, html_body: Optional[str] = None, cc_emails: Optional[list[str]] = None) -> None:
    """Send email via Amazon SES. Fails silently with logging."""
    recipients = _allowed_recipients([to_email] + (cc_emails or []))
    if not recipients:
        return
    to_email, cc_emails = recipients[0], recipients[1:]
    try:
        msg = MIMEMultipart("alternative")
        msg["From"] = f"Xpress Finance <{SES_FROM_EMAIL}>"
        msg["To"] = _sanitize_header(to_email)
        msg["Subject"] = _sanitize_header(subject)
        if cc_emails:
            msg["Cc"] = ", ".join(_sanitize_header(e) for e in cc_emails)

        rendered_html = html_body or _get_base_html(f'<p style="margin: 0; font-size: 16px; line-height: 1.6; color: #3f3f46;">{body}</p>')

        msg.attach(MIMEText(body, "plain"))
        msg.attach(MIMEText(rendered_html, "html"))

        destinations = [to_email] + (cc_emails or [])
        client = boto3.client("ses", region_name=SES_REGION)
        kwargs: dict = {
            "Source": SES_FROM_EMAIL,
            "Destinations": destinations,
            "RawMessage": {"Data": msg.as_string()},
        }
        if SES_CONFIGURATION_SET:
            kwargs["ConfigurationSetName"] = SES_CONFIGURATION_SET
        client.send_raw_email(**kwargs)

        logger.info("Email sent to %s: %s", to_email, subject)
    except (BotoCoreError, ClientError) as e:
        logger.warning("Failed to send email to %s: %s", to_email, e)


def _start_thread(target, *args, **kwargs) -> None:
    """Run in a daemon thread that keeps the request's log context, so a failed
    send can be traced to the request that caused it."""
    context = contextvars.copy_context()
    threading.Thread(target=context.run, args=(target, *args), kwargs=kwargs, daemon=True).start()


def _send_async(*args, **kwargs) -> None:
    """Fire-and-forget email send in a daemon thread."""
    _start_thread(_send_email, *args, **kwargs)


def send_status_notification(to_email: str, client_name: str, loan_type: str, new_status: str) -> None:
    """Send a status change notification email. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping notification")
        return

    template = STATUS_MESSAGES.get(new_status)
    if not template:
        return

    body = f"Dear {client_name},\n\n{template['body']}\n\nLoan Type: {loan_type.capitalize()}\nNew Status: {new_status.capitalize()}\n\nBest regards,\nXpress Finance Team"

    _send_async(to_email, template["subject"], body)


def send_verification_email(to_email: str, name: str, token: str) -> None:
    """Send email verification link. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping verification email")
        return

    verification_url = f"{FRONTEND_URL}/verify-email?token={token}"
    subject = "Verify Your Email - Xpress Finance Portal"
    body = (
        f"Dear {name},\n\n"
        f"Please verify your email address by clicking the link below:\n\n"
        f"{verification_url}\n\n"
        f"This link will expire in 24 hours.\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Please verify your email address to complete your registration.</p>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(verification_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Verify Email</a>
        </div>
        <p style="margin: 0 0 8px; font-size: 14px; color: #71717a;">Or copy and paste this link:</p>
        <p style="margin: 0 0 24px; font-size: 14px; color: #000000; word-break: break-all;"><a href="{_esc(verification_url)}" style="color: #09090b;">{_esc(verification_url)}</a></p>
        <p style="margin: 0; font-size: 14px; color: #71717a;">This link will expire in 24 hours.</p>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_complete_application_email(
    to_email: str,
    client_name: str,
    inviter_name: str,
    loan_type: str,
    amount: str,
    application_id: str,
) -> None:
    """Send email asking client to complete a draft application. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping complete-application email for %s", to_email)
        return

    amount = _fmt_amount(amount)
    app_url = f"{FRONTEND_URL}/applications/{application_id}/complete"
    subject = "Complete Your Loan Application - Xpress Finance Portal"
    body = (
        f"Dear {client_name},\n\n"
        f"{inviter_name} has invited you to complete your loan application.\n\n"
        f"Loan Type: {loan_type.capitalize()}\n"
        f"Amount: ${amount}\n\n"
        f"Click here to view your application: {app_url}\n\n"
        f"Best regards,\nXpress Finance Team"
    )

    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(client_name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            <strong>{_esc(inviter_name)}</strong> has invited you to complete your loan application.
        </p>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; margin-bottom: 32px;">
            <tr>
                <td style="padding: 20px;">
                    <p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Loan Type:</strong> {_esc(loan_type.capitalize())}</p>
                    <p style="margin: 0; font-size: 15px; color: #3f3f46;"><strong>Amount:</strong> ${_esc(amount)}</p>
                </td>
            </tr>
        </table>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(app_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">View Application</a>
        </div>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_broker_welcome_email(to_email: str, name: str, temp_password: str) -> None:
    """Send broker welcome email with login credentials. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping broker welcome email for %s", to_email)
        return

    login_url = f"{FRONTEND_URL}/login"
    subject = "Welcome to Xpress Finance Portal - Broker Account"
    body = (
        f"Dear {name},\n\n"
        f"An admin has created a broker account for you on Xpress Finance Portal.\n\n"
        f"Your login credentials:\n"
        f"Email: {to_email}\n"
        f"Temporary Password: {temp_password}\n\n"
        f"Please log in at {login_url} and change your password immediately.\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            An admin has created a <strong>broker account</strong> for you on Xpress Finance Portal.
        </p>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; margin-bottom: 24px;">
            <tr>
                <td style="padding: 20px;">
                    <p style="margin: 0 0 12px; font-size: 15px; color: #3f3f46;"><strong>Email:</strong> {_esc(to_email)}</p>
                    <p style="margin: 0; font-size: 15px; color: #3f3f46;">
                        <strong>Temporary Password:</strong>
                        <code style="background-color: #f4f4f5; border: 1px solid #e4e4e7; padding: 4px 8px; border-radius: 6px; color: #09090b; font-weight: 600; font-family: monospace;">{_esc(temp_password)}</code>
                    </p>
                </td>
            </tr>
        </table>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(login_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Log In Now</a>
        </div>
        <p style="margin: 0; font-size: 15px; color: #ef4444; font-weight: 600; text-align: center;">Please change your password after your first login.</p>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_referrer_welcome_email(to_email: str, name: str, temp_password: str) -> None:
    """Send referrer welcome email with login credentials. Non-blocking."""
    if not REFERRER_EMAILS_ENABLED:
        logger.debug("Referrer emails paused, skipping referrer welcome email for %s", to_email)
        return
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping referrer welcome email for %s", to_email)
        return

    login_url = f"{FRONTEND_URL}/login"
    subject = "Welcome to Xpress Finance Portal - Referrer Account"
    body = (
        f"Dear {name},\n\n"
        f"An admin has created a referrer account for you on Xpress Finance Portal.\n\n"
        f"Your login credentials:\n"
        f"Email: {to_email}\n"
        f"Temporary Password: {temp_password}\n\n"
        f"Please log in at {login_url} and change your password immediately.\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            An admin has created a <strong>referrer account</strong> for you on Xpress Finance Portal. You can now refer clients and track their application progress.
        </p>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; margin-bottom: 24px;">
            <tr>
                <td style="padding: 20px;">
                    <p style="margin: 0 0 12px; font-size: 15px; color: #3f3f46;"><strong>Email:</strong> {_esc(to_email)}</p>
                    <p style="margin: 0; font-size: 15px; color: #3f3f46;">
                        <strong>Temporary Password:</strong>
                        <code style="background-color: #f4f4f5; border: 1px solid #e4e4e7; padding: 4px 8px; border-radius: 6px; color: #09090b; font-weight: 600; font-family: monospace;">{_esc(temp_password)}</code>
                    </p>
                </td>
            </tr>
        </table>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(login_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Log In Now</a>
        </div>
        <p style="margin: 0; font-size: 15px; color: #ef4444; font-weight: 600; text-align: center;">Please change your password after your first login.</p>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_setup_account_email(to_email: str, name: str, setup_url: str, inviter_name: Optional[str] = None, role: str = "client") -> None:
    """Send account setup link to a newly invited user. Non-blocking."""
    if role == "referrer" and not REFERRER_EMAILS_ENABLED:
        logger.debug("Referrer emails paused, skipping setup account email for %s", to_email)
        return
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping setup account email for %s", to_email)
        return

    role_label = {"broker": "broker", "referrer": "referrer", "admin": "administrator"}.get(role, "client")
    inviter_line = f"<strong>{_esc(inviter_name)}</strong> has invited you" if inviter_name else "You have been invited"
    # Referrers are paid by monthly tax invoice, so flag the billing step up front.
    next_step_text = (
        "\nOnce you're in, you'll be asked for your business and bank details "
        "(ABN, GST registration, and where to pay you) so we can raise your monthly tax invoice.\n"
        if role == "referrer" else ""
    )
    next_step_html = (
        '<p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">'
        "Once you're in, we'll ask for your business and bank details (ABN, GST registration, and where to "
        "pay you) so we can raise your monthly tax invoice."
        "</p>"
        if role == "referrer" else ""
    )
    subject = "Set up your Xpress Finance account"
    body = (
        f"Dear {name},\n\n"
        f"{'%s has invited you' % inviter_name if inviter_name else 'You have been invited'} to join Xpress Finance Portal as a {role_label}.\n\n"
        f"Click the link below to set your password and access your account:\n\n"
        f"{setup_url}\n"
        f"{next_step_text}\n"
        f"This link expires in 48 hours.\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            {inviter_line} to join Xpress Finance Portal as a <strong>{_esc(role_label)}</strong>.
            Click the button below to set your password and access your account.
        </p>
        {next_step_html}
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(setup_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Set Up My Account</a>
        </div>
        <p style="margin: 0 0 8px; font-size: 14px; color: #71717a;">Or copy and paste this link:</p>
        <p style="margin: 0 0 24px; font-size: 14px; color: #000000; word-break: break-all;"><a href="{_esc(setup_url)}" style="color: #09090b;">{_esc(setup_url)}</a></p>
        <p style="margin: 0; font-size: 14px; color: #71717a;">This link expires in 48 hours. If you did not expect this invitation, you can safely ignore this email.</p>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_email_changed_email(to_email: str, name: str, old_email: str, changed_by_name: Optional[str] = None) -> None:
    """Tell a user at their NEW address that an admin changed their login email. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping email-changed notice for %s", to_email)
        return

    changed_by = changed_by_name or "An administrator"
    login_url = f"{FRONTEND_URL}/login"
    subject = "Your Xpress Finance login email has changed"
    body = (
        f"Dear {name},\n\n"
        f"{changed_by} has changed the email address on your Xpress Finance Portal account.\n\n"
        f"Previous email: {old_email}\n"
        f"New email: {to_email}\n\n"
        f"From now on, sign in with {to_email}. Your password has not changed.\n\n"
        f"Log in: {login_url}\n\n"
        f"If you did not expect this change, contact your administrator immediately.\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    changed_by_line = f"<strong>{_esc(changed_by_name)}</strong>" if changed_by_name else "An administrator"
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            {changed_by_line} has changed the email address on your Xpress Finance Portal account.
        </p>
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; margin: 0 0 24px;">
            <tr>
                <td style="padding: 20px;">
                    <p style="margin: 0 0 12px; font-size: 15px; color: #71717a;"><strong>Previous email:</strong> <span style="text-decoration: line-through;">{_esc(old_email)}</span></p>
                    <p style="margin: 0; font-size: 15px; color: #3f3f46;"><strong>New email:</strong> {_esc(to_email)}</p>
                </td>
            </tr>
        </table>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            From now on, sign in with <strong>{_esc(to_email)}</strong>. Your password has not changed.
        </p>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(login_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Log In</a>
        </div>
        <p style="margin: 0; font-size: 14px; color: #71717a;">If you did not expect this change, contact your administrator immediately.</p>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_referral_notification_email(to_email: str, client_name: str, referrer_name: str, organization_name: Optional[str] = None) -> None:
    """Notify an existing password-auth client that they've been referred. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping referral notification for %s", to_email)
        return

    org_text = f" ({organization_name})" if organization_name else ""
    login_url = f"{FRONTEND_URL}/login"
    subject = "You've been referred on Xpress Finance Portal"
    body = (
        f"Dear {client_name},\n\n"
        f"{referrer_name}{org_text} has referred you on Xpress Finance Portal.\n\n"
        f"Log in to start a new application: {login_url}\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(client_name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            <strong>{_esc(referrer_name)}{_esc(org_text)}</strong> has referred you on Xpress Finance Portal. Log in to start a new loan application.
        </p>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(login_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Log In &amp; Apply</a>
        </div>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_quote_sheet_email(
    to_email: str,
    to_name: str,
    sender_name: str,
    sheet_title: str,
    asset_description: str,
    summary_rows: list[dict],
    show_weekly: bool = True,
) -> None:
    """Send a quote sheet summary via email. Non-blocking.

    Each row's ``monthly`` and ``weekly`` are (low, high) pairs — the same figure
    twice when the quote shows exact repayments."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping quote sheet email for %s", to_email)
        return

    subject = f"Your Quote — {sheet_title} - Xpress Finance"

    def repayment(pair: tuple[float, float], suffix: str = "") -> str:
        low, high = pair
        if not high:
            return ""
        return f"${high:,.2f}{suffix}" if low == high else f"${low:,.2f} – ${high:,.2f}{suffix}"

    # Build plain-text summary
    lines = [f"Dear {to_name or 'Client'},", "", f"{sender_name} from Xpress Finance has prepared a finance quote for you.", ""]
    if asset_description and asset_description != "Asset":
        lines.append(f"Asset: {asset_description}")
    lines.append(f"Quote: {sheet_title}")
    lines.append("")
    for row in summary_rows:
        weekly_str = repayment(row["weekly"], "/wk") if show_weekly else ""
        lines.append(f"  {row['term']}: {repayment(row['monthly'], '/mo')}  {weekly_str}".rstrip())
    lines.append("")
    lines.append("Please contact us to discuss these options further.")
    lines.append("")
    lines.append("Best regards,")
    lines.append("Xpress Finance Team")
    body = "\n".join(lines)

    # Build HTML rows
    table_rows_html = ""
    for row in summary_rows:
        monthly_str = repayment(row["monthly"]) or "—"
        weekly_cell = (
            f'<td style="padding: 10px 16px; text-align: right; color: #374151;">{repayment(row["weekly"]) or "—"}</td>'
            if show_weekly else ""
        )
        balloon_str = f"${row['balloon']:,.2f}" if row.get("balloon") else "$0.00"
        table_rows_html += f"""
            <tr style="border-bottom: 1px solid #e5e7eb;">
                <td style="padding: 10px 16px; font-weight: 600; color: #1a1a1a;">{_esc(row['term'])}</td>
                <td style="padding: 10px 16px; text-align: right; font-weight: 700; color: #2563eb;">{monthly_str}</td>
                {weekly_cell}
                <td style="padding: 10px 16px; text-align: right; color: #6b7280;">{balloon_str}</td>
            </tr>
        """

    weekly_head = (
        '<th style="padding: 10px 16px; text-align: right; font-size: 12px; font-weight: 600; color: #71717a; '
        'text-transform: uppercase; letter-spacing: 0.5px;">Weekly</th>'
        if show_weekly else ""
    )

    asset_line = ""
    if asset_description and asset_description != "Asset":
        asset_line = f'<p style="margin: 0 0 4px; font-size: 14px; color: #2563eb; font-weight: 600;">{_esc(asset_description)} Finance</p>'

    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(to_name or 'Client')},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            <strong>{_esc(sender_name)}</strong> from Xpress Finance has prepared a finance quote for you.
        </p>

        <div style="margin-bottom: 24px; padding: 16px 20px; background: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px;">
            {asset_line}
            <p style="margin: 0; font-size: 16px; font-weight: 700; color: #09090b;">{_esc(sheet_title)}</p>
        </div>

        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="border: 1px solid #e4e4e7; border-radius: 8px; overflow: hidden; margin-bottom: 24px;">
            <thead>
                <tr style="background-color: #f4f4f5;">
                    <th style="padding: 10px 16px; text-align: left; font-size: 12px; font-weight: 600; color: #71717a; text-transform: uppercase; letter-spacing: 0.5px;">Term</th>
                    <th style="padding: 10px 16px; text-align: right; font-size: 12px; font-weight: 600; color: #71717a; text-transform: uppercase; letter-spacing: 0.5px;">Monthly</th>
                    {weekly_head}
                    <th style="padding: 10px 16px; text-align: right; font-size: 12px; font-weight: 600; color: #71717a; text-transform: uppercase; letter-spacing: 0.5px;">Balloon</th>
                </tr>
            </thead>
            <tbody>
                {table_rows_html}
            </tbody>
        </table>

        <p style="margin: 0 0 8px; font-size: 14px; color: #71717a;">
            Please contact us to discuss these options further.
        </p>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_password_reset_email(to_email: str, name: str, token: str) -> None:
    """Send password reset link. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping password reset email for %s", to_email)
        return

    reset_url = f"{FRONTEND_URL}/reset-password?token={token}"
    subject = "Reset Your Password - Xpress Finance Portal"
    body = (
        f"Dear {name},\n\n"
        f"We received a request to reset your password. Click the link below to set a new password:\n\n"
        f"{reset_url}\n\n"
        f"This link expires in 1 hour. If you did not request a password reset, you can safely ignore this email.\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            We received a request to reset your password. Click the button below to set a new password.
        </p>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(reset_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Reset Password</a>
        </div>
        <p style="margin: 0 0 8px; font-size: 14px; color: #71717a;">Or copy and paste this link:</p>
        <p style="margin: 0 0 24px; font-size: 14px; color: #000000; word-break: break-all;"><a href="{_esc(reset_url)}" style="color: #09090b;">{_esc(reset_url)}</a></p>
        <p style="margin: 0; font-size: 14px; color: #71717a;">This link expires in 1 hour. If you did not request a password reset, you can safely ignore this email.</p>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_document_request_email(
    to_email: str,
    client_name: str,
    broker_name: str,
    description: str,
    application_id: str,
    loan_type: str,
) -> None:
    """Notify a client that the broker has requested additional documents. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping document request notification")
        return

    application_url = f"{FRONTEND_URL}/applications/{application_id}"
    subject = "Action Required: Documents Requested - Xpress Finance Portal"
    body = (
        f"Dear {client_name},\n\n"
        f"Your broker {broker_name} has requested additional documents for your "
        f"{loan_type.replace('_', ' ').capitalize()} loan application.\n\n"
        f"Documents required:\n{description}\n\n"
        f"Please log in to the portal and upload the requested documents:\n{application_url}\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(client_name)},</p>
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            Your broker <strong>{_esc(broker_name)}</strong> has requested additional documents for your
            <strong>{_esc(loan_type.replace('_', ' ').capitalize())}</strong> loan application.
        </p>
        <div style="margin: 24px 0; padding: 20px 24px; background-color: #fefce8; border: 1px solid #fde047; border-radius: 8px; border-left: 4px solid #eab308;">
            <p style="margin: 0 0 8px; font-size: 13px; font-weight: 600; color: #713f12; text-transform: uppercase; letter-spacing: 0.5px;">Documents Required</p>
            <p style="margin: 0; font-size: 15px; line-height: 1.7; color: #18181b; white-space: pre-wrap;">{_esc(description)}</p>
        </div>
        <p style="margin: 0 0 24px; font-size: 15px; line-height: 1.6; color: #3f3f46;">
            Please log in to the portal to upload the requested documents.
        </p>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(application_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Upload Documents</a>
        </div>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_direct_engagement_referrer_thankyou(
    referrer_email: str,
    referrer_name: str,
    client_name: str,
    client_email: str,
) -> None:
    """Thank-you email to referrer (CC client) when they choose Xpress Finance direct engagement. Non-blocking."""
    if not REFERRER_EMAILS_ENABLED:
        logger.debug("Referrer emails paused, skipping direct engagement referrer thank-you for %s", referrer_email)
        return
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping direct engagement referrer thank-you for %s", referrer_email)
        return

    subject = "Thank you for your referral — Xpress Finance"
    body = (
        f"Hi {referrer_name},\n\n"
        f"Thank you for referring {client_name} to Xpress Finance. "
        f"One of our team members will contact them today to discuss the specifics of the deal.\n\n"
        f"We'll keep you updated as the application progresses.\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Hi {_esc(referrer_name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            Thank you for referring <strong>{_esc(client_name)}</strong> to Xpress Finance.
            One of our team members will contact them today to discuss the specifics of the deal.
        </p>
        <p style="margin: 0; font-size: 14px; color: #71717a;">We'll keep you updated as the application progresses.</p>
    """
    html_body = _get_base_html(content)

    _send_async(referrer_email, subject, body, html_body)


def send_direct_engagement_client_invite(
    client_email: str,
    client_name: str,
    referrer_name: str,
    invite_url: str,
) -> None:
    """Invite client to complete their application when referred via direct engagement. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping direct engagement client invite for %s", client_email)
        return

    subject = "You've been referred to Xpress Finance — Complete Your Application"
    body = (
        f"Hi {client_name},\n\n"
        f"{referrer_name} has referred you to Xpress Finance. "
        f"One of our team members will be in touch with you shortly to discuss the specifics of your deal.\n\n"
        f"In the meantime, you can get started by completing your application:\n"
        f"{invite_url}\n\n"
        f"This link is unique to you — please do not share it.\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Hi {_esc(client_name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            <strong>{_esc(referrer_name)}</strong> has referred you to Xpress Finance.
            One of our team members will be in touch with you shortly to discuss the specifics of your deal.
        </p>
        <p style="margin: 0 0 32px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            In the meantime, you can get started by completing your application below.
        </p>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(invite_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Complete Application</a>
        </div>
        <p style="margin: 0; font-size: 13px; color: #71717a; text-align: center;">This link is unique to you — please do not share it.</p>
    """
    html_body = _get_base_html(content)

    _send_async(client_email, subject, body, html_body)


def send_service_request_notification(
    to_email: str,
    broker_name: str,
    client_name: str,
    request_type: str,
    custom_request: Optional[str] = None,
    description: Optional[str] = None,
) -> None:
    """Notify a broker/admin of a new client service request. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping service request notification")
        return

    display_request = custom_request or request_type
    subject = f"New Service Request: {display_request} - Xpress Finance Portal"

    body_lines = [
        f"Dear {broker_name},",
        "",
        f"A client has submitted a new service request.",
        "",
        f"Client: {client_name}",
        f"Request Type: {request_type}",
    ]
    if custom_request:
        body_lines.append(f"Custom Request: {custom_request}")
    if description:
        body_lines.append(f"Details: {description}")
    body_lines += ["", "Please log in to the portal to review this request.", "", "Best regards,", "Xpress Finance Team"]
    body = "\n".join(body_lines)

    details_rows = f'<p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Client:</strong> {_esc(client_name)}</p>'
    details_rows += f'<p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Request Type:</strong> {_esc(request_type)}</p>'
    if custom_request:
        details_rows += f'<p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Custom Request:</strong> {_esc(custom_request)}</p>'
    if description:
        details_rows += f'<p style="margin: 0; font-size: 15px; color: #3f3f46;"><strong>Details:</strong> {_esc(description)}</p>'

    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(broker_name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            A client has submitted a new service request.
        </p>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; margin-bottom: 32px;">
            <tr>
                <td style="padding: 20px;">
                    {details_rows}
                </td>
            </tr>
        </table>
        <p style="margin: 0; font-size: 15px; color: #3f3f46;">Please log in to the portal to review and respond to this request.</p>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_service_request_reminder(
    to_email: str,
    broker_name: str,
    request_type: str,
    custom_request: Optional[str],
    due_display: str,
    when_label: str,
) -> None:
    """Remind a broker/admin that an open service request is approaching its due date.

    ``when_label`` describes the trigger, e.g. "is now halfway to its due date" or
    "is due in about 2 hours". Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping service request reminder")
        return

    display_request = custom_request or request_type
    subject = f"Reminder: {display_request} due {due_display} - Xpress Finance Portal"

    body_lines = [
        f"Dear {broker_name},",
        "",
        f"A service request {when_label}.",
        "",
        f"Request Type: {request_type}",
    ]
    if custom_request:
        body_lines.append(f"Custom Request: {custom_request}")
    body_lines += [
        f"Due: {due_display}",
        "",
        "Please log in to the portal to action this request.",
        "",
        "Best regards,",
        "Xpress Finance Team",
    ]
    body = "\n".join(body_lines)

    details_rows = f'<p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Request Type:</strong> {_esc(request_type)}</p>'
    if custom_request:
        details_rows += f'<p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Custom Request:</strong> {_esc(custom_request)}</p>'
    details_rows += f'<p style="margin: 0; font-size: 15px; color: #3f3f46;"><strong>Due:</strong> {_esc(due_display)}</p>'

    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(broker_name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            A service request {_esc(when_label)}.
        </p>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; margin-bottom: 32px;">
            <tr>
                <td style="padding: 20px;">
                    {details_rows}
                </td>
            </tr>
        </table>
        <p style="margin: 0; font-size: 15px; color: #3f3f46;">
            <a href="{FRONTEND_URL}/admin/service-requests" style="color: #2563eb;">Open the request in the portal</a> to action it.
        </p>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_task_reminder(
    to_email: str,
    recipient_name: str,
    title: str,
    description: Optional[str],
    due_display: str,
    when_label: str,
) -> None:
    """Remind a task's creator/assignee that it is approaching its due date.

    ``when_label`` describes the trigger, e.g. "is now halfway to its due date" or
    "is due in about 2 hours". Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping task reminder")
        return

    subject = f"Reminder: {title} due {due_display} - Xpress Finance Portal"

    body_lines = [
        f"Dear {recipient_name},",
        "",
        f"A task {when_label}.",
        "",
        f"Task: {title}",
    ]
    if description:
        body_lines.append(f"Details: {description}")
    body_lines += [
        f"Due: {due_display}",
        "",
        "Please log in to the portal to action this task.",
        "",
        "Best regards,",
        "Xpress Finance Team",
    ]
    body = "\n".join(body_lines)

    details_rows = f'<p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Task:</strong> {_esc(title)}</p>'
    if description:
        details_rows += f'<p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Details:</strong> {_esc(description)}</p>'
    details_rows += f'<p style="margin: 0; font-size: 15px; color: #3f3f46;"><strong>Due:</strong> {_esc(due_display)}</p>'

    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(recipient_name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            A task {_esc(when_label)}.
        </p>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; margin-bottom: 32px;">
            <tr>
                <td style="padding: 20px;">
                    {details_rows}
                </td>
            </tr>
        </table>
        <p style="margin: 0; font-size: 15px; color: #3f3f46;">
            <a href="{FRONTEND_URL}/admin/tasks" style="color: #2563eb;">Open the task in the portal</a> to action it.
        </p>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_new_lead_notification(
    to_email: str,
    admin_name: str,
    referrer_name: str,
    client_name: str,
    loan_type: str,
    amount: str,
    portal_url: str,
) -> None:
    """Notify admins of a new self-managed lead submitted by a referrer. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping new lead notification for %s", to_email)
        return

    amount = _fmt_amount(amount)
    subject = f"New Lead: {client_name} — Xpress Finance Portal"
    body = (
        f"Dear {admin_name},\n\n"
        f"{referrer_name} has submitted a new lead.\n\n"
        f"Client: {client_name}\n"
        f"Loan Type: {loan_type.replace('_', ' ').title()}\n"
        f"Amount: ${amount}\n\n"
        f"Log in to the portal to review: {portal_url}\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(admin_name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            <strong>{_esc(referrer_name)}</strong> has submitted a new lead.
        </p>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; margin-bottom: 32px;">
            <tr>
                <td style="padding: 20px;">
                    <p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Client:</strong> {_esc(client_name)}</p>
                    <p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Loan Type:</strong> {_esc(loan_type.replace('_', ' ').title())}</p>
                    <p style="margin: 0; font-size: 15px; color: #3f3f46;"><strong>Amount:</strong> ${_esc(amount)}</p>
                </td>
            </tr>
        </table>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(portal_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Review Application</a>
        </div>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_new_account_notification(
    to_email: str,
    admin_name: str,
    account_type: str,
    account_name: str,
    account_email: str,
    added_by_name: str,
    portal_url: str,
) -> None:
    """Notify an admin that a new referrer or client account has been added. Non-blocking."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping new account notification for %s", to_email)
        return

    type_label = "referrer" if account_type == "referrer" else "client"
    subject = f"New {type_label.capitalize()} Added: {account_name} — Xpress Finance Portal"
    body = (
        f"Dear {admin_name},\n\n"
        f"{added_by_name} has added a new {type_label}.\n\n"
        f"Name: {account_name}\n"
        f"Email: {account_email}\n\n"
        f"Log in to the portal to review: {portal_url}\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(admin_name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">
            <strong>{_esc(added_by_name)}</strong> has added a new {_esc(type_label)}.
        </p>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; margin-bottom: 32px;">
            <tr>
                <td style="padding: 20px;">
                    <p style="margin: 0 0 8px; font-size: 15px; color: #3f3f46;"><strong>Name:</strong> {_esc(account_name)}</p>
                    <p style="margin: 0; font-size: 15px; color: #3f3f46;"><strong>Email:</strong> {_esc(account_email)}</p>
                </td>
            </tr>
        </table>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(portal_url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">Open Portal</a>
        </div>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def notify_admins_new_account(
    db,
    tenant_id: str,
    account_type: str,
    account_name: str,
    account_email: str,
    added_by_name: str,
    portal_url: str,
    exclude_user_id: Optional[str] = None,
) -> None:
    """Email every admin in the tenant that a new referrer/client account was added. Non-blocking.

    ``exclude_user_id`` skips the admin who performed the action so they don't get
    notified about an account they just created themselves.
    """
    from app.models.user import User, UserRole

    admins = db.query(User).filter(User.role == UserRole.admin, User.tenant_id == tenant_id).all()
    for admin in admins:
        if exclude_user_id and admin.id == exclude_user_id:
            continue
        send_new_account_notification(
            admin.email,
            admin.full_name or "Admin",
            account_type,
            account_name,
            account_email,
            added_by_name,
            portal_url,
        )


def send_assignment_notification(
    to_email: str,
    recipient_name: str,
    is_assigner: bool,
    item_label: str,
    counterparty_name: str,
    link: str,
) -> None:
    """Notify a staff member about an assignment. Non-blocking.

    ``is_assigner`` selects the wording: the person who made the assignment gets a
    confirmation ("You assigned <counterparty> to <item>"), while the newly assigned
    person gets a notification ("<counterparty> assigned you to <item>").
    """
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping assignment notification for %s", to_email)
        return

    if is_assigner:
        subject = "Assignment confirmed - Xpress Finance"
        lead = f"You assigned <strong>{_esc(counterparty_name)}</strong> to <strong>{_esc(item_label)}</strong>."
        lead_text = f"You assigned {counterparty_name} to {item_label}."
    else:
        subject = "You've been assigned - Xpress Finance"
        lead = f"<strong>{_esc(counterparty_name)}</strong> assigned you to <strong>{_esc(item_label)}</strong>."
        lead_text = f"{counterparty_name} assigned you to {item_label}."

    body = (
        f"Dear {recipient_name},\n\n"
        f"{lead_text}\n\n"
        f"View it here: {link}\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Dear {_esc(recipient_name)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">{lead}</p>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(link)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">View Details</a>
        </div>
    """
    html_body = _get_base_html(content)

    _send_async(to_email, subject, body, html_body)


def send_tracking_link_email(
    to_email: str,
    name: str,
    url: str,
    *,
    for_referrer: bool,
    deal_label: Optional[str] = None,
) -> bool:
    """Email someone their progress link. Non-blocking; returns False when email
    isn't configured so the caller can say so.

    Only ever sent because someone on the desk clicked "Email link", but the
    client / referral-partner pause still applies: False when it holds this
    address back (recipient_paused says which)."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping tracking link email for %s", to_email)
        return False
    if recipient_paused(to_email):
        return False

    first = (name or "").split(" ")[0] or "there"
    if for_referrer:
        subject = "Track your referrals — Xpress Finance"
        intro = (
            "Here is your personal link to see where each of your referred clients is up to"
            f"{' — including ' + deal_label if deal_label else ''}. "
            "It shows every deal you have referred to us and whose move it is, and it stays the same, so feel free to bookmark it."
        )
    else:
        subject = "Track your loan — Xpress Finance"
        intro = (
            f"Here is your personal link to see how your {deal_label or 'application'} is progressing "
            "and whether we need anything from you. No login needed."
        )
    body = (
        f"Hi {first},\n\n{intro}\n\n{url}\n\n"
        "This link is personal to you — please don't share it.\n\n"
        "Best regards,\nXpress Finance Team"
    )
    content = f"""
        <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.6; color: #3f3f46;">Hi {_esc(first)},</p>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.6; color: #3f3f46;">{_esc(intro)}</p>
        <div style="text-align: center; margin: 32px 0;">
            <a href="{_esc(url)}" style="display: inline-block; background-color: #09090b; color: #ffffff; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px;">View progress</a>
        </div>
        <p style="margin: 0; font-size: 13px; color: #71717a; text-align: center;">This link is personal to you — please don't share it.</p>
    """
    _send_async(to_email, subject, body, _get_base_html(content))
    return True


def _ttl_text(ttl) -> str:
    hours = int(ttl.total_seconds() // 3600)
    if hours % 24 == 0 and hours >= 48:
        return f"{hours // 24} days"
    return "1 hour" if hours == 1 else f"{hours} hours"


def send_referrer_access_email(
    to_email: str,
    name: str,
    *,
    progress_url: Optional[str],
    login: Optional[dict],
    inviter_name: Optional[str] = None,
    respect_pause: bool = False,
) -> bool:
    """A referrer's way in, in one email: their no-login progress link and the
    link into the portal — "set up your login" until they have a password,
    "reset your password" after. Either half may be absent: no progress link
    when the referrer asked for a password link from the progress page itself,
    no login half for a deactivated account.

    REFERRER_EMAILS_ENABLED holds back every send to a referrer account, staff
    sends included (respect_pause is kept for the welcome email's callers).
    Returns False when nothing was sent so the caller can say so —
    recipient_paused tells a pause from email not being set up."""
    if respect_pause and not REFERRER_EMAILS_ENABLED:
        logger.debug("Referrer emails paused, skipping referrer access email for %s", to_email)
        return False
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping referrer access email for %s", to_email)
        return False
    if recipient_paused(to_email):
        return False

    first = (name or "").split(" ")[0] or "there"
    setup = bool(login and login["action"] == "setup")
    if progress_url and setup and inviter_name:
        subject = "Welcome to Xpress Finance — your referrer access"
    elif progress_url:
        subject = "Your referrer access — Xpress Finance"
    elif setup:
        subject = "Set up your Xpress Finance login"
    else:
        subject = "Reset your Xpress Finance password"

    button = (
        '<div style="text-align: center; margin: 20px 0 28px;"><a href="{url}" style="display: inline-block; '
        "background-color: #09090b; color: #ffffff; font-size: 15px; font-weight: 600; text-decoration: none; "
        'padding: 12px 28px; border-radius: 8px;">{label}</a></div>'
    )
    para = '<p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #3f3f46;">{}</p>'
    heading = '<p style="margin: 8px 0 6px; font-size: 16px; font-weight: 600; color: #09090b;">{}</p>'

    text_parts = [f"Hi {first},"]
    html_parts = [para.format(f"Hi {_esc(first)},")]
    if inviter_name and setup:
        line = f"{inviter_name} has set you up as a referrer with Xpress Finance."
        text_parts.append(line)
        html_parts.append(para.format(_esc(line)))

    if progress_url:
        intro = (
            "See where each client you have referred is up to, and whose move it is — no login needed. "
            "The link stays the same, so bookmark it."
        )
        text_parts += ["Track your referrals", intro, progress_url]
        html_parts += [
            heading.format("Track your referrals"),
            para.format(_esc(intro)),
            button.format(url=_esc(progress_url), label="View progress"),
        ]

    if login:
        expiry = _ttl_text(login["ttl"])
        if setup:
            title = "Set up your portal login"
            intro = (
                "Log in to refer new clients, upload documents and keep your business and bank details up to "
                "date so we can pay your commission."
            )
            label = "Set up my login"
        else:
            title = "Log in to the portal"
            intro = f"Log in at {FRONTEND_URL}/login. If you have forgotten your password, set a new one here:"
            label = "Reset my password"
        note = f"This link expires in {expiry}."
        text_parts += [title, intro, login["url"], note]
        html_parts += [
            heading.format(title),
            para.format(_esc(intro)),
            button.format(url=_esc(login["url"]), label=label),
            f'<p style="margin: 0 0 20px; font-size: 13px; color: #71717a;">{_esc(note)}</p>',
        ]

    footer = "These links are personal to you — please don't share them."
    text_parts += [footer, "Best regards,\nXpress Finance Team"]
    html_parts.append(f'<p style="margin: 8px 0 0; font-size: 13px; color: #71717a; text-align: center;">{_esc(footer)}</p>')

    _send_async(to_email, subject, "\n\n".join(text_parts), _get_base_html("".join(html_parts)))
    return True


def _send_with_attachment(
    to_emails: list[str], subject: str, body: str, filename: str, content: bytes, mime_subtype: str,
) -> None:
    """One message to several recipients, with a single file attached."""
    to_emails = _allowed_recipients(list(to_emails))
    if not to_emails:
        return
    try:
        msg = MIMEMultipart("mixed")
        msg["From"] = f"Xpress Finance <{SES_FROM_EMAIL}>"
        msg["To"] = ", ".join(_sanitize_header(e) for e in to_emails)
        msg["Subject"] = _sanitize_header(subject)

        text = MIMEMultipart("alternative")
        text.attach(MIMEText(body, "plain"))
        html_body = "".join(
            f'<p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #3f3f46;">{_esc(p)}</p>'
            for p in body.split("\n\n")
        )
        text.attach(MIMEText(_get_base_html(html_body), "html"))
        msg.attach(text)

        part = MIMEApplication(content, _subtype=mime_subtype)
        part.add_header("Content-Disposition", "attachment", filename=_sanitize_header(filename))
        msg.attach(part)

        client = boto3.client("ses", region_name=SES_REGION)
        kwargs: dict = {
            "Source": SES_FROM_EMAIL,
            "Destinations": to_emails,
            "RawMessage": {"Data": msg.as_string()},
        }
        if SES_CONFIGURATION_SET:
            kwargs["ConfigurationSetName"] = SES_CONFIGURATION_SET
        client.send_raw_email(**kwargs)
        logger.info("Email with attachment sent to %s: %s", to_emails, subject)
    except (BotoCoreError, ClientError) as e:
        logger.warning("Failed to send email to %s: %s", to_emails, e)


def send_tax_invoice_document(
    to_emails: list[str],
    document_label: str,
    client_name: str,
    dealer_name: Optional[str],
    sent_by: Optional[str],
    filename: str,
    pdf: bytes,
) -> bool:
    """Send an issued tax invoice (or dealer request) to the broker and the
    admins on the file. Non-blocking. Returns False when email is not
    configured, so the caller can tell the broker it did not go."""
    if not EMAIL_ENABLED:
        logger.debug("Email not configured, skipping tax invoice email")
        return False
    subject = f"{document_label} — {client_name}" + (f" · {dealer_name}" if dealer_name else "")
    body = (
        f"The {document_label.lower()} for {client_name} has been issued"
        + (f" by {sent_by}" if sent_by else "")
        + " and is attached."
        + (f"\n\nDealer: {dealer_name}" if dealer_name else "")
        + "\n\nThe PDF is the document as issued in the portal."
    )
    _start_thread(_send_with_attachment, to_emails, subject, body, filename, pdf, "pdf")
    return True
