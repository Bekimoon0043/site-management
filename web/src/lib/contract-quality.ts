// Contract for M19 Quality assurance (migration 20261230000030_quality_acceptance_ncr.sql).
// Copy next to contract.ts in each app (npm run sync:contract).
//
// Measured quantity → inspection outcome by portion (accepted / rejected) → independent approval → accepted quantity
// governs earned progress. Rejected portion → NCR (disposition, corrective work, retest evidence, verification).
// Photos are attachments on entity_type 'quality_ncr' / 'quality_measurement'.

import type { AppRole } from './contract';

export interface Op { op_id?: string }

export type MeasurementStatus = 'open' | 'partly_accepted' | 'accepted' | 'rejected' | 'void';
export type AcceptanceStatus = 'proposed' | 'approved' | 'declined' | 'reversed';
export type NcrClass = 'minor' | 'major' | 'critical';
export type NcrCategory = 'workmanship' | 'material' | 'design' | 'method' | 'documentation' | 'other';
export type NcrDisposition = 'rework' | 'repair' | 'accept_as_is' | 'reject';
export type NcrDispositionStatus = 'none' | 'proposed' | 'approved' | 'declined';
export type NcrStatus = 'open' | 'in_progress' | 'verification' | 'closed' | 'cancelled';
export type ItpStatus = 'draft' | 'approved' | 'retired';
export type ItpCheckKind = 'hold' | 'witness' | 'review' | 'surveillance';
export type WitnessOutcome = 'agree' | 'disagree' | 'noted';
export type NcrCostType = 'material' | 'labour' | 'plant' | 'subcontract' | 'other';

export const NCR_CLASS_LABELS: Record<NcrClass, string> = { minor: 'Minor', major: 'Major', critical: 'Critical' };
export const NCR_CATEGORY_LABELS: Record<NcrCategory, string> = {
  workmanship: 'Workmanship', material: 'Material', design: 'Design', method: 'Method', documentation: 'Documentation', other: 'Other',
};
export const NCR_DISPOSITION_LABELS: Record<NcrDisposition, string> = {
  rework: 'Rework', repair: 'Repair', accept_as_is: 'Accept as is (concession)', reject: 'Reject — remove and replace',
};
export const NCR_STATUS_LABELS: Record<NcrStatus, string> = {
  open: 'Open', in_progress: 'Corrective work', verification: 'To verify', closed: 'Closed', cancelled: 'Cancelled',
};
export const ITP_KIND_LABELS: Record<ItpCheckKind, string> = {
  hold: 'Hold point (stop until released)', witness: 'Witness point (notify)', review: 'Document review', surveillance: 'Surveillance',
};
export const NCR_COST_LABELS: Record<NcrCostType, string> = { material: 'Material', labour: 'Labour', plant: 'Plant', subcontract: 'Subcontract', other: 'Other' };

export interface QualityMeasurement {
  id: string; project_id: string; number: string; element_id: string; element_activity_id: string | null; boq_item_id: string | null;
  location_text: string | null; description: string | null; unit: string; reported_qty: number; planned_qty: number | null; diary_id: string | null;
  status: MeasurementStatus; reported_by: string | null; reported_at: string; void_reason: string | null; created_at: string; updated_at: string;
}
/** v_accepted_quantities — one row per measurement, for progress, EVM, certification and cost. */
export interface AcceptedQuantity {
  measurement_id: string; project_id: string; number: string; element_id: string; element_code: string; block_id: string | null; level_id: string | null;
  element_activity_id: string | null; activity_name: string | null; boq_item_id: string | null; location_text: string | null; description: string | null;
  unit: string; reported_qty: number; planned_qty: number | null; status: MeasurementStatus;
  accepted_qty: number; pending_accepted_qty: number; rejected_open_qty: number; uninspected_qty: number; eligible_pct: number | null;
  open_blocking_ncrs: number; reported_by: string | null; reported_at: string; created_at: string; updated_at: string;
}
export interface QualityAcceptance {
  id: string; project_id: string; number: string; measurement_id: string; inspection_id: string | null; seq: number;
  inspected_qty: number; accepted_qty: number; rejected_qty: number; status: AcceptanceStatus; witness_name: string | null; remarks: string | null;
  proposed_by: string | null; proposed_at: string; decided_by: string | null; decided_at: string | null; decision_comment: string | null;
  reversed_by: string | null; reversed_at: string | null; reversal_reason: string | null; created_at: string; updated_at: string;
}
export interface QualityNcr {
  id: string; project_id: string; number: string; element_id: string | null; block_id: string | null; level_id: string | null; location_text: string | null;
  measurement_id: string | null; acceptance_id: string | null; inspection_id: string | null; affected_qty: number | null; unit: string | null;
  classification: NcrClass; category: NcrCategory; title: string; description: string | null; root_cause: string | null;
  disposition: NcrDisposition | null; disposition_note: string | null; disposition_status: NcrDispositionStatus;
  disposition_by: string | null; disposition_decided_by: string | null; disposition_decided_at: string | null;
  corrective_action: string | null; preventive_action: string | null; owner_user_id: string | null; responsible_party: string | null;
  due_date: string | null; blocking: boolean; status: NcrStatus; retest_inspection_id: string | null; ready_note: string | null;
  ready_by: string | null; ready_at: string | null; verification_note: string | null; verified_by: string | null; verified_at: string | null;
  closed_by: string | null; closed_at: string | null; raised_by: string | null; created_at: string; updated_at: string;
}
export interface QualityNcrEvent {
  id: string; ncr_id: string; project_id: string; action: string; from_status: string | null; to_status: string | null;
  comment: string | null; actor: string | null; created_at: string;
}
export interface QualityNcrCost {
  id: string; ncr_id: string; project_id: string; cost_type: NcrCostType; source_type: 'miv' | 'time_card' | 'equipment' | 'manual';
  source_id: string | null; description: string | null; qty: number | null; unit: string | null; amount: number; recorded_by: string | null; created_at: string;
}
export interface QualityItp {
  id: string; project_id: string | null; code: string; name: string; description: string | null; element_types: string[]; activity_names: string[];
  status: ItpStatus; version: number; created_by: string | null; approved_by: string | null; approved_at: string | null; created_at: string; updated_at: string;
}
export interface QualityItpItem {
  id: string; itp_id: string; seq: number; operation: string; check_kind: ItpCheckKind; checklist_template_id: string | null;
  acceptance_criteria: string | null; reference_doc: string | null; required_documents: string[]; responsible_role: string | null;
  witness_parties: string[]; consultant_witness: boolean; deleted_at: string | null;
}
export interface QualityWitness {
  id: string; inspection_id: string; project_id: string; user_id: string | null; witness_name: string; organisation: string | null;
  outcome: WitnessOutcome; comment: string | null; created_at: string;
}
/** v_quality_inspections — inspections for every quality reader (externals cannot read the inspections table). */
export interface QualityInspectionRow {
  id: string; project_id: string; number: string; template_id: string; template_code: string; template_name: string; element_id: string; element_code: string;
  element_activity_id: string | null; activity_name: string | null; is_hold_point: boolean | null; status: string; result: string | null;
  requested_at: string | null; requested_for: string | null; inspected_at: string | null; inspector_id: string | null; consultant_name: string | null;
  remarks: string | null; reinspection_of: string | null; witness_count: number; created_at: string; updated_at: string;
}
export interface QualitySummary {
  inspections_requested: number; inspections_failed_30d: number; inspections_done_30d: number; acceptances_pending: number;
  measurements_open: number; ncrs_open: number; ncrs_blocking: number; ncrs_overdue: number; ncrs_verification: number;
  itps_approved: number; rework_cost: number | null;
}

// ---------------------------------------------------------------------------
// RPC payloads
// ---------------------------------------------------------------------------
export interface SaveMeasurementPayload extends Op {
  id: string; project_id: string; number?: string; element_id: string; element_activity_id?: string; boq_item_id?: string;
  unit: string; reported_qty: number; planned_qty?: number; location_text?: string; description?: string; diary_id?: string;
}
export interface ProposeAcceptancePayload extends Op {
  id: string; measurement_id: string; inspection_id?: string; number?: string; inspected_qty?: number; accepted_qty: number;
  rejected_qty?: number; witness_name?: string; remarks?: string;
}
export interface DecideAcceptancePayload extends Op {
  id: string; approve: boolean; comment?: string;
  ncr?: { title?: string; classification?: NcrClass; owner_user_id?: string; responsible_party?: string; due_date?: string };
}
export interface ReverseAcceptancePayload extends Op { id: string; reason: string }
export interface VoidMeasurementPayload extends Op { id: string; reason?: string }
export interface SaveNcrPayload extends Op {
  id: string; project_id: string; number?: string; element_id?: string; location_text?: string; measurement_id?: string; inspection_id?: string;
  affected_qty?: number; unit?: string; classification?: NcrClass; category?: NcrCategory; title: string; description?: string; root_cause?: string;
  owner_user_id?: string; responsible_party?: string; due_date?: string; blocking?: boolean; corrective_action?: string; preventive_action?: string;
}
export type NcrAction = 'disposition' | 'approve_disposition' | 'decline_disposition' | 'start' | 'ready' | 'verify' | 'fail' | 'cancel';
export interface NcrActionPayload extends Op {
  id: string; action: NcrAction; comment?: string; disposition?: NcrDisposition; disposition_note?: string;
  corrective_action?: string; root_cause?: string; retest_inspection_id?: string;
}
export interface SaveNcrCostPayload extends Op {
  id?: string; ncr_id: string; cost_type: NcrCostType; source_type?: 'miv' | 'time_card' | 'equipment' | 'manual'; source_id?: string;
  description?: string; qty?: number; unit?: string; amount?: number; remove?: boolean;
}
export interface SaveItpPayload extends Op {
  id: string; project_id?: string | null; code: string; name: string; description?: string; element_types: string[]; activity_names: string[];
  items: {
    id?: string; seq: number; operation: string; check_kind: ItpCheckKind; checklist_template_id?: string | null; acceptance_criteria?: string;
    reference_doc?: string; required_documents?: string[]; responsible_role?: string; witness_parties?: string[]; consultant_witness?: boolean;
  }[];
}
export interface ItpActionPayload extends Op { id: string; action: 'approve' | 'retire' }
export interface WitnessPayload extends Op { inspection_id: string; outcome: WitnessOutcome; comment?: string; witness_name?: string; organisation?: string }

export interface RpcMapQuality {
  save_quality_measurement: SaveMeasurementPayload;       // → { ok, id, number }
  propose_quality_acceptance: ProposeAcceptancePayload;   // → { ok, id, number, seq, accepted_qty, rejected_qty }
  decide_quality_acceptance: DecideAcceptancePayload;     // → { ok, id, status, ncr_id?, ncr_number? }
  reverse_quality_acceptance: ReverseAcceptancePayload;
  void_quality_measurement: VoidMeasurementPayload;
  save_quality_ncr: SaveNcrPayload;                       // → { ok, id, number }
  quality_ncr_action: NcrActionPayload;                   // → { ok, id, status, disposition_status }
  save_quality_ncr_cost: SaveNcrCostPayload;              // → { ok, id, amount }
  save_quality_itp: SaveItpPayload;
  quality_itp_action: ItpActionPayload;
  witness_inspection: WitnessPayload;
}

// ---------------------------------------------------------------------------
// Who may do what (mirrors the RPC checks; the server decides)
// ---------------------------------------------------------------------------
export type QualityAction = 'measure' | 'inspect' | 'accept' | 'reverse' | 'ncr.raise' | 'ncr.disposition' | 'ncr.decide' | 'ncr.ready'
  | 'ncr.verify' | 'cost' | 'itp.edit' | 'itp.approve' | 'witness';
const QA: AppRole[] = ['office_engineer', 'coordinator', 'manager', 'admin'];
const MGMT: AppRole[] = ['coordinator', 'manager', 'admin'];
const SITE: AppRole[] = ['site_engineer', ...QA];
const EXTERNAL_QUALITY: AppRole[] = ['consultant', 'supervisor', 'architect'];
const RULES: Record<QualityAction, AppRole[]> = {
  measure: SITE, inspect: [...QA, ...EXTERNAL_QUALITY], accept: MGMT, reverse: ['manager', 'admin'],
  'ncr.raise': [...SITE, ...EXTERNAL_QUALITY], 'ncr.disposition': [...QA, ...EXTERNAL_QUALITY], 'ncr.decide': [...MGMT, ...EXTERNAL_QUALITY],
  'ncr.ready': SITE, 'ncr.verify': [...QA, ...EXTERNAL_QUALITY], cost: QA, 'itp.edit': QA, 'itp.approve': MGMT, witness: [...QA, ...EXTERNAL_QUALITY],
};
/** External roles act only on projects where the administrator opened the 'quality' module (server-checked). */
export const canQuality = (role: AppRole | string | null | undefined, a: QualityAction): boolean => !!role && RULES[a].includes(role as AppRole);
