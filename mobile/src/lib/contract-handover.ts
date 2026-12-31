// Gate control (M21) and commissioning / handover / warranty (M30) — shared types and labels.
// Migrations 20261231000070_gate_control.sql and 20261231000071_handover.sql. Copied to web/src/lib and mobile/src/lib.

// ---------------------------------------------------------------- gate
export type ArrivalKind = 'po' | 'transfer' | 'unexpected';
export type ArrivalStatus = 'waiting' | 'received' | 'turned_away';
export interface GateArrival {
  id: string; project_id: string; number: string; kind: ArrivalKind; po_id: string | null; transfer_id: string | null;
  supplier_id: string | null; supplier_name: string | null; vehicle_plate: string | null; driver_name: string | null; driver_phone: string | null;
  delivery_note_no: string | null; note: string | null; arrived_at: string; after_hours: boolean; status: ArrivalStatus;
  grn_id: string | null; received_at: string | null; turned_away_reason: string | null; recorded_by: string; created_at: string;
}
/** gate_expected_deliveries(project, day) — no prices. */
export interface ExpectedDelivery {
  source: 'po' | 'transfer'; ref_id: string; number: string; supplier: string; store: string; expected_date: string | null; overdue: boolean;
  delivery_status: string; lines: { material: string; qty: number; uom: string }[];
  arrival_id: string | null; arrival_status: ArrivalStatus | null; arrived_at: string | null; vehicle_plate: string | null;
}
export interface SiteVisitor {
  id: string; project_id: string; number: string; name: string; company: string | null; host_id: string | null; host_name: string | null;
  purpose: string; id_number: string | null; phone: string | null; vehicle_plate: string | null; badge_no: string | null;
  induction_done: boolean; briefing_ack: boolean; ppe_issued: string | null; time_in: string; time_out: string | null;
  status: 'on_site' | 'left'; after_hours: boolean; signed_in_by: string; out_note: string | null;
}
export interface GateReport {
  unpaired: { id: string; number: string; kind: ArrivalKind; supplier: string | null; plate: string | null; arrived_at: string; status: ArrivalStatus; reason: string }[];
  refused: { id: string; at: string; event: 'exit_refused' | 'exit_mismatch'; pass: string | null; plate: string | null; note: string | null }[];
  after_hours: { type: 'vehicle' | 'delivery' | 'visitor' | 'exit'; at: string; what: string; who: string; detail: string }[];
  overdue_returnables: { id: string; number: string; destination: string; expected_return: string; days_late: number; items_out: number }[];
  visitors_on_site: number; from: string; to: string;
}
export const ARRIVAL_STATUS_LABEL: Record<ArrivalStatus, string> = { waiting: 'Waiting for the store', received: 'Received', turned_away: 'Turned away' };
export const ARRIVAL_KIND_LABEL: Record<ArrivalKind, string> = { po: 'Purchase order', transfer: 'Transfer', unexpected: 'Not expected' };

export interface GateCheckInPayload {
  op_id?: string; id: string; project_id: string; kind: ArrivalKind; po_id?: string | null; transfer_id?: string | null; supplier_name?: string | null;
  vehicle_plate?: string | null; driver_name?: string | null; driver_phone?: string | null; delivery_note_no?: string | null; note?: string | null; at?: string;
}
export interface VisitorInPayload {
  op_id?: string; id: string; project_id: string; name: string; company?: string | null; host_id?: string | null; host_name?: string | null; purpose: string;
  id_number?: string | null; phone?: string | null; vehicle_plate?: string | null; badge_no?: string | null; induction_done?: boolean; briefing_ack: boolean;
  ppe_issued?: string | null; at?: string;
}
export interface VisitorOutPayload { op_id?: string; visitor_id: string; note?: string | null; at?: string }

/** Who may work the gate screens (server rules in app.gate_roles_ok / require_role). */
export const GATE_CHECKIN_ROLES = ['security', 'store_keeper', 'coordinator', 'manager', 'admin'];
export const VISITOR_ROLES = ['security', 'coordinator', 'manager', 'admin'];
export const GATE_LIST_ROLES = ['security', 'store_keeper', 'coordinator', 'manager', 'admin', 'procurement', 'site_engineer', 'office_engineer'];
export const GATE_REPORT_ROLES = ['security', 'store_keeper', 'coordinator', 'manager', 'admin'];

// ---------------------------------------------------------------- handover
export type SystemCategory = 'lift' | 'generator' | 'pump' | 'fire' | 'electrical' | 'plumbing' | 'hvac' | 'water_treatment' | 'security' | 'solar' | 'other';
export type SystemStatus = 'installed' | 'testing' | 'tested' | 'commissioned' | 'handed_over';
export interface CommissioningSystem {
  id: string; project_id: string; number: string; name: string; category: SystemCategory; block_id: string | null; level_id: string | null; zone_id: string | null;
  location_text: string | null; manufacturer: string | null; model: string | null; serial_no: string | null; supplier_id: string | null; subcontractor_id: string | null;
  responsible_name: string | null; status: SystemStatus; installed_on: string | null; commissioned_on: string | null; handed_over_on: string | null;
  warranty_months: number | null; warranty_starts_on: string | null; warranty_expires_on: string | null; notes: string | null; created_at: string;
}
export type TestResult = 'pending' | 'passed' | 'passed_with_remarks' | 'failed';
export interface CommissioningTest {
  id: string; project_id: string; system_id: string; number: string; title: string; procedure: string | null; required_witnesses: string | null;
  planned_on: string | null; performed_on: string | null; result: TestResult; readings: string | null; remarks: string | null; witnessed_by: string | null;
  evidence_path: string | null; retest_of: string | null; recorded_by: string | null; created_at: string;
}
export type PackItemKind = 'accepted_work' | 'open_defects' | 'keys' | 'meter_readings' | 'as_built' | 'om_manuals' | 'training' | 'warranties' | 'systems' | 'other';
export interface HandoverPack {
  id: string; project_id: string; number: string; title: string; block_id: string | null; level_id: string | null; zone_id: string | null; area_text: string | null;
  handover_to: string | null; planned_on: string | null; status: 'open' | 'handed_over' | 'cancelled'; handed_over_on: string | null; handed_over_by: string | null;
  received_by_name: string | null; override_reason: string | null; dlp_months: number; dlp_ends_on: string | null; notes: string | null; created_at: string;
}
export interface PackStatus {
  pack_id: string; status: HandoverPack['status'];
  items: { id: string; kind: PackItemKind; label: string; status: 'pending' | 'done' | 'not_applicable'; detail: string | null; evidence_path: string | null;
    done_by: string | null; done_at: string | null; blocked: boolean }[];
  open_snags: number; open_ncrs: number; systems_total: number; systems_not_commissioned: number; items_outstanding: number; ready: boolean;
}
export type ClaimStatus = 'reported' | 'acknowledged' | 'in_repair' | 'repaired' | 'verified' | 'rejected' | 'closed';
export interface WarrantyClaim {
  id: string; project_id: string; number: string; system_id: string | null; pack_id: string | null; block_id: string | null; level_id: string | null;
  location_text: string | null; defect: string; reported_by_name: string | null; reported_on: string; priority: 'normal' | 'urgent';
  responsible_type: 'own' | 'subcontractor' | 'supplier'; subcontractor_id: string | null; supplier_id: string | null; responsible_name: string | null;
  owner_id: string | null; response_due: string; repair_due: string; status: ClaimStatus; acknowledged_on: string | null; repaired_on: string | null;
  repair_note: string | null; verified_by: string | null; verified_on: string | null; verification_note: string | null; rejected_reason: string | null;
  /** null unless the reader may see prices (v_warranty_claims). */
  repair_cost: number | null; recovery_status: 'none' | 'to_recover' | 'recovered' | 'waived'; recovered_amount: number | null;
  evidence_path: string | null; created_by: string; created_at: string; is_overdue: boolean;
}

export const SYSTEM_CATEGORY_LABEL: Record<SystemCategory, string> = {
  lift: 'Lift', generator: 'Generator', pump: 'Pump', fire: 'Fire alarm & fighting', electrical: 'Electrical', plumbing: 'Plumbing & drainage',
  hvac: 'Ventilation & AC', water_treatment: 'Water treatment', security: 'Security & CCTV', solar: 'Solar', other: 'Other',
};
export const SYSTEM_STATUS_LABEL: Record<SystemStatus, string> = {
  installed: 'Installed', testing: 'Being tested', tested: 'Tests passed', commissioned: 'Commissioned', handed_over: 'Handed over',
};
export const TEST_RESULT_LABEL: Record<TestResult, string> = { pending: 'Not done yet', passed: 'Passed', passed_with_remarks: 'Passed with remarks', failed: 'Failed' };
export const CLAIM_STATUS_LABEL: Record<ClaimStatus, string> = {
  reported: 'Reported', acknowledged: 'Acknowledged', in_repair: 'Being repaired', repaired: 'Repaired — to verify', verified: 'Verified',
  rejected: 'Rejected', closed: 'Closed',
};
export const HANDOVER_EDIT_ROLES = ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'];
export const HANDOVER_PACK_ROLES = ['office_engineer', 'coordinator', 'manager', 'admin'];
export const HANDOVER_DECIDE_ROLES = ['coordinator', 'manager', 'admin'];
/** Internal staff who can open the handover register (external accounts and clients cannot). */
export const HANDOVER_VIEW_ROLES = ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin', 'store_keeper', 'procurement', 'finance'];
