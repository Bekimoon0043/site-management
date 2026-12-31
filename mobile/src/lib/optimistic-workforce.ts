// Optimistic local apply for the workforce outbox RPCs (contract-workforce.ts, 20261223000040_workforce.sql):
// crews and crew time cards recorded offline on a shared phone. The card number comes from the server
// ("pending" until the next sync); the server re-checks every worker (inducted, active, not on another card).
import type { Crew, CrewMember, RpcMapWorkforce, TimeCard, TimeCardLine } from './contract-workforce';
import { get, getDb, list, putPending, type Row } from './db';
import { myId } from './me';

export type RpcMapWorkforceApp = Pick<RpcMapWorkforce, 'save_crew' | 'save_time_card' | 'time_card_action'>;
type Name = keyof RpcMapWorkforceApp;
const NAMES: Record<Name, true> = { save_crew: true, save_time_card: true, time_card_action: true };
export const WORKFORCE_RPCS = new Set<string>(Object.keys(NAMES));

const lineId = (cardId: string, workerId: string) => `local:${cardId}:${workerId}`;

/** Hide the children a resave replaces (marked deleted under this op, so a rejected op restores them). */
function dropChildren(tbl: string, parent: string, keep: Set<string>, op: string) {
  const d = getDb();
  const rows = d.getAllSync<{ pk: string; json: string }>('SELECT pk, json FROM rows WHERE tbl = ? AND parent = ? AND deleted = 0', [tbl, parent]);
  for (const r of rows) {
    if (keep.has(r.pk)) continue;
    const { _pending: _, ...row } = JSON.parse(r.json) as Row & { _pending?: string };
    putPending(tbl, { ...row, deleted_at: new Date().toISOString() }, op, r.pk);
  }
}

export function applyOptimisticWorkforce<N extends Name>(rpc: N, payload: RpcMapWorkforceApp[N], op: string): void {
  const t = new Date().toISOString();
  if (rpc === 'save_crew') {
    const x = payload as RpcMapWorkforceApp['save_crew'];
    const cur = get<Crew>('crews', x.id);
    const row: Crew = {
      id: x.id, project_id: x.project_id, name: x.name, leader_worker_id: x.leader_worker_id ?? null, default_task_id: x.default_task_id ?? null,
      is_active: x.is_active ?? true, created_by: cur?.created_by ?? myId(), created_at: cur?.created_at ?? t, updated_at: t,
    };
    putPending('crews', row as unknown as Row, op);
    if (x.member_ids) {
      const keep = new Set(x.member_ids.map((w) => `${x.id}|${w}`));
      dropChildren('crew_members', x.id, keep, op);
      for (const w of x.member_ids) {
        const m: CrewMember = { crew_id: x.id, worker_id: w, project_id: x.project_id, updated_at: t };
        putPending('crew_members', m as unknown as Row, op);
      }
    }
  } else if (rpc === 'save_time_card') {
    const x = payload as RpcMapWorkforceApp['save_time_card'];
    const cur = get<TimeCard>('time_cards', x.id);
    const manDays = x.lines.reduce((s, l) => s + Number(l.day_value), 0);
    const ot = x.lines.reduce((s, l) => s + Number(l.ot_hours ?? 0), 0);
    const row: TimeCard = {
      id: x.id, project_id: x.project_id, number: cur?.number ?? 'pending', crew_id: x.crew_id ?? null, work_date: x.work_date,
      task_id: x.task_id ?? null, status: 'submitted', workers: x.lines.length, man_days: manDays, ot_hours: ot,
      gps_lat: x.gps_lat ?? cur?.gps_lat ?? null, gps_lng: x.gps_lng ?? cur?.gps_lng ?? null, gps_accuracy_m: x.gps_accuracy_m ?? cur?.gps_accuracy_m ?? null,
      gps_outside: cur?.gps_outside ?? null, captured_at: x.captured_at ?? cur?.captured_at ?? t, note: x.note ?? null,
      recorded_by: cur?.recorded_by ?? myId(), approved_by: null, approved_at: null, return_comment: null, created_at: cur?.created_at ?? t, updated_at: t,
    };
    putPending('time_cards', row as unknown as Row, op);
    const keep = new Set(x.lines.map((l) => lineId(x.id, l.worker_id)));
    dropChildren('time_card_lines', x.id, keep, op);
    for (const l of x.lines) {
      const line: TimeCardLine = {
        id: lineId(x.id, l.worker_id), time_card_id: x.id, project_id: x.project_id, worker_id: l.worker_id, work_date: x.work_date,
        day_value: l.day_value, ot_hours: l.ot_hours ?? 0, task_id: l.task_id ?? x.task_id ?? null, updated_at: t,
      };
      putPending('time_card_lines', line as unknown as Row, op);
    }
  } else if (rpc === 'time_card_action') {
    const x = payload as RpcMapWorkforceApp['time_card_action'];
    const cur = get<TimeCard>('time_cards', x.time_card_id);
    if (!cur) return;
    const { _pending: _, ...rest } = cur as TimeCard & { _pending?: string };
    putPending('time_cards', {
      ...rest, status: x.action === 'approve' ? 'approved' : 'returned', updated_at: t,
      ...(x.action === 'approve' ? { approved_by: myId(), approved_at: t } : { return_comment: x.comment ?? null }),
    } as Row, op);
  }
}

/** Lines of a card, server or optimistic. */
export const cardLines = (cardId: string) => list<TimeCardLine>('time_card_lines', { parent: cardId });
