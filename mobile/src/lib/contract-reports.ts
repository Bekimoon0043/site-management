// Contract for the monthly progress report and the price adjustment calculator (migrations
// 20261223000030_monthly_reports.sql, 20261223000031_price_adjustment.sql). Copy next to contract.ts in each app
// (npm run sync:contract).
//
// Monthly report flow: draft (office engineer / coordinator, figures refreshable) → submitted (figures frozen)
// → issued by the manager (or returned to draft); an issued report can be reopened as a new revision.
// The money part (monthly_report_money) is readable only by roles that can see prices; client accounts read issued
// reports marked publish_to_client, never the money part.

export interface Op { op_id?: string }

export type MonthlyReportStatus = 'draft' | 'submitted' | 'issued';
export const MPR_STATUS_LABELS: Record<MonthlyReportStatus, string> = { draft: 'Draft', submitted: 'To issue', issued: 'Issued' };

export interface MprTask { wbs: string | null; name: string; start?: string | null; finish?: string | null; pct?: number | null; milestone?: boolean }

/** app.mpr_data — figures without money. */
export interface MprData {
  period: { from: string; to: string; next_from: string; next_to: string };
  progress: null | {
    schedule_id: string; schedule_name: string; has_baseline: boolean; pct_planned: number | null; pct_earned: number | null;
    pct_planned_prev: number | null; pct_earned_prev: number | null; spi: number | null; spi_t: number | null; sv_t_days: number | null;
    spi_status: string | null; baseline_start: string | null; baseline_finish: string | null; forecast_finish: string | null; es_finish: string | null;
  };
  s_curve: { period_end: string; planned: number; earned: number | null }[];
  activities: { done: MprTask[]; in_progress: MprTask[]; next_month: MprTask[] };
  manpower: { diary_days: number; man_days: number; peak: number; avg: number; by_trade: { trade: string; man_days: number; avg: number; peak: number }[] };
  equipment: {
    diary: { equipment: string; days: number; hours_worked: number; hours_idle: number; breakdown_days: number }[];
    plant: { code: string; name: string; ownership: string; days: number; hours_worked: number; hours_idle: number; hours_breakdown: number; fuel_litres: number }[];
  };
  materials: { material: string; uom: string; received: number; rejected: number; deliveries: number; issued: number }[];
  quality: {
    inspections_requested: number; inspections_pass: number; inspections_conditional: number; inspections_fail: number;
    snags_raised: number; snags_closed: number; snags_open_by_severity: Record<string, number>;
  };
  safety: {
    incidents: number; by_kind: Record<string, number>; lost_time_incidents: number; days_lost: number; toolbox_talks: number;
    toolbox_attendees: number; last_lost_time: string | null; days_without_lost_time: number | null;
  };
  weather: { working_days: number; calendar_days: number; rain_days: number; rain_hours: number; hours_lost_by_cause: Record<string, number> };
  admin: {
    rfis_raised: number; rfis_answered: number; rfis_open: number; instructions_received: number; submittals_pending: number;
    risks: { number: string; kind: string; title: string; score: number; response: string | null; status: string }[];
  };
}

/** app.mpr_money — price roles only. */
export interface MprMoney {
  evm: null | { bac: number; pv: number; ev: number; ac: number; cpi: number | null; spi: number | null; eac: number | null; vac: number | null;
    cpi_status: string | null; bac_value: number; ev_value: number; pv_value: number };
  contract: null | { contract_sum: number; supplementary_sum: number; approved_variations: number };
  ipcs: { ipc_no: number; period_to: string; status: string; basis: 'certified' | 'claimed'; value_cum: number | null; payable: number | null;
    paid: number; paid_on: string | null }[];
  certified_to_date: number; paid_to_date: number; outstanding: number;
}

export interface MonthlyReport {
  id: string; project_id: string; number: string; month: string; status: MonthlyReportStatus; revision: number;
  summary: string | null; issues: string | null; next_steps: string | null; photo_ids: string[]; publish_to_client: boolean;
  data: MprData | Record<string, never>; generated_at: string | null; return_comment: string | null;
  prepared_by: string | null; submitted_at: string | null; issued_by: string | null; issued_at: string | null;
  created_by: string; created_at: string; updated_at: string;
}

export interface SaveMonthlyReportPayload extends Op {
  id: string; project_id: string; month?: string; summary?: string; issues?: string; next_steps?: string; photo_ids?: string[];
  publish_to_client?: boolean; refresh?: boolean;
}
export interface DecideMonthlyReportPayload extends Op { id: string; action: 'submit' | 'return' | 'issue' | 'reopen'; comment?: string }

// ---- price adjustment ------------------------------------------------------------------------------------------

export type IndexCategory = 'labour' | 'cement' | 'reinforcement' | 'aggregate' | 'fuel' | 'bitumen' | 'timber' | 'equipment' | 'general' | 'other';
export interface PriceIndexSeries {
  id: string; code: string; name: string; category: IndexCategory; source: string; unit: string | null; notes: string | null; is_active: boolean;
}
export interface PriceIndexValue { id: string; series_id: string; month: string; value: number; source_ref: string | null; entered_by: string | null; updated_at: string }
export interface PaFormula {
  project_id: string; fixed_part: number; base_month: string; lag_months: number; threshold_pct: number; threshold_mode: 'excess' | 'full';
  notes: string | null; updated_at: string;
}
export interface PaFormulaTerm { id: string; project_id: string; series_id: string; weight: number; base_value: number | null }

/** app.pa_compute — the working of one IPC's adjustment. */
export interface PaDetail {
  ipc_id: string; ipc_no: number; period_to: string; valuation_month: string; lag_months: number; fixed_part: number; base_month: string;
  terms: { code: string; name: string; weight: number; base_value: number; base_month: string; base_typed: boolean; current_value: number;
    current_month: string; provisional: boolean; ratio: number; contribution: number }[];
  pn: number; factor: number; threshold_pct: number; threshold_mode: 'excess' | 'full'; factor_applied: number;
  work_value: number; adjustment_this: number; previous_cumulative: number; cumulative: number; provisional: boolean; computed_at: string;
}

export interface SavePriceIndexSeriesPayload extends Op {
  id?: string; code: string; name: string; category?: IndexCategory; source?: string; unit?: string; notes?: string; is_active?: boolean;
}
export interface SavePriceIndexValuesPayload extends Op { series_id: string; values: { month: string; value: number | null; source_ref?: string }[] }
export interface SavePaFormulaPayload extends Op {
  project_id: string; fixed_part: number; base_month: string; lag_months?: number; threshold_pct?: number; threshold_mode?: 'excess' | 'full';
  notes?: string; terms: { series_id: string; weight: number; base_value?: number | null }[];
}
export interface CalcPriceAdjustmentPayload extends Op { ipc_id: string; apply?: boolean }

export interface RpcMapReports {
  save_monthly_report: SaveMonthlyReportPayload;       // → { ok, id, number, status, generated_at }
  decide_monthly_report: DecideMonthlyReportPayload;   // → { ok, id, status, revision }
  save_price_index_series: SavePriceIndexSeriesPayload; // → { ok, id }
  save_price_index_values: SavePriceIndexValuesPayload; // → { ok, saved }
  save_pa_formula: SavePaFormulaPayload;               // → { ok }
  calc_price_adjustment: CalcPriceAdjustmentPayload;   // → PaDetail
}

/** Roles per action (the server re-checks). */
export const REPORT_ROLES = {
  prepare: ['office_engineer', 'coordinator', 'manager', 'admin'],
  issue: ['manager', 'admin'],
  indices: ['coordinator', 'manager', 'admin'],
  formula: ['coordinator', 'manager', 'admin'],
  calc: ['office_engineer', 'coordinator', 'manager', 'admin'],
} as const;
