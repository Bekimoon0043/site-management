// Plant & equipment control data layer (contract: lib/contract-plant.ts, migration 20261230000050_plant_equipment.sql).
import { fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type {
  CostChecks, CostPreviewRow, FuelIssue, FuelPrice, FuelReviewRow, HireAgreement, HireInvoice, PlantBooking, PlantCostPosting,
  PlantMaintenance, PlantRate, PlantServiceStatus, RpcMapPlant,
} from '../../lib/contract-plant';

export async function plantRpc<N extends keyof RpcMapPlant>(name: N, payload: Omit<RpcMapPlant[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

async function fn<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export const loadServiceStatus = (projectId: string) => fn<PlantServiceStatus[]>('plant_service_status', { p_project: projectId }).then((r) => r ?? []);
export const loadFuelReview = (projectId: string, from: string, to: string) =>
  fn<FuelReviewRow[]>('plant_fuel_review', { p_project: projectId, p_from: from, p_to: to }).then((r) => r ?? []);
export const loadCostPreview = (projectId: string, from: string, to: string) =>
  fn<CostPreviewRow[]>('plant_cost_preview', { p_project: projectId, p_from: from, p_to: to }).then((r) => r ?? []);
export const loadCostChecks = (projectId: string, from: string, to: string) =>
  fn<CostChecks>('plant_cost_checks', { p_project: projectId, p_from: from, p_to: to });

export const loadFuelIssues = (projectId: string, from: string, to: string) => fetchAll<FuelIssue>((a, b) => supabase.from('plant_fuel_issues').select('*')
  .eq('project_id', projectId).gte('issue_date', from).lte('issue_date', to).order('issue_date', { ascending: false }).range(a, b));
export const loadBookings = (projectId: string, from: string) => fetchAll<PlantBooking>((a, b) => supabase.from('plant_bookings').select('*')
  .eq('project_id', projectId).gte('date_to', from).order('date_from').range(a, b));
export const loadMaintenance = (projectId: string) => fetchAll<PlantMaintenance>((a, b) => supabase.from('plant_maintenance').select('*')
  .eq('project_id', projectId).order('reported_on', { ascending: false }).range(a, b));
export const loadAgreements = (projectId: string) => fetchAll<HireAgreement>((a, b) => supabase.from('plant_hire_agreements').select('*')
  .eq('project_id', projectId).order('start_date', { ascending: false }).range(a, b));
export const loadHireInvoices = (projectId: string) => fetchAll<HireInvoice>((a, b) => supabase.from('plant_hire_invoices').select('*')
  .eq('project_id', projectId).order('period_to', { ascending: false }).range(a, b));
export const loadRates = (projectId: string) => fetchAll<PlantRate>((a, b) => supabase.from('plant_rates').select('*')
  .eq('project_id', projectId).order('valid_from', { ascending: false }).range(a, b));
export const loadFuelPrices = (projectId: string) => fetchAll<FuelPrice>((a, b) => supabase.from('plant_fuel_prices').select('*')
  .eq('project_id', projectId).order('valid_from', { ascending: false }).range(a, b));
export const loadPostings = (projectId: string) => fetchAll<PlantCostPosting>((a, b) => supabase.from('plant_cost_postings').select('*')
  .eq('project_id', projectId).order('period_to', { ascending: false }).range(a, b));

export interface TaskOption { id: string; name: string; wbs: string | null }
/** Leaf activities of the project's schedule (where plant hours are charged). */
export const loadTaskOptions = (projectId: string) => fetchAll<TaskOption>((a, b) => supabase.from('schedule_tasks').select('id, name, wbs')
  .eq('project_id', projectId).eq('is_summary', false).order('sort_order').range(a, b));

export const taskLabel = (tasks: TaskOption[] | undefined, id: string | null | undefined) => {
  if (!id) return '';
  const t = tasks?.find((x) => x.id === id);
  return t ? `${t.wbs ? `${t.wbs} ` : ''}${t.name}` : '—';
};
