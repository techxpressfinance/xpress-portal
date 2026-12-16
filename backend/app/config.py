from __future__ import annotations

import os
import sys
import warnings

from dotenv import load_dotenv

load_dotenv()

# One Python everywhere: requirements.txt is compiled for this version, and CI,
# and the Dockerfile hold to it (.python-version). Anything else
# is running against dependency pins nobody tested.
SUPPORTED_PYTHON = (3, 12)
if sys.version_info[:2] != SUPPORTED_PYTHON:
    warnings.warn(
        "Running on Python %d.%d but this project is pinned to %d.%d — rebuild the venv with the pinned version."
        % (*sys.version_info[:2], *SUPPORTED_PYTHON),
        stacklevel=1,
    )

DATABASE_URL = os.getenv("DATABASE_URL", "sqlite:///./app.db")

# Resolve ENVIRONMENT first so every other guard agrees on it. Defaults to
# production so a deploy that forgets to set it fails closed (secret checks,
# secure cookies, PII-encryption requirement all stay on). Local development
# must opt out explicitly with ENVIRONMENT=development in backend/.env.
ENVIRONMENT = os.getenv("ENVIRONMENT", "production")

_DEFAULT_JWT_SECRET = "dev-secret-change-in-production"
JWT_SECRET_KEY = os.getenv("JWT_SECRET_KEY", _DEFAULT_JWT_SECRET)
if JWT_SECRET_KEY == _DEFAULT_JWT_SECRET:
    if ENVIRONMENT != "development":
        raise RuntimeError(
            "JWT_SECRET_KEY is still the default value. "
            "Set a strong, unique JWT_SECRET_KEY in your .env before running in production."
        )
    warnings.warn("Using default JWT_SECRET_KEY — do NOT use in production", stacklevel=1)

# Schema migrations (Alembic, see app/migrate.py). Pending revisions are applied
# when the server starts — each one runs once and is recorded, so a restart with
# nothing pending changes nothing. Safe because there is a single worker. Set
# AUTO_MIGRATE=false to migrate by hand instead (`python -m app.migrate`); the
# app then refuses to start against a schema that is behind.
AUTO_MIGRATE = os.getenv("AUTO_MIGRATE", "true").lower() in ("1", "true", "yes")

# Error tracking — optional. With no DSN nothing is initialised or sent.
SENTRY_DSN = os.getenv("SENTRY_DSN", "")
SENTRY_TRACES_SAMPLE_RATE = float(os.getenv("SENTRY_TRACES_SAMPLE_RATE", "0"))
# Shown on every event so a regression can be tied to a deploy. Defaults to the
# checked-out git commit.
APP_RELEASE = os.getenv("APP_RELEASE", "")

JWT_ALGORITHM = os.getenv("JWT_ALGORITHM", "HS256")
ACCESS_TOKEN_EXPIRE_MINUTES = int(os.getenv("ACCESS_TOKEN_EXPIRE_MINUTES", "15"))
REFRESH_TOKEN_EXPIRE_DAYS = int(os.getenv("REFRESH_TOKEN_EXPIRE_DAYS", "7"))
UPLOAD_DIR = os.getenv("UPLOAD_DIR", "./uploads")

# Amazon SES - optional, emails silently skipped if not configured
SES_REGION = os.getenv("SES_REGION", "ap-southeast-2")
SES_FROM_EMAIL = os.getenv("SES_FROM_EMAIL", "")
SES_CONFIGURATION_SET = os.getenv("SES_CONFIGURATION_SET", "")
EMAIL_ENABLED = bool(SES_FROM_EMAIL)

# Referral-partner emails — paused for now. While false, nothing is sent to a
# referrer account (welcome, invites, stage updates, tracking links, password
# resets). Set REFERRER_EMAILS_ENABLED=true to resume. Staff (admin/broker)
# emails are never paused by these two flags — only SES_FROM_EMAIL='' stops them.
REFERRER_EMAILS_ENABLED = os.getenv("REFERRER_EMAILS_ENABLED", "false").lower() == "true"

# Client-facing emails — paused for now. While false, anyone who isn't staff or
# a referrer (client users, contacts, parties, guarantors, borrowers on tracking
# links) is dropped at send time. Set CLIENT_EMAILS_ENABLED=true to resume.
CLIENT_EMAILS_ENABLED = os.getenv("CLIENT_EMAILS_ENABLED", "false").lower() == "true"

# OpenAI / LLM analysis - optional, analysis feature disabled if no key
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "")
OPENAI_MODEL = os.getenv("OPENAI_MODEL", "gpt-4o")
LLM_ANALYSIS_ENABLED = bool(OPENAI_API_KEY)

# OneDrive via Power Automate - optional, uploads silently skipped if not configured
POWER_AUTOMATE_WEBHOOK_URL = os.getenv("POWER_AUTOMATE_WEBHOOK_URL", "")
if POWER_AUTOMATE_WEBHOOK_URL and not POWER_AUTOMATE_WEBHOOK_URL.startswith("https://"):
    raise RuntimeError("POWER_AUTOMATE_WEBHOOK_URL must use HTTPS")
ONEDRIVE_BASE_FOLDER = os.getenv("ONEDRIVE_BASE_FOLDER", "XpressTech")
ONEDRIVE_ENABLED = bool(POWER_AUTOMATE_WEBHOOK_URL)

# OCR engine: "easyocr" (default) or "tesseract"
OCR_ENGINE = os.getenv("OCR_ENGINE", "easyocr").lower()

# Email verification
EMAIL_VERIFICATION_EXPIRE_HOURS = int(os.getenv("EMAIL_VERIFICATION_EXPIRE_HOURS", "24"))
FRONTEND_URL = os.getenv("FRONTEND_URL", "http://localhost:5173")

# S3 storage - optional, falls back to local filesystem if not configured
S3_BUCKET_NAME = os.getenv("S3_BUCKET_NAME", "")
S3_REGION = os.getenv("S3_REGION", "ap-southeast-2")
S3_ENABLED = bool(S3_BUCKET_NAME)

# Redis - optional; rate limiter uses in-memory fallback when not set
REDIS_URL = os.getenv("REDIS_URL", "")

# Service-request & task due-date reminders (in-process scheduler).
# The poll interval must be well under the smallest reminder window, otherwise a
# reminder can only fire on a coarse ~poll-sized band (e.g. a 2h "due soon" window
# polled every 120 min effectively never lands before the due time).
REMINDER_DUE_SOON_HOURS = int(os.getenv("REMINDER_DUE_SOON_HOURS", "2"))
REMINDER_POLL_MINUTES = int(os.getenv("REMINDER_POLL_MINUTES", "15"))
SCHEDULER_ENABLED = os.getenv("SCHEDULER_ENABLED", "true").lower() == "true"

# CORS origins - comma-separated list
CORS_ORIGINS = os.getenv("CORS_ORIGINS", "http://localhost:5173")

# Tenant resolution. In production the tenant comes from the request Host
# ({slug}.<domain>) only. The X-Tenant-Slug header and ?tenant= query param are
# development conveniences: honouring them in production lets any caller name
# the tenant that login, registration and password-reset flows act on. Set
# ALLOW_TENANT_HEADER=true only if the portal is served on a host that carries
# no tenant subdomain (then the frontend must be built with VITE_TENANT_SLUG).
ALLOW_TENANT_HEADER = os.getenv(
    "ALLOW_TENANT_HEADER", "true" if ENVIRONMENT == "development" else "false"
).lower() in ("1", "true", "yes")

# Tenant used when the Host carries no tenant subdomain — an apex domain
# (xpresstech.ai), www, or a service prefix like api. Server-side config, so
# unlike the header it cannot be chosen by the caller: a single-tenant
# deployment sets this instead of opening ALLOW_TENANT_HEADER. Leave empty on a
# genuinely multi-tenant host so an unresolvable Host is still rejected.
DEFAULT_TENANT_SLUG = os.getenv("DEFAULT_TENANT_SLUG", "").lower().strip()

# SMS / Twilio — optional, silently skipped if not configured
TWILIO_ACCOUNT_SID = os.getenv("TWILIO_ACCOUNT_SID", "")
TWILIO_AUTH_TOKEN = os.getenv("TWILIO_AUTH_TOKEN", "")
TWILIO_FROM_NUMBER = os.getenv("TWILIO_FROM_NUMBER", "")
SMS_ENABLED = bool(TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN and TWILIO_FROM_NUMBER)

# Per-stage board notifications (see models/notification.py).
# OFF by default and deliberately so: the rules, the mover's confirmations and
# the fully-rendered messages are all recorded from day one, but nothing leaves
# the building until this is switched on. That gives a body of real recorded
# intent to audit before the first message is actually sent.
STAGE_COMMS_ENABLED = os.getenv("STAGE_COMMS_ENABLED", "").lower() in ("1", "true", "yes")

# Australian Business Register lookup — free, requires a registered GUID
# https://abr.business.gov.au/Tools/WebServices
ABR_GUID = os.getenv("ABR_GUID", "")
ABR_ENABLED = bool(ABR_GUID)

# Field-level encryption for PII data
# Generate key: python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
# Rotation: comma-separated ring, NEWEST FIRST (FIELD_ENCRYPTION_KEY=<new>,<old>).
# Writes use the first key, reads try all; startup re-encrypts old-key rows to
# the first key. Never remove a key from the ring until a startup has completed
# with its replacement first in the list.
FIELD_ENCRYPTION_KEY = os.getenv("FIELD_ENCRYPTION_KEY", "")
if ENVIRONMENT == "production" and not FIELD_ENCRYPTION_KEY:
    raise RuntimeError(
        "FIELD_ENCRYPTION_KEY is required in production for PII encryption. "
        'Generate with: python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"'
    )
if FIELD_ENCRYPTION_KEY:
    # Fail at boot on a malformed key, not on the first PII write.
    from cryptography.fernet import Fernet as _Fernet

    for _key in FIELD_ENCRYPTION_KEY.split(","):
        try:
            _Fernet(_key.strip().encode())
        except Exception as exc:
            raise RuntimeError(
                "FIELD_ENCRYPTION_KEY contains an invalid Fernet key. Expected one key or a "
                "comma-separated ring of base64 Fernet keys (newest first)."
            ) from exc
