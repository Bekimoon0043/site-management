// Optimistic local apply for drawing pins (contract-drawings.ts, 20261223000020_drawing_pins.sql): a pin placed or moved
// offline shows on the sheet straight away; the server copy replaces it on the next pull.
import type { RpcMapDrawings } from './contract-drawings';
import { get, putPending, type Row } from './db';
import { myId } from './me';

type Name = keyof RpcMapDrawings;
// Only pin RPCs have a local optimistic copy; the rest (acknowledge_drawing, links, release…) just queue and sync.
const NAMES: Partial<Record<Name, true>> = { save_drawing_pin: true, delete_drawing_pin: true };
export const DRAWING_RPCS = new Set<string>(Object.keys(NAMES));

interface RevisionRow { id: string; document_id: string; project_id: string }

export function applyOptimisticDrawings<N extends Name>(rpc: N, payload: RpcMapDrawings[N], op: string): void {
  if (!NAMES[rpc]) return;
  const t = new Date().toISOString();
  if (rpc === 'delete_drawing_pin') {
    const cur = get<Row>('drawing_pins', (payload as RpcMapDrawings['delete_drawing_pin']).id);
    if (cur) putPending('drawing_pins', { ...cur, deleted_at: t, updated_at: t }, op);
    return;
  }
  const x = payload as RpcMapDrawings['save_drawing_pin'];
  const cur = get<Row>('drawing_pins', x.id);
  if (cur) {
    putPending('drawing_pins', { ...cur, x: x.x, y: x.y, page: x.page ?? cur.page, needs_check: false,
      ...(x.note !== undefined ? { note: x.note } : {}), updated_at: t }, op);
    return;
  }
  const rev = x.revision_id ? get<RevisionRow>('document_revisions', x.revision_id) : null;
  if (!rev) return;
  putPending('drawing_pins', {
    id: x.id, origin_id: x.id, project_id: rev.project_id, document_id: rev.document_id, revision_id: rev.id, page: x.page ?? 1,
    x: x.x, y: x.y, entity_type: x.new_snag ? 'snag' : x.entity_type ?? 'note', entity_id: x.new_snag?.id ?? x.entity_id ?? null, note: x.note ?? null,
    needs_check: false, carried_from: null, created_by: myId(), created_at: t, updated_at: t, deleted_at: null,
  } as Row, op);
}
