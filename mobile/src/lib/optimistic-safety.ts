// Optimistic local apply for the safety outbox RPCs (contract-safety.ts, 20261230000040_safety.sql): stop-work, corrective
// actions, observations and safety walks recorded offline. Numbers come from the server ("pending" until the next sync);
// rows are replaced by the server copies on pull. The server re-checks every rule (who may lift, verify…).
import {
  type HseAction, type RpcMapSafety, type SafetyObservation, type SafetyWalk, type StopWorkOrder,
} from './contract-safety';
import { get, putPending, type Row } from './db';
import { myId } from './me';

type Name = keyof RpcMapSafety;
const NAMES: Record<Name, true> = {
  raise_stop_work: true, stop_work_action: true, save_hse_action: true, hse_action_update: true, report_observation: true,
  observation_action: true, save_safety_walk: true,
};
export const SAFETY_RPCS = new Set<string>(Object.keys(NAMES));

const PENDING_NO = 'pending';

function patch<T extends object>(tbl: string, id: string, changes: Partial<T>, op: string) {
  const cur = get<T>(tbl, id);
  if (!cur) return;
  const { _pending: _, ...rest } = cur as T & { _pending?: string };
  putPending(tbl, { ...rest, ...changes, updated_at: new Date().toISOString() } as Row, op);
}

export function applyOptimisticSafety<N extends Name>(rpc: N, payload: RpcMapSafety[N], op: string): void {
  const t = new Date().toISOString();
  switch (rpc) {
    case 'raise_stop_work': {
      const x = payload as RpcMapSafety['raise_stop_work'];
      if (get<StopWorkOrder>('stop_work_orders', x.id)) return;
      const row: StopWorkOrder = {
        id: x.id, project_id: x.project_id, number: x.number ?? PENDING_NO, scope: x.scope, block_id: x.block_id ?? null, level_id: x.level_id ?? null,
        zone_id: x.zone_id ?? null, element_id: x.element_id ?? null, task_id: x.task_id ?? null, location_text: x.location_text ?? null,
        category: x.category ?? 'unsafe_condition', reason: x.reason, restart_conditions: x.restart_conditions ?? null, status: 'active',
        raised_by: myId(), raised_at: t, lift_requested_by: null, lift_requested_at: null, lift_request_note: null, decided_note: null,
        lifted_by: null, lifted_at: null, lift_note: null, created_at: t, updated_at: t,
      };
      putPending('stop_work_orders', row as unknown as Row, op);
      break;
    }
    case 'stop_work_action': {
      const x = payload as RpcMapSafety['stop_work_action'];
      patch<StopWorkOrder>('stop_work_orders', x.stop_id, x.action === 'request_lift'
        ? { status: 'lift_requested', lift_requested_by: myId(), lift_requested_at: t, lift_request_note: x.note }
        : x.action === 'lift' ? { status: 'lifted', lifted_by: myId(), lifted_at: t, lift_note: x.note }
        : x.action === 'decline' ? { status: 'active', decided_note: x.note }
        : { status: 'cancelled', lifted_by: myId(), lifted_at: t, lift_note: x.note }, op);
      break;
    }
    case 'save_hse_action': {
      const x = payload as RpcMapSafety['save_hse_action'];
      const cur = get<HseAction>('hse_actions', x.id);
      const row: HseAction = {
        id: x.id, project_id: x.project_id, number: cur?.number ?? x.number ?? PENDING_NO, source_type: x.source_type ?? cur?.source_type ?? 'other',
        source_id: x.source_id ?? cur?.source_id ?? null, title: x.title, description: x.description ?? null, priority: x.priority ?? 'medium',
        owner: x.owner ?? null, due_date: x.due_date ?? null, status: cur?.status ?? 'open', done_note: null, done_by: null, done_at: null,
        verify_note: null, verified_by: null, verified_at: null, last_reminded_on: null, created_by: cur?.created_by ?? myId(),
        created_at: cur?.created_at ?? t, updated_at: t,
      };
      putPending('hse_actions', row as unknown as Row, op);
      break;
    }
    case 'hse_action_update': {
      const x = payload as RpcMapSafety['hse_action_update'];
      patch<HseAction>('hse_actions', x.action_id, x.action === 'done'
        ? { status: 'done', done_note: x.note ?? null, done_by: myId(), done_at: t }
        : x.action === 'verify' ? { status: 'verified', verified_by: myId(), verified_at: t, verify_note: x.note ?? null }
        : x.action === 'reopen' ? { status: 'open', verify_note: x.note ?? null, done_at: null }
        : { status: 'cancelled', verify_note: x.note ?? null }, op);
      break;
    }
    case 'report_observation': {
      const x = payload as RpcMapSafety['report_observation'];
      if (get<SafetyObservation>('safety_observations', x.id)) return;
      const row: SafetyObservation = {
        id: x.id, project_id: x.project_id, number: x.number ?? PENDING_NO, kind: x.kind, risk: x.risk ?? 'medium', description: x.description,
        location_text: x.location_text ?? null, element_id: x.element_id ?? null, immediate_action: x.immediate_action ?? null,
        status: x.kind === 'good_practice' ? 'closed' : 'open', action_id: null, close_note: null, closed_by: null, closed_at: null,
        observed_at: x.observed_at ?? t, reported_by: myId(), created_at: t, updated_at: t,
      };
      putPending('safety_observations', row as unknown as Row, op);
      break;
    }
    case 'observation_action': {
      const x = payload as RpcMapSafety['observation_action'];
      patch<SafetyObservation>('safety_observations', x.observation_id, x.action === 'close'
        ? { status: 'closed', close_note: x.note ?? null, closed_by: myId(), closed_at: t }
        : { status: 'action', action_id: x.action_id ?? null }, op);
      break;
    }
    case 'save_safety_walk': {
      const x = payload as RpcMapSafety['save_safety_walk'];
      const cur = get<SafetyWalk>('safety_walks', x.id);
      const ok = x.items.filter((i) => i.result === 'ok').length;
      const issues = x.items.filter((i) => i.result === 'issue').length;
      const row: SafetyWalk = {
        id: x.id, project_id: x.project_id, number: cur?.number ?? x.number ?? PENDING_NO, walk_date: x.walk_date, area: x.area ?? null, items: x.items,
        ok_count: ok, issue_count: issues, score_pct: ok + issues ? Math.round((1000 * ok) / (ok + issues)) / 10 : null, notes: x.notes ?? null,
        created_by: cur?.created_by ?? myId(), created_at: cur?.created_at ?? t, updated_at: t,
      };
      putPending('safety_walks', row as unknown as Row, op);
      break;
    }
  }
}
