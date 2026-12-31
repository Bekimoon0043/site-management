// Optimistic local apply for the custody outbox RPCs (contract-custody.ts, 20261230000010_custody.sql): the field
// ledger row appears on the phone at once. The server decides the final status (e.g. 'held' when two phones used
// the same bags); the next pull replaces these rows.
import {
  CUSTODY_COUNTED, type CustodyAction, type CustodyLine, type CustodyMove, type CustodyMoveStatus, type RpcMapCustody,
} from './contract-custody';
import { get, list, putPending, type Row } from './db';
import { myId } from './me';

/** custody_action flattened (the outbox Payload<> type is an Omit, which would collapse the union). */
export interface CustodyActionFlat {
  op_id?: string; action: CustodyAction['action']; line_id?: string; move_id?: string; case_id?: string; qty?: number; reason?: string; note?: string;
  good_qty?: number; damaged_qty?: number; resolution?: 'found' | 'write_off' | 'accepted' | 'explained';
}
export type RpcMapCustodyApp = Pick<RpcMapCustody, 'custody_record' | 'custody_count'> & { custody_action: CustodyActionFlat };
type Name = keyof RpcMapCustodyApp;
const NAMES: Record<Name, true> = { custody_record: true, custody_action: true, custody_count: true };
export const CUSTODY_RPCS = new Set<string>(Object.keys(NAMES));

type Loc = { block_id: string | null; level_id: string | null; zone_id: string | null };
const same = (a: Loc, b: Loc) => (a.block_id ?? null) === (b.block_id ?? null) && (a.level_id ?? null) === (b.level_id ?? null) && (a.zone_id ?? null) === (b.zone_id ?? null);

/** Book balance of one holder × material × location from the local ledger (pending entries included). */
export function custodyFree(projectId: string, holderId: string, specId: string, loc: Loc): number {
  return list<CustodyMove>('custody_moves', { project: projectId })
    .filter((m) => m.holder_id === holderId && m.material_spec_id === specId && same(m, loc)
      && (CUSTODY_COUNTED.includes(m.status) || (m.status === 'pending' && Number(m.qty) < 0)))
    .reduce((s, m) => s + Number(m.qty), 0);
}

const base = (t: string) => ({
  task_id: null, boq_item_id: null, mr_line_id: null, custody_line_id: null, declared_qty: null, store_id: null, peer_move_id: null,
  to_holder_id: null, case_id: null, mrn_id: null, cause: null, note: null, evidence_path: null, decided_by: null, decided_at: null,
  decision_note: null, recorded_by: myId(), recorded_at: t, created_at: t, updated_at: t, event_at: t,
});

export function applyOptimisticCustody<N extends Name>(rpc: N, payload: RpcMapCustodyApp[N], op: string): void {
  const t = new Date().toISOString();
  if (rpc === 'custody_record') {
    const x = payload as RpcMapCustodyApp['custody_record'];
    const holder = x.holder_id ?? myId();
    const loc: Loc = { block_id: x.block_id ?? null, level_id: x.level_id ?? null, zone_id: x.zone_id ?? null };
    const free = custodyFree(x.project_id, holder, x.material_spec_id, loc);
    const over = x.qty > free + 0.0005;
    const kind = x.kind === 'transfer' ? 'transfer_out' : x.kind;
    const status: CustodyMoveStatus = over ? 'held'
      : x.kind === 'use' ? 'reported' : x.kind === 'return' || x.kind === 'transfer' ? 'in_transit' : 'pending';
    const row: CustodyMove = {
      ...base(t), id: x.id, project_id: x.project_id, holder_id: holder, material_spec_id: x.material_spec_id, ...loc,
      element_id: x.kind === 'use' ? x.element_id ?? null : x.to_element_id ?? null, kind, qty: -x.qty, status,
      declared_qty: x.kind === 'return' || x.kind === 'transfer' ? x.qty : null, store_id: x.store_id ?? null,
      to_holder_id: x.kind === 'transfer' ? x.to_holder_id ?? holder : null, cause: x.cause ?? null, note: x.note ?? null,
      event_at: x.event_at ?? t,
    };
    putPending('custody_moves', row as unknown as Row, op);
  } else if (rpc === 'custody_action') {
    const x = payload as RpcMapCustodyApp['custody_action'];
    if (x.action === 'accept' && x.line_id) {
      const l = get<CustodyLine>('custody_lines', x.line_id);
      if (!l) return;
      const { _pending: _, ...line } = l as CustodyLine & { _pending?: string };
      const accepted = Number(line.accepted_qty) + Number(x.qty);
      putPending('custody_lines', { ...line, accepted_qty: accepted, updated_at: t,
        status: accepted + Number(line.recalled_qty) >= Number(line.issued_qty) - 0.0005 ? 'received' : 'partly_received' } as unknown as Row, op);
      const mv: CustodyMove = {
        ...base(t), id: `local:${op}`, project_id: line.project_id, holder_id: line.holder_id, material_spec_id: line.material_spec_id,
        block_id: line.block_id, level_id: line.level_id, zone_id: line.zone_id, element_id: line.element_id, custody_line_id: line.id,
        kind: 'receive', qty: Number(x.qty), status: 'confirmed',
      };
      putPending('custody_moves', mv as unknown as Row, op);
    } else if (x.move_id) {
      const m = get<CustodyMove>('custody_moves', x.move_id);
      if (!m) return;
      const { _pending: _, ...cur } = m as CustodyMove & { _pending?: string };
      const next: Partial<Record<string, CustodyMoveStatus>> = {
        verify: 'verified', reject: 'rejected', accept_transfer: 'confirmed', reject_transfer: 'rejected', cancel: 'rejected',
        resubmit: cur.kind === 'use' ? 'reported' : cur.kind === 'return' || cur.kind === 'transfer_out' ? 'in_transit' : 'pending',
      };
      const st = next[x.action];
      if (!st) return;
      const q = x.action === 'resubmit' && x.qty ? -x.qty : cur.qty;
      putPending('custody_moves', { ...cur, status: st, qty: q, decided_by: myId(), decided_at: t, updated_at: t } as unknown as Row, op);
      if (x.action === 'accept_transfer') {
        const inRow: CustodyMove = {
          ...base(t), id: `local:${op}`, project_id: cur.project_id, holder_id: myId(), material_spec_id: cur.material_spec_id,
          block_id: cur.block_id, level_id: cur.level_id, zone_id: cur.zone_id, element_id: cur.element_id, kind: 'transfer_in',
          qty: -Number(cur.qty), status: 'confirmed', peer_move_id: cur.id,
        };
        putPending('custody_moves', inRow as unknown as Row, op);
      }
    }
  } else if (rpc === 'custody_count') {
    const x = payload as RpcMapCustodyApp['custody_count'];
    const holder = x.holder_id ?? myId();
    const loc: Loc = { block_id: x.block_id ?? null, level_id: x.level_id ?? null, zone_id: x.zone_id ?? null };
    putPending('custody_counts', {
      id: x.id, project_id: x.project_id, holder_id: holder, material_spec_id: x.material_spec_id, ...loc, cut_off: x.cut_off ?? t,
      expected: custodyFree(x.project_id, holder, x.material_spec_id, loc), counted: x.counted, witness_id: x.witness_id, note: x.note ?? null,
      counted_by: myId(), created_at: t, updated_at: t,
    } as unknown as Row, op);
  }
}
