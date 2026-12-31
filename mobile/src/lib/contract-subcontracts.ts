// Subcontract controls contract (migration 20261230000070_subcontract_controls.sql, spec M25): amendments,
// overlap warnings, inspection eligibility, certificate revisions and disputes, statement of account.
// Copied into each app as src/lib/contract-subcontracts.ts.

interface Op { op_id: string }

export type AmendmentStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'cancelled';
export type AmendmentChange = 'add' | 'qty' | 'rate';
export type AmendmentAction = 'submit' | 'approve' | 'reject' | 'cancel';
export type OverQtyRule = 'remark' | 'block';
export type InspectionRule = 'off' | 'warn' | 'block';
export type LineEligibility = 'ok' | 'over_accepted' | 'not_inspected' | 'not_linked';
export type DisputeStatus = 'open' | 'resolved';

export const AMENDMENT_STATUS_LABELS: Record<AmendmentStatus, string> = {
  draft: 'Draft', submitted: 'To approve', approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled',
};
export const AMENDMENT_CHANGE_LABELS: Record<AmendmentChange, string> = { add: 'New line', qty: 'Change quantity', rate: 'Change rate' };
export const ELIGIBILITY_LABELS: Record<LineEligibility, string> = {
  ok: 'Inspected', over_accepted: 'More than inspected', not_inspected: 'Not inspected yet', not_linked: 'No inspection link',
};
export const INSPECTION_RULE_LABELS: Record<InspectionRule, string> = {
  off: 'Off', warn: 'Warn (show, do not block)', block: 'Block (only inspected work is certified)',
};
export const OVER_QTY_RULE_LABELS: Record<OverQtyRule, string> = {
  block: 'Block (approve an amendment first)', remark: 'Allow with a remark',
};

export interface SubcontractAmendment {
  id: string; project_id: string; subcontract_id: string; number: string; amendment_no: number; title: string; reason: string;
  instruction_ref: string | null; new_end_date: string | null; status: AmendmentStatus; value_change: number;
  prepared_by: string | null; submitted_at: string | null; decided_by: string | null; decided_at: string | null; decision_comment: string | null;
  created_at: string;
}
export interface SubcontractAmendmentLine {
  id: string; amendment_id: string; line_no: number; change: AmendmentChange; subcontract_item_id: string | null;
  boq_item_id: string | null; task_id: string | null; description: string | null; unit: string | null;
  old_qty: number | null; new_qty: number | null; old_rate: number | null; new_rate: number | null; value_change: number;
}
/** v_subcontract_statement */
export interface SubcontractStatement {
  subcontract_id: string; project_id: string; number: string; title: string; status: string; amendment_no: number; subcontractor_name: string;
  current_value: number; original_value: number; amendments_value: number; pending_amendments_value: number; pending_amendments: number;
  certified_gross: number; value_left: number; retention_held: number; retention_released: number; advance_amount: number;
  advance_recovered: number; advance_outstanding: number; deductions: number; vat: number; wht: number; net_certified: number;
  net_paid: number; net_due: number; pending_certificates: number; pending_net: number; open_disputes: number; last_paid_on: string | null;
}
/** v_subcontract_item_balance */
export interface SubcontractItemBalance {
  id: string; subcontract_id: string; project_id: string; line_no: number; boq_item_id: string | null; task_id: string | null;
  description: string; unit: string; qty: number; rate: number; amendment_id: string | null; amount: number;
  certified_qty: number; qty_left: number; accepted_qty: number | null; also_let_to: number;
}
/** v_subcontract_overlaps */
export interface SubcontractOverlap {
  key_type: 'boq' | 'task'; project_id: string; key_id: string; label: string; unit: string | null; reference_qty: number | null;
  subcontracts: number; total_qty: number; over_reference: boolean;
  lets: { subcontract_id: string; number: string; subcontractor: string; item_id: string; qty: number }[];
}
/** Extra columns on sc_certificates / sc_certificate_lines added by the migration. */
export interface ScCertificateControls {
  revision_no: number; amends_id: string | null; superseded_by: string | null; revision_reason: string | null;
  dispute_status: DisputeStatus | null; dispute_reason: string | null; dispute_owner: string | null; dispute_raised_by: string | null;
  dispute_raised_at: string | null; dispute_resolution: string | null; dispute_resolved_by: string | null; dispute_resolved_at: string | null;
}
export interface ScLineControls { accepted_qty: number | null; eligibility: LineEligibility | null }

export interface SaveScAmendmentPayload extends Op {
  id: string; subcontract_id: string; title: string; reason: string; instruction_ref?: string; new_end_date?: string | null;
  lines: { change: AmendmentChange; subcontract_item_id?: string; boq_item_id?: string | null; task_id?: string | null;
           description?: string; unit?: string; new_qty?: number; new_rate?: number }[];
}
export interface ScAmendmentActionPayload extends Op { id: string; action: AmendmentAction; comment?: string }
export interface ScCertificateDisputePayload extends Op { id: string; action: 'raise' | 'resolve'; text: string; owner_id?: string }
export interface ReviseScCertificatePayload extends Op { id: string; reason: string; new_id?: string }
export interface SetSubcontractRulesPayload { project_id: string; sc_over_qty_rule?: OverQtyRule; sc_inspection_rule?: InspectionRule }

export interface RpcMapSubcontracts {
  save_sc_amendment: SaveScAmendmentPayload;           // → { ok, id, number, value_change }
  sc_amendment_action: ScAmendmentActionPayload;       // → { ok, id, number, status, overlaps }
  sc_certificate_dispute: ScCertificateDisputePayload; // → { ok, id, dispute_status }
  revise_sc_certificate: ReviseScCertificatePayload;   // → { ok, id, number, reversed_entries }
}
