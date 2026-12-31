// Contract for labour administration (migration 20261230000080_labour_admin.sql, spec M17): leave & absence,
// planned crew roster vs actual attendance, payroll corrections after payment, site administration requests.
// Copy next to contract.ts in each app (npm run sync:contract).
import type { AppRole, SyncTable } from './contract';

export interface Op { op_id?: string }

export type LeaveType = 'annual' | 'sick' | 'unpaid' | 'other';
export type LeaveStatus = 'requested' | 'approved' | 'rejected' | 'cancelled';
export type CorrectionKind = 'supplementary' | 'recovery';
export type CorrectionStatus = 'submitted' | 'approved' | 'settled' | 'rejected' | 'cancelled';
export type SettleMethod = 'bank_transfer' | 'cheque' | 'cash' | 'next_payroll';
export type SiteRequestCategory = 'transport' | 'accommodation' | 'welfare' | 'ppe' | 'other';
export type SiteRequestStatus = 'open' | 'approved' | 'in_progress' | 'done' | 'rejected' | 'cancelled';
export type RosterException = 'absent' | 'unplanned' | 'overtime' | 'no_gate' | 'on_leave';

export const LEAVE_TYPES: LeaveType[] = ['annual', 'sick', 'unpaid', 'other'];
export const LEAVE_TYPE_LABELS: Record<LeaveType, string> = { annual: 'Annual leave', sick: 'Sick leave', unpaid: 'Unpaid leave', other: 'Other' };
export const LEAVE_STATUS_LABELS: Record<LeaveStatus, string> = { requested: 'To decide', approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled' };
export const CORRECTION_KIND_LABELS: Record<CorrectionKind, string> = { supplementary: 'Supplementary pay', recovery: 'Recovery (overpaid)' };
export const CORRECTION_STATUS_LABELS: Record<CorrectionStatus, string> = {
  submitted: 'To approve', approved: 'To settle', settled: 'Settled', rejected: 'Rejected', cancelled: 'Cancelled',
};
export const SETTLE_METHOD_LABELS: Record<SettleMethod, string> = {
  bank_transfer: 'Bank transfer', cheque: 'Cheque', cash: 'Cash', next_payroll: 'Taken from the next payroll',
};
export const SITE_REQUEST_CATEGORIES: SiteRequestCategory[] = ['transport', 'accommodation', 'welfare', 'ppe', 'other'];
export const SITE_REQUEST_CATEGORY_LABELS: Record<SiteRequestCategory, string> = {
  transport: 'Transport', accommodation: 'Accommodation', welfare: 'Welfare (water, toilets, first aid)', ppe: 'PPE', other: 'Other',
};
export const SITE_REQUEST_STATUS_LABELS: Record<SiteRequestStatus, string> = {
  open: 'To decide', approved: 'Approved', in_progress: 'In progress', done: 'Done', rejected: 'Rejected', cancelled: 'Cancelled',
};
export const ROSTER_EXCEPTION_LABELS: Record<RosterException, string> = {
  absent: 'Planned, not on a time card', unplanned: 'Worked, not planned', overtime: 'Overtime not on the roster',
  no_gate: 'Not checked at the gate', on_leave: 'On approved leave',
};

export interface WorkerLeave {
  id: string; project_id: string; number: string; worker_id: string; leave_type: LeaveType; from_date: string; to_date: string; days: number;
  reason: string | null; status: LeaveStatus; requested_by: string; decided_by: string | null; decided_at: string | null;
  decision_comment: string | null; created_at: string; updated_at: string;
}
export interface CrewRoster {
  id: string; project_id: string; crew_id: string; work_date: string; task_id: string | null; note: string | null; workers: number;
  planned_by: string | null; created_at: string; updated_at: string;
}
export interface CrewRosterLine { id: string; roster_id: string; project_id: string; worker_id: string; work_date: string; planned_ot_hours: number; updated_at: string }
export interface PayrollCorrection {
  id: string; project_id: string; number: string; payroll_id: string; worker_id: string; kind: CorrectionKind; work_date: string | null;
  days: number; ot_hours: number; amount: number; tax_pct: number; tax: number; net: number; reason: string; status: CorrectionStatus;
  prepared_by: string; approved_by: string | null; approved_at: string | null; settled_by: string | null; settled_at: string | null;
  settle_method: SettleMethod | null; settle_ref: string | null; settle_date: string | null; decision_comment: string | null;
  created_at: string; updated_at: string;
}
export interface SiteAdminRequest {
  id: string; project_id: string; number: string; category: SiteRequestCategory; title: string; details: string | null; qty: number | null;
  needed_by: string | null; priority: 'normal' | 'urgent'; owner_id: string | null; status: SiteRequestStatus; requested_by: string;
  decided_by: string | null; decided_at: string | null; decision_comment: string | null; done_note: string | null; done_at: string | null;
  created_at: string; updated_at: string;
}

/** get_roster_compare */
export interface RosterCompareRow {
  worker_id: string; badge_no: string | null; full_name: string; trade_name: string | null; planned_crew: string | null; planned_ot: number | null;
  worked_crew: string | null; time_card: string | null; card_status: string | null; day_value: number | null; ot_hours: number | null;
  gate_at: string | null; leave: { type: LeaveType; number: string } | null; exceptions: RosterException[];
}
export interface RosterCompare {
  date: string; rosters: number; gate_in_use: boolean; rows: RosterCompareRow[];
  counts: Record<'planned' | 'worked' | RosterException, number>;
}

export interface SaveLeavePayload extends Op {
  id: string; project_id: string; worker_id: string; leave_type: LeaveType; from_date: string; to_date?: string; reason?: string;
}
export interface LeaveActionPayload extends Op { leave_id: string; action: 'approve' | 'reject' | 'cancel'; comment?: string }
export interface SaveRosterPayload extends Op {
  id: string; project_id: string; crew_id: string; work_date: string; task_id?: string | null; note?: string;
  lines: { worker_id: string; planned_ot_hours?: number }[];
}
export interface SavePayrollCorrectionPayload extends Op {
  id: string; project_id: string; payroll_id: string; worker_id: string; kind: CorrectionKind; work_date?: string | null;
  days?: number; ot_hours?: number; amount?: number | null; reason: string;
}
export interface PayrollCorrectionActionPayload extends Op {
  correction_id: string; action: 'approve' | 'reject' | 'cancel' | 'settle'; comment?: string;
  settle_method?: SettleMethod; settle_ref?: string; settle_date?: string;
}
export interface SaveSiteRequestPayload extends Op {
  id: string; project_id: string; category: SiteRequestCategory; title: string; details?: string; qty?: number | null;
  needed_by?: string | null; priority?: 'normal' | 'urgent';
}
export interface SiteRequestActionPayload extends Op {
  request_id: string; action: 'approve' | 'reject' | 'start' | 'done' | 'cancel' | 'assign'; owner_id?: string; comment?: string;
}

export interface RpcMapLabour {
  save_leave: SaveLeavePayload;                                 // → { ok, id, number, status, days, time_cards }
  leave_action: LeaveActionPayload;                             // → { ok, id, status, time_cards, roster_days_removed }
  save_roster: SaveRosterPayload;                               // → { ok, id, workers }
  save_payroll_correction: SavePayrollCorrectionPayload;        // → { ok, id, number, status, amount, tax, net }
  payroll_correction_action: PayrollCorrectionActionPayload;    // → { ok, id, status }
  save_site_request: SaveSiteRequestPayload;                    // → { ok, id, number, status }
  site_request_action: SiteRequestActionPayload;                // → { ok, id, status }
}
/** Read RPC (no op_id): get_roster_compare {project_id, work_date} → RosterCompare. */

/** Tables synced to the phone (no pay data: corrections stay on the web). */
export const SYNC_TABLES_LABOUR: SyncTable[] = [
  { name: 'worker_leave', pk: ['id'] },
  { name: 'crew_rosters', pk: ['id'] },
  { name: 'crew_roster_lines', pk: ['id'] },
  { name: 'site_admin_requests', pk: ['id'] },
];

// ---------------------------------------------------------------------------
// Permissions (the server re-checks each one)
// ---------------------------------------------------------------------------
export type LabourAction = 'leave.request' | 'leave.decide' | 'roster.plan' | 'correction.prepare' | 'correction.approve' | 'correction.settle'
  | 'correction.view' | 'request.raise' | 'request.decide';
const LABOUR_PERMS: Record<LabourAction, AppRole[]> = {
  'leave.request': ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
  'leave.decide': ['office_engineer', 'coordinator', 'manager', 'admin'],
  'roster.plan': ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
  'correction.prepare': ['office_engineer', 'coordinator', 'admin'],
  'correction.approve': ['coordinator', 'manager', 'admin'],
  'correction.settle': ['finance', 'admin'],
  'correction.view': ['office_engineer', 'coordinator', 'manager', 'finance', 'admin'],
  'request.raise': ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'security', 'finance', 'admin'],
  'request.decide': ['coordinator', 'manager', 'admin'],
};
export const canLabour = (role: AppRole | null | undefined, a: LabourAction) => !!role && LABOUR_PERMS[a].includes(role);
