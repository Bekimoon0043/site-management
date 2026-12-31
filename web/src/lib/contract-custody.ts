// Contract for site material custody (migration 20261230000010_custody.sql, spec M16): every store issue line is held
// by a named person at a location until its use is verified, it is returned, handed over, lost or counted.
// Copy next to contract.ts in each app (npm run sync:contract).
import type { SyncTable } from './contract';

export interface Op { op_id?: string }

export type CustodyLineStatus = 'in_transit' | 'partly_received' | 'received' | 'cancelled';
export type CustodyMoveKind = 'receive' | 'use' | 'return' | 'transfer_out' | 'transfer_in' | 'damage' | 'waste' | 'loss' | 'count_gain';
export type CustodyMoveStatus = 'reported' | 'verified' | 'held' | 'in_transit' | 'pending' | 'confirmed' | 'rejected' | 'reversed';
export type CustodyCaseKind = 'shortage' | 'surplus' | 'usage_variance' | 'waste_over_limit';
export type CustodyRecordKind = 'use' | 'return' | 'transfer' | 'damage' | 'waste' | 'loss';

export const CUSTODY_KIND_LABELS: Record<CustodyMoveKind, string> = {
  receive: 'Received from store', use: 'Used', return: 'Returned to store', transfer_out: 'Handed over', transfer_in: 'Taken over',
  damage: 'Damaged', waste: 'Wasted', loss: 'Lost', count_gain: 'Count surplus',
};
export const CUSTODY_STATUS_LABELS: Record<CustodyMoveStatus, string> = {
  reported: 'To verify', verified: 'Verified', held: 'Held — more than in custody', in_transit: 'On the way', pending: 'To approve',
  confirmed: 'Done', rejected: 'Rejected', reversed: 'Reversed',
};
export const CUSTODY_CASE_LABELS: Record<CustodyCaseKind, string> = {
  shortage: 'Shortage', surplus: 'Surplus', usage_variance: 'Used more than allowed', waste_over_limit: 'Waste over the limit',
};

/** Statuses that count in the expected (book) balance — keep in step with app.custody_counts_in(). */
export const CUSTODY_COUNTED: readonly CustodyMoveStatus[] = ['reported', 'verified', 'in_transit', 'confirmed'];

export interface CustodyLine {
  id: string; project_id: string; miv_id: string; miv_number: string; store_id: string; holder_id: string; issued_by: string;
  material_spec_id: string; element_id: string | null; block_id: string | null; level_id: string | null; zone_id: string | null;
  mr_line_id: string | null; boq_item_id: string | null; issued_qty: number; accepted_qty: number; recalled_qty: number;
  cost_on_use: boolean; status: CustodyLineStatus; issued_at: string; last_accepted_at: string | null; created_at: string; updated_at: string;
}

export interface CustodyMove {
  id: string; project_id: string; holder_id: string; material_spec_id: string; block_id: string | null; level_id: string | null; zone_id: string | null;
  element_id: string | null; task_id: string | null; boq_item_id: string | null; mr_line_id: string | null; custody_line_id: string | null;
  kind: CustodyMoveKind; qty: number; declared_qty: number | null; status: CustodyMoveStatus; store_id: string | null;
  peer_move_id: string | null; to_holder_id: string | null; case_id: string | null; mrn_id: string | null;
  cause: string | null; note: string | null; evidence_path: string | null; event_at: string; recorded_by: string; recorded_at: string;
  decided_by: string | null; decided_at: string | null; decision_note: string | null; created_at: string; updated_at: string;
}

export interface CustodyCount {
  id: string; project_id: string; holder_id: string; material_spec_id: string; block_id: string | null; level_id: string | null; zone_id: string | null;
  cut_off: string; expected: number; counted: number; witness_id: string; note: string | null; counted_by: string; created_at: string; updated_at: string;
}

export interface CustodyCase {
  id: string; project_id: string; kind: CustodyCaseKind; holder_id: string | null; material_spec_id: string;
  block_id: string | null; level_id: string | null; zone_id: string | null; element_id: string | null; count_id: string | null;
  qty: number; expected: number | null; actual: number | null; threshold_pct: number | null; owner_id: string | null; due_at: string | null;
  status: 'open' | 'resolved'; resolution: 'found' | 'write_off' | 'accepted' | 'explained' | null; resolution_note: string | null;
  move_id: string | null; raised_at: string; resolved_by: string | null; resolved_at: string | null; updated_at: string;
}

/** v_custody_balance: one row per holder × material × location. */
export interface CustodyBalance {
  project_id: string; holder_id: string; material_spec_id: string; block_id: string | null; level_id: string | null; zone_id: string | null;
  expected: number; incoming: number; received: number; used_verified: number; used_pending: number; held: number; leaving: number;
  loss_pending: number; lost: number; returned: number; disputed: number; last_move_at: string | null;
  last_counted: number | null; last_count_at: string | null;
}

/** v_custody_usage: allowance (planned × progress) vs verified use per element × material. */
export interface CustodyUsage {
  project_id: string; element_id: string; element_code: string; block_id: string | null; level_id: string | null; zone_id: string | null;
  material_spec_id: string; planned_qty: number; progress_pct: number; allowance: number; verified_use: number; pending_use: number;
  losses: number; excess: number; excess_pct: number | null; threshold_pct: number;
}

/** v_custody_value (price roles). */
export interface CustodyValue {
  project_id: string; material_spec_id: string; used_qty: number | null; used_value: number | null; loss_qty: number | null;
  loss_value: number | null; gain_value: number | null; total_value: number | null;
}

export type CustodyAction =
  | { action: 'accept' | 'recall'; line_id: string; qty: number; note?: string }
  | { action: 'verify'; move_id: string }
  | { action: 'reject' | 'reverse_use' | 'reject_return' | 'reject_loss'; move_id: string; reason: string }
  | { action: 'confirm_return'; move_id: string; good_qty: number; damaged_qty?: number; note?: string }
  | { action: 'accept_transfer' | 'reject_transfer' | 'approve'; move_id: string; note?: string }
  | { action: 'resubmit' | 'cancel'; move_id: string; qty?: number; note?: string }
  | { action: 'resolve_case'; case_id: string; resolution: 'found' | 'write_off' | 'accepted' | 'explained'; note: string };

export interface CustodyRecord {
  id: string; project_id: string; kind: CustodyRecordKind; material_spec_id: string; qty: number; holder_id?: string;
  /** use: the element (work) it went into — also sets the location */
  element_id?: string | null; task_id?: string | null;
  /** location of the balance it comes from (when not the use element) */
  from_element_id?: string | null; block_id?: string | null; level_id?: string | null; zone_id?: string | null;
  store_id?: string | null; to_holder_id?: string | null; to_element_id?: string | null;
  cause?: string | null; note?: string | null; evidence_path?: string | null; event_at?: string;
}

export interface CustodyCountInput {
  id: string; project_id: string; material_spec_id: string; counted: number; witness_id: string; holder_id?: string;
  element_id?: string | null; block_id?: string | null; level_id?: string | null; zone_id?: string | null; cut_off?: string; note?: string | null;
}

export interface RpcMapCustody {
  custody_record: CustodyRecord & Op;
  custody_action: CustodyAction & Op;
  custody_count: CustodyCountInput & Op;
  custody_close: { project_id: string; holder_id: string; material_spec_id: string; note?: string } & Op;
  set_custody_costing: { project_id: string; on: boolean } & Op;
}

/** Pulled by the phone (quantities only; costs never leave the server for non-price roles). */
export const SYNC_TABLES_CUSTODY: SyncTable[] = [
  { name: 'custody_lines', pk: ['id'] },
  { name: 'custody_moves', pk: ['id'] },
  { name: 'custody_counts', pk: ['id'] },
  { name: 'custody_cases', pk: ['id'] },
];

/** Who may do what (the server re-checks every call). */
export type CustodyPerm = 'verify' | 'store' | 'approve' | 'onBehalf' | 'view' | 'costing';
const PERMS: Record<CustodyPerm, string[]> = {
  view: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin', 'store_keeper', 'procurement', 'finance'],
  verify: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
  store: ['store_keeper', 'coordinator', 'manager', 'admin'],
  approve: ['coordinator', 'manager', 'admin'],
  onBehalf: ['site_engineer', 'coordinator', 'manager', 'admin'],
  costing: ['manager', 'admin'],
};
export const canCustody = (role: string | null | undefined, p: CustodyPerm) => !!role && PERMS[p].includes(role);
