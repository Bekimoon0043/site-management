// Setup data contract (spec M05): exchange rates & foreign-currency documents, and the cost-code tree.
// Migration: supabase/migrations/20261231000080_setup_data.sql (base table: 20261231000001_cost_codes_base.sql).
// Copied verbatim to web/src/lib and mobile/src/lib — edit here, then copy.

import type { AppRole } from './contract';

// ---------------------------------------------------------------------------
// Exchange rates — 1 unit of quote currency = rate × base currency (ETB per USD).
// ---------------------------------------------------------------------------
export type FxSource = 'nbe' | 'bank' | 'contract' | 'other';
export type FxStatus = 'pending' | 'approved' | 'rejected';

export const FX_SOURCE_LABELS: Record<FxSource, string> = {
  nbe: 'National Bank of Ethiopia',
  bank: 'Commercial bank',
  contract: 'Contract rate',
  other: 'Other',
};
export const FX_STATUS_LABELS: Record<FxStatus, string> = { pending: 'Waiting for approval', approved: 'Approved', rejected: 'Rejected' };

/** Currencies offered first in pickers; any 3-letter code is accepted. */
export const COMMON_CURRENCIES = ['USD', 'EUR', 'GBP', 'CNY', 'AED', 'INR', 'TRY', 'KES', 'SAR'] as const;

export interface FxRate {
  id: string;
  base_currency: string;
  quote_currency: string;
  rate: number;
  effective_date: string;
  source: FxSource;
  source_ref: string | null;
  note: string | null;
  status: FxStatus;
  entered_by: string;
  entered_at: string;
  approved_by: string | null;
  approved_at: string | null;
  decision_note: string | null;
  /** null = company-wide rate; set = a rate for that project only (overrides the company rate there). */
  project_id: string | null;
}

/** Who may enter a rate / approve one (someone other than the person who entered it). */
export const FX_ROLES = {
  enter: ['finance', 'procurement', 'coordinator', 'manager', 'admin'],
  approve: ['finance', 'manager', 'admin'],
} as const satisfies Record<string, readonly AppRole[]>;

/** po_fx_check(p_po) result, shown before approving a PO. */
export interface PoFxCheck {
  currency: string;
  foreign: boolean;
  base_currency?: string;
  fx_rate?: number | null;
  fx_rate_date?: string | null;
  fx_source?: string | null;
  age_days?: number | null;
  max_days?: number;
  latest_rate?: number | null;
  latest_rate_date?: string | null;
  warning?: string | null;
}

/** v_po_currency row (price roles only). */
export interface PoCurrencyRow {
  po_id: string;
  project_id: string;
  number: string;
  status: string;
  currency: string;
  base_currency: string;
  fx_rate: number | null;
  fx_rate_date: string | null;
  fx_source: string | null;
  orig_subtotal: number | null;
  base_subtotal: number;
}

/** supplier_invoice_fx row (foreign-currency invoices only; price roles). */
export interface SupplierInvoiceFx {
  invoice_id: string;
  project_id: string;
  currency: string;
  fx_rate: number;
  fx_rate_date: string | null;
  orig_total: number | null;
  orig_net_payable: number | null;
  payment_fx_rate: number | null;
  payment_fx_rate_date: string | null;
  fx_difference: number | null;
}

// ---------------------------------------------------------------------------
// Cost codes
// ---------------------------------------------------------------------------
export type CostCodeKind = 'material' | 'labour' | 'plant' | 'subcontract' | 'overhead' | 'mixed';
export const COST_CODE_KIND_LABELS: Record<CostCodeKind, string> = {
  material: 'Material', labour: 'Labour', plant: 'Plant', subcontract: 'Subcontract', overhead: 'Overhead', mixed: 'Mixed',
};
export const COST_CODE_MAX_LEVEL = 6;
export const COST_CODE_TEMPLATES = { ethiopian_building: 'Building works (Ethiopia) — 13 groups, 55 codes' } as const;
export type CostCodeTemplate = keyof typeof COST_CODE_TEMPLATES | 'company';

export interface CostCode {
  id: string;
  project_id: string | null; // null = company list
  code: string;
  name: string;
  parent_id: string | null;
  level: number;
  kind: CostCodeKind;
  is_active: boolean;
  sort_order: number;
}

/** v_cost_code_rollup row: each code includes its sub-codes; cost_code_id null = "No cost code". */
export interface CostCodeRollup {
  project_id: string;
  cost_code_id: string | null;
  code: string | null;
  name: string;
  parent_id: string | null;
  level: number | null;
  kind: CostCodeKind | null;
  is_active: boolean;
  company_code: boolean;
  budget: number;
  committed: number;
  actual: number;
  remaining: number;
}

/** Company codes: manager/admin. Project codes: these roles on the project. */
export const COST_CODE_ROLES = {
  company: ['manager', 'admin'],
  project: ['office_engineer', 'coordinator', 'manager', 'admin'],
} as const satisfies Record<string, readonly AppRole[]>;

export const COST_CODE_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.-]{0,19}$/;

/** Build the display tree (parents before children, siblings by sort order then code). */
export function costCodeTree<T extends Pick<CostCode, 'id' | 'parent_id' | 'code' | 'sort_order'>>(rows: T[]): (T & { depth: number })[] {
  const kids = new Map<string | null, T[]>();
  const ids = new Set(rows.map((r) => r.id));
  for (const r of rows) {
    const p = r.parent_id && ids.has(r.parent_id) ? r.parent_id : null;
    kids.set(p, [...(kids.get(p) ?? []), r]);
  }
  const cmp = (a: T, b: T) => a.sort_order - b.sort_order || a.code.localeCompare(b.code, 'en', { numeric: true });
  const out: (T & { depth: number })[] = [];
  const walk = (p: string | null, depth: number) => {
    for (const r of (kids.get(p) ?? []).sort(cmp)) { out.push({ ...r, depth }); walk(r.id, depth + 1); }
  };
  walk(null, 0);
  return out;
}

export interface RpcMapSetupData {
  save_fx_rate: { op_id: string; id?: string; project_id?: string | null; base_currency?: string; quote_currency: string; rate: number; effective_date?: string; source?: FxSource; source_ref?: string; note?: string };
  fx_rate_action: { op_id: string; id: string; action: 'approve' | 'reject' | 'withdraw'; note?: string };
  set_po_currency: { op_id: string; po_id: string; currency: string | null; rate?: number; rate_date?: string; rate_note?: string; lines?: { po_line_id: string; orig_unit_price: number }[] };
  set_quotation_currency: { op_id: string; quotation_id: string; currency: string | null; rate?: number; rate_date?: string; rate_note?: string;
    lines?: { quotation_line_id: string; orig_unit_price: number; orig_transport_cost?: number }[] };
  save_cost_code: { op_id: string; id?: string; project_id?: string | null; code: string; name: string; parent_id?: string | null; kind?: CostCodeKind; sort_order?: number };
  remove_cost_code: { op_id: string; id: string };
  set_cost_code_active: { op_id: string; id: string; active: boolean };
  copy_cost_code_template: { op_id: string; project_id?: string | null; template: CostCodeTemplate };
  assign_cost_code: { op_id: string; project_id: string; cost_code_id: string | null; boq_item_ids?: string[]; item_no_prefix?: string; overwrite?: boolean };
}
