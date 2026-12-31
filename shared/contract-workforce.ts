// Contract for the workforce module (migration 20261223000040_workforce.sql): worker register (badge, status,
// induction, certificates per trade), gate check by ID-card QR / badge, crews and crew time cards → payroll.
// Copy next to contract.ts in each app (npm run sync:contract).
import type { AppRole, SyncTable } from './contract';

export interface Op { op_id?: string }

export type WorkerStatus = 'active' | 'suspended' | 'left';
export type SiteStatus = 'allowed' | 'inactive' | 'not_inducted' | 'cert_missing' | 'cert_expired' | 'unknown';
export type TimeCardStatus = 'submitted' | 'approved' | 'returned';

/** Keep in step with app.cert_types() in the migration. */
export const CERT_TYPES = ['welding', 'electrical', 'equipment_operator', 'crane_operator', 'rigging', 'scaffolding', 'working_at_height',
  'first_aid', 'driving_licence', 'confined_space', 'other'] as const;
export type CertType = (typeof CERT_TYPES)[number];
export const CERT_LABELS: Record<CertType, string> = {
  welding: 'Welding', electrical: 'Electrical', equipment_operator: 'Equipment operator', crane_operator: 'Crane operator', rigging: 'Rigging & slinging',
  scaffolding: 'Scaffolding', working_at_height: 'Working at height', first_aid: 'First aid', driving_licence: 'Driving licence',
  confined_space: 'Confined space', other: 'Other',
};
export const WORKER_STATUS_LABELS: Record<WorkerStatus, string> = { active: 'Active', suspended: 'Suspended', left: 'Left the project' };
export const SITE_STATUS_LABELS: Record<SiteStatus, string> = {
  allowed: 'Allowed on site', inactive: 'Not active', not_inducted: 'No induction', cert_missing: 'Certificate missing',
  cert_expired: 'Certificate expired', unknown: 'Unknown',
};
export const TIME_CARD_STATUS_LABELS: Record<TimeCardStatus, string> = { submitted: 'To approve', approved: 'Approved', returned: 'Returned' };
/** Quick picks for the site induction (the recorder ticks what was covered). */
export const INDUCTION_TOPICS = [
  'Site rules & working hours', 'PPE (helmet, boots, vest)', 'Emergency exits & assembly point', 'First aid & reporting injuries',
  'Working at height', 'Excavations', 'Electrical safety', 'Housekeeping', 'Khat, alcohol & fitness for work', 'Gate & material control',
];

/** labour_workers register columns (pay columns in contract-payments.ts LabourWorker). */
export interface WorkerRegisterFields {
  badge_no: string | null; status: WorkerStatus; status_reason: string | null; joined_on: string | null;
  emergency_name: string | null; emergency_phone: string | null;
}
/** v_worker_roster — no pay or personal data; for pickers and phones. */
export interface RosterWorker {
  id: string; project_id: string; badge_no: string | null; full_name: string; trade_id: string | null; trade_name: string | null;
  status: WorkerStatus; is_active: boolean; inducted_until: string | null; inducted: boolean; required_certs: string[];
  cert_expires_on: string | null; certs_missing: string[]; updated_at: string;
}
export interface WorkerInduction {
  id: string; project_id: string; worker_id: string; inducted_on: string; valid_until: string | null; presenter_name: string | null;
  topics: string[]; notes: string | null; recorded_by: string | null; created_at: string; updated_at: string;
}
export interface WorkerCertificate {
  id: string; project_id: string; worker_id: string; cert_type: CertType; title: string | null; cert_no: string | null; issuer: string | null;
  issued_on: string | null; expires_on: string | null; notes: string | null; recorded_by: string | null; created_at: string; updated_at: string;
  deleted_at: string | null;
}
export interface WorkerGateScan { id: string; project_id: string; worker_id: string; scanned_at: string; scanned_by: string | null; how: 'qr' | 'badge'; result: SiteStatus; updated_at: string }
export interface Crew {
  id: string; project_id: string; name: string; leader_worker_id: string | null; default_task_id: string | null; is_active: boolean;
  created_by: string | null; created_at: string; updated_at: string;
}
export interface CrewMember { crew_id: string; worker_id: string; project_id: string; updated_at: string }
export interface TimeCard {
  id: string; project_id: string; number: string; crew_id: string | null; work_date: string; task_id: string | null; status: TimeCardStatus;
  workers: number; man_days: number; ot_hours: number; gps_lat: number | null; gps_lng: number | null; gps_accuracy_m: number | null;
  gps_outside: boolean | null; captured_at: string | null; note: string | null; recorded_by: string; approved_by: string | null;
  approved_at: string | null; return_comment: string | null; created_at: string; updated_at: string;
}
export interface TimeCardLine {
  id: string; time_card_id: string; project_id: string; worker_id: string; work_date: string; day_value: number; ot_hours: number;
  task_id: string | null; updated_at: string;
}
export interface TaskCrewDay { project_id: string; task_id: string; work_date: string; workers: number; man_days: number; ot_hours: number; all_approved: boolean }

/** app.worker_site_status / worker_gate_check */
export interface SiteStatusResult { status: SiteStatus; reasons: string[]; warnings: string[]; inducted_until?: string | null; required_certs?: string[] }
export interface GateCheckResult {
  ok: boolean; reason?: string; status?: SiteStatus; reasons?: string[]; warnings?: string[]; on_time_card_today?: string | null;
  worker?: { id: string; full_name: string; badge_no: string | null; trade: string | null; photo_path: string | null };
}

export interface SaveWorkerProfilePayload extends Op {
  worker_id: string; badge_no?: string; joined_on?: string | null; emergency_name?: string | null; emergency_phone?: string | null;
  status?: WorkerStatus; status_reason?: string | null;
}
export interface RecordInductionPayload extends Op {
  id: string; worker_id: string; inducted_on: string; valid_until?: string | null; presenter_name?: string; topics: string[]; notes?: string;
}
export interface SaveWorkerCertificatePayload extends Op {
  id: string; worker_id: string; cert_type?: CertType; title?: string; cert_no?: string; issuer?: string; issued_on?: string | null;
  expires_on?: string | null; notes?: string; remove?: boolean;
}
export interface SetTradeCertsPayload extends Op { trade_id: string; required_certs: CertType[] }
export interface SaveCrewPayload extends Op {
  id: string; project_id: string; name: string; leader_worker_id?: string | null; default_task_id?: string | null; is_active?: boolean; member_ids?: string[];
}
export interface TimeCardLineInput { worker_id: string; day_value: 0.5 | 1; ot_hours?: number; task_id?: string | null }
export interface SaveTimeCardPayload extends Op {
  id: string; project_id: string; crew_id?: string | null; work_date: string; task_id?: string | null; note?: string;
  gps_lat?: number; gps_lng?: number; gps_accuracy_m?: number; captured_at?: string; lines: TimeCardLineInput[];
}
export interface TimeCardActionPayload extends Op { time_card_id: string; action: 'approve' | 'return'; comment?: string }
export interface WorkerGateCheckPayload { project_id: string; code?: string; badge_no?: string }
export interface TimeCardAttendancePayload { project_id: string; period_from: string; period_to: string; payroll_id?: string }
export interface TimeCardAttendanceRow { worker_id: string; work_date: string; day_value: number; ot_hours: number; task_id: string | null; time_card: string }

export interface RpcMapWorkforce {
  save_worker_profile: SaveWorkerProfilePayload;        // → { ok, id, badge_no, status }
  record_induction: RecordInductionPayload;              // → { ok, id, site_status }
  save_worker_certificate: SaveWorkerCertificatePayload; // → { ok, id, site_status }
  set_trade_certs: SetTradeCertsPayload;                 // → { ok }
  save_crew: SaveCrewPayload;                            // → { ok, id }
  save_time_card: SaveTimeCardPayload;                   // → { ok, id, number, status, workers, man_days, gps_outside }
  time_card_action: TimeCardActionPayload;               // → { ok, id, status }
}
/** Read RPCs (no op_id): worker_gate_check → GateCheckResult; get_time_card_attendance → TimeCardAttendanceRow[]. */

/** Tables synced to the phone (no pay or personal data). */
export const SYNC_TABLES_WORKFORCE: SyncTable[] = [
  { name: 'v_worker_roster', pk: ['id'] },
  { name: 'crews', pk: ['id'] },
  { name: 'crew_members', pk: ['crew_id', 'worker_id'] },
  { name: 'time_cards', pk: ['id'] },
  { name: 'time_card_lines', pk: ['id'] },
];

// ---------------------------------------------------------------------------
// Permissions (the server re-checks each one)
// ---------------------------------------------------------------------------
export type WorkforceAction = 'register.view' | 'register.edit' | 'trade.certs' | 'timecard.record' | 'timecard.approve' | 'gate.check' | 'payroll.load';
const WF_PERMS: Record<WorkforceAction, AppRole[]> = {
  'register.view': ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'finance', 'admin'],
  'register.edit': ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
  'trade.certs': ['coordinator', 'manager', 'admin'],
  'timecard.record': ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
  'timecard.approve': ['office_engineer', 'coordinator', 'manager', 'admin'],
  'gate.check': ['security', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
  'payroll.load': ['office_engineer', 'coordinator', 'admin'],
};
export const canWorkforce = (role: AppRole | null | undefined, a: WorkforceAction) => !!role && WF_PERMS[a].includes(role);

/** Site status from roster fields on a day (phones work offline; the server re-checks with app.worker_site_status). */
export function rosterStatus(w: Pick<RosterWorker, 'status' | 'inducted_until' | 'certs_missing' | 'cert_expires_on' | 'required_certs'>, onDate: string): SiteStatus {
  if (w.status !== 'active') return 'inactive';
  if (!w.inducted_until || w.inducted_until < onDate) return 'not_inducted';
  if (w.certs_missing.length) return 'cert_missing';
  if (w.required_certs.length && w.cert_expires_on && w.cert_expires_on < onDate) return 'cert_expired';
  return 'allowed';
}
