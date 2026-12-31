// Safety (M20) contract — migration 20261230000040_safety.sql. Shared by web and mobile (npm run sync:contract copies it).
// Stop-work orders, corrective actions, safety observations, safety walks, safety officers and injury details
// (hse_incident_private: HSE authority and the reporter only, never synced to phones).
import type { AppRole, SyncTable } from './contract';

type Op = { op_id?: string };

export type StopScope = 'project' | 'block' | 'level' | 'zone' | 'element' | 'task';
export type StopCategory = 'unsafe_condition' | 'unsafe_act' | 'quality' | 'environmental' | 'permit' | 'other';
export type StopStatus = 'active' | 'lift_requested' | 'lifted' | 'cancelled';
export type ActionSource = 'incident' | 'observation' | 'walk' | 'stop_work' | 'inspection' | 'other';
export type ActionPriority = 'low' | 'medium' | 'high';
export type ActionStatus = 'open' | 'done' | 'verified' | 'cancelled';
export type ObservationKind = 'unsafe_act' | 'unsafe_condition' | 'good_practice' | 'environmental';
export type ObservationStatus = 'open' | 'action' | 'closed';
export type WalkResult = 'ok' | 'issue' | 'na';

export interface StopWorkOrder {
  id: string; project_id: string; number: string; scope: StopScope; block_id: string | null; level_id: string | null; zone_id: string | null;
  element_id: string | null; task_id: string | null; location_text: string | null; category: StopCategory; reason: string;
  restart_conditions: string | null; status: StopStatus; raised_by: string; raised_at: string; lift_requested_by: string | null;
  lift_requested_at: string | null; lift_request_note: string | null; decided_note: string | null; lifted_by: string | null;
  lifted_at: string | null; lift_note: string | null; created_at: string; updated_at: string; _pending?: string;
}
export interface HseAction {
  id: string; project_id: string; number: string; source_type: ActionSource; source_id: string | null; title: string; description: string | null;
  priority: ActionPriority; owner: string | null; due_date: string | null; status: ActionStatus; done_note: string | null; done_by: string | null;
  done_at: string | null; verify_note: string | null; verified_by: string | null; verified_at: string | null; last_reminded_on: string | null;
  created_by: string; created_at: string; updated_at: string; _pending?: string;
}
export interface SafetyObservation {
  id: string; project_id: string; number: string; kind: ObservationKind; risk: ActionPriority; description: string; location_text: string | null;
  element_id: string | null; immediate_action: string | null; status: ObservationStatus; action_id: string | null; close_note: string | null;
  closed_by: string | null; closed_at: string | null; observed_at: string; reported_by: string; created_at: string; updated_at: string; _pending?: string;
}
export interface WalkItem { text: string; result: WalkResult; note?: string }
export interface SafetyWalk {
  id: string; project_id: string; number: string; walk_date: string; area: string | null; items: WalkItem[]; ok_count: number; issue_count: number;
  score_pct: number | null; notes: string | null; created_by: string; created_at: string; updated_at: string; _pending?: string;
}
export interface SafetyOfficer { id: string; project_id: string; user_id: string; appointed_by: string | null; appointed_at: string }
export interface IncidentPrivate {
  incident_id: string; project_id: string; injured_name: string | null; injured_trade: string | null;
  injured_party: 'own' | 'subcontractor' | 'visitor' | 'public' | null; body_part: string | null;
}

// ---------------------------------------------------------------------------
// Payloads (outbox RPCs)
// ---------------------------------------------------------------------------
export interface RaiseStopWorkPayload extends Op {
  id: string; project_id: string; number?: string; scope: StopScope; block_id?: string; level_id?: string; zone_id?: string; element_id?: string;
  task_id?: string; location_text?: string; category?: StopCategory; reason: string; restart_conditions?: string;
}
export interface StopWorkActionPayload extends Op { stop_id: string; action: 'request_lift' | 'lift' | 'decline' | 'cancel'; note: string }
export interface SaveHseActionPayload extends Op {
  id: string; project_id: string; number?: string; title: string; description?: string; source_type?: ActionSource; source_id?: string;
  priority?: ActionPriority; owner?: string; due_date?: string;
}
export interface HseActionUpdatePayload extends Op { action_id: string; action: 'done' | 'verify' | 'reopen' | 'cancel'; note?: string }
export interface ReportObservationPayload extends Op {
  id: string; project_id: string; number?: string; kind: ObservationKind; risk?: ActionPriority; description: string; location_text?: string;
  element_id?: string; immediate_action?: string; observed_at?: string;
}
export interface ObservationActionPayload extends Op {
  observation_id: string; action: 'close' | 'to_action'; note?: string; title?: string; owner?: string; due_date?: string; action_id?: string;
}
export interface SaveSafetyWalkPayload extends Op {
  id: string; project_id: string; number?: string; walk_date: string; area?: string; items: WalkItem[]; notes?: string;
}

export interface RpcMapSafety {
  raise_stop_work: RaiseStopWorkPayload;           // → { ok, id, number, status }
  stop_work_action: StopWorkActionPayload;         // → { ok, id, number, status }
  save_hse_action: SaveHseActionPayload;           // → { ok, id, number, status }
  hse_action_update: HseActionUpdatePayload;       // → { ok, id, number, status }
  report_observation: ReportObservationPayload;    // → { ok, id, number, status }
  observation_action: ObservationActionPayload;    // → { ok, id, number, status, action_id }
  save_safety_walk: SaveSafetyWalkPayload;         // → { ok, id, number, issues, score_pct }
}

/** Tables synced to the phone (no injury details, no money). */
export const SYNC_TABLES_SAFETY: SyncTable[] = [
  { name: 'stop_work_orders', pk: ['id'] },
  { name: 'hse_actions', pk: ['id'] },
  { name: 'safety_observations', pk: ['id'] },
  { name: 'safety_walks', pk: ['id'] },
  { name: 'project_safety_officers', pk: ['id'] },
];

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------
export const STOP_SCOPE_LABELS: Record<StopScope, string> = {
  project: 'Whole site', block: 'Block', level: 'Level', zone: 'Zone', element: 'Element', task: 'Schedule task',
};
export const STOP_CATEGORY_LABELS: Record<StopCategory, string> = {
  unsafe_condition: 'Unsafe condition', unsafe_act: 'Unsafe act', quality: 'Quality hold', environmental: 'Environmental', permit: 'No / expired permit', other: 'Other',
};
export const STOP_STATUS_LABELS: Record<StopStatus, string> = {
  active: 'Work stopped', lift_requested: 'Lift requested', lifted: 'Lifted', cancelled: 'Cancelled',
};
export const ACTION_STATUS_LABELS: Record<ActionStatus, string> = { open: 'Open', done: 'Done — to verify', verified: 'Verified', cancelled: 'Cancelled' };
export const ACTION_SOURCE_LABELS: Record<ActionSource, string> = {
  incident: 'Incident', observation: 'Observation', walk: 'Safety walk', stop_work: 'Stop-work', inspection: 'Inspection', other: 'Other',
};
export const PRIORITY_LABELS: Record<ActionPriority, string> = { low: 'Low', medium: 'Medium', high: 'High' };
export const OBSERVATION_KIND_LABELS: Record<ObservationKind, string> = {
  unsafe_condition: 'Unsafe condition', unsafe_act: 'Unsafe act', good_practice: 'Good practice', environmental: 'Environmental',
};
export const OBSERVATION_STATUS_LABELS: Record<ObservationStatus, string> = { open: 'Open', action: 'Action raised', closed: 'Closed' };

/** Default site safety walk checklist (Ethiopian building sites). */
export const WALK_CHECKLIST: string[] = [
  'PPE worn (helmet, boots, vest)',
  'Edge protection and guard rails',
  'Scaffolds tagged and complete',
  'Openings and shafts covered',
  'Ladders secured',
  'Excavations shored and barricaded',
  'Housekeeping and access routes clear',
  'Electrical cables and boards safe',
  'Fire extinguishers in place',
  'First aid box stocked',
  'Lifting gear and crane checked',
  'Rebar starters capped',
];

// ---------------------------------------------------------------------------
// Permissions (the server re-checks each one). The HSE authority (lift, verify, follow up, see injury details) is
// coordinator / manager / admin plus the project's named safety officers — check isHseAuthority().
// ---------------------------------------------------------------------------
export type SafetyAction = 'stop.raise' | 'observation.report' | 'action.create' | 'walk.record' | 'officer.appoint';
const INTERNAL: AppRole[] = ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'security', 'finance', 'admin'];
export const SAFETY_PERMS: Record<SafetyAction, AppRole[]> = {
  'stop.raise': [...INTERNAL, 'architect', 'consultant', 'supervisor'],
  'observation.report': [...INTERNAL, 'architect', 'consultant', 'supervisor'],
  'action.create': ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
  'walk.record': ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
  'officer.appoint': ['manager', 'admin'],
};
export const canSafety = (role: AppRole | null | undefined, a: SafetyAction) => !!role && SAFETY_PERMS[a].includes(role);
export const isHseAuthority = (role: AppRole | null | undefined, userId: string | null | undefined, officers: { user_id: string }[]) =>
  !!role && (role === 'coordinator' || role === 'manager' || role === 'admin' || (!!userId && officers.some((o) => o.user_id === userId)));

export const stopInForce = (s: Pick<StopWorkOrder, 'status'>) => s.status === 'active' || s.status === 'lift_requested';
export const actionOverdue = (a: Pick<HseAction, 'status' | 'due_date'>, today: string) => a.status === 'open' && !!a.due_date && a.due_date < today;
