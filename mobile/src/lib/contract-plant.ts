// Contract for plant & equipment control (migration 20261230000050_plant_equipment.sql, spec M18): hire agreements and
// invoice matching, fuel issues, bookings, services / repairs / service hold, cost posting to cost control.
// The register and daily log types are in contract-site.ts. Copy next to contract.ts in each app (npm run sync:contract).
import type { AppRole, SyncTable } from './contract';

export interface Op { op_id?: string }

export type RateBasis = 'hour' | 'day' | 'week' | 'month';
export const RATE_BASIS_LABELS: Record<RateBasis, string> = { hour: 'per hour', day: 'per day', week: 'per week', month: 'per month' };
export type HireInvoiceStatus = 'matched' | 'query' | 'accepted' | 'disputed';
export const HIRE_INVOICE_STATUS_LABELS: Record<HireInvoiceStatus, string> = {
  matched: 'Matches the logs', query: 'Difference — to review', accepted: 'Accepted after review', disputed: 'Disputed with the hirer',
};
export type MaintenanceKind = 'service' | 'repair';
export type ServiceState = 'no_plan' | 'ok' | 'due_soon' | 'overdue';
export const SERVICE_STATE_LABELS: Record<ServiceState, string> = { no_plan: 'No service plan', ok: 'OK', due_soon: 'Due soon', overdue: 'Overdue' };
export type FuelFlag = 'zero_hours' | 'over_norm';
export const FUEL_FLAG_LABELS: Record<FuelFlag, string> = { zero_hours: 'Fuel with no working hours', over_norm: 'Above the norm (+25 %)' };

export interface PlantRate { id: string; project_id: string; plant_id: string; rate_per_hour: number; valid_from: string; note: string | null }
export interface FuelPrice { id: string; project_id: string; valid_from: string; price_per_litre: number }
export interface HireAgreement {
  id: string; project_id: string; plant_id: string; supplier_id: string | null; supplier_name: string | null; reference: string | null;
  rate_basis: RateBasis; rate: number; min_hours_per_day: number; idle_chargeable: boolean; breakdown_chargeable: boolean;
  mob_charge: number; demob_charge: number; start_date: string; end_date: string | null; terms: string | null; status: 'active' | 'ended';
  created_at: string; updated_at: string;
}
export interface HireCalc {
  qty: number; amount: number; basis: RateBasis; rate: number; chargeable_hours: number; days_charged: number;
  breakdown_days_excluded: number; mob: number; demob: number; from: string; to: string;
}
export interface HireInvoice {
  id: string; project_id: string; agreement_id: string; plant_id: string; invoice_no: string; invoice_date: string | null;
  period_from: string; period_to: string; billed_qty: number | null; billed_amount: number; includes_mob: boolean; includes_demob: boolean;
  expected_qty: number; expected_amount: number; difference: number; calc: HireCalc; status: HireInvoiceStatus; review_note: string | null;
  entered_by: string | null; reviewed_by: string | null; reviewed_at: string | null; posting_id: string | null; created_at: string; updated_at: string;
}
export interface FuelIssue {
  id: string; project_id: string; plant_id: string; issue_date: string; litres: number; meter_reading: number | null; note: string | null;
  issued_by: string | null; created_at: string; updated_at: string;
}
export interface PlantBooking {
  id: string; project_id: string; plant_id: string; date_from: string; date_to: string; task_id: string | null; operator_name: string | null;
  purpose: string | null; status: 'booked' | 'cancelled'; booked_by: string | null; cancelled_by: string | null; cancel_reason: string | null;
  created_at: string; updated_at: string;
}
export interface PlantMaintenance {
  id: string; project_id: string; plant_id: string; number: string; kind: MaintenanceKind; status: 'open' | 'done'; reported_on: string;
  done_on: string | null; meter_reading: number | null; description: string; work_done: string | null; release_note: string | null;
  released_hold: boolean; reported_by: string | null; done_by: string | null; created_at: string; updated_at: string;
}
export interface PlantCostPosting {
  id: string; project_id: string; number: string; period_from: string; period_to: string; owned_amount: number; hire_amount: number;
  fuel_amount: number; total: number; line_count: number; status: 'posted' | 'reversed'; posted_by: string | null; posted_at: string;
  reversed_by: string | null; reversed_at: string | null; reverse_reason: string | null;
}
/** public.plant_service_status(project) */
export interface PlantServiceStatus {
  plant_id: string; code: string; name: string; status: string; last_meter: number | null; last_service_meter: number | null;
  last_service_date: string | null; next_due_meter: number | null; next_due_date: string | null; hours_to_due: number | null;
  days_to_due: number | null; state: ServiceState; open_repairs: number;
}
/** public.plant_fuel_review(project, from, to) */
export interface FuelReviewRow {
  plant_id: string; code: string; name: string; d: string; litres: number; hours_worked: number; litres_per_hour: number | null;
  norm_lph: number | null; flag: FuelFlag | null;
}
/** public.plant_cost_preview(project, from, to) */
export interface CostPreviewRow {
  plant_id: string; code: string; kind: 'owned' | 'hire' | 'fuel' | 'hire_accrual' | 'accrual_reversal'; task_id: string | null; qty: number; uom: string; rate: number | null;
  amount: number; ref: string | null; note: string | null;
}
/** public.plant_cost_checks(project, from, to) */
export interface CostChecks {
  unpriced_own: string[]; fuel_unpriced: boolean; hired_without_invoice: string[]; invoices_in_query: number; unassigned_hours: number;
  manual_equipment_costs: number; overlapping_posting: string | null;
}

// ---------------------------------------------------------------------------
// RPCs (each takes { p: payload }; op_id makes them safe to retry)
// ---------------------------------------------------------------------------
export interface SetPlantDetailsPayload extends Op {
  plant_id: string; asset_tag?: string; specification?: string; service_interval_hours?: number | null; service_interval_days?: number | null;
  last_service_meter?: number; last_service_date?: string; fuel_norm_lph?: number | null;
}
export interface SetPlantLogTaskPayload extends Op { log_id: string; task_id: string | null }
export interface SetPlantRatePayload extends Op { plant_id: string; rate_per_hour: number; valid_from?: string; note?: string }
export interface SetFuelPricePayload extends Op { project_id: string; valid_from?: string; price_per_litre: number }
export interface SaveHireAgreementPayload extends Op {
  id: string; plant_id: string; supplier_id?: string; supplier_name?: string; reference?: string; rate_basis: RateBasis; rate: number;
  min_hours_per_day?: number; idle_chargeable?: boolean; breakdown_chargeable?: boolean; mob_charge?: number; demob_charge?: number;
  start_date: string; end_date?: string; terms?: string; status?: 'active' | 'ended';
}
export interface SaveHireInvoicePayload extends Op {
  id: string; agreement_id: string; invoice_no: string; invoice_date?: string; period_from: string; period_to: string;
  billed_qty?: number; billed_amount: number; includes_mob?: boolean; includes_demob?: boolean;
}
export interface ReviewHireInvoicePayload extends Op { invoice_id: string; action: 'accept' | 'dispute'; note: string }
export interface IssuePlantFuelPayload extends Op { id: string; plant_id: string; issue_date?: string; litres: number; meter_reading?: number; note?: string }
export interface BookPlantPayload extends Op {
  id: string; plant_id: string; date_from: string; date_to?: string; task_id?: string; operator_name?: string; purpose?: string;
}
export interface CancelPlantBookingPayload extends Op { booking_id: string; reason?: string }
export interface HoldPlantPayload extends Op { plant_id: string; reason: string }
export interface SavePlantMaintenancePayload extends Op {
  id: string; plant_id: string; kind: MaintenanceKind; status?: 'open' | 'done'; reported_on?: string; done_on?: string; meter_reading?: number;
  description: string; work_done?: string; release_note?: string;
}
export interface PostPlantCostsPayload extends Op { id: string; project_id: string; period_from: string; period_to: string }
export interface ReversePlantPostingPayload extends Op { posting_id: string; reason: string }

export interface RpcMapPlant {
  set_plant_details: SetPlantDetailsPayload;          // → { ok, id }
  set_plant_log_task: SetPlantLogTaskPayload;          // → { ok }
  set_plant_rate: SetPlantRatePayload;                 // → { ok }
  set_fuel_price: SetFuelPricePayload;                 // → { ok }
  save_hire_agreement: SaveHireAgreementPayload;       // → { ok, id }
  save_hire_invoice: SaveHireInvoicePayload;           // → { ok, id, status, expected_amount, difference }
  review_hire_invoice: ReviewHireInvoicePayload;       // → { ok, status }
  issue_plant_fuel: IssuePlantFuelPayload;             // → { ok, id }       (offline on the phone)
  book_plant: BookPlantPayload;                        // → { ok, id }
  cancel_plant_booking: CancelPlantBookingPayload;     // → { ok }
  hold_plant: HoldPlantPayload;                        // → { ok, bookings_cancelled }
  save_plant_maintenance: SavePlantMaintenancePayload; // → { ok, id, number, released }
  post_plant_costs: PostPlantCostsPayload;             // → { ok, id, number, total, lines }
  reverse_plant_posting: ReversePlantPostingPayload;   // → { ok }
}

/** Tables synced to the phone (no money). */
export const SYNC_TABLES_PLANT: SyncTable[] = [
  { name: 'plant_fuel_issues', pk: ['id'] },
];

// ---------------------------------------------------------------------------
// Permissions (the server re-checks each one)
// ---------------------------------------------------------------------------
export type PlantAction = 'plant.fuel' | 'plant.book' | 'plant.maintain' | 'plant.prices' | 'plant.review' | 'plant.post';
const SITE: AppRole[] = ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'];
export const PLANT_PERMS: Record<PlantAction, AppRole[]> = {
  'plant.fuel': ['site_engineer', 'store_keeper', 'office_engineer', 'coordinator', 'manager', 'admin'],
  'plant.book': SITE,
  'plant.maintain': SITE,
  'plant.prices': ['coordinator', 'manager', 'finance', 'admin'],
  'plant.review': ['coordinator', 'manager', 'admin'],
  'plant.post': ['coordinator', 'manager', 'finance', 'admin'],
};
export const canPlant = (role: AppRole | null | undefined, a: PlantAction) => !!role && PLANT_PERMS[a].includes(role);
