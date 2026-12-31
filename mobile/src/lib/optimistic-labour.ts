// Optimistic local apply for the labour admin outbox RPCs (contract-labour.ts, 20261230000080_labour_admin.sql):
// leave recorded, crew rosters planned and site requests raised offline. Numbers come from the server ("pending"
// until the next sync); the server re-checks every worker (active, inducted, not on leave, one crew per day).
import type { CrewRoster, CrewRosterLine, RpcMapLabour, SiteAdminRequest, WorkerLeave } from './contract-labour';
import { get, getDb, list, putPending, type Row } from './db';
import { myId } from './me';

export type RpcMapLabourApp = Pick<RpcMapLabour, 'save_leave' | 'save_roster' | 'save_site_request' | 'site_request_action'>;
type Name = keyof RpcMapLabourApp;
const NAMES: Record<Name, true> = { save_leave: true, save_roster: true, save_site_request: true, site_request_action: true };
export const LABOUR_RPCS = new Set<string>(Object.keys(NAMES));

const lineId = (rosterId: string, workerId: string) => `local:${rosterId}:${workerId}`;
const days = (from: string, to: string) => Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400_000) + 1;

export function applyOptimisticLabour<N extends Name>(rpc: N, payload: RpcMapLabourApp[N], op: string): void {
  const t = new Date().toISOString();
  if (rpc === 'save_leave') {
    const x = payload as RpcMapLabourApp['save_leave'];
    const cur = get<WorkerLeave>('worker_leave', x.id);
    const to = x.to_date ?? x.from_date;
    const row: WorkerLeave = {
      id: x.id, project_id: x.project_id, number: cur?.number ?? 'pending', worker_id: x.worker_id, leave_type: x.leave_type, from_date: x.from_date,
      to_date: to, days: days(x.from_date, to), reason: x.reason ?? null, status: 'requested', requested_by: cur?.requested_by ?? myId(),
      decided_by: null, decided_at: null, decision_comment: null, created_at: cur?.created_at ?? t, updated_at: t,
    };
    putPending('worker_leave', row as unknown as Row, op);
  } else if (rpc === 'save_roster') {
    const x = payload as RpcMapLabourApp['save_roster'];
    // one roster per crew and day: reuse the local one when the phone already has it
    const same = list<CrewRoster>('crew_rosters', { project: x.project_id }).find((r) => r.crew_id === x.crew_id && r.work_date === x.work_date);
    const id = same?.id ?? x.id;
    const row: CrewRoster = {
      id, project_id: x.project_id, crew_id: x.crew_id, work_date: x.work_date, task_id: x.task_id ?? null, note: x.note ?? null,
      workers: x.lines.length, planned_by: myId(), created_at: same?.created_at ?? t, updated_at: t,
    };
    putPending('crew_rosters', row as unknown as Row, op);
    const keep = new Set(x.lines.map((l) => lineId(id, l.worker_id)));
    const d = getDb();
    for (const r of d.getAllSync<{ pk: string; json: string }>('SELECT pk, json FROM rows WHERE tbl = ? AND parent = ? AND deleted = 0', ['crew_roster_lines', id])) {
      if (keep.has(r.pk)) continue;
      const { _pending: _, ...old } = JSON.parse(r.json) as Row & { _pending?: string };
      putPending('crew_roster_lines', { ...old, deleted_at: t }, op, r.pk);
    }
    for (const l of x.lines) {
      const line: CrewRosterLine = { id: lineId(id, l.worker_id), roster_id: id, project_id: x.project_id, worker_id: l.worker_id, work_date: x.work_date,
        planned_ot_hours: l.planned_ot_hours ?? 0, updated_at: t };
      putPending('crew_roster_lines', line as unknown as Row, op);
    }
  } else if (rpc === 'save_site_request') {
    const x = payload as RpcMapLabourApp['save_site_request'];
    const cur = get<SiteAdminRequest>('site_admin_requests', x.id);
    const row: SiteAdminRequest = {
      id: x.id, project_id: x.project_id, number: cur?.number ?? 'pending', category: x.category, title: x.title, details: x.details ?? null,
      qty: x.qty ?? null, needed_by: x.needed_by ?? null, priority: x.priority ?? 'normal', owner_id: cur?.owner_id ?? null, status: 'open',
      requested_by: cur?.requested_by ?? myId(), decided_by: null, decided_at: null, decision_comment: null, done_note: null, done_at: null,
      created_at: cur?.created_at ?? t, updated_at: t,
    };
    putPending('site_admin_requests', row as unknown as Row, op);
  } else if (rpc === 'site_request_action') {
    const x = payload as RpcMapLabourApp['site_request_action'];
    const cur = get<SiteAdminRequest>('site_admin_requests', x.request_id);
    if (!cur) return;
    const { _pending: _, ...rest } = cur as SiteAdminRequest & { _pending?: string };
    const status = x.action === 'start' ? 'in_progress' : x.action === 'done' ? 'done' : x.action === 'cancel' ? 'cancelled'
      : x.action === 'approve' ? 'approved' : x.action === 'reject' ? 'rejected' : rest.status;
    putPending('site_admin_requests', { ...rest, status, updated_at: t, ...(x.action === 'done' ? { done_note: x.comment ?? null, done_at: t } : {}) } as Row, op);
  }
}
