// Handover outbox (spec M30, migration 20261231000071_handover.sql): record a commissioning test result, tick a
// handover checklist item, log a warranty claim and move it on — offline, applied locally at once and marked
// "waiting to sync". The server re-checks roles (app.require_handover_editor), states, witnesses and remarks.
import type { ClaimStatus, CommissioningSystem, CommissioningTest, HandoverPack, TestResult, WarrantyClaim } from './contract-handover';
import { get, list, putPending, type Row } from './db';
import { myId } from './me';

export interface SaveCommissioningTestPayload {
  op_id?: string; id: string; system_id: string; title?: string | null; procedure?: string | null; required_witnesses?: string | null;
  planned_on?: string | null; performed_on?: string | null; result: TestResult; readings?: string | null; remarks?: string | null;
  witnessed_by?: string | null; retest_of?: string | null;
}
export interface HandoverItemActionPayload {
  op_id?: string; item_id: string; status: 'pending' | 'done' | 'not_applicable'; detail?: string | null;
}
export interface SaveWarrantyClaimPayload {
  op_id?: string; id: string; project_id: string; system_id?: string | null; pack_id?: string | null; block_id?: string | null; level_id?: string | null;
  location_text?: string | null; defect: string; reported_by_name?: string | null; reported_on?: string | null; priority?: 'normal' | 'urgent';
  responsible_type?: 'own' | 'subcontractor' | 'supplier'; responsible_name?: string | null; owner_id?: string | null;
}
export type ClaimAction = 'acknowledge' | 'start_repair' | 'repaired' | 'verify' | 'reopen' | 'reject' | 'close';
export interface WarrantyClaimActionPayload { op_id?: string; claim_id: string; action: ClaimAction; note?: string | null }

export interface RpcMapHandoverApp {
  save_commissioning_test: SaveCommissioningTestPayload;
  handover_item_action: HandoverItemActionPayload;
  save_warranty_claim: SaveWarrantyClaimPayload;
  warranty_claim_action: WarrantyClaimActionPayload;
}
type Name = keyof RpcMapHandoverApp;
const NAMES: Record<Name, true> = { save_commissioning_test: true, handover_item_action: true, save_warranty_claim: true, warranty_claim_action: true };
export const HANDOVER_RPCS = new Set<string>(Object.keys(NAMES));

/** Local table names (the claims table holds v_warranty_claims rows without the cost columns). */
export const HO_TABLES = { systems: 'commissioning_systems', tests: 'commissioning_tests', packs: 'handover_packs', items: 'handover_pack_items', claims: 'warranty_claims' } as const;

export interface PackItemRow {
  id: string; pack_id: string; project_id: string; kind: import('./contract-handover').PackItemKind; label: string; sort_order: number;
  status: 'pending' | 'done' | 'not_applicable'; detail: string | null; evidence_path: string | null; done_by: string | null; done_at: string | null;
  created_at: string; updated_at: string;
}

const clean = <T extends object>(r: T): T => { const { _pending: _, ...rest } = r as T & { _pending?: string }; return rest as T; };
const localDate = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const addDays = (iso: string, n: number) => { const [y, m, d] = iso.split('-').map(Number); const x = new Date(Date.UTC(y, m - 1, d + n)); return x.toISOString().slice(0, 10); };

/** Latest test of each title decides (app.system_tests_state). */
export function systemTestsState(systemId: string): 'none' | 'failed' | 'pending' | 'passed' {
  const tests = list<CommissioningTest>(HO_TABLES.tests).filter((t) => t.system_id === systemId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const seen = new Map<string, TestResult>();
  for (const t of tests) if (!seen.has(t.title.toLowerCase())) seen.set(t.title.toLowerCase(), t.result);
  const r = [...seen.values()];
  if (!r.length) return 'none';
  if (r.includes('failed')) return 'failed';
  if (r.includes('pending')) return 'pending';
  return 'passed';
}

export function applyOptimisticHandover<N extends Name>(rpc: N, payload: RpcMapHandoverApp[N], op: string): void {
  const t = new Date().toISOString();
  if (rpc === 'save_commissioning_test') {
    const x = payload as SaveCommissioningTestPayload;
    const s = get<CommissioningSystem>(HO_TABLES.systems, x.system_id);
    const cur = get<CommissioningTest>(HO_TABLES.tests, x.id);
    const prev = x.retest_of ? get<CommissioningTest>(HO_TABLES.tests, x.retest_of) : null;
    const done = x.result !== 'pending';
    const row: CommissioningTest & { updated_at: string } = {
      id: x.id, project_id: s?.project_id ?? cur?.project_id ?? '', system_id: x.system_id, number: cur?.number ?? 'CT (waiting to sync)',
      title: x.title ?? cur?.title ?? prev?.title ?? '', procedure: x.procedure ?? null, required_witnesses: x.required_witnesses ?? null,
      planned_on: x.planned_on ?? null, performed_on: done ? x.performed_on ?? localDate() : null, result: x.result, readings: x.readings ?? null,
      remarks: x.remarks ?? null, witnessed_by: x.witnessed_by ?? null, evidence_path: cur?.evidence_path ?? null, retest_of: x.retest_of ?? null,
      recorded_by: done ? myId() : null, created_at: cur?.created_at ?? t, updated_at: t,
    };
    putPending(HO_TABLES.tests, row as unknown as Row, op);
    if (s && s.status !== 'commissioned' && s.status !== 'handed_over') {
      const st = systemTestsState(s.id);
      putPending(HO_TABLES.systems, { ...clean(s), status: st === 'none' ? 'installed' : st === 'passed' ? 'tested' : 'testing', updated_at: t } as unknown as Row, op);
    }
  } else if (rpc === 'handover_item_action') {
    const x = payload as HandoverItemActionPayload;
    const i = get<PackItemRow>(HO_TABLES.items, x.item_id);
    if (!i) return;
    putPending(HO_TABLES.items, {
      ...clean(i), status: x.status, detail: x.detail ?? i.detail, done_by: x.status === 'pending' ? null : myId(),
      done_at: x.status === 'pending' ? null : t, updated_at: t,
    } as unknown as Row, op);
  } else if (rpc === 'save_warranty_claim') {
    const x = payload as SaveWarrantyClaimPayload;
    const s = x.system_id ? get<CommissioningSystem>(HO_TABLES.systems, x.system_id) : null;
    const rep = x.reported_on ?? localDate();
    const urgent = x.priority === 'urgent';
    const row: WarrantyClaim & { updated_at: string } = {
      id: x.id, project_id: x.project_id, number: 'WC (waiting to sync)', system_id: x.system_id ?? null, pack_id: x.pack_id ?? null,
      block_id: x.block_id ?? s?.block_id ?? null, level_id: x.level_id ?? s?.level_id ?? null, location_text: x.location_text ?? null, defect: x.defect,
      reported_by_name: x.reported_by_name ?? null, reported_on: rep, priority: x.priority ?? 'normal', responsible_type: x.responsible_type ?? 'own',
      subcontractor_id: null, supplier_id: null, responsible_name: x.responsible_name ?? null, owner_id: x.owner_id ?? myId(),
      response_due: addDays(rep, urgent ? 1 : 2), repair_due: addDays(rep, urgent ? 3 : 14), status: 'reported', acknowledged_on: null,
      repaired_on: null, repair_note: null, verified_by: null, verified_on: null, verification_note: null, rejected_reason: null,
      repair_cost: null, recovery_status: 'none', recovered_amount: null, evidence_path: null, created_by: myId(), created_at: t, is_overdue: false, updated_at: t,
    };
    putPending(HO_TABLES.claims, row as unknown as Row, op);
  } else if (rpc === 'warranty_claim_action') {
    const x = payload as WarrantyClaimActionPayload;
    const c = get<WarrantyClaim>(HO_TABLES.claims, x.claim_id);
    if (!c) return;
    const d = localDate();
    const to: Partial<WarrantyClaim> & { status?: ClaimStatus } =
      x.action === 'acknowledge' ? { status: 'acknowledged', acknowledged_on: d }
        : x.action === 'start_repair' ? { status: 'in_repair', acknowledged_on: c.acknowledged_on ?? d }
          : x.action === 'repaired' ? { status: 'repaired', repaired_on: d, repair_note: x.note ?? null, acknowledged_on: c.acknowledged_on ?? d }
            : x.action === 'verify' ? { status: 'verified', verified_by: myId(), verified_on: d, verification_note: x.note ?? null }
              : x.action === 'reopen' ? { status: 'in_repair', verification_note: x.note ?? null }
                : x.action === 'reject' ? { status: 'rejected', rejected_reason: x.note ?? null }
                  : x.action === 'close' ? { status: 'closed' } : {};
    putPending(HO_TABLES.claims, { ...clean(c), ...to, updated_at: t } as unknown as Row, op);
  }
}

/** Open pack checks the phone can compute offline: systems in the pack's area not yet commissioned. */
export function packSystemsNotCommissioned(pack: HandoverPack): { total: number; open: number } {
  const sys = list<CommissioningSystem>(HO_TABLES.systems, { project: pack.project_id })
    .filter((s) => (!pack.block_id || s.block_id === pack.block_id) && (!pack.level_id || s.level_id === pack.level_id) && (!pack.zone_id || s.zone_id === pack.zone_id));
  return { total: sys.length, open: sys.filter((s) => s.status !== 'commissioned' && s.status !== 'handed_over').length };
}
