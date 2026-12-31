// Contract for estimating / rate analysis (20261230000020_estimating.sql, spec M10). Copy next to contract.ts in each
// app (npm run sync:contract). calcItem mirrors app.est_calc so the editor can show rates while typing.

export interface Op { op_id?: string }

export type EstimateStatus = 'working' | 'checked' | 'submitted' | 'frozen' | 'superseded';
export type ResourceKind = 'material' | 'labour' | 'plant' | 'subcontract' | 'other';
export type AllowanceKind = 'waste' | 'freight' | 'overhead' | 'contingency' | 'escalation' | 'other' | 'profit' | 'tax';
export type AllowanceBasis = 'direct' | 'running';

export const ESTIMATE_STATUS_LABELS: Record<EstimateStatus, string> = {
  working: 'Working', checked: 'Checked', submitted: 'Waiting for approval', frozen: 'Frozen baseline', superseded: 'Superseded',
};
export const RESOURCE_KIND_LABELS: Record<ResourceKind, string> = {
  material: 'Material', labour: 'Labour', plant: 'Plant', subcontract: 'Subcontract', other: 'Other',
};
export const ALLOWANCE_KIND_LABELS: Record<AllowanceKind, string> = {
  waste: 'Material waste', freight: 'Freight to site', overhead: 'Project overhead', contingency: 'Contingency',
  escalation: 'Price escalation', other: 'Other addition', profit: 'Profit', tax: 'VAT',
};
/** Kinds that add to internal cost; profit and tax turn internal cost into the tender price. */
export const COST_ALLOWANCES: readonly AllowanceKind[] = ['waste', 'freight', 'overhead', 'contingency', 'escalation', 'other'];

/** Who may edit (price access is also required: app_settings.price_roles). Managers / admin freeze. */
export const ESTIMATE_ROLES = {
  edit: ['office_engineer', 'coordinator', 'manager', 'procurement', 'admin'],
  approve: ['manager', 'admin'],
} as const;

export interface EstimateRow {
  id: string; project_id: string; name: string; version: number; prior_id: string | null; is_scenario: boolean;
  currency: string; status: EstimateStatus; selling_margin_pct: number; assumptions: string | null; notes: string | null;
  return_comment: string | null; created_by: string | null; checked_by: string | null; checked_at: string | null;
  submitted_by: string | null; submitted_at: string | null; approved_by: string | null; approved_at: string | null;
  totals: EstimateTotals | null; created_at: string; updated_at: string;
}
export interface EstimateResource {
  id?: string; kind: ResourceKind; description: string; unit?: string | null;
  factor: number | null; rate: number | null; waste_pct?: number; delivered?: boolean;
  price_source?: string | null; price_date?: string | null; material_spec_id?: string | null;
}
export interface EstimateAllowance { kind: AllowanceKind; label?: string | null; basis: AllowanceBasis; pct: number; seq: number }
export interface AllowanceLine { kind: AllowanceKind; label: string | null; pct: number; base: number; amount: number }
export interface ItemRates {
  direct: number; internal_cost: number; profit: number; tax: number; tender: number; tender_incl_tax: number; selling: number;
  breakdown: AllowanceLine[];
}
export interface EstimateItemSummary {
  id: string; code: string; description: string; unit: string; qty: number; cost_code: string | null; selling_rate: number | null;
  sort: number; rates: ItemRates; incomplete: boolean; lines: number; in_project_boq: boolean; task_linked: boolean;
}
export interface EstimateTotals {
  direct: number; internal_cost: number; profit: number; tax: number; tender: number; tender_incl_tax: number; selling: number;
  items: number; incomplete_items: number; frozen_at?: string;
}
export interface EstimateSummary {
  estimate: EstimateRow; totals: EstimateTotals; allowances: (EstimateAllowance & { id: string })[]; items: EstimateItemSummary[];
}
export interface ImportError { row: number; code: string | null; problem: string }
export interface ImportResult { ok: boolean; rows: number; added?: number; updated?: number; dry_run?: boolean; errors: ImportError[] }

export interface SaveEstimatePayload extends Op {
  id: string; project_id: string; name?: string; currency?: string; selling_margin_pct?: number;
  assumptions?: string | null; notes?: string | null; from?: 'blank' | 'project_boq' | 'estimate'; source_estimate_id?: string;
}
export interface SaveEstimateItemPayload extends Op {
  id: string; estimate_id: string; code: string; description: string; unit: string; qty: number;
  cost_code?: string | null; selling_rate?: number | null; sort?: number; resources?: EstimateResource[];
}
export interface SaveAllowancesPayload extends Op { estimate_id: string; allowances: EstimateAllowance[] }
export interface ImportPayload extends Op {
  estimate_id: string; dry_run?: boolean;
  rows: { code: string; description: string; unit: string; qty: string; cost_code?: string }[];
}
export interface EstimateActionPayload extends Op {
  id: string; action: 'check' | 'uncheck' | 'submit' | 'approve' | 'return' | 'revise' | 'scenario' | 'delete_item' | 'delete';
  note?: string; item_id?: string; name?: string;
}
export interface RpcMapEstimating {
  save_estimate: SaveEstimatePayload;                  // → { ok, id, version, items? }
  save_estimate_item: SaveEstimateItemPayload;         // → { ok, id, direct, internal_cost, tender, incomplete }
  save_estimate_allowances: SaveAllowancesPayload;     // → { ok, id, totals }
  estimate_import: ImportPayload;                      // → ImportResult (errors → nothing written)
  estimate_action: EstimateActionPayload;              // → { ok, id, status } (revise / scenario → id of the new version)
  estimate_summary: { id: string };                    // → EstimateSummary
}

const allowanceOrder = (a: EstimateAllowance) => (a.kind === 'tax' ? 2 : a.kind === 'profit' ? 1 : 0);
/** Allowances in the order they are applied: cost additions by seq, then profit, then tax. */
export function orderAllowances<T extends EstimateAllowance>(list: T[]): T[] {
  return [...list].sort((a, b) => allowanceOrder(a) - allowanceOrder(b) || a.seq - b.seq || a.kind.localeCompare(b.kind));
}

/** Resource extension per output unit: factor × rate × (1 + own waste %). Null when factor or rate is missing. */
export function extension(r: EstimateResource): number | null {
  if (r.factor == null || r.rate == null || Number.isNaN(Number(r.factor)) || Number.isNaN(Number(r.rate))) return null;
  return Number(r.factor) * Number(r.rate) * (1 + Number(r.waste_pct ?? 0) / 100);
}

/** Unit rates of one item — same rules as app.est_calc. */
export function calcItem(resources: EstimateResource[], allowances: EstimateAllowance[], sellingMarginPct = 0, sellingRate: number | null = null):
  ItemRates & { incomplete: boolean } {
  let direct = 0, matNoWaste = 0, matUndelivered = 0, incomplete = resources.length === 0;
  for (const r of resources) {
    const x = extension(r);
    if (x == null) { incomplete = true; continue; }
    direct += x;
    if (r.kind === 'material' && !Number(r.waste_pct ?? 0)) matNoWaste += Number(r.factor) * Number(r.rate);
    if (r.kind === 'material' && r.delivered === false) matUndelivered += x;
  }
  let running = direct, profit = 0, tax = 0, cost: number | null = null;
  const breakdown: AllowanceLine[] = [];
  for (const a of orderAllowances(allowances)) {
    if ((a.kind === 'profit' || a.kind === 'tax') && cost == null) cost = running;
    const base = a.kind === 'waste' ? matNoWaste : a.kind === 'freight' ? matUndelivered : a.kind === 'tax' ? running
      : a.basis === 'direct' ? direct : running;
    const amount = (base * Number(a.pct)) / 100;
    running += amount;
    if (a.kind === 'profit') profit += amount; else if (a.kind === 'tax') tax += amount;
    breakdown.push({ kind: a.kind, label: a.label ?? null, pct: Number(a.pct), base, amount });
  }
  const internal = cost ?? running;
  return {
    direct, internal_cost: internal, profit, tax, tender: internal + profit, tender_incl_tax: internal + profit + tax,
    selling: sellingRate ?? internal * (1 + sellingMarginPct / 100), breakdown, incomplete,
  };
}

/** Quantity and price variance of one item between two versions (A = earlier, B = later). */
export function itemVariance(qa: number, ra: number, qb: number, rb: number) {
  return { quantity: (qb - qa) * ra, price: (rb - ra) * qb, total: qb * rb - qa * ra };
}
