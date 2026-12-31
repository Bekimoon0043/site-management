// Contract for the bonds / guarantees / insurance register (20261223000050_contract_securities.sql) and site forms
// (20261223000051_site_forms.sql). Copy next to contract.ts in each app (npm run sync:contract).

export interface Op { op_id?: string }

// ---------------------------------------------------------------------------
// Bonds, guarantees & insurance
// ---------------------------------------------------------------------------
export type SecurityKind = 'performance_bond' | 'advance_payment_guarantee' | 'retention_bond' | 'bid_bond'
  | 'car_insurance' | 'third_party_insurance' | 'workmen_compensation' | 'other_insurance' | 'other_guarantee';
export type SecurityStatus = 'active' | 'extended' | 'released' | 'expired' | 'claimed';
export type SecurityDirection = 'given' | 'received';
export type SecurityContractKind = 'client' | 'subcontract' | 'none';

export const SECURITY_KIND_LABELS: Record<SecurityKind, string> = {
  performance_bond: 'Performance bond', advance_payment_guarantee: 'Advance payment guarantee', retention_bond: 'Retention bond',
  bid_bond: 'Bid bond', car_insurance: 'Contractor\'s all risk (CAR) insurance', third_party_insurance: 'Third-party liability insurance',
  workmen_compensation: 'Workmen\'s compensation insurance', other_insurance: 'Other insurance', other_guarantee: 'Other guarantee',
};
export const SECURITY_STATUS_LABELS: Record<SecurityStatus, string> = {
  active: 'Active', extended: 'Extended', released: 'Released', expired: 'Expired', claimed: 'Called / claimed',
};
export const isInsurance = (k: SecurityKind) => k.endsWith('insurance') || k === 'workmen_compensation';

export interface ContractSecurity {
  id: string; project_id: string; number: string; kind: SecurityKind; direction: SecurityDirection; issuer: string;
  reference_no: string | null; beneficiary: string | null; contract_kind: SecurityContractKind; subcontract_id: string | null;
  valid_from: string | null; valid_to: string; status: SecurityStatus; reduces_with_advance: boolean; released_on: string | null;
  notes: string | null; reminded_days: number[]; created_by: string | null; created_at: string; updated_at: string;
}
/** v_contract_securities: money columns are null without price access. */
export interface ContractSecurityRow extends ContractSecurity {
  effective_status: SecurityStatus; days_to_expiry: number;
  amount: number | null; currency: string | null; original_amount: number | null; advance_outstanding: number | null;
  subcontract_number: string | null; subcontractor_name: string | null;
}
export interface ContractSecurityEvent {
  id: string; security_id: string; project_id: string; kind: 'created' | 'extended' | 'reduced' | 'released' | 'claimed' | 'note' | 'edited';
  from_date: string | null; to_date: string | null; note: string | null; created_by: string | null; created_at: string;
}
export interface ContractSecurityValue {
  security_id: string; amount: number; currency: string; original_amount: number;
  history: { at: string; by: string; from: number; to: number; reason: string }[];
}

export interface SaveSecurityPayload extends Op {
  id: string; project_id: string; number?: string; kind: SecurityKind; direction?: SecurityDirection; issuer: string; reference_no?: string;
  beneficiary?: string; contract_kind?: SecurityContractKind; subcontract_id?: string | null; valid_from?: string | null; valid_to: string;
  reduces_with_advance?: boolean; notes?: string; amount?: number; currency?: string;
}
export interface SecurityActionPayload extends Op {
  security_id: string; action: 'extend' | 'reduce' | 'release' | 'claim' | 'note'; valid_to?: string; amount?: number; released_on?: string; note?: string;
}

/** Roles per action (the server re-checks; amounts also need price access). */
export const SECURITY_ROLES = {
  view: ['office_engineer', 'coordinator', 'manager', 'finance', 'procurement', 'admin'],
  record: ['office_engineer', 'coordinator', 'manager', 'finance', 'admin'],
  decide: ['coordinator', 'manager', 'finance', 'admin'],
} as const;

// ---------------------------------------------------------------------------
// Site forms
// ---------------------------------------------------------------------------
export type FormFieldType = 'text' | 'textarea' | 'number' | 'yes_no' | 'choice' | 'multi_choice' | 'date' | 'time' | 'photo' | 'signature' | 'checklist';
export type FormCategory = 'safety' | 'quality' | 'inspection' | 'environment' | 'handover' | 'general';
export type FormTemplateStatus = 'draft' | 'published' | 'archived';
export type FormSubmissionStatus = 'recorded' | 'submitted' | 'approved' | 'returned';
export type ChecklistAnswer = 'pass' | 'fail' | 'na';

export const FORM_FIELD_TYPE_LABELS: Record<FormFieldType, string> = {
  text: 'Short text', textarea: 'Long text', number: 'Number', yes_no: 'Yes / no', choice: 'Choice (one)', multi_choice: 'Choice (several)',
  date: 'Date', time: 'Time', photo: 'Photos', signature: 'Signature', checklist: 'Checklist item (pass / fail / N/A)',
};
export const FORM_CATEGORY_LABELS: Record<FormCategory, string> = {
  safety: 'Safety', quality: 'Quality', inspection: 'Inspection', environment: 'Environment', handover: 'Handover', general: 'General',
};
export const FORM_STATUS_LABELS: Record<FormSubmissionStatus, string> = {
  recorded: 'Recorded', submitted: 'Waiting for approval', approved: 'Approved', returned: 'Returned for correction',
};

export interface FormField {
  key: string; label: string; type: FormFieldType; required?: boolean; options?: string[]; unit?: string; min?: number; max?: number; help?: string;
}
export interface FormSection { title: string; fields: FormField[] }
export interface FormSchema { sections: FormSection[] }
/** Answer values by field key; checklist notes go in "<key>__note". */
export type FormAnswers = Record<string, string | number | boolean | string[] | null>;

export interface FormTemplate {
  id: string; project_id: string | null; code: string; name: string; category: FormCategory; description: string | null;
  needs_approval: boolean; status: FormTemplateStatus; current_version: number; draft_schema: FormSchema;
  created_by: string | null; created_at: string; updated_at: string;
}
export interface FormTemplateVersion {
  id: string; template_id: string; version: number; schema: FormSchema; field_count: number; published_by: string | null; published_at: string; updated_at: string;
}
export interface FormSubmission {
  id: string; project_id: string; template_id: string; version: number; number: string; answers: FormAnswers; status: FormSubmissionStatus;
  has_failures: boolean; location_text: string | null; element_id: string | null; submitted_by: string; submitted_at: string;
  decided_by: string | null; decided_at: string | null; decision_comment: string | null; created_at: string; updated_at: string;
}

export interface SaveFormTemplatePayload extends Op {
  id: string; project_id?: string | null; code?: string; name?: string; category?: FormCategory; description?: string;
  needs_approval?: boolean; schema?: FormSchema; publish?: boolean; archive?: boolean;
}
export interface SubmitFormPayload extends Op {
  id: string; project_id: string; template_id: string; version: number; answers: FormAnswers; number?: string; location_text?: string; element_id?: string | null;
}
export interface FormActionPayload extends Op { submission_id: string; action: 'approve' | 'return'; comment?: string }

export interface RpcMapForms {
  save_security: SaveSecurityPayload;         // → { ok, id, number }
  security_action: SecurityActionPayload;     // → { ok, id, status }
  save_form_template: SaveFormTemplatePayload; // → { ok, id, status, version }
  submit_form: SubmitFormPayload;              // → { ok, id, number, status, has_failures }
  form_action: FormActionPayload;              // → { ok, id, status }
}

export const FORM_ROLES = {
  buildCompany: ['coordinator', 'manager', 'admin'],
  buildProject: ['office_engineer', 'coordinator', 'manager', 'admin'],
  approve: ['office_engineer', 'coordinator', 'manager', 'admin'],
} as const;

export const SYNC_TABLES_FORMS = [
  { name: 'form_templates', pk: ['id'] },
  { name: 'form_template_versions', pk: ['id'] },
  { name: 'form_submissions', pk: ['id'] },
] as const;

/** Field key from a label: "Edge protection OK?" → "edge_protection_ok". */
export function fieldKey(label: string, taken: string[] = []): string {
  const base = (label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1') || 'field').slice(0, 36);
  let k = base.replace(/_+$/, '') || 'field';
  for (let i = 2; taken.includes(k); i++) k = `${base}_${i}`;
  return k;
}

/** Check answers on the device (the server re-checks). Returns field key → message. */
export function checkAnswers(schema: FormSchema, a: FormAnswers, photoCount: (key: string) => number = () => 0): Record<string, string> {
  const err: Record<string, string> = {};
  for (const f of schema.sections.flatMap((s) => s.fields)) {
    const v = a[f.key];
    const empty = v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
    if (f.type === 'photo') { if (f.required && !photoCount(f.key)) err[f.key] = 'Add a photo'; continue; }
    if (empty) { if (f.required) err[f.key] = 'Required'; continue; }
    if (f.type === 'number') {
      const n = Number(v);
      if (!Number.isFinite(n)) err[f.key] = 'Enter a number';
      else if (f.min != null && n < f.min) err[f.key] = `At least ${f.min}`;
      else if (f.max != null && n > f.max) err[f.key] = `At most ${f.max}`;
    }
    if (f.type === 'checklist' && v === 'fail' && !String(a[`${f.key}__note`] ?? '').trim()) err[`${f.key}__note`] = 'Say what failed';
  }
  return err;
}

/** Spreadsheet-safe cell: values starting with = + - @ (or tab / CR) are prefixed so Excel does not run them as formulas. */
export function csvCell(v: unknown): string {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = v == null ? '' : Array.isArray(v) ? v.join('; ') : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
