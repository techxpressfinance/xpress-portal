import type { LoanApplication } from '../types';

/**
 * Whether the applicant has signed the application form — mirrors the
 * backend's `LoanApplication.applicant_signed`. Until they have, staff can
 * choose and send form sections and the applicant can fill them in, whatever
 * stage the file has reached. `signature_name` covers applications signed on
 * the older one-shot form, before `client_signed_at` was recorded.
 */
export function applicantHasSigned(app: Pick<LoanApplication, 'client_signed_at' | 'signature_name'>): boolean {
  return !!app.client_signed_at || !!app.signature_name;
}

const CLOSED = new Set(['settled', 'rejected', 'not_proceeding']);

/**
 * Whether to ask the applicant to complete and sign. A draft always asks.
 * Past draft, only when staff have chosen sections to send and the file is
 * still open: files that moved on without the applicant's signature (staff
 * entered everything) shouldn't suddenly prompt them.
 */
export function awaitingApplicantSignature(
  app: Pick<LoanApplication, 'client_signed_at' | 'signature_name' | 'status' | 'client_sections'>,
): boolean {
  if (applicantHasSigned(app)) return false;
  if (app.status === 'draft') return true;
  return app.client_sections != null && !CLOSED.has(app.status);
}
