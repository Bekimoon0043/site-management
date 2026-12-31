// Budget versions, forecast and variance contract (migration 20261231000010_budget_versions.sql; spec M23, M24, A10.3).
// Copied to web/src/lib and mobile/src/lib — edit here and copy.

export type BudgetKind = 'original' | 'revision';
export type BudgetSource = 'estimate' | 'variation' | 'manual';
export type BudgetStatus = 'draft' | 'submitted' | 'approved' | 'rejected';
export type CostType = 'material' | 'labour' | 'plant' | 'subcontract' | 'other';

export const COST_TYPES: CostType[] = ['material', 'labour', 'plant', 'subcontract', 'other'];
export const COST_TYPE_LABELS: Record<CostType, string> = {
  material: 'Material', labour: 'Labour', plant: 'Plant', subcontract: 'Subcontract', other: 'Other',
};
export const BUDGET_SOURCE_LABELS: Record<BudgetSource, string> = {
  estimate: 'Frozen estimate', variation: 'Approved variation', manual: 'Budget transfer',
};
export const BUDGET_STATUS_LABELS: Record<BudgetStatus, string> = {
  draft: 'Draft', submitted: 'Waiting for manager', approved: 'Approved', rejected: 'Returned',
};

export interface BudgetVersion {
  id: string; number: number; kind: BudgetKind; source: BudgetSource; title: string; note: string | null; status: BudgetStatus;
  total: number; estimate_id: string | null; variation_id: string | null; created_by: string | null; created_at: string;
  submitted_by: string | null; approved_by: string | null; approved_at: string | null; decision_note: string | null; lines: number;
}
export interface BudgetVersionLine {
  id: string; version_id: string; boq_item_id: string | null; item_code: string; description: string; unit: string | null;
  cost_code_id: string | null; category: CostType; item_qty: number; amount: number; note: string | null;
}

/** One row per budget item (group 'item') — amounts ex-VAT in project currency. */
export interface ForecastRow {
  key: string; boq_item_id: string | null; item_code: string; description: string; unit: string | null; cost_code_id: string | null;
  cost_code: string | null; original: number; revised: number; pending: number; budget_qty: number | null; done_qty: number;
  done_source: 'accepted' | 'schedule' | null; actual: number; committed: number; etc: number; forecast: number; vac: number;
  earned: number; basis: 'versions' | 'budget_lines';
}
/** One row per top-level cost code (group 'cost_code'). */
export interface ForecastCodeRow {
  key: string; code: string | null; label: string; original: number; revised: number; pending: number; actual: number;
  committed: number; etc: number; forecast: number; vac: number; earned: number; items: number;
}
export interface ForecastTotals {
  original: number; revised: number; pending: number; actual: number; committed: number; etc: number; forecast: number;
  vac: number; earned: number; unallocated: number;
}
export interface PendingVariation {
  id: string; number: string; title: string; status: string; value: number; schedule_task_id: string | null;
  extra_days: number | null; task_name: string | null;
}
export interface VariationImpact {
  variation_id: string; number: string; title: string; budget_version_id: string | null; budget_change: number;
  tasks: { task_id: string; boq_item_id?: string; qty_change?: number; extra_days?: number }[];
  forecast_before: number | null; forecast_after: number | null; applied_at: string;
}
export interface CostForecast<R = ForecastRow> {
  basis: 'versions' | 'budget_lines' | 'none';
  totals: ForecastTotals; rows: R[]; versions: BudgetVersion[]; pending_variations: PendingVariation[]; impacts: VariationImpact[];
  frozen_estimates: { id: string; name: string; version: number; internal_cost: number | null; in_budget: boolean }[];
}

export interface VarianceRow {
  boq_item_id: string; item_code: string; description: string; unit: string | null; done_qty: number; earned: number; actual: number;
  /** actual − earned; positive = overspent */
  variance: number; price: number; quantity: number; productivity: number; waste: number; rework: number; other: number;
}
export const VARIANCE_PARTS = ['price', 'quantity', 'productivity', 'waste', 'rework', 'other'] as const;
export type VariancePart = (typeof VARIANCE_PARTS)[number];
export const VARIANCE_LABELS: Record<VariancePart, string> = {
  price: 'Price', quantity: 'Quantity used', productivity: 'Productivity', waste: 'Waste & damage', rework: 'Rework', other: 'Other',
};
export const VARIANCE_HINTS: Record<VariancePart, string> = {
  price: 'Paid more or less per unit than the estimate (materials, labour and plant rates)',
  quantity: 'Used more or less material than the estimate allows for the work done',
  productivity: 'More or fewer labour and plant hours than the estimate allows for the work done',
  waste: 'Approved damage, waste and losses on site',
  rework: 'Cost recorded on nonconformance reports (NCRs)',
  other: 'What is left: overheads, subcontract, work not measured yet',
};
export interface CostVariances { rows: VarianceRow[]; totals: Omit<VarianceRow, 'boq_item_id' | 'item_code' | 'description' | 'unit' | 'done_qty'>; has_norms: boolean }
export interface VarianceDetail {
  actual: { category: CostType; flag: 'use' | 'waste'; source_type: 'stock' | 'custody' | 'cost_entry'; source_id: string; ref: string | null;
    date: string | null; material: string | null; qty: number | null; uom: string | null; amount: number }[];
  rework: { ncr_id: string; number: string; cost_type: string; description: string | null; amount: number; date: string }[];
  norms: { kind: string; material: string | null; factor: number; rate: number; waste_pct: number | null }[];
  budget: { version: number; kind: BudgetKind; title: string; category: CostType; item_qty: number; amount: number }[];
}

export interface BudgetRevisionLineInput { boq_item_id: string; category: CostType; amount: number; item_qty?: number; note?: string }

export interface RpcMapBudget {
  cost_forecast: { project_id: string; group?: 'item' | 'cost_code' };
  cost_variances: { project_id: string };
  cost_variance_detail: { project_id: string; boq_item_id: string };
  budget_version_lines_of: { id: string };
  budget_from_estimate: { estimate_id: string };
  save_budget_revision: { id?: string; project_id: string; title: string; note?: string; lines: BudgetRevisionLineInput[] };
  budget_revision_action: { id: string; action: 'submit' | 'approve' | 'reject' | 'delete'; note?: string };
  set_variation_schedule_effect: { variation_id: string; schedule_task_id: string | null; extra_days: number | null };
}

/** Who may do what (the database enforces the same rules). */
export const BUDGET_ROLES = {
  write: ['office_engineer', 'coordinator', 'manager', 'admin'],
  approve: ['manager', 'admin'],
} as const;
