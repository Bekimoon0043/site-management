// Optimistic local apply for the quality outbox RPCs (contract-quality.ts): a measured quantity, an inspection outcome
// (accepted / rejected), a new NCR and NCR steps show at once, marked "waiting to sync". The server re-checks roles,
// the open quantity, blocking NCRs and independence when the op is pushed.
import type { AcceptedQuantity, NcrStatus, QualityAcceptance, QualityNcr, RpcMapQuality } from './contract-quality';
import { get, list, putPending, type Row } from './db';
import { myId } from './me';

export type RpcMapQualityApp = Pick<RpcMapQuality, 'save_quality_measurement' | 'propose_quality_acceptance' | 'save_quality_ncr' | 'quality_ncr_action'>;
type Name = keyof RpcMapQualityApp;
const NAMES: Record<Name, true> = { save_quality_measurement: true, propose_quality_acceptance: true, save_quality_ncr: true, quality_ncr_action: true };
export const QUALITY_RPCS = new Set<string>(Object.keys(NAMES));

const clean = <T extends object>(r: T): T => { const { _pending: _, ...rest } = r as T & { _pending?: string }; return rest as T; };

export function applyOptimisticQuality<N extends Name>(rpc: N, payload: RpcMapQualityApp[N], op: string): void {
  const t = new Date().toISOString();
  if (rpc === 'save_quality_measurement') {
    const x = payload as RpcMapQualityApp['save_quality_measurement'];
    const row: AcceptedQuantity & { id: string } = {
      id: x.id, measurement_id: x.id, project_id: x.project_id, number: x.number ?? 'QM (waiting to sync)', element_id: x.element_id, element_code: '',
      block_id: null, level_id: null, element_activity_id: x.element_activity_id ?? null, activity_name: null, boq_item_id: x.boq_item_id ?? null,
      location_text: x.location_text ?? null, description: x.description ?? null, unit: x.unit, reported_qty: x.reported_qty, planned_qty: x.planned_qty ?? null,
      status: 'open', accepted_qty: 0, pending_accepted_qty: 0, rejected_open_qty: 0, uninspected_qty: x.reported_qty, eligible_pct: 0, open_blocking_ncrs: 0,
      reported_by: myId(), reported_at: t, created_at: t, updated_at: t,
    };
    putPending('v_accepted_quantities', row as unknown as Row, op);
  } else if (rpc === 'propose_quality_acceptance') {
    const x = payload as RpcMapQualityApp['propose_quality_acceptance'];
    const m = get<AcceptedQuantity & { id: string }>('v_accepted_quantities', x.measurement_id);
    const seq = list<QualityAcceptance>('quality_acceptances').filter((a) => a.measurement_id === x.measurement_id).length + 1;
    const inspected = x.inspected_qty ?? (m ? Number(m.reported_qty) - Number(m.accepted_qty) : x.accepted_qty);
    const row: QualityAcceptance = {
      id: x.id, project_id: m?.project_id ?? '', number: `${m?.number ?? 'QM'}-A${seq}`, measurement_id: x.measurement_id, inspection_id: x.inspection_id ?? null, seq,
      inspected_qty: inspected, accepted_qty: x.accepted_qty, rejected_qty: x.rejected_qty ?? inspected - x.accepted_qty, status: 'proposed',
      witness_name: x.witness_name ?? null, remarks: x.remarks ?? null, proposed_by: myId(), proposed_at: t, decided_by: null, decided_at: null,
      decision_comment: null, reversed_by: null, reversed_at: null, reversal_reason: null, created_at: t, updated_at: t,
    };
    putPending('quality_acceptances', row as unknown as Row, op);
    if (m) putPending('v_accepted_quantities', { ...clean(m), pending_accepted_qty: Number(m.pending_accepted_qty) + x.accepted_qty, updated_at: t } as unknown as Row, op);
  } else if (rpc === 'save_quality_ncr') {
    const x = payload as RpcMapQualityApp['save_quality_ncr'];
    const cur = get<QualityNcr>('quality_ncrs', x.id);
    const row: QualityNcr = {
      ...(cur ? clean(cur) : {
        number: x.number ?? 'NCR (waiting to sync)', status: 'open' as NcrStatus, disposition: null, disposition_note: null, disposition_status: 'none' as const,
        disposition_by: null, disposition_decided_by: null, disposition_decided_at: null, retest_inspection_id: null, ready_note: null, ready_by: null, ready_at: null,
        verification_note: null, verified_by: null, verified_at: null, closed_by: null, closed_at: null, raised_by: myId(), created_at: t, acceptance_id: null,
        block_id: null, level_id: null,
      }),
      id: x.id, project_id: x.project_id, element_id: x.element_id ?? null, location_text: x.location_text ?? null, measurement_id: x.measurement_id ?? null,
      inspection_id: x.inspection_id ?? null, affected_qty: x.affected_qty ?? null, unit: x.unit ?? null, classification: x.classification ?? 'major',
      category: x.category ?? 'workmanship', title: x.title, description: x.description ?? null, root_cause: x.root_cause ?? null,
      owner_user_id: x.owner_user_id ?? null, responsible_party: x.responsible_party ?? null, due_date: x.due_date ?? null, blocking: x.blocking ?? true,
      corrective_action: x.corrective_action ?? null, preventive_action: x.preventive_action ?? null, updated_at: t,
    } as QualityNcr;
    putPending('quality_ncrs', row as unknown as Row, op);
  } else if (rpc === 'quality_ncr_action') {
    const x = payload as RpcMapQualityApp['quality_ncr_action'];
    const n = get<QualityNcr>('quality_ncrs', x.id);
    if (!n) return;
    const to: Partial<QualityNcr> =
      x.action === 'ready' ? { status: 'verification', ready_by: myId(), ready_at: t, ready_note: x.comment ?? null }
        : x.action === 'start' ? { status: 'in_progress' }
          : x.action === 'verify' ? { status: 'closed', verified_by: myId(), verified_at: t, closed_by: myId(), closed_at: t }
            : x.action === 'fail' ? { status: 'in_progress', verification_note: x.comment ?? null }
              : x.action === 'disposition' && x.disposition ? {
                disposition: x.disposition, disposition_note: x.disposition_note ?? null, disposition_by: myId(),
                disposition_status: x.disposition === 'rework' || x.disposition === 'repair' ? 'approved' : 'proposed',
                status: x.disposition === 'rework' || x.disposition === 'repair' ? 'in_progress' : n.status,
              } : {};
    putPending('quality_ncrs', { ...clean(n), ...to, updated_at: t } as unknown as Row, op);
    putPending('quality_ncr_events', { id: `local:${op}`, ncr_id: n.id, project_id: n.project_id, action: x.action, from_status: n.status,
      to_status: to.status ?? n.status, comment: x.comment ?? null, actor: myId(), created_at: t, updated_at: t } as Row, op, `local:${op}`);
  }
}
