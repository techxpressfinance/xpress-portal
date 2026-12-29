export const USER_ROLES = ['client', 'broker', 'admin', 'referrer', 'super_admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export type AuthMethod = string;

export const LOAN_TYPES = ['personal', 'home', 'business', 'vehicle', 'equipment_finance', 'business_loan', 'commercial_property', 'home_loan'] as const;
export type LoanType = (typeof LOAN_TYPES)[number];

/** Whose move it is while an application sits in its current stage. The desk
 *  sets this per stage on the board; it is the one part of the journey a
 *  referrer can act on — "client" means a nudge would help, anything else
 *  means leave it alone. */
export const AWAITING_PARTIES = ['client', 'desk', 'lender', 'supplier', 'referrer', 'none'] as const;
export type AwaitingParty = (typeof AWAITING_PARTIES)[number];

/** The journey as a referrer is shown it: which phase, whose move, how long.
 *  Deliberately carries no stage title, team or lender — those describe how the
 *  desk works, not what a referrer should do about it. */
export interface Journey {
  /** The phase band the application is in, e.g. "Finding a Lender". */
  phase: string | null;
  /** The phases of this application's own board, in order. Detail view only. */
  phases: string[];
  /** Index of `phase` within `phases`, or null when the file is closed. */
  phase_index: number | null;
  awaiting: AwaitingParty | null;
  entered_at: string | null;
  /** Days waiting on whoever `awaiting` names. */
  days_waiting: number | null;
  /** 'rejected' or 'not_proceeding' — the journey ended rather than advanced. */
  closed: string | null;
}

export const APPLICATION_STATUSES = ['draft', 'application_received', 'application_assessed', 'submitted', 'approval', 'settled', 'rejected', 'not_proceeding'] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const DOC_TYPES = ['id_proof', 'address_proof', 'bank_statement', 'payslip', 'tax_return', 'other'] as const;
export type DocType = (typeof DOC_TYPES)[number];

export const OCR_STATUSES = ['pending', 'processing', 'completed', 'failed'] as const;
export type OcrStatus = (typeof OCR_STATUSES)[number];

export const ANALYSIS_STATUSES = ['pending', 'processing', 'completed', 'failed'] as const;
export type AnalysisStatus = (typeof ANALYSIS_STATUSES)[number];


export const SERVICE_REQUEST_STATUSES = ['pending', 'in_progress', 'resolved', 'closed'] as const;
export type ServiceRequestStatus = (typeof SERVICE_REQUEST_STATUSES)[number];

/** Top-level loan grouping. Labels + sub-types live in LOAN_CATEGORIES (lib/constants). */
export type LoanCategory = 'asset_finance' | 'home_loan' | 'commercial';

export interface User {
  contact_id?: string | null;
  id: string;
  email: string;
  full_name: string;
  phone: string | null;
  role: UserRole;
  is_active: boolean;
  email_verified: boolean;
  auth_method: AuthMethod;
  employee_id: string | null;
  department: string | null;
  license_number: string | null;
  /** Loan categories a broker specialises in — defaults their board/application views. */
  specialties: LoanCategory[];
  organization_name: string | null;
  tenant_id: string;
  invited_by_id: string | null;
  created_at: string;
}

/**
 * Referrer billing details — everything needed to raise their monthly tax invoice.
 * Bank fields are encrypted at rest and only ever served to the referrer themselves
 * or to admins/brokers.
 */
export interface ReferrerBusinessProfile {
  id: string;
  full_name: string;
  email: string;
  phone: string | null;
  organization_name: string | null;
  business_abn: string | null;
  business_gst_registered: boolean | null;
  business_director_name: string | null;
  business_address: string | null;
  bank_account_name: string | null;
  bank_name: string | null;
  bank_bsb: string | null;
  bank_account_number: string | null;
  business_logo_filename: string | null;
  business_letterhead_filename: string | null;
  business_details_updated_at: string | null;
  /** Every invoice-critical field is present (logo/letterhead are optional). */
  is_complete: boolean;
  /** False for a broker — the three bank fields come back null for them. */
  bank_details_visible?: boolean;
}

/** One client a referrer sent us, as the admin referrer page lists them. */
export interface ExternalReferral {
  id: string;
  referrer_id: string;
  referrer_name: string | null;
  referred_email: string;
  referred_client_id: string | null;
  referred_client_name: string | null;
  status: string;
  client_engagement_model: ClientEngagementModel | null;
  created_at: string;
  converted_at: string | null;
}

/**
 * Everything we hold on one referrer — account, the business and payment
 * details they filled in themselves, and what they have sent us.
 */
export interface ReferrerDetail extends ReferrerBusinessProfile {
  is_active: boolean;
  email_verified: boolean;
  /** Whether they can log in: invited but never set a password, or not. */
  login_state: 'setup_pending' | 'active' | 'inactive';
  created_at: string | null;
  invited_by_name: string | null;
  stats: {
    total_referred: number;
    signed_up: number;
    applied: number;
    applications: number;
  };
  referrals: ExternalReferral[];
  applications: LoanApplication[];
}

export interface TenantBranding {
  id: string;
  name: string;
  slug: string;
  logo_url: string | null;
  primary_color: string | null;
  support_email: string | null;
}

export interface AssignedBroker {
  id: string;
  full_name: string;
}

export interface LoanApplication {
  id: string;
  user_id: string;
  user_name?: string;
  user_email?: string;
  user_role?: string;
  loan_type: LoanType;
  amount: number;
  status: ApplicationStatus;
  assigned_broker_id: string | null;
  assigned_broker_name: string | null;
  assigned_brokers: AssignedBroker[];
  notes: string | null;
  created_at: string;
  updated_at: string;
  analysis_status: AnalysisStatus | null;
  analysis_result: string | null;
  analysis_error: string | null;
  analyzed_at: string | null;
  completed_by_id: string | null;
  completed_by_name: string | null;
  completed_at: string | null;
  kanban_column_id: string | null;
  // When the card entered its current stage on the board being viewed. Only set
  // by the kanban board endpoint, and only once the card has actually been moved
  // there — cards still sitting on their status fallback have no entry time.
  stage_entered_at?: string | null;
  // Who is borrowing. On a 'company' application the borrowing entity IS the
  // applicant: the applicant_* block stays empty by design and the parties are
  // its directors, so nothing should read that emptiness as "not filled in yet".
  applicant_type?: ApplicantType;
  // Client-filled — Personal
  applicant_title: string | null;
  applicant_first_name: string | null;
  applicant_last_name: string | null;
  applicant_middle_name: string | null;
  applicant_dob: string | null;
  applicant_gender: string | null;
  applicant_marital_status: string | null;
  // Client-filled — Address
  applicant_address: string | null;
  applicant_suburb: string | null;
  applicant_state: string | null;
  applicant_postcode: string | null;
  // Client-filled — Business
  business_abn: string | null;
  business_name: string | null;
  business_registration_date: string | null;
  business_industry_id: number | null;
  business_monthly_sales: number | null;
  // Client-filled — Loan
  loan_purpose_id: number | null;
  loan_term_requested: number | null;
  // Overflow JSON
  lend_extra_data: string | null;
  // Extended applicant fields
  applicant_email: string | null;
  applicant_mobile: string | null;
  preferred_contact_method: string | null;
  id_expiry_date: string | null;
  applicant_residency_status: string | null;
  applicant_visa_number: string | null;
  applicant_visa_category: string | null;
  residential_status: string | null;
  time_at_address: string | null;
  applicant_num_dependants: number | null;
  has_partner: boolean | null;
  partner_working: boolean | null;
  employment_category: string | null;
  employer_name: string | null;
  employer_industry: string | null;
  job_title: string | null;
  income_frequency: string | null;
  gross_income: number | null;
  trading_name: string | null;
  /** Borrowing entity this application is linked to (resolved from the ABN, or
   *  the name when the entity — e.g. a trust — has none). */
  business_organization_id: string | null;
  /** The linked entity's legal form (detail view only). */
  business_entity?: { id: string; name: string; entity_type: string | null; trust_type: string | null; abn: string | null } | null;
  /** CRM client this application belongs to. Null until one is chosen — the
   *  applicant is otherwise only the name and email typed onto the row. */
  contact_id: string | null;
  business_structure: string | null;
  gst_registered: boolean | null;
  num_directors: number | null;
  time_trading: string | null;
  previously_declined: boolean | null;
  change_of_circumstances: boolean | null;
  signature_name: string | null;
  emergency_contact_name: string | null;
  emergency_contact_relationship: string | null;
  emergency_contact_phone: string | null;
  // Broker-filled — Lend controls
  lend_product_type_id: number | null;
  lend_owner_type: string | null;
  lend_send_type: string | null;
  lend_who_to_contact: string | null;
  lend_ref: string | null;
  // Referrer-filled
  client_engagement_model: ClientEngagementModel | null;
  // Set when this application was started as a clone of another one
  cloned_from_id?: string | null;
  // The referrer partner credited with THIS application — per application, so
  // a client's loans can each have a different referrer.
  referrer: ReferrerInfo | null;
  referrer_id?: string | null;
  // Staff-only: the existing client (contact) credited with referring this deal.
  referred_by_contact_id?: string | null;
  referred_by?: ReferredBy | null;
  // Where the file is up to, in referrer terms. Sent to referrer viewers only —
  // `phases`/`phase_index` on the detail view, the rest on the list too.
  journey?: Journey | null;
  // Soft delete
  deleted_at: string | null;
  // Broker lock — prevents client from editing the draft
  is_locked: boolean;
  /** When the applicant signed through the profile form (a copy of their profile was frozen then). */
  client_signed_at?: string | null;
  // Broker-selected sections the client may complete (JSON array string; null = all)
  client_sections?: string | null;
  /** Sections last chosen for the lender's copy of the PDF (lib/lenderCopy.ts). */
  lender_copy_sections?: string | null;
  // True when the client user record exists but hasn't been invited yet
  client_account_pending?: boolean;
  // Set when broker has sent the client their setup/invite email
  client_invite_sent_at?: string | null;
  // Present only on the POST response that issued a direct-engagement invite
  invite_url?: string | null;
  // Commercial multi-director
  additional_applicants?: LoanApplicant[];
  // Corporate guarantors (a company guaranteeing this loan), each with its own signatories
  corporate_guarantors?: CorporateGuarantor[];
  // True when every invited party has self-completed and signed
  parties_ready?: boolean;
  // The client↔business link this application implies but nobody has confirmed.
  // Null once the link exists or the broker has declined it.
  pending_business_link?: PendingBusinessLink | null;
  business_link_declined?: boolean;
  needs_reconciliation?: boolean;
  reconciliation_note?: string | null;
  hidden_from_client?: boolean;
  // Nested user object (returned by serializer)
  user?: { id: string; full_name: string; email: string } | null;
  // Set when the application (re-)enters the Approval status
  approval_lender_name?: string | null;
  /** The approving lender in the lender book; lender pricing starts from it. */
  approval_lender_id?: string | null;
  /** Staff only — who the asset is bought from, marked on the Tax Invoices tab. */
  sale_type?: SupplierType | null;
  approval_conditions?: ApprovalCondition[];
  settled_at?: string | null;
  /** The broker's choices on the direct debit first payment request (JSON —
   *  see lib/directDebit.ts). */
  direct_debit_request?: string | null;
  /** The broker's choices on the early termination and balloon payout
   *  declarations (JSON — see lib/settlementDeclarations.ts). */
  settlement_declarations?: string | null;
}

// Checklists a broker ticks off before a deal may move on (see backend
// services/settlement_checklist.py). settlement_pack — the pack sent to the
// lender, one of three kinds by deal; lender_submission — the desk's checks
// before it goes; loan_settled — what must be done when the loan settles.
export type SettlementChecklistKind = 'consumer' | 'dealer_sale' | 'private_sale' | 'lender_submission' | 'loan_settled';
export type ChecklistPurpose = 'settlement_pack' | 'lender_submission' | 'loan_settled';

export interface SettlementChecklistItem {
  key: string;
  label: string;
  note: string | null;
  // May be marked N/A instead of ticked (insurance over $100k, a payout letter "if any").
  optional: boolean;
  subs: { key: string; label: string; optional: boolean }[];
}

export interface SettlementChecklistTemplate {
  kind: SettlementChecklistKind;
  title: string;
  items: SettlementChecklistItem[];
  // Raised as tasks when the deal enters the stage, due `days_after` it.
  follow_ups?: { key: string; title: string; note: string | null; days_after: number }[];
}

export interface SettlementChecklistAnswer {
  state: 'done' | 'na' | null;
  subs: string[];
}

export interface SettlementChecklist {
  purpose: ChecklistPurpose;
  kind: SettlementChecklistKind;
  suggested_kind: SettlementChecklistKind;
  sale_type: SaleTypeInfo;
  answers: Record<string, SettlementChecklistAnswer>;
  outstanding: string[];
  completed_at: string | null;
  prepared_by_name: string | null;
  updated_at: string | null;
  templates: SettlementChecklistTemplate[];
}

// A lender-approval condition, checked off like a task checklist item. Replaced
// wholesale each time the application (re-)enters the Approval status.
export interface ApprovalCondition {
  id: string;
  text: string;
  is_completed: boolean;
  sort_order: number;
  completed_at: string | null;
  completed_by_id: string | null;
  completed_by_name: string | null;
}

// An entity from the tenant's own book, offered by the business-details typeahead.
export interface EntitySearchResult {
  id: string;
  name: string;
  entity_type: string | null;
  trust_type: string | null;
  abn: string | null;
  acn: string | null;
  industry: string | null;
  address: string | null;
  director_count: number;
  application_count: number;
}

export type ApplicantType = 'individual' | 'company';

// A contact linked to a company in the contact book, offered for adding to an
// application as a party.
/** Someone connected to a company, offered as a party: a linked contact (any
 *  role), a person in its trust structure, or a director on one of its earlier
 *  applications. suggested = looks like a signer, so it starts ticked. */
export interface CompanyDirectorCandidate {
  candidate_id: string;
  contact_id: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  link_role: string | null;
  source: 'company' | 'trust' | 'previous_application';
  source_label: string | null;
  suggested: boolean;
  already_added: boolean;
}

// An unconfirmed client↔business pairing an application implies. Confirming it
// writes a CRM fact that outlives the application, so a broker has to say so.
export interface PendingBusinessLink {
  contact_id: string;
  contact_name: string | null;
  organization_id: string;
  organization_name: string;
  organization_abn: string | null;
}

// A company guaranteeing a commercial loan; its directors each sign as signatories.
export interface CorporateGuarantor {
  id: string;
  organization_id: string;
  organization_name: string | null;
  organization_abn: string | null;
  signatories: LoanApplicant[];
  ready: boolean;
}

// An additional director attached to a commercial loan application.
export interface LoanApplicant {
  id: string;
  application_id: string;
  contact_id: string | null;
  role: string | null;
  is_primary: boolean;
  applicant_title: string | null;
  applicant_first_name: string | null;
  applicant_last_name: string | null;
  applicant_middle_name: string | null;
  applicant_dob: string | null;
  applicant_gender: string | null;
  applicant_marital_status: string | null;
  applicant_email: string | null;
  applicant_mobile: string | null;
  applicant_address: string | null;
  applicant_suburb: string | null;
  applicant_state: string | null;
  applicant_postcode: string | null;
  id_expiry_date: string | null;
  applicant_residency_status: string | null;
  applicant_visa_number: string | null;
  applicant_visa_category: string | null;
  employment_category: string | null;
  employer_name: string | null;
  employer_industry: string | null;
  job_title: string | null;
  income_frequency: string | null;
  gross_income: number | null;
  previously_declined: boolean | null;
  change_of_circumstances: boolean | null;
  signature_name: string | null;
  signed_at: string | null;
  invite_email: string | null;
  invite_sent_at: string | null;
  // Present only on the POST response that issued the invite
  invite_url?: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AnalysisResult {
  financial_summary: {
    income: string;
    employer: string;
    bank_balance: string;
    monthly_obligations: string;
  };
  identity_verification: {
    name_consistent: boolean;
    address_consistent: boolean;
    notes: string;
  };
  risk_assessment: {
    risk_level: 'low' | 'medium' | 'high';
    debt_to_income: string;
    affordability: string;
  };
  red_flags: Array<{
    flag: string;
    severity: 'info' | 'warning' | 'critical';
    details: string;
  }>;
  recommendation: {
    decision: 'approve' | 'review' | 'reject';
    confidence: 'low' | 'medium' | 'high';
    reasoning: string;
    conditions: string[];
  };
  summary: string;
}

export interface Document {
  id: string;
  application_id: string;
  doc_type: DocType;
  original_filename: string;
  is_verified: boolean;
  uploaded_at: string;
  ocr_status: OcrStatus;
  lend_document_type: string | null;
  lend_uploaded: boolean;
}

export const DOCUMENT_REQUEST_STATUSES = ['pending', 'fulfilled'] as const;
export type DocumentRequestStatus = (typeof DOCUMENT_REQUEST_STATUSES)[number];

export interface DocumentRequest {
  id: string;
  application_id: string;
  requested_by_id: string;
  requested_by_name: string | null;
  description: string;
  status: DocumentRequestStatus;
  document_id: string | null;
  document_filename: string | null;
  created_at: string;
  fulfilled_at: string | null;
}

export interface ActivityLog {
  id: string;
  user_id: string;
  user_name: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  details: string | null;
  link: string | null;
  created_at: string;
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  per_page: number;
}

export const REFERRAL_STATUSES = ['pending', 'signed_up', 'applied'] as const;
export type ReferralStatus = (typeof REFERRAL_STATUSES)[number];

export const CLIENT_ENGAGEMENT_MODELS = ['self_managed', 'direct_engagement'] as const;
export type ClientEngagementModel = (typeof CLIENT_ENGAGEMENT_MODELS)[number];

/** An existing client credited with referring a deal — marketing attribution
 *  only, set by staff per lead/application. Distinct from ReferrerInfo, which
 *  is a paid referrer partner. */
export interface ReferredBy {
  contact_id: string;
  name: string;
  email: string | null;
}

export interface ReferrerInfo {
  id: string;
  full_name: string | null;
  email: string | null;
  phone: string | null;
  organization_name: string | null;
}

/** A referrer as the contact and entity pages show one. */
export interface ReferrerRef {
  id: string;
  full_name: string | null;
  organization_name?: string | null;
}

export type ReferrerChangeSource = 'created' | 'changed' | 'backfill';

/** One step in an application's referrer history (staff only). */
export interface ReferrerChange {
  id: string;
  application_id: string;
  from_referrer: ReferrerRef | null;
  to_referrer: ReferrerRef | null;
  changed_by_name: string | null;
  source: ReferrerChangeSource;
  source_label: string;
  note: string | null;
  created_at: string;
}

export interface ExternalReferrerStats {
  total_referred: number;
  signed_up: number;
  applied: number;
}

export const NOTE_VISIBILITIES = ['broker', 'client', 'referrer', 'personal'] as const;
export type NoteVisibility = (typeof NOTE_VISIBILITIES)[number];

export interface ApplicationNote {
  id: string;
  application_id: string;
  author_id: string;
  author_name: string | null;
  author_role: string | null;
  content: string;
  visibility: NoteVisibility[];
  category: NoteCategory;
  // Decline and Lender Q&A notes: the lender it is about
  lender_submission_id: string | null;
  lender_name: string | null;
  // Decline notes only
  decline_reason_id: string | null;
  decline_reason: string | null;
  // Lender Q&A only: `content` is the lender's question, this is the team's answer
  answer?: string | null;
  answered_at?: string | null;
  answered_by_name?: string | null;
  /** Related contacts/entities this note has been shared onto (staff-only). */
  shared_with?: NoteShare[];
  /** Lender Q&A: about the applicant, so it shows on all their applications. */
  for_applicant?: boolean;
  created_at: string;
  updated_at: string | null;
  updated_by_name: string | null;
}

export interface NoteShare {
  type: 'contact' | 'organization';
  id: string;
  name: string;
  /** How the record relates to the loan, e.g. "Trustee (company)". */
  relationship: string | null;
  shared_by_name: string | null;
  shared_at: string | null;
}

export type NoteShareGroup = 'borrower' | 'trust' | 'guarantors' | 'individuals' | 'related' | 'people';

/** A contact or entity related to a loan that its notes can be shared with. */
export interface NoteShareTarget {
  type: 'contact' | 'organization';
  id: string;
  name: string;
  group: NoteShareGroup;
  relationship: string;
}

/** A loan note shared onto a contact's or entity's page. */
export interface SharedLoanNote extends ApplicationNote {
  relationship: string | null;
  shared_at: string;
  shared_by_name: string | null;
  loan: { id: string; ref: string; loan_type: LoanType; status: ApplicationStatus; name: string | null };
}

/** Lender questions from other applications that apply to this one's applicant.
 *  No `applicant` = the application isn't linked to a client or entity record. */
export interface ApplicantLenderQa {
  applicant: { type: 'contact' | 'organization'; id: string; name: string } | null;
  /** same_applicant false = shared from a related entity's application. */
  notes: (SharedLoanNote & { same_applicant: boolean })[];
}

/** general = Deal Notes (the only kind clients/referrers can see); the rest are
 *  staff-only and feed the client notes-history export. */
export type NoteCategory = 'general' | 'compliance' | 'lender_qa' | 'learning' | 'decline' | 'scratchpad';

export interface Scratchpad {
  content: string;
  updated_at: string | null;
  updated_by_name: string | null;
}

export interface DeclineReason {
  id: string;
  label: string;
  sort_order: number;
  is_active: boolean;
}

export interface NotesHistorySubmission {
  id: string;
  lender_name: string | null;
  status: LenderSubmissionStatus;
  submitted_at: string;
  responded_at: string | null;
  offered_rate: number | null;
  offered_amount: number | null;
  conditions: string | null;
  notes: string | null;
  submitted_by_name: string | null;
}

export interface NotesHistoryLoan {
  id: string;
  ref: string;
  loan_type: LoanType;
  sub_type_label: string | null;
  amount: number | null;
  status: ApplicationStatus;
  created_at: string;
  settled_at: string | null;
  applicant_type: string;
  applicant_name: string | null;
  business_name: string | null;
  approval_lender_name: string | null;
  brokers: string[];
  /** The subject's part in this loan, e.g. "Main applicant", "ABC Pty Ltd — borrower". */
  roles: string[];
  /** Not a party to this loan: only notes shared with the subject are included. */
  shared_only?: boolean;
  notes: ApplicationNote[];
  submissions: NotesHistorySubmission[];
}

export interface NotesHistory {
  subject: { type: 'contact' | 'organization'; id: string; name: string };
  generated_at: string;
  generated_by: string;
  loans: NotesHistoryLoan[];
  decline_reasons: { id: string; label: string; is_active: boolean }[];
}

export interface DirectMessage {
  id: string;
  sender_id: string;
  sender_name: string | null;
  recipient_id: string;
  recipient_name: string | null;
  subject: string;
  content: string;
  is_read: boolean;
  created_at: string;
}

export interface ClientMessage {
  id: string;
  client_id: string;
  author_id: string;
  author_name: string | null;
  author_role: string | null;
  recipient_id: string | null;
  application_id: string | null;
  content: string;
  is_read: boolean;
  visibility: string;
  created_at: string;
}

export interface ClientConversation {
  client_id: string;
  client_name: string | null;
  peer_id: string;
  peer_name: string | null;
  last_message: string | null;
  last_message_at: string | null;
  last_message_author_name: string | null;
  message_count: number;
}

export interface ClientAlert {
  id: string;
  client_id: string;
  author_id: string;
  author_name: string | null;
  author_role: string | null;
  content: string;
  is_high_priority: boolean;
  created_at: string;
}

export interface Referral {
  id: string;
  referrer_id: string;
  referral_code: string;
  referred_email: string | null;
  referred_user_id: string | null;
  referred_user_name: string | null;
  status: ReferralStatus;
  created_at: string;
  converted_at: string | null;
}

export interface Invitation {
  id: string;
  email: string;
  full_name: string;
  phone: string | null;
  is_active: boolean;
  auth_method: AuthMethod;
  setup_pending: boolean;
  setup_expired: boolean;
  created_at: string;
  invited_by_name: string | null;
  // Copyable setup link — present only while the invite is pending and unexpired
  invite_url?: string | null;
}

export interface DeletedClient {
  id: string;
  original_email: string;
  original_name: string;
  deleted_at: string;
  application_count: number;
}

export interface ReferralStats {
  total_referred: number;
  signed_up: number;
  applied: number;
}

export interface DashboardStats {
  status_counts: Record<string, number>;
  volume_by_status: Record<string, number>;
  count_by_loan_type: Record<string, number>;
  volume_by_loan_type: Record<string, number>;
  apps_this_week: number;
  apps_last_week: number;
  avg_turnaround_days: number | null;
  monthly_trend: { month: string; count: number }[];
  daily_trend: { date: string; count: number }[];
  action_items: {
    id: string;
    title: string;
    status: string;
    priority: string;
    due_date: string | null;
    application_id: string | null;
  }[];
  open_tasks_count: number;
  overdue_tasks_count: number;
  urgent_tasks_count: number;
  unassigned_active_count: number;
  top_lenders: { name: string; approvals: number }[];
  top_referrers: { name: string; count: number }[];
}

export interface SearchResultApplication {
  id: string;
  loan_type: LoanType;
  amount: number;
  status: ApplicationStatus;
  business_name: string | null;
  lend_ref: string | null;
  /** As entered on the form. `user_name`/`user_email` are the owner, who is the
   *  creating broker on staff-created applications. */
  applicant_name: string | null;
  user_name: string | null;
  user_email: string | null;
  created_at: string | null;
}

export interface SearchResultUser {
  contact_id?: string | null;
  id: string;
  full_name: string;
  email: string;
  role: UserRole;
  is_active: boolean;
  created_at: string | null;
}

export interface SearchResultDocument {
  id: string;
  application_id: string;
  original_filename: string;
  doc_type: DocType;
  is_verified: boolean;
  uploaded_at: string | null;
  user_name: string | null;
}

export interface SearchResultContact {
  id: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  created_at: string | null;
}

export interface SearchResultOrganization {
  id: string;
  name: string;
  abn: string | null;
  industry: string | null;
  entity_type: EntityType | null;
  created_at: string | null;
}

/** '' shows every type; 'none' the entities whose type was never set. */
export type EntityTypeFilterValue = '' | 'sole_trader' | 'company' | 'trust' | 'partnership' | 'none';
export type EntityTypeCounts = Partial<Record<Exclude<EntityTypeFilterValue, ''> | 'all', number>>;

export interface GlobalSearchResponse {
  applications: SearchResultApplication[];
  users: SearchResultUser[];
  contacts: SearchResultContact[];
  organizations: SearchResultOrganization[];
  /** Every matching entity by type, whichever type is being shown. */
  entity_type_counts: EntityTypeCounts;
  documents: SearchResultDocument[];
  query: string;
}

export interface BrokerGroupMember {
  id: string;
  full_name: string;
  email: string;
}

export interface BrokerGroup {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  members: BrokerGroupMember[];
}

export const NOTIFICATION_TYPES = ['message', 'status_change'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface AppNotification {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  is_read: boolean;
  created_at: string;
  link: string;
}

export const LENDER_SUBMISSION_STATUSES = ['pending', 'approved', 'declined', 'conditional', 'withdrawn'] as const;
export type LenderSubmissionStatus = (typeof LENDER_SUBMISSION_STATUSES)[number];

export interface LenderContact {
  id: string;
  name: string;
  designation: string | null;
  email: string | null;
  phone: string | null;
  created_at: string;
}

export interface Lender {
  id: string;
  name: string;
  notes: string | null;
  is_active: boolean;
  address: string | null;
  abn: string | null;
  /** Set when a logo is on file; the image is served from /lenders/:id/logo. */
  logo_filename: string | null;
  /** A lender is not one mailbox — each of these reaches a different desk
   *  inside it, named for the job rather than the lender's own team names,
   *  which differ at every one. */
  service_request_email: string | null;
  collections_email: string | null;
  payout_letter_email: string | null;
  settlements_email: string | null;
  credit_email: string | null;
  doc_request_email: string | null;
  /** Admin-only — null for everyone else. on_panel null = not recorded yet. */
  on_panel: boolean | null;
  vbi_percent: number | null;
  /** Override vbi_percent for personal loans / business deals / repeat customers; null = use it. */
  vbi_personal_percent: number | null;
  vbi_commercial_percent: number | null;
  vbi_repeat_percent: number | null;
  contacts: LenderContact[];
  created_at: string;
  updated_at: string;
}

export interface LenderSubmission {
  id: string;
  application_id: string;
  lender_id: string;
  lender_name: string | null;
  submitted_by_id: string;
  submitted_by_name: string | null;
  status: LenderSubmissionStatus;
  submitted_at: string;
  responded_at: string | null;
  offered_rate: number | null;
  offered_amount: number | null;
  conditions: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface LenderAnalyticsByLender {
  lender_id: string;
  lender_name: string;
  total_submissions: number;
  approved: number;
  declined: number;
  conditional: number;
  pending: number;
  withdrawn: number;
  approval_rate: number;
  avg_turnaround_days: number | null;
}

export interface LenderAnalytics {
  by_lender: LenderAnalyticsByLender[];
  by_loan_type: { loan_type: string; lender_name: string; count: number; approved: number }[];
  monthly_trend: { month: string; submissions: number; approvals: number }[];
  totals: {
    total_submissions: number;
    total_approved: number;
    total_declined: number;
    overall_approval_rate: number;
    avg_turnaround_days: number | null;
  };
}

export interface BrokerAnalyticsMonth {
  month: string;
  count: number;
  volume: number;
  settled_count: number;
  settled_volume: number;
  statuses: Partial<Record<ApplicationStatus, number>>;
}

export interface BrokerAnalyticsBroker {
  broker_id: string | null;
  broker_name: string;
  total: number;
  volume: number;
  settled: number;
  settled_volume: number;
  active: number;
  conversion_rate: number | null;
}

export interface BrokerAnalytics {
  totals: {
    total_deals: number;
    total_volume: number;
    settled_deals: number;
    settled_volume: number;
    active_deals: number;
    active_volume: number;
    conversion_rate: number | null;
  };
  monthly: BrokerAnalyticsMonth[];
  by_status: Record<string, { count: number; volume: number }>;
  by_loan_type: Record<string, { count: number; volume: number }>;
  by_broker: BrokerAnalyticsBroker[];
}

export interface BrokerAnalyticsDeal {
  id: string;
  client_name: string;
  business_name: string | null;
  loan_type: LoanType;
  amount: number;
  status: ApplicationStatus;
  created_at: string;
  updated_at: string;
  brokers: string[];
}

export interface SettledDealsMonth {
  month: string;
  count: number;
  volume: number;
  categories: Partial<Record<LoanCategory | 'uncategorized', number>>;
}

export interface SettledDealsBreakdown {
  count: number;
  volume: number;
}

export interface SettledDealsLenderBreakdown extends SettledDealsBreakdown {
  lender_id: string | null;
  lender_name: string;
}

export interface SettledDealsReferrerBreakdown extends SettledDealsBreakdown {
  referrer_id: string | null;
  referrer_name: string;
}

export interface SettledDealsCategoryBreakdown extends SettledDealsBreakdown {
  category: string;
}

export interface SettledDealsOverview {
  totals: {
    total_settlements: number;
    total_volume: number;
    avg_loan_size: number;
  };
  monthly: SettledDealsMonth[];
  by_category: SettledDealsCategoryBreakdown[];
  by_lender: SettledDealsLenderBreakdown[];
  by_referrer: SettledDealsReferrerBreakdown[];
}

export interface SettledDealSnapshotOut {
  id: string;
  application_id: string;
  client_name: string;
  loan_type: LoanType;
  loan_category: LoanCategory | null;
  amount: number;
  broker_name: string;
  lender_name: string;
  referrer_name: string;
  snapshot_month: string;
  archived_at: string;
}

export const STAGE_GATE_KINDS = ['confirm', 'checklist'] as const;
export type StageGateKind = (typeof STAGE_GATE_KINDS)[number];

/** A question a stage asks before it will accept a card. */
export interface StageGate {
  id: string;
  column_id: string;
  kind: StageGateKind;
  label: string;
  help_text: string | null;
  is_required: boolean;
  sort_order: number;
  /** "approval_conditions" routes a checklist gate's answer into the application's
   *  lender name and approval-condition checklist. */
  target: string | null;
}

export const NOTIFICATION_AUDIENCES = ['client', 'referrer', 'broker'] as const;
export type NotificationAudience = (typeof NOTIFICATION_AUDIENCES)[number];

export const NOTIFICATION_CHANNELS = ['email', 'sms'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/** Who gets told when a card enters a stage. The mover confirms each one. */
export interface StageNotificationRule {
  id: string;
  column_id: string;
  audience: NotificationAudience;
  channel: NotificationChannel;
  subject: string | null;
  body: string;
  /** Whether the confirmation arrives pre-ticked. */
  default_enabled: boolean;
  sort_order: number;
}

/** A composed message. `suppressed` means stage comms are switched off — it was
 *  recorded but deliberately not sent; `skipped` means nobody chose to, or there
 *  was no address. */
export interface NotificationOutboxEntry {
  id: string;
  application_id: string;
  stage_transition_id: string | null;
  stage_title: string | null;
  audience: NotificationAudience;
  channel: NotificationChannel;
  recipient_name: string | null;
  recipient_address: string | null;
  subject: string | null;
  body: string | null;
  status: 'suppressed' | 'queued' | 'sent' | 'failed' | 'skipped';
  status_reason: string | null;
  created_at: string;
  sent_at: string | null;
}

/** One gate's answer, sent with the move that triggered it. */
export interface GateAnswer {
  gate_id: string;
  confirmed: boolean;
  value: string;
  items: string[];
}

export interface StageTransition {
  id: string;
  application_id: string;
  board_id: string | null;
  from_stage_title: string | null;
  to_stage_title: string | null;
  from_status: ApplicationStatus | null;
  to_status: ApplicationStatus | null;
  actor_id: string | null;
  actor_name: string | null;
  gate_responses: {
    gate_id: string;
    kind: StageGateKind;
    label: string;
    confirmed?: boolean;
    value?: string | null;
    items?: string[];
  }[];
  created_at: string;
}

export const SUPPLIER_TYPES = ['dealer', 'private', 'auction'] as const;
export type SupplierType = (typeof SUPPLIER_TYPES)[number];

export const SUPPLIER_LABEL: Record<SupplierType, string> = {
  dealer: 'Dealer',
  private: 'Private seller',
  auction: 'Auction house',
};

/** The deal's sale type: marked on the application (`source: 'application'`),
 *  else the latest tax invoice's supplier type (`'tax_invoice'`), else neither. */
export interface SaleTypeInfo {
  sale_type: SupplierType | null;
  source: 'application' | 'tax_invoice' | null;
}

export interface TaxInvoiceTotals {
  subtotal: number;
  gst: number;
  total: number;
  trade_in: number;
  /** Owing on the trade-in — added to the price. */
  payout: number;
  /** Owing on the asset being bought — already inside the price, so it is
   *  carved out of settlement rather than added to it. */
  asset_payout: number;
  deposit_paid: number;
  /** The GST-exclusive value of the goods — what a business buyer books. */
  ex_gst: number;
  /** Cash price, less the trade-in, plus the payout still owing on it, less
   *  the cash deposit — what the financier is asked to pay on settlement. */
  balance_due: number;
  /** The lender's word for `balance_due`. The deposit has already come off, so
   *  these are one number under two names — never subtract the deposit again. */
  amount_financed: number;
  /** A trade-in and a deposit that between them more than cover the price —
   *  an impossible deal rather than a refund owing. Blocks issuing. */
  payable_is_negative: boolean;
  /** Part payment 1: clears the finance owing on the asset being bought. */
  settlement_to_creditor: number;
  /** Part payment 2: what actually reaches the seller. */
  settlement_to_seller: number;
  settlement_total: number;
  /** False when the payout is quoted higher than the price the deal was
   *  written at, leaving nothing for the seller. Blocks issuing. */
  settlement_balances: boolean;
  /** Amount financed as a percentage of the cash price, or null with no price.
   *  Over 100% means negative equity or fees rolled into the loan. */
  lvr: number | null;
  /** What the LVR is measured against: the valuation's market value where one
   *  was recorded, else the cash price. */
  lvr_basis: 'valuation' | 'cash_price';
  /** Payout owing on the trade-in beyond what it is worth, carried into the
   *  new loan. Zero when the trade-in covers its own debt. */
  negative_equity: number;
  /** False when the supplier is not registered for GST — the document must not
   *  then call itself a tax invoice. */
  is_tax_invoice: boolean;
  /** True at $1,000 or more, where the buyer's identity or ABN is required. */
  buyer_identity_required: boolean;
}

/** Something worth a second look before the document goes out. Negative equity
 *  and a high LVR are deals the desk may still choose to write and never block
 *  issuing; the arithmetic failures also appear in `blockers`, which does. */
export interface TaxInvoiceAlert {
  code:
    | 'negative_equity'
    | 'lvr'
    | 'name_mismatch'
    | 'settlement_unbalanced'
    | 'payable_negative'
    | 'finance_variance'
    | 'price_above_valuation'
    | 'valuation_expired';
  message: string;
}

/** The facility on a tax invoice. The pricing editor's three, plus a novated
 *  lease, which is chosen on the invoice itself. Chattel names the client as
 *  Sold To; every other facility names the lender. */
export type InvoiceFacilityType = FacilityType | 'novated_lease';

/** The seller's ABN as ABN Lookup reported it, or that they have none. On a
 *  private sale only `active` + GST-registered earns a tax invoice. */
export type AbnStatus = 'active' | 'cancelled' | 'not_found' | 'none';

/** One document on the private-sale checklist. `required` follows the deal's
 *  own answers (under finance, PPSR charge, ALL PAP, valuation needed). */
export interface SellerDocument {
  key: string;
  label: string;
  required: boolean;
  received: boolean;
}

/** A party block exactly as the document prints it. */
export interface TaxInvoiceParty {
  name: string | null;
  address: string | null;
  abn: string | null;
  acn: string | null;
}

/** Whether every document behind the sale names the same seller. Null when
 *  fewer than two names are on file — one name agrees with itself. */
export interface TaxInvoiceNameMatch {
  checked: string[];
  missing: string[];
  mismatched: string[];
  matches: boolean;
}

export interface TaxInvoice {
  id: string;
  application_id: string;
  supplier_type: SupplierType;
  status: 'draft' | 'issued';
  invoice_number: string | null;
  invoice_date: string | null;
  /** Who at the dealership the request is addressed to. */
  attention: string | null;
  fax_number: string | null;
  /** Where the dealer emails their tax invoice back to. */
  reply_to_email: string | null;
  supplier_name: string | null;
  supplier_abn: string | null;
  supplier_acn: string | null;
  supplier_abn_status: AbnStatus | null;
  /** The entity ABN Lookup has the ABN registered to. */
  supplier_abn_name: string | null;
  /** Null when the status was recorded by hand rather than looked up. */
  supplier_abn_checked_at: string | null;
  supplier_address: string | null;
  supplier_email: string | null;
  supplier_phone: string | null;
  supplier_gst_registered: boolean;
  abn_withholding_declared: boolean;
  buyer_name: string | null;
  buyer_abn: string | null;
  buyer_acn: string | null;
  buyer_address: string | null;
  /** The Sold To company entity, when the business is the applicant — its
   *  address can be set from the invoice and is saved to the entity. */
  buyer_company_id: string | null;
  buyer_company_has_address: boolean;
  delivery_same_as_buyer: boolean;
  delivery_name: string | null;
  delivery_abn: string | null;
  delivery_acn: string | null;
  delivery_address: string | null;
  asset_description: string | null;
  asset_make: string | null;
  asset_model: string | null;
  asset_year: string | null;
  asset_vin: string | null;
  /** 'vin' (exactly 17 characters) or 'serial' for an asset without a VIN —
   *  then the serial / hull number and asset notes are required. */
  asset_identifier_type: 'vin' | 'serial';
  asset_serial_number: string | null;
  asset_identifier_notes: string | null;
  asset_registration: string | null;
  asset_odometer: number | null;
  asset_condition: string | null;
  asset_engine_number: string | null;
  asset_build_date: string | null;
  asset_compliance_date: string | null;
  asset_colour: string | null;
  asset_registration_expiry: string | null;
  /** The financier, carried over from the lender pricing the deal was approved on. */
  lender_id: string | null;
  lender_name: string | null;
  lender_address: string | null;
  facility_type: InvoiceFacilityType | null;
  /** True on a lease or hire purchase: the lender buys, the client takes delivery. */
  lender_owns_goods: boolean;
  sale_price: number | null;
  buyers_premium: number | null;
  other_charges: number | null;
  other_charges_label: string | null;
  deposit_paid: number | null;
  trade_in_value: number | null;
  /** Still owing on the asset being traded in — added to the price. */
  payout_amount: number | null;
  /** Still owing on the asset being bought — paid to the creditor out of the
   *  price, so the asset clears and the seller receives only the balance. */
  asset_payout_amount: number | null;
  payout_account_name: string | null;
  payout_bsb: string | null;
  payout_account_number: string | null;
  /** Part payment 1's payee — the seller's existing financier. */
  payout_creditor_name: string | null;
  payout_creditor_bsb: string | null;
  payout_creditor_account_number: string | null;
  /** The seller's name on their licence and on the registration. Not printed —
   *  held so the four-way name match can run before funds go out. */
  licence_name: string | null;
  /** Private sales only. Null until the broker answers Required / Not required. */
  identity_check_required: boolean | null;
  registration_name: string | null;
  /** The seller as named on the payout letter — who a financed car's invoice is issued by. */
  payout_letter_name: string | null;
  /** Private-sale yes/no prompts. Null = not answered yet, which blocks issuing. */
  valuation_needed: boolean | null;
  ppsr_charge: boolean | null;
  ppsr_all_pap: boolean | null;
  /** The seller paid their payout down to fit the funding; proof is then required. */
  payout_reduced: boolean;
  valuation_market_value: number | null;
  valuation_forced_sale_value: number | null;
  valuer_name: string | null;
  valuation_date: string | null;
  notes: string | null;
  created_by_id: string | null;
  created_by_name: string | null;
  issued_at: string | null;
  /** When the issued document was last emailed to the broker and admins. */
  emailed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  totals: TaxInvoiceTotals;
  /** Server-derived from the facility: who the goods are sold to and who takes
   *  delivery. The printed document renders these, never buyer_* directly. */
  sold_to: TaxInvoiceParty;
  deliver_to: TaxInvoiceParty;
  /** What the dealer still has to supply on their invoice. Dealer only. */
  dealer_to_supply: string[];
  /** Private sale only — the documents collected from the seller. */
  seller_checklist: SellerDocument[];
  /** Private sale only — the payout-letter name, else the registered owner. */
  expected_seller_name: string | null;
  /** What the document is called, e.g. "Private sale tax invoice". */
  document_title: string;
  /** What still has to be filled in before it can be issued. */
  missing: string[];
  /** Sums that contradict each other. Also blocks issuing, and unlike
   *  `missing` cannot be cleared by filling a field in. */
  blockers: string[];
  /** Warnings for the broker. Do not gate issuing on these. */
  alerts: TaxInvoiceAlert[];
  name_match: TaxInvoiceNameMatch | null;
}

export interface KanbanColumn {
  id: string;
  board_id: string;
  title: string;
  // The status this stage rolls up to. Several stages on a board may share one —
  // the status is what the client sees, the stage is how the desk works.
  mapped_status: ApplicationStatus | null;
  /** 'lead' stages hold leads (no status); dragging a lead out of one into an
   *  application stage converts it into an application and a contact. */
  card_kind: KanbanCardKind;
  position: number;
  color: string | null;
  // Set when the stage came from a board template (see BOARD_STAGE_TEMPLATES).
  stage_key: string | null;
  // Checklists a card must complete to enter this stage, in order.
  entry_checklists?: ChecklistPurpose[];
  team: string | null;
  /** Band over consecutive stages on the board, e.g. "Application Started". */
  phase: string | null;
  gates: StageGate[];
  notifications: StageNotificationRule[];
  /** Cards in the stage — applications, or leads on a lead stage. */
  application_count: number;
}

export type KanbanCardKind = 'application' | 'lead';

/** Where an application sits on one board (staff-only — clients see status). */
export interface ApplicationStagePosition {
  board_id: string;
  board_name: string;
  is_default: boolean;
  stage_id: string;
  stage_title: string;
  phase: string | null;
  team: string | null;
  /** When it entered the stage, if it was ever moved there. */
  entered_at: string | null;
}

export type LeadStatus = 'open' | 'converted' | 'lost';

/** A deal inquiry — on the board before there is an application. */
export interface Lead {
  id: string;
  first_name: string;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  company_name: string | null;
  company_abn: string | null;
  loan_category: LoanCategory;
  sub_type: string | null;
  amount: number | null;
  source: string | null;
  notes: string | null;
  status: LeadStatus;
  lost_reason: string | null;
  lost_at: string | null;
  assigned_broker_id: string | null;
  assigned_broker_name: string | null;
  created_by_id: string | null;
  created_by_name: string | null;
  converted_application_id: string | null;
  converted_at: string | null;
  contact_id: string | null;
  /** The existing client (contact) who referred this inquiry. */
  referred_by_contact_id: string | null;
  referred_by: ReferredBy | null;
  /** The referrer partner who sent this inquiry (staff-set). */
  referrer_id: string | null;
  referrer_name: string | null;
  created_at: string;
  updated_at: string;
  /** Board only: when the lead entered the stage it is shown in. */
  stage_entered_at: string | null;
}

export interface KanbanBoard {
  id: string;
  name: string;
  description: string | null;
  loan_category: 'asset_finance' | 'home_loan' | 'commercial' | null;
  is_default: boolean;
  // False on stage-template boards, where several stages share a status and a
  // move between adjacent ones can jump what VALID_TRANSITIONS allows.
  enforce_transitions: boolean;
  /** The category whose stages are on screen, or null for the status columns. */
  stage_category: LoanCategory | null;
  created_by_id: string;
  created_by_name: string | null;
  columns: KanbanColumn[];
  created_at: string;
  updated_at: string;
}

export const TASK_STATUSES = ['todo', 'in_progress', 'completed'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export interface ChecklistItem {
  id: string;
  task_id: string;
  title: string;
  is_completed: boolean;
  sort_order: number;
  // Set when this item mirrors an application's ApprovalCondition; toggling
  // either one is kept in sync server-side.
  approval_condition_id?: string | null;
  created_at: string;
}

export interface TaskAttachment {
  id: string;
  task_id: string;
  original_filename: string;
  uploaded_by_id: string | null;
  uploaded_by_name: string | null;
  uploaded_at: string;
}

export interface Task {
  id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  due_date: string | null;
  assigned_to_id: string | null;
  assigned_to_name: string | null;
  application_id: string | null;
  application_label: string | null;
  created_by_id: string;
  created_by_name: string | null;
  // Auto-generated when the linked application (re-)enters Approval status.
  is_approval_conditions_task?: boolean;
  checklist_items: ChecklistItem[];
  attachments: TaskAttachment[];
  checklist_progress: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskListItem {
  id: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  due_date: string | null;
  assigned_to_id: string | null;
  assigned_to_name: string | null;
  application_id: string | null;
  application_label: string | null;
  created_by_id: string;
  created_by_name: string | null;
  is_approval_conditions_task?: boolean;
  checklist_total: number;
  checklist_completed: number;
  created_at: string;
  updated_at: string;
}

export const QUOTE_SHEET_STATUSES = ['draft', 'sent'] as const;
export type QuoteSheetStatus = (typeof QUOTE_SHEET_STATUSES)[number];

export interface FigureRange { lo: number; hi: number }

/** The low and high of each figure that follows from the repayment. */
export interface QuoteRanges {
  monthly: FigureRange | null;
  weekly: FigureRange | null;
  total_interest: FigureRange | null;
  /** Percent, like the stored client_interest_rate. */
  rate: FigureRange | null;
}

export interface QuoteOption {
  id: string;
  quote_sheet_id: string;
  /** Which of the sheet's lenders this quotes, by position (lib/quoteLenders.ts). */
  lender_index: number;
  sort_order: number;
  is_recommended: boolean;
  lender_name: string;
  lender_product: string | null;
  purchase_price: number | null;
  deposit: number | null;
  loan_amount: number | null;
  loan_term_months: number | null;
  balloon_residual: number | null;
  interest_rate: number | null;
  comparison_rate: number | null;
  client_interest_rate: number | null;
  establishment_fee: number | null;
  monthly_account_fee: number | null;
  application_fee: number | null;
  brokerage: number | null;
  repayment_monthly: number | null;
  repayment_fortnightly: number | null;
  repayment_weekly: number | null;
  total_repayments: number | null;
  total_interest: number | null;
  total_fees: number | null;
  features: string | null;
  notes: string | null;
  created_at: string;
  /** Sent to a client in place of the exact figures when the quote shows a range. */
  ranges?: QuoteRanges;
}

export const FACILITY_TYPES = ['chattel', 'hp', 'lease'] as const;
export type FacilityType = (typeof FACILITY_TYPES)[number];

export const PAYMENT_TYPES = ['advance', 'arrears'] as const;
export type PaymentType = (typeof PAYMENT_TYPES)[number];

export interface QuoteInputParameters {
  facility_type: FacilityType;         // Chattel Mortgage / Hire Purchase / Lease
  payment_type: PaymentType;           // Advance (beginning) / Arrears (end of period)
  asset_price: number;
  asset_description: string;           // e.g. "Motor Vehicle", "Industrial Equipment", "Land"
  deposit_percent: number;
  deposit_amount: number | null;       // Dollar override — if set, takes priority over %
  establishment_fee: number;
  ppsr_fee: number;
  origination_fee: number;
  vir_fee: number;                     // VIR — a fee like establishment: in total fees, financed with them
  brokerage_percent: number;
  brokerage_amount: number | null;     // Dollar override — if set, takes priority over %
  gst_on_brokerage: boolean;
  balloon_on_total_price: boolean;
  interest_rate: number;
  gst_percent: number;
  // Terms are keyed/stored in MONTHS (see lib/quoteTerms.ts). Sheets saved
  // before custom terms used years and are migrated on read.
  balloon_percentages: Record<string, number>; // e.g. { "24": 62, "36": 55, "60": 35 }
  balloon_amounts: Record<string, number | null>; // Dollar overrides per term
  // Further balloons quoted for the same term (5yr at 30% AND 5yr at 15%), in
  // the order entered. The first balloon of a term stays in the two maps above.
  extra_balloons?: Record<string, { percent: number; amount: number | null }[]>;
  monthly_account_fee: number;         // Ongoing monthly fee added to repayment
  non_taxable_charges: number;         // Lease only — non-taxable on-road charges
  luxury_car_tax: number;              // Lease only — luxury car tax
  fees_financed: boolean;              // true = fees added to loan amount, false = charged separately
  // Per-fee choices (lib/feeOptions.ts): financed in or paid up front, and
  // whether the figure was typed inc GST. Absent on older sheets.
  fee_financed?: Partial<Record<'establishment_fee' | 'ppsr_fee' | 'origination_fee' | 'vir_fee', boolean>>;
  fee_gst_inclusive?: Partial<Record<'establishment_fee' | 'ppsr_fee' | 'origination_fee' | 'vir_fee' | 'brokerage', boolean>>;
  brokerage_financed?: boolean;
  custom_term_months?: number[];       // extra non-standard terms, e.g. [18, 19]
  terms_in_months?: true;              // migration marker — terms below are months, not years
  selected_terms?: number[];           // e.g. [60, 48, 36] — which terms (months) to show client
  show_interest_rate?: boolean;        // show interest rate to client (default: hidden)
  show_total_interest?: boolean;       // show total interest to client (default: visible)
  show_weekly?: boolean;               // show weekly repayment on quote sheet (default: visible)
  lender_correction?: number;          // ±$ a month added to every repayment so it matches the lender's own figure
  repayment_range?: number;            // show client a ±$ range instead of exact repayment
  show_preferred_option?: boolean;     // show a highlighted "recommended for you" callout
  preferred_term?: number;             // term (months) of the preferred option, e.g. 60
  preferred_balloon?: boolean;         // false = No Balloon column, true = With Balloon
  preferred_balloon_index?: number;    // which of the term's balloons, when it quotes several (0 = first)
  show_lender?: boolean;               // name the lender on the client quote (default: hidden)
  quote_lender_id?: string | null;     // lender book entry, when chosen from it
  quote_lender_name?: string | null;   // the name as printed — kept so clients never need the lender book
  // Further lenders compared on the same quote. The first lender's figures are
  // the ones above (lib/quoteLenders.ts).
  extra_lenders?: QuoteLenderInputs[];
  preferred_lender?: number;           // whose quote the preferred option is (0 = the first lender)
}

/** The part of a quote's inputs that belongs to one lender. */
export type QuoteLenderInputs = Pick<QuoteInputParameters,
  | 'quote_lender_id' | 'quote_lender_name'
  | 'interest_rate' | 'brokerage_percent' | 'brokerage_amount' | 'gst_on_brokerage' | 'brokerage_financed' | 'lender_correction'
  | 'establishment_fee' | 'ppsr_fee' | 'origination_fee' | 'vir_fee' | 'monthly_account_fee'
  | 'fees_financed' | 'fee_financed' | 'fee_gst_inclusive'
  | 'balloon_on_total_price' | 'balloon_percentages' | 'balloon_amounts' | 'extra_balloons'
>;

export const QUOTE_SHEET_TYPES = ['client_quote', 'lender_pricing'] as const;
export type QuoteSheetType = (typeof QUOTE_SHEET_TYPES)[number];

export interface QuoteSheet {
  id: string;
  application_id: string | null;
  version: number;
  title: string | null;
  status: QuoteSheetStatus;
  /** client_quote — the comparison the client sees. lender_pricing — the same
   *  structure priced from the lender's side, locked in once the invoice lands. */
  sheet_type: QuoteSheetType;
  created_by_id: string;
  created_by_name: string | null;
  broker_notes: string | null;
  input_parameters: string | null;
  recipient_name: string | null;
  recipient_email: string | null;
  /** Lender pricing only — mirrored from input_parameters server side so the
   *  tax invoice and reporting can read them without parsing the blob. */
  lender_id: string | null;
  lender_name: string | null;
  asset_price: number | null;
  deposit_amount: number | null;
  trade_in_amount: number | null;
  payout_amount: number | null;
  amount_borrowed: number | null;
  shortfall_accepted: 'yes' | 'no' | null;
  shortfall_bypassed: boolean;
  shortfall_notes: string | null;
  sent_at: string | null;
  options: QuoteOption[];
  created_at: string;
  updated_at: string;
}

// Lender Pricing — the deal as the lender approved it. Stored as a QuoteSheet
// with sheet_type 'lender_pricing'; these inputs live in its input_parameters
// JSON. Staff-only: clients never receive lender pricing.
export const DIRECT_DEBIT_CYCLES = ['monthly', 'fortnightly', 'weekly'] as const;
export type DirectDebitCycle = (typeof DIRECT_DEBIT_CYCLES)[number];

export interface LenderPricingInputs {
  lender_id: string | null;            // picked from the lender book (/lenders)
  lender_name: string;                 // denormalised name, so old sheets still read if the lender is renamed or retired
  facility_type: FacilityType;
  payment_type: PaymentType;
  asset_description: string;
  asset_price: number;
  deposit_percent: number;
  deposit_amount: number | null;       // Dollar override — if set, takes priority over %
  trade_in_amount: number;             // comes off the amount borrowed
  payout_amount: number;               // payout owing on the trade-in — added to the amount borrowed
  establishment_fee: number;
  ppsr_fee: number;
  origination_fee: number;
  vir_fee: number;                     // VIR — a fee like establishment: in total fees, financed with them
  monthly_account_fee: number;
  fees_financed: boolean;
  fee_financed?: Partial<Record<'establishment_fee' | 'ppsr_fee' | 'origination_fee' | 'vir_fee', boolean>>;
  fee_gst_inclusive?: Partial<Record<'establishment_fee' | 'ppsr_fee' | 'origination_fee' | 'vir_fee' | 'brokerage', boolean>>;
  brokerage_financed?: boolean;
  non_taxable_charges: number;         // Lease only
  luxury_car_tax: number;              // Lease only
  interest_rate: number;
  brokerage_amount: number;            // entered in dollars only (no %)
  gst_on_brokerage: boolean;
  gst_percent: number;
  term_months: number | null;          // the one term the lender approved, typed in months
  balloon_on_total_price: boolean;
  balloon_percent: number;
  balloon_amount: number | null;       // Dollar override — if set, takes priority over %
  direct_debit_cycle: DirectDebitCycle; // repayment cycle as approved by the lender
  // The monthly repayment exactly as the lender's approval states it, typed over
  // the calculated one (rounding, lender-specific fees). One per structure; null
  // = use the calculation. Fortnightly/weekly and the totals follow from it.
  monthly_repayment_override: number | null;
  monthly_repayment_override_balloon: number | null;
  // Asked when a negative-equity / over-110% alert fires
  lender_accepts_shortfall: 'yes' | 'no' | null;
  lender_acceptance_notes: string;
  // The lender said no, but a broker/admin chose to carry on anyway. Notes are
  // mandatory whenever this is set.
  shortfall_bypassed: boolean;
  shortfall_bypass_notes: string;
}

// Contacts & Organizations
export interface ContactOrganization {
  id: string;
  name: string;
  entity_type: EntityType | null;
  abn: string | null;
  industry: string | null;
  address: string | null;
  notes: string | null;
  role: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContactApplication {
  roles: string[];
  source: "application" | "settlement";
  lender_name: string | null;
  settled_at: string | null;
  can_open: boolean;
  id: string;
  loan_type: LoanType;
  amount: number;
  status: ApplicationStatus;
  business_name: string | null;
  business_abn: string | null;
  /** The referrer credited with this application. */
  referrer?: ReferrerRef | null;
  created_at: string;
  updated_at: string;
}

/** A company a contact is linked to, as returned inline on contact lists
 *  asked for with `?include_organizations=1`. The full company shape is
 *  `ContactOrganization`, returned on the contact detail view. */
export interface ContactOrganizationLite {
  id: string;
  name: string;
  abn: string | null;
  role: string | null;
}

export interface Contact {
  needs_identity_review: boolean;
  id: string;
  first_name: string;
  last_name: string;
  middle_name: string | null;
  email: string | null;
  phone: string | null;
  date_of_birth: string | null;
  drivers_license_number: string | null;
  address: string | null;
  suburb: string | null;
  state: string | null;
  postcode: string | null;
  notes: string | null;
  application_count: number;
  /** Applications this person was party to that settled (incl. purged-app snapshots). */
  settled_count: number;
  /** Only present when the list was fetched with `include_organizations`. */
  organizations?: ContactOrganizationLite[];
  /**
   * The portal account already registered to this contact's email, present only
   * when the list was fetched with `include_client_account`. Null means choosing
   * this person as the client would create a new account for them.
   */
  client_account?: ContactClientAccount | null;
  created_at: string;
  updated_at: string;
}

export interface ContactClientAccount {
  email: string;
  is_active: boolean;
  setup_pending: boolean;
  created_at: string;
  id: string;
  full_name: string | null;
  role: string;
}

export type RepaymentFrequency = 'weekly' | 'fortnightly' | 'monthly';

export interface LendingHistoryEntry {
  id: string;
  contact_id: string;
  lender_name: string;
  amount: number;
  balloon: number | null;
  other_broker_name: string | null;
  repayment_amount: number | null;
  repayment_frequency: RepaymentFrequency | null;
  start_date: string | null;
  identifier: string | null;
  /** The people guaranteeing it (several allowed). */
  guarantors: GuarantorRef[];
  notes: string | null;
  /** We arranged it, before the portal (no application behind it). */
  arranged_by_us?: boolean;
  /** Paid off / sold / refinanced — set from either this table or the
   *  commitment schedule. null = still running. */
  closure_status: ContractClosureStatus | null;
  closed_at: string | null;
  closure_notes: string | null;
  created_at: string;
  updated_at: string;
}

/** Ageing bands, plus the manual `delinquent` flag which overrides whichever
 *  band a contract's day count falls in. Mirrors ARREARS_BUCKETS in
 *  backend/app/services/arrears.py — keep both in sync. */
export type ArrearsBucket =
  | '0_29' | '30_59' | '60_89' | '90_119' | '120_180' | 'over_180' | 'delinquent';

export type ArrearsFileType = LoanCategory | 'other';

export type ArrearsRepaymentFrequency = RepaymentFrequency | 'quarterly';

export type ArrearsAttachmentKind = 'file' | 'screenshot' | 'email';

export interface ArrearsAttachment {
  id: string;
  kind: ArrearsAttachmentKind;
  original_filename: string;
  email_from: string | null;
  email_to: string | null;
  email_subject: string | null;
  email_body: string | null;
  email_sent_at: string | null;
  uploaded_by_name: string | null;
  uploaded_at: string;
}

export interface ArrearsEvent {
  id: string;
  event_type: string;
  detail: string | null;
  created_by_name: string | null;
  created_at: string;
}

/** One lender on an arrears contract — `lender_id` is null for lenders typed
 *  by hand that aren't in the lender book. */
export interface ArrearsLender {
  lender_id: string | null;
  lender_name: string;
}

export interface ArrearsRecord {
  id: string;
  contact_id: string | null;
  contact_name: string | null;
  organization_id: string | null;
  organization_name: string | null;
  application_id: string | null;
  /** Primary lender (first of the list) — kept for table/filters/PDF. */
  lender_id: string | null;
  lender_name: string;
  /** Full co-financed set; legacy single-lender rows read back as one entry. */
  lenders: ArrearsLender[];
  contract_number: string | null;
  /** 'vin' (17-character VIN required) or 'serial' (serial / hull no. +
   *  asset notes required) — one or the other on new records. */
  identifier_type: 'vin' | 'serial';
  /** VIN/chassis number of the secured asset. */
  vin: string | null;
  serial_number: string | null;
  identifier_notes: string | null;
  asset_details: string | null;
  file_type: ArrearsFileType;
  repayment_amount: number | null;
  repayment_frequency: ArrearsRepaymentFrequency | null;
  arrears_amount: number | null;
  /** Typed from the lender's report; the estimate stands in when null. */
  payments_missed: number | null;
  payments_missed_estimate: number | null;
  /** The loan on the commitment schedule, when chosen by hand rather than matched. */
  schedule_line_id: string | null;
  in_arrears_since: string;
  /** Derived server-side from in_arrears_since — never stored, never stale. */
  days_in_arrears: number;
  bucket: ArrearsBucket;
  resolved: boolean;
  resolved_at: string | null;
  /** The day the client caught up, as the desk chose it; the day count stops there. */
  rectified_on: string | null;
  proof_of_payment_received: boolean;
  proof_received_at: string | null;
  delinquent: boolean;
  delinquent_at: string | null;
  delinquent_reason: string | null;
  notes: string | null;
  attachment_count: number;
  email_count: number;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
}

export type ArrearsAttemptMethod = 'phone' | 'email' | 'text';

/** Evidence on one contact attempt: a screenshot of the call log, a photo, or
 *  the chase email itself. Email rows carry parsed headers (and body, so the
 *  message can be read in place) rather than a bare .eml filename. */
export interface ArrearsAttemptAttachment {
  id: string;
  original_filename: string;
  kind: ArrearsAttachmentKind;
  email_subject: string | null;
  email_from: string | null;
  email_to: string | null;
  email_body: string | null;
  email_sent_at: string | null;
}

/** One collections touch — phone/email/text. `attempted_at` is the
 *  user-editable "when it happened"; created/updated are the audit stamps. */
export interface ArrearsAttempt {
  id: string;
  method: ArrearsAttemptMethod;
  attempted_at: string;
  note: string | null;
  attachments: ArrearsAttemptAttachment[];
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
}

export interface ArrearsRecordDetail extends ArrearsRecord {
  attachments: ArrearsAttachment[];
  attempts: ArrearsAttempt[];
  events: ArrearsEvent[];
}

export interface ArrearsBucketCount {
  bucket: ArrearsBucket;
  count: number;
  total_arrears: number;
  total_repayment: number;
}

export interface ArrearsMonthSummary {
  month: string;
  count: number;
  total_arrears: number;
  buckets: ArrearsBucketCount[];
}

export interface ArrearsSummary {
  as_of: string;
  total_count: number;
  total_arrears: number;
  resolved_count: number;
  unresolved_count: number;
  buckets: ArrearsBucketCount[];
  months: ArrearsMonthSummary[];
}

export interface AbrRecord {
  abn: string;
  acn: string | null;
  name: string;
  trading_names: string[];
  status: string | null;
  /** ISO date the ABN became active. Null unless the ABN is currently active. */
  status_from: string | null;
  entity_type: string | null;
  gst_registered: boolean | null;
  /** ISO date GST registration started, when registered. */
  gst_from: string | null;
  state: string | null;
  postcode: string | null;
}

export interface AbrNameMatch {
  abn: string;
  name: string;
  name_type: string | null;
  status: string | null;
  state: string | null;
  postcode: string | null;
  score: number | null;
}

export type EntityType = 'trust' | 'trustee' | 'company' | 'partnership' | 'sole_trader';

export interface Organization {
  id: string;
  name: string;
  entity_type: EntityType | null;
  abn: string | null;
  /** Companies only — blank for trusts, partnerships and sole traders. */
  acn: string | null;
  industry: string | null;
  address: string | null;
  notes: string | null;
  // Trust-only (entity_type === 'trust')
  trust_type: TrustType | null;
  no_abn_confirmed: boolean;
  no_abn_confirmed_at: string | null;
  /** The entity's accountant — the firm and the person there. */
  accountant_firm?: string | null;
  accountant_name?: string | null;
  accountant_phone?: string | null;
  accountant_email?: string | null;
  accountant_address?: string | null;
  /** Why the business address history stops short of three years. */
  address_history_note?: string | null;
  // Australian Business Register snapshot — read-only, refreshed from the ABN.
  /** The register's own label, e.g. "Australian Private Company". */
  abr_entity_type_name: string | null;
  abn_status: string | null;
  /** ISO date the ABN became active — the register's stand-in for time trading. */
  abn_active_from: string | null;
  gst_registered: boolean | null;
  gst_from: string | null;
  trading_names: string[];
  abr_state: string | null;
  abr_postcode: string | null;
  /** Null until the ABN has been looked up. */
  abr_checked_at: string | null;
  contact_count: number;
  application_count: number;
  created_at: string;
  updated_at: string;
}

export type TrustType = 'discretionary' | 'unit' | 'hybrid' | 'smsf' | 'testamentary' | 'fixed' | 'other';

export type TrustPartyRole = 'settlor' | 'appointor' | 'trustee' | 'beneficiary' | 'beneficial_owner';

/** What a trust party is. Company/partnership parties carry an ABN; 'other'
 *  covers a beneficiary class ("the children of X"). */
export type TrustPartyKind = 'individual' | 'company' | 'partnership' | 'trust' | 'other';

export interface TrustParty {
  id: string;
  organization_id: string;
  role: TrustPartyRole;
  party_kind: TrustPartyKind;
  contact_id: string | null;
  linked_organization_id: string | null;
  /** Linked Contact/Organization name, falling back to the free-text `name`. */
  display_name: string;
  name: string | null;
  abn: string | null;
  /** Derived, never stored: a corporate trustee's ACN, off its linked entity or
   *  read from its ABN. Null for individual, partnership and class parties. */
  acn: string | null;
  ownership_percentage: number | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrganizationContactLite {
  id: string;
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string | null;
  role: string | null;
}

export interface OrganizationApplicationLite {
  id: string;
  loan_type: LoanType;
  amount: number;
  status: ApplicationStatus;
  created_at: string;
  applicant_first_name: string | null;
  applicant_last_name: string | null;
  /** The application's owner — the creating broker on staff-created rows. */
  user_name: string | null;
  user_role: string | null;
  /** The referrer credited with this application. */
  referrer?: ReferrerRef | null;
}

/** Business facts as stated on the entity's newest application. */
export interface OrganizationBusinessDetails {
  application_id: string;
  time_trading: string | null;
  business_registration_date: string | null;
  business_structure: string | null;
  trading_name: string | null;
  gst_registered: boolean | null;
}

/** One period at one address in a history ("YYYY-MM" months). No `to_month`
 *  = the current address; no `from_month` = start not known yet. */
export interface AddressPeriod {
  id?: string;
  address: string;
  suburb: string | null;
  state: string | null;
  postcode: string | null;
  from_month: string | null;
  to_month: string | null;
}

/* ── A person's lender profile (contacts/{id}/profile) ─────────────────── */

export type ResidentialStatus = 'own_outright' | 'mortgage' | 'renting' | 'boarding' | 'with_parents' | 'other';
export type EmploymentType = 'full_time' | 'part_time' | 'casual' | 'contract' | 'self_employed' | 'unemployed' | 'retired' | 'other';
export type PayFrequency = 'weekly' | 'fortnightly' | 'monthly';

export interface EmploymentPeriod {
  id?: string;
  employer: string;
  occupation: string | null;
  employment_type: EmploymentType | null;
  employer_contact?: string | null;
  employer_phone?: string | null;
  employer_address?: string | null;
  from_month: string | null;
  to_month: string | null;
}

export type Gender = 'male' | 'female' | 'other' | 'not_stated';
export type MaritalStatus = 'single' | 'married' | 'de_facto' | 'separated' | 'divorced' | 'widowed';

export interface PersonPersonal {
  gender: Gender | null;
  marital_status: MaritalStatus | null;
  dependants: { date_of_birth: string | null }[];
  licence_expiry: string | null;
  licence_state: string | null;
}

/** Monthly living expenses by HEM category (lib/expenses.ts). */
export interface PersonExpenses {
  amounts: Record<string, number>;
  notes: string | null;
}

export interface PersonalReference {
  name: string;
  address: string | null;
  phone: string | null;
  relationship: string | null;
}

export interface LandlordDetails {
  agency_or_owner: string | null;
  contact_name: string | null;
  phone: string | null;
  address: string | null;
  rent_amount: number | null;
  rent_frequency: PayFrequency | null;
}

export interface PersonAccountant {
  name: string | null;
  firm: string | null;
  phone: string | null;
  email: string | null;
}

/** Net monthly income. */
export interface PersonIncome {
  payg_net: number | null;
  business_net: number | null;
  business_details: string | null;
  spouse_net: number | null;
  spouse_job: string | null;
  other_net: number | null;
  other_details: string | null;
}

export type FinancialItemKind =
  | 'cash' | 'property' | 'credit_card' | 'home_contents' | 'vehicle' | 'super' | 'shares' | 'other_asset'
  | 'personal_loan' | 'asset_loan' | 'business_loan';
export type Ownership = 'sole' | 'joint_partner' | 'joint_other' | 'company' | 'trust' | 'other';

export interface FinancialItem {
  id: string;
  kind: FinancialItemKind;
  usage?: 'owner_occupied' | 'investment' | null;
  details?: string | null;
  ownership?: Ownership | null;
  owners?: string | null;
  value?: number | null;
  has_loan?: boolean | null;
  debt?: number | null;
  limit?: number | null;
  lender?: string | null;
  /** Per month. */
  repayment?: number | null;
  interest_rate?: number | null;
  start_month?: string | null;
  term_years?: number | null;
  balloon?: number | null;
  rental_income?: number | null;
  rental_frequency?: PayFrequency | null;
  notes?: string | null;
}

export interface FinancialPosition {
  items: FinancialItem[];
  /** "Notes for the application". */
  notes: string | null;
}

export interface ContactBasics {
  first_name: string;
  middle_name: string | null;
  last_name: string;
  email: string | null;
  phone: string | null;
  date_of_birth: string | null;
  drivers_license_number: string | null;
}

export interface ContactProfile {
  basics: ContactBasics;
  residential_status: ResidentialStatus | null;
  addresses: AddressPeriod[];
  address_history_note: string | null;
  employments: EmploymentPeriod[];
  employment_history_note: string | null;
  personal: PersonPersonal;
  references: { items: PersonalReference[] };
  landlord: LandlordDetails;
  accountant: PersonAccountant;
  income: PersonIncome;
  financial_position: FinancialPosition;
  expenses: PersonExpenses;
}

/** What the application PDF prints about its people and entity
 *  (GET /applications/{id}/print-profiles). */
export interface PrintProfiles {
  people: {
    contact_id: string;
    role: string;
    signed_at: string | null;
    /** 'signed' = the copy frozen when they signed; 'current' = not signed yet. */
    source: 'signed' | 'current';
    profile: ContactProfile;
  }[];
  entity: {
    name: string;
    entity_type: string | null;
    trust_type: string | null;
    abr_entity_type_name: string | null;
    abn: string | null;
    acn: string | null;
    abn_status: string | null;
    abn_active_from: string | null;
    gst_registered: boolean | null;
    gst_from: string | null;
    trading_names: string[];
    industry: string | null;
    addresses: { address: string; from_month: string | null; to_month: string | null }[];
    current_address: string | null;
    address_history_note: string | null;
    accountant: { firm: string | null; name: string | null; phone: string | null; email: string | null; address: string | null };
    people: { name: string; role: string | null }[];
  } | null;
}

export interface HistorySuggestions {
  addresses: (Omit<AddressPeriod, 'id' | 'from_month' | 'to_month'> & { seen_month: string; time_at_address: string | null })[];
  employments: { employer: string; occupation: string | null; employment_type: EmploymentType | null; seen_month: string }[];
  residential_status: ResidentialStatus | null;
}

export interface OrganizationDetail extends Organization {
  business_details: OrganizationBusinessDetails | null;
  /** Business address history — the current address first. */
  addresses?: AddressPeriod[];
  contacts: OrganizationContactLite[];
  applications: OrganizationApplicationLite[];
  trust_parties: TrustParty[];
  /** Every referrer credit across the entity's applications, newest first. */
  referrer_history?: ReferrerChange[];
}

export interface ContactDetail extends Contact {
  organizations: ContactOrganization[];
  applications: ContactApplication[];
  lending_history: LendingHistoryEntry[];
  /** The lead inquiries this contact was converted from. */
  leads: Lead[];
  /** The partner who introduced this client — the default for new applications. */
  introduced_by?: ReferrerRef | null;
  /** Every referrer credit across this client's applications, newest first. */
  referrer_history?: ReferrerChange[];
}

export type DuplicateConfidence = 'high' | 'review';

export interface ContactDuplicateGroup {
  confidence: DuplicateConfidence;
  matched_on: string[];
  contacts: Contact[];
}

export interface ContactDuplicatesResponse {
  groups: ContactDuplicateGroup[];
  total_duplicates: number;
  auto_merge_groups: number;
}

export interface OrganizationDuplicateGroup {
  confidence: DuplicateConfidence;
  matched_on: string[];
  organizations: Organization[];
}

export interface OrganizationDuplicatesResponse {
  groups: OrganizationDuplicateGroup[];
  total_duplicates: number;
  auto_merge_groups: number;
}

export interface KanbanBoardListItem {
  id: string;
  name: string;
  description: string | null;
  loan_category: 'asset_finance' | 'home_loan' | 'commercial' | null;
  is_default: boolean;
  enforce_transitions: boolean;
  column_count: number;
  created_at: string;
  updated_at: string;
}

export interface ServiceRequestNote {
  id: string;
  author_id: string | null;
  author_name: string | null;
  content: string;
  created_at: string;
}

export interface ServiceRequestChecklistItem {
  id: string;
  service_request_id: string;
  title: string;
  is_completed: boolean;
  sort_order: number;
  created_at: string;
}

export interface ServiceRequestAttachment {
  id: string;
  service_request_id: string;
  original_filename: string;
  uploaded_by_id: string | null;
  uploaded_by_name: string | null;
  uploaded_at: string;
}

export interface ServiceRequest {
  id: string;
  request_type: string;
  custom_request: string | null;
  description: string | null;
  status: ServiceRequestStatus;
  is_urgent: boolean;
  due_at: string | null;
  client_id: string;
  client_name: string | null;
  client_email: string | null;
  assigned_broker_id: string | null;
  assigned_broker_name: string | null;
  assigned_brokers: AssignedBroker[];
  broker_notes: string | null;
  notes: ServiceRequestNote[];
  checklist_items: ServiceRequestChecklistItem[];
  attachments: ServiceRequestAttachment[];
  sort_position: number | null;
  created_at: string;
  updated_at: string;
}

// ── Progress (tracking) links ──
// A no-login, read-only progress page: one standing link per referrer, one per
// deal for its borrower. See backend services/tracking_links.py.

export type TrackingAudience = 'referrer' | 'client';

/** A link as staff see it — for copying, emailing and regenerating. */
export interface TrackingLinkInfo {
  audience: TrackingAudience;
  url: string;
  created_at: string;
  last_opened_at: string | null;
  open_count: number;
  recipient_name: string | null;
  recipient_email: string | null;
  /** Referrer links only — decides what the access email's login half says. */
  login_state?: 'setup_pending' | 'active' | 'inactive';
}

/** One deal on a progress page. */
export interface TrackedDeal {
  type: 'application' | 'lead';
  reference: string;
  client_name: string | null;
  business_name: string | null;
  category: string | null;
  loan_type: string | null;
  amount: number | null;
  term_months: number | null;
  asset: string | null;
  created_at: string;
  settled: boolean;
  journey: Journey;
  outstanding_documents: string[];
}

export type TrackingPage =
  | {
      kind: 'referrer';
      /** has_login: whether to offer "log in" or "set up your login". */
      referrer: { name: string; organization_name: string | null; has_login: boolean };
      deals: TrackedDeal[];
    }
  | {
      kind: 'deal';
      first_name: string | null;
      deal: TrackedDeal;
      broker: { name: string; email: string | null; phone: string | null } | null;
      /** The borrower's portal account, if any: has_login picks "log in" vs "sign up". */
      client_login: { has_login: boolean } | null;
    };

// Business commitment schedule — every loan a person or entity holds, ours
// first, then those held elsewhere (see backend services/commitment_schedule.py).
export type CommitmentHolderType = 'contact' | 'organization';
export type CommitmentColumnKind = 'int' | 'date' | 'text' | 'money' | 'term' | 'percent' | 'multiline';

export interface CommitmentColumn {
  key: string;
  label: string;
  kind: CommitmentColumnKind;
  group: 'loan' | 'ppsr' | 'arrears' | 'referrer';
  default: boolean;
  /** 'arrears' = in a download only when arrears are asked for; 'never' = on screen only. */
  download?: 'arrears' | 'never';
}

/** An arrears record as the commitment schedule shows it, tied to its loan. */
export interface ScheduleArrears {
  id: string;
  resolved: boolean;
  /** The day the client caught up; null on a resolved record = not set. */
  rectified_on: string | null;
  lender_name: string;
  contract_number: string | null;
  vin: string | null;
  in_arrears_since: string;
  days_in_arrears: number;
  bucket: ArrearsBucket;
  arrears_amount: number | null;
  payments_missed: number | null;
  /** Typed on the record, or what the estimate was worked out from. */
  missed_basis: 'entered' | 'amount' | 'dates' | null;
  matched_by: string | null;
}

/** Referrer commission beside a schedule — GET /ledger/commitment-schedule/….
 *  Payment fields on a share are present for the ledger's owner only. */
export interface ScheduleCommissions {
  access: boolean;
  is_owner: boolean;
  lines: Record<string, { shares: LedgerShare[]; ledger_only: boolean }>;
}

export type ContractClosureStatus = 'paid_off' | 'sold' | 'refinanced';

/** Another contract, as the duplicate VIN/PPSR warning and the closed list name it. */
export interface CommitmentContractRef {
  id: string;
  holder_type: CommitmentHolderType;
  holder_id: string | null;
  holder_name: string;
  lender_name: string;
  contract_number: string | null;
  settled_date: string | null;
  amount: number;
  ours: boolean;
  /** What it shares with this contract, e.g. "VIN …", "PPSR charge …". */
  matched: string[];
}

export interface CommitmentClosure {
  status: ContractClosureStatus;
  label: string;
  closed_at: string | null;
  notes: string | null;
  superseded_by: CommitmentContractRef | null;
}

export type AssetReleaseOutcome = 'sold' | 'liquidated';

/** An asset struck off a loan that carries on, and the payment received for it. */
export interface AssetRelease {
  id: string;
  kind: 'vin' | 'serial';
  identifier: string;
  asset_description: string | null;
  outcome: AssetReleaseOutcome;
  label: string;
  released_on: string;
  amount_received: number;
  notes: string | null;
}

export interface CommitmentRow {
  id: string;
  /** Who guarantees the loan — on screen only, never printed. */
  guarantors: GuarantorRef[];
  application_id: string | null;
  /** We arranged it: from a settled application, or marked so by the desk. */
  ours: boolean;
  sr: number;
  settled_date: string | null;
  lender_name: string;
  contract_number: string | null;
  amount: number;
  monthly_repayment: number | null;
  term_months: number | null;
  balloon: number | null;
  interest_rate: number | null;
  brokerage_amount: number | null;
  asset_description: string | null;
  /** Display: VINs then serial / hull numbers, one per line (raw under `edit`). */
  vin: string | null;
  identifier_notes: string | null;
  /** The struck-off assets as a download prints them; `releases` has the detail. */
  released_assets: string | null;
  releases: AssetRelease[];
  end_date: string | null;
  ppsr_charge_number: string | null;
  ppsr_change_number: string | null;
  ppsr_organisation_identifier: string | null;
  asset_price_ex_gst: number | null;
  gst_claimed: number | null;
  tax_invoice_date: string | null;
  /** From the arrears book; null when nothing is recorded there. "3 (est.)" when worked out. */
  payments_missed: string | null;
  arrears_amount: number | null;
  days_in_arrears: number | null;
  in_arrears_since: string | null;
  rectified_on: string | null;
  arrears_status: string | null;
  /** Every arrears record on this loan: open ones first, longest-running leading. */
  arrears: ScheduleArrears[];
  /** The partner credited with the deal — on screen only. */
  referrer_name: string | null;
  // Editing only — never on an export.
  edit: {
    repayment_amount: number | null;
    repayment_frequency: RepaymentFrequency | null;
    notes: string | null;
    other_broker_name: string | null;
    vin: string | null;
    serial_numbers: string | null;
    identifier_notes: string | null;
  };
  missing: string[];
  /** Other active contracts sharing this one's VIN, serial or PPSR charge. */
  duplicates: CommitmentContractRef[];
  /** Set on a paid off / sold / refinanced contract (the `closed` list). */
  closure: CommitmentClosure | null;
}

export interface CommitmentTotals {
  amount: number;
  monthly_repayment: number;
  balloon: number;
  arrears_amount: number;
  annual_repayment: number;
}

/** One registration read off a PPSR certificate (services/ppsr_certificate.py). */
export interface PpsrRegistration {
  key: string;
  row: number;
  include: boolean;
  ppsr_charge_number: string | null;
  ppsr_change_number: string | null;
  /** The lender's ACN. */
  ppsr_organisation_identifier: string | null;
  lender_name: string;
  start_date: string | null;
  registration_end: string | null;
  vin: string | null;
  serial_numbers: string | null;
  asset_description: string | null;
  /** The register's own class of property, e.g. "Commercial · Motor Vehicle". */
  collateral: string | null;
  notes: string;
  /** The loan it looks to belong to, and what gave it away. */
  line_id: string | null;
  match: string | null;
  issues: { text: string; field: string | null; value: string | null }[];
}

export interface PpsrPreview {
  file_name: string;
  /** Read by OCR rather than from the PDF's own text. */
  scanned: boolean;
  registrations: PpsrRegistration[];
}

/** The two readings of the same lines: the loan-by-loan schedule, or the PPSR sheet. */
export type CommitmentView = 'schedule' | 'ppsr';

export interface CommitmentViewSpec {
  key: CommitmentView;
  label: string;
  title: string;
  /** Default columns for this view, in display order. */
  columns: string[];
}

export interface CommitmentSchedule {
  holder: { type: CommitmentHolderType; id: string; name: string; abn: string | null };
  arranger: string;
  generated_at: string;
  columns: CommitmentColumn[];
  views: CommitmentViewSpec[];
  sections: { key: 'ours' | 'other'; title: string; rows: CommitmentRow[]; totals: CommitmentTotals }[];
  /** Paid off / sold / refinanced — off the sections and totals; newest closed first. */
  closed: CommitmentRow[];
  /** The same closed contracts split ours / other brokers, for downloads that include them. */
  closed_sections: { key: 'ours' | 'other'; title: string; rows: CommitmentRow[]; totals: CommitmentTotals }[];
  closure_statuses: { value: ContractClosureStatus; label: string }[];
  totals: CommitmentTotals;
  /** This client's arrears records that couldn't be placed on one of the loans. */
  arrears_untied: ScheduleArrears[];
}

/** One loan read from an uploaded loan sheet, before the desk confirms it. */
export interface LoanSheetLoan {
  key: string;
  /** Its (first) row in the spreadsheet. */
  row: number;
  /** Starts ticked — false for loans already in the portal and PPSR-only rows. */
  include: boolean;
  lender_name: string;
  identifier: string | null;
  amount: number | null;
  repayment_amount: number | null;
  term_months: number | null;
  balloon: number | null;
  interest_rate: number | null;
  brokerage_amount: number | null;
  start_date: string | null;
  end_date: string | null;
  tax_invoice_date: string | null;
  asset_description: string | null;
  vin: string | null;
  serial_numbers: string | null;
  identifier_notes: string | null;
  ppsr_charge_number: string | null;
  ppsr_change_number: string | null;
  ppsr_organisation_identifier: string | null;
  asset_price_ex_gst: number | null;
  gst_claimed: number | null;
  notes: string | null;
  arranged_by_us: boolean;
  /** Why it was read as ours or not, e.g. "has brokerage". */
  arranged_reason: string;
  /** Listed under a "closed" / "written off" heading: the desk says how it ended. */
  listed_closed: boolean;
  guarantors: GuarantorRef[];
  /** What to check; `value` is a suggested replacement for `field`. */
  issues: { text: string; field: string | null; value: string | null }[];
  /** Loans already in the portal that look like this one. */
  existing: PortalLoanMatch[];
  /** What the sheet now says differently about the loan it matches. */
  update: LoanSheetUpdate | null;
  /** Why no changes are offered for a loan that matches, when that needs saying. */
  update_note: string | null;
}

export interface LoanSheetUpdate {
  line_id: string;
  changes: LoanSheetChange[];
  note: string | null;
}

export interface LoanSheetChange {
  field: string;
  label: string;
  kind: 'text' | 'multiline' | 'money' | 'percent' | 'term' | 'date';
  from: string | number | null;
  to: string | number;
  /** Edited in the portal as well since the sheet was last read. */
  edited_here: boolean;
}

/** A loan already in the portal that looks like one being imported. */
export interface PortalLoanMatch {
  id: string;
  holder_name: string;
  lender_name: string;
  contract_number: string | null;
  amount: number;
  why: string;
  closed: boolean;
}

export interface LoanSheetPreview {
  file_name: string;
  holder: { type: CommitmentHolderType; id: string; name: string };
  sheets: { name: string; loans: LoanSheetLoan[] }[];
}

// ── Private commission ledger (owner-controlled; see backend services/ledger.py) ──

export type LedgerScope = 'summary' | 'deals' | 'income' | 'referrers' | 'invoices' | 'export' | 'payments';
export type LedgerCategory = 'asset_finance' | 'consumer' | 'home_loan' | 'commercial';
export type LedgerShareBase = 'brokerage' | 'total_income' | 'finance_amount';

export type LedgerGstPart = 'ex' | 'gst' | 'inc';

export interface LedgerColumn {
  key: string;
  label: string;
  kind: 'date' | 'bool' | 'text' | 'money';
  scope: LedgerScope;
  /** Money columns that are one figure of an ex GST / GST / inc GST trio. */
  gst_group?: string;
  gst_part?: LedgerGstPart;
}

export interface LedgerAccessInfo {
  access: boolean;
  is_owner?: boolean;
  scopes?: LedgerScope[];
  columns?: LedgerColumn[];
  scope_labels?: Record<string, string>;
  categories?: Record<LedgerCategory, string>;
  /** The downloads the books split into (consumer goes with asset finance). */
  category_filters?: Record<LedgerCategoryFilter, string>;
}

export type LedgerCategoryFilter = 'asset_finance' | 'home_loan' | 'commercial';

/** One deal — settled, or (is_pipeline) still on its way to settlement, with
 *  no settled date yet. Fields outside the viewer's scopes are absent, not null. */
export interface LedgerDealRow {
  application_id: string;
  settled_on: string | null;
  month: string | null;
  /** 1 = settled 1st–15th, 2 = after the 15th, 3 = the month's clawbacks. */
  half: 1 | 2 | 3 | null;
  is_pipeline?: boolean;
  /** "Settled", "Clawback", or the pipeline deal's stage on the board. */
  deal_status?: string | null;
  /** A ledger-only deal (no portal application behind it). */
  is_manual?: boolean;
  broker_ids?: string[];
  broker_name?: string | null;
  /** Every payee's cut of the deal; referrer_comms_* are their sums. */
  shares?: LedgerShare[];
  referrer_keys?: string[];
  /** Set when the list is narrowed to one payee: their share. */
  payee_share?: LedgerShare | null;
  payment_status?: LedgerShareStatus | 'part_paid' | null;
  payment_status_label?: string | null;
  payment_reference?: string | null;
  notes?: string | null;
  customer_name: string;
  entity_name: string | null;
  category: LedgerCategory | null;
  loan_type: string;
  new_lead: boolean;
  repeat_customer: boolean;
  finance_amount: number;
  brokerage?: number;
  brokerage_gst?: number;
  brokerage_inc_gst?: number;
  doc_fee?: number;
  doc_fee_gst?: number;
  doc_fee_inc_gst?: number;
  origination_fee?: number;
  origination_gst?: number;
  origination_inc_gst?: number;
  vir?: number;
  vir_gst?: number;
  vir_inc_gst?: number;
  income_ex_gst?: number;
  income_gst_amount?: number;
  income_inc_gst?: number;
  income_gst?: boolean;
  lender_name: string | null;
  referrer_id: string | null;
  referrer_name: string | null;
  referrer_organization: string | null;
  share_percent?: number | null;
  share_base?: LedgerShareBase | null;
  share_amount?: number | null;
  share_gst?: boolean;
  referrer_comms_ex_gst?: number;
  referrer_comms_gst?: number;
  referrer_comms_inc_gst?: number;
  /** Team members paid a cut of the deal — kept apart from referrer comms. */
  staff_name?: string | null;
  staff_comms_ex_gst?: number;
  staff_comms_gst?: number;
  staff_comms_inc_gst?: number;
  volume_bonus?: number;
  net_profit?: number;
  /** The lender's VBI % used for the estimate (null = none), our tier share %, and the whole month's settled volume that set it. */
  vb_rate?: number | null;
  vb_share?: number;
  vb_month_volume?: number;
  is_clawback: boolean;
  /** Set on a clawback recorded on the file: its id (the row's key), the
   *  application it reverses, and why. */
  clawback_id?: string | null;
  clawback_of?: string | null;
  clawback_reason?: string | null;
  paid_on?: string | null;
  payment_method?: string | null;
  payment_notes?: string | null;
  has_entry?: boolean;
  /** Owner only — fields still showing the application's figure, not one entered. */
  prefilled?: string[];
}

export type LedgerTotals = { count: number } & Partial<Record<string, number>>;

export interface LedgerDealsResponse {
  date_from: string | null;
  date_to: string | null;
  category?: LedgerCategoryFilter | null;
  totals?: LedgerTotals;
  months?: LedgerReportMonth[];
  quarters?: LedgerReportPeriod[];
  half_years?: LedgerReportPeriod[];
  years?: LedgerReportPeriod[];
  show?: LedgerReportShow;
  deals?: LedgerDealRow[];
  /** Asset-finance deals past "Started", not yet settled — in no total above. */
  pipeline?: LedgerDealRow[];
  pipeline_totals?: LedgerTotals;
  extra_payments?: LedgerExtraPayment[];
}

/** Which roll-ups the range spans (a monthly report has no quarter total). */
export interface LedgerReportShow {
  quarters: boolean;
  half_years: boolean;
  years: boolean;
}

export type LedgerPaymentCategory = 'extra_service' | 'mandate_split' | 'staff_bonus' | 'other';
export type LedgerPayeeKind = 'referrer' | 'staff';

/** A payment outside a deal's agreed share, in the month of payment_date. */
export interface LedgerExtraPayment {
  id: string;
  payee_key: string | null;
  payee_id: string;
  payee_name: string | null;
  payee_organization: string | null;
  payee_kind: LedgerPayeeKind;
  payment_date: string;
  month: string;
  category: LedgerPaymentCategory;
  category_label: string;
  description: string | null;
  deal_key: string | null;
  deal_name: string | null;
  amount_ex_gst: number;
  gst_amount: number;
  amount_inc_gst: number;
  gst: boolean;
  gst_set: boolean;
  status?: 'unpaid' | 'scheduled' | 'paid';
  scheduled_on?: string | null;
  paid_on?: string | null;
  payment_method?: string | null;
  payment_reference?: string | null;
  notes?: string | null;
}

/** One month of the ledger report: its two halves (1st–15th, after the 15th)
 *  and the month total, which carries the volume bonus received and final profit. */
export interface LedgerReportMonth {
  month: string;
  fy: number;
  quarter: 1 | 2 | 3 | 4;
  halves: { half: 1 | 2 | 3; label: string; application_ids: string[]; totals: LedgerTotals }[];
  payment_ids?: string[];
  totals: LedgerTotals;
  vb_month_volume?: number | null;
  vb_share?: number | null;
}

/** A financial-year quarter or year total, printed after its last month. */
export interface LedgerReportPeriod {
  fy: number;
  quarter?: number;
  half?: number;
  label: string;
  last_month: string;
  totals: LedgerTotals;
}

export interface LedgerReport {
  months: LedgerReportMonth[];
  quarters: LedgerReportPeriod[];
  half_years: LedgerReportPeriod[];
  years: LedgerReportPeriod[];
  show?: LedgerReportShow;
  totals?: LedgerTotals;
}

export interface LedgerReferrerSummary {
  referrer_id: string;
  referrer_name: string | null;
  referrer_organization: string | null;
  deals: number;
  finance_amount: number;
  referrer_comms_ex_gst: number;
  referrer_comms_gst: number;
  referrer_comms_inc_gst: number;
  unpaid_deals?: number;
  unpaid_extra_payments?: number;
  unpaid_comms_inc_gst?: number;
  /** A portal user (key "u:…") rather than an off-portal payee ("p:…"). */
  is_portal?: boolean;
  payee_kind: LedgerPayeeKind;
  extra_payments: number;
  extra_payments_ex_gst: number;
  extra_payments_gst: number;
  extra_payments_inc_gst: number;
  /** Their comms plus extra payments, inc GST. */
  total_inc_gst: number;
}

export type LedgerShareStatus = 'unpaid' | 'scheduled' | 'paid' | 'not_payable';

/** One payee's cut of a deal. Payment fields are the owner's only. */
export interface LedgerShare {
  /** null = implied (the client's referrer / pre-split figures), not saved yet. */
  id: string | null;
  payee_key: string;
  payee_id: string | null;
  user_id: string | null;
  payee_name: string | null;
  payee_organization: string | null;
  payee_kind?: LedgerPayeeKind;
  share_percent: number | null;
  share_base: LedgerShareBase;
  share_amount: number | null;
  share_gst: boolean;
  /** true = GST chosen for this share; false = it follows the payee. */
  share_gst_set: boolean;
  comms_ex_gst: number;
  comms_gst: number;
  comms_inc_gst: number;
  status?: LedgerShareStatus;
  scheduled_on?: string | null;
  paid_on?: string | null;
  payment_method?: string | null;
  payment_reference?: string | null;
  payment_notes?: string | null;
  saved: boolean;
}

/** Someone commission is paid to: a portal referrer, a team member (staff),
 *  or an off-portal payee. */
export interface LedgerPayee {
  key: string;
  payee_id: string | null;
  user_id: string | null;
  is_portal: boolean;
  kind: LedgerPayeeKind;
  name: string | null;
  organization_name: string | null;
  gst_registered: boolean | null;
  party: {
    name: string | null;
    contact_name: string | null;
    abn: string | null;
    address: string | null;
    email: string | null;
    gst_registered: boolean | null;
    bank_account_name?: string | null;
    bank_name?: string | null;
    bank_bsb?: string | null;
    bank_account_number?: string | null;
  };
  phone: string | null;
  notes: string | null;
  default_share_percent: number | null;
  default_share_base: LedgerShareBase;
  default_share_amount: number | null;
  is_active: boolean;
}

export interface LedgerReceipt {
  id: string;
  received_on: string;
  from_name: string;
  amount: number;
  reference: string | null;
  notes: string | null;
}

export interface LedgerReceiptsResponse {
  receipts: LedgerReceipt[];
  by_payer: { from_name: string; amount: number }[];
  total: number;
}

export interface LedgerBroker {
  id: string;
  full_name: string;
  role: string;
}

export interface LedgerReferrerOption {
  id: string;
  full_name: string;
  organization_name: string | null;
  gst_registered: boolean | null;
}

export interface LedgerInvoiceLine {
  application_id?: string;
  /** An extra payment's line (no deal figures; the description says what for). */
  payment_id?: string;
  settled_on?: string;
  customer_name?: string;
  entity_name?: string | null;
  lender_name?: string | null;
  finance_amount?: number;
  description: string;
  amount_ex_gst: number;
  gst: number;
  amount_inc_gst: number;
}

export interface LedgerInvoice {
  id: string;
  number: string;
  /** The payee's portal user id, or the payee id for someone off-portal. */
  referrer_id: string;
  payee_id: string | null;
  issue_date: string;
  period_from: string | null;
  period_to: string | null;
  period_label: string;
  layout: 'breakdown' | 'single';
  total_ex_gst: number;
  total_gst: number;
  total_inc_gst: number;
  created_at: string;
  deal_count: number;
  /** Every deal on the invoice, including a single-figure one. */
  application_ids: string[];
  /** Extra payments on the invoice (older invoices have none). */
  payment_ids?: string[];
  supplier: {
    id: string;
    name: string;
    contact_name: string | null;
    abn: string | null;
    address: string | null;
    email: string | null;
    gst_registered: boolean | null;
    bank_account_name?: string | null;
    bank_name?: string | null;
    bank_bsb?: string | null;
    bank_account_number?: string | null;
  };
  recipient: {
    business_name: string | null;
    business_abn: string | null;
    business_address: string | null;
    business_email: string | null;
  };
  lines: LedgerInvoiceLine[];
}

export interface LedgerSettings {
  owner_name: string | null;
  business_name: string | null;
  business_abn: string | null;
  business_address: string | null;
  business_email: string | null;
  invoice_prefix: string;
  next_invoice_number: number;
  vb_tiers: LedgerVbTier[];
  vb_tiers_default: LedgerVbTier[];
}

/** Our share of the volume bonus once the month's settled volume reaches min_volume. */
export interface LedgerVbTier {
  min_volume: number;
  share_percent: number;
}

export interface LedgerGrant {
  id: string;
  user_id: string;
  user_name: string;
  user_email: string | null;
  user_role: string | null;
  scopes: LedgerScope[];
  created_at: string;
  active_from: string;
  revoked_at: string | null;
  state: 'waiting' | 'active' | 'revoked';
}

export interface LedgerTeamMember {
  id: string;
  full_name: string;
  email: string;
  role: string;
}

export interface LedgerAuditEntry {
  id: string;
  action: string;
  actor_name: string;
  detail: Record<string, unknown> | null;
  created_at: string;
}

/** Brokerage a lender clawed back on a settled loan — recorded by the team on
 *  the file, raised as a client alert, and shown in the private ledger in the
 *  month it happened. */
export interface Clawback {
  id: string;
  application_id: string;
  loan_label: string | null;
  clawback_date: string;
  /** Ex GST, positive. */
  amount: number;
  reason: string | null;
  client_alert_id: string | null;
  /** null when the alert has been deleted. */
  alert_high_priority: boolean | null;
  created_by_name: string | null;
  updated_by_name: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** One dated period on the register (to = null: still current). */
export interface AbrPeriod {
  from: string | null;
  to: string | null;
}

/** The register's history of an entity's ABN (services/abr.parse_history). */
export interface AbnHistory {
  abn: string | null;
  record_last_updated: string | null;
  entity_type: string | null;
  first_registered: string | null;
  status_history: (AbrPeriod & { status: string | null })[];
  gst_history: AbrPeriod[];
  name_history: (AbrPeriod & { name: string })[];
  trading_names: (AbrPeriod & { name: string })[];
  business_names: (AbrPeriod & { name: string })[];
  address_history: (AbrPeriod & { state: string | null; postcode: string | null })[];
}

export interface AbnHistoryResponse {
  state: 'ok' | 'no_abn' | 'not_on_register' | 'unavailable';
  message?: string;
  history: AbnHistory | null;
  checked_at: string | null;
}

export type EntityNoteCategory = 'general' | 'financials' | 'compliance' | 'relationship';

/** A dated note on an entity, by a team member (staff-only). */
export interface EntityNote {
  id: string;
  category: EntityNoteCategory;
  content: string;
  is_pinned: boolean;
  author_id: string | null;
  /** null = carried over from the entity's old single notes field. */
  author_name: string | null;
  created_at: string;
  updated_at: string | null;
  updated_by_name: string | null;
  /** The author or an admin; anyone on the team may pin. */
  can_edit: boolean;
}


// ── Org charts (backend: services/org_chart.py) ──────────────────────

export interface GuarantorRef { id: string; name: string }

export interface OrgChartFlag { tone: 'warn' | 'info'; text: string }

/** One box on a structure chart: a person, an entity, or a name-only party
 *  (a trust beneficiary class, a settlor with no record). */
export interface OrgChartNode {
  key: string;
  kind: 'person' | 'entity' | 'name';
  record_type: 'contact' | 'organization' | null;
  record_id: string | null;
  name: string;
  /** How it relates to its parent: Borrower, Director, Trustee, Signatory... */
  roles: string[];
  entity_type?: string | null;
  detail: string | null;
  /** A party to this loan (signs it), not just on the entity's record. */
  on_loan: boolean;
  flags: OrgChartFlag[];
  children: OrgChartNode[];
}

export interface ApplicationStructure {
  loan: {
    id: string;
    amount: number | null;
    loan_type: string;
    lender_name: string | null;
    status: ApplicationStatus;
    status_label: string;
    settled_at: string | null;
    term_months: number | null;
  };
  borrower: OrgChartNode;
  guarantors: OrgChartNode[];
  counts: { guarantors: number; unsigned: number };
}

export type ExposureBucket = 'active' | 'pipeline' | 'closed';

export interface ExposureLoan {
  key: string;
  application_id: string | null;
  line_id: string | null;
  /** Arranged by us (from an application or our schedule line). */
  ours: boolean;
  /** How the person stands on it: Personal guarantor, Signs for X, Director... */
  capacity: string;
  /** A guarantee (personal or signing for a guarantor), not just a party. */
  guaranteed: boolean;
  via_organization_id: string | null;
  bucket: ExposureBucket;
  status_label: string;
  lender_name: string | null;
  amount: number | null;
  start_date: string | null;
  end_date: string | null;
  term_months: number | null;
  closure: string | null;
  closed_on: string | null;
  no_end_date: boolean;
  borrower_name: string;
}

/** A borrower (entity or person) under a person's exposure chart. */
export interface ExposureGroup {
  key: string;
  record_type: 'organization' | 'contact' | null;
  record_id: string | null;
  name: string;
  entity_type: string | null;
  detail: string | null;
  /** How the person is linked to it (Director, Trustee, Signs its guarantees...). */
  links: string[];
  loans: ExposureLoan[];
  active_guaranteed: number;
}

export interface GuaranteeExposure {
  person: { id: string; name: string };
  groups: ExposureGroup[];
  totals: { active_guaranteed: number; active_guaranteed_count: number; entities: number };
}

export interface EntityGuarantors {
  entity: { id: string; name: string; detail: string; entity_type: string | null };
  people: { person: { id: string; name: string }; loans: ExposureLoan[] }[];
}
