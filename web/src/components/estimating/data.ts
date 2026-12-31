// Estimating / rate analysis data layer (contract: lib/contract-estimating.ts; migration 20261230000020_estimating.sql).
import { check, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import { exportExcel } from '../../lib/format';
import { withStepUp } from '../Mfa';
import type { AppRole } from '../../lib/contract';
import {
  ESTIMATE_ROLES, ESTIMATE_STATUS_LABELS, type EstimateRow, type EstimateStatus, type EstimateSummary, type RpcMapEstimating,
} from '../../lib/contract-estimating';
import type { Tone } from '../Badge';

export async function estRpc<N extends Exclude<keyof RpcMapEstimating, 'estimate_summary'>>(name: N, payload: Omit<RpcMapEstimating[N], 'op_id'>): Promise<Record<string, unknown>> {
  const data = await withStepUp(async () => {
    const { data: d, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
    if (error) throw new Error(error.message);
    return d;
  });
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

export const canEstimate = (role: AppRole | null | undefined, prices: boolean) =>
  prices && !!role && (ESTIMATE_ROLES.edit as readonly string[]).includes(role);
export const canFreeze = (role: AppRole | null | undefined) => !!role && (ESTIMATE_ROLES.approve as readonly string[]).includes(role);
export const editable = (s: EstimateStatus) => s === 'working' || s === 'checked';

export const STATUS_TONE: Record<EstimateStatus, Tone> = {
  working: 'neutral', checked: 'info', submitted: 'warning', frozen: 'success', superseded: 'neutral',
};
export const statusLabel = (e: Pick<EstimateRow, 'status' | 'is_scenario'>) =>
  e.is_scenario ? `Scenario · ${ESTIMATE_STATUS_LABELS[e.status]}` : ESTIMATE_STATUS_LABELS[e.status];

export async function loadEstimates(projectId: string) {
  return check(await supabase.from('estimates').select('*').eq('project_id', projectId)
    .order('name').order('version', { ascending: false })) as EstimateRow[];
}

export async function loadSummary(id: string): Promise<EstimateSummary> {
  const { data, error } = await supabase.rpc('estimate_summary', { p: { id } });
  if (error) throw new Error(error.message);
  return data as EstimateSummary;
}

export async function loadResources(itemId: string) {
  return check(await supabase.from('estimate_resources').select('id, kind, description, unit, factor, rate, waste_pct, delivered, price_source, price_date, material_spec_id, sort')
    .eq('item_id', itemId).order('sort')) as {
    id: string; kind: 'material' | 'labour' | 'plant' | 'subcontract' | 'other'; description: string; unit: string | null; factor: number | null;
    rate: number | null; waste_pct: number; delivered: boolean; price_source: string | null; price_date: string | null; material_spec_id: string | null; sort: number;
  }[];
}

/** Full export: one row per item with unit rates and amounts, version and price basis in the file name / columns. */
export async function exportEstimate(s: EstimateSummary) {
  const e = s.estimate;
  const rows = s.items.map((i) => ({
    Item: i.code, Description: i.description, Unit: i.unit, Quantity: Number(i.qty), 'Cost code': i.cost_code ?? '',
    'Direct rate': round(i.rates.direct), 'Internal cost rate': round(i.rates.internal_cost), 'Tender rate (excl. VAT)': round(i.rates.tender),
    'Tender amount (excl. VAT)': round(i.rates.tender * Number(i.qty)), 'Selling rate': round(i.rates.selling),
    Complete: i.incomplete ? 'No' : 'Yes', Version: `v${e.version}`, Status: statusLabel(e),
  }));
  await exportExcel(`${e.name.replace(/[^\w-]+/g, '-')}-v${e.version}`, rows, 'Estimate');
}
const round = (v: number) => Math.round(Number(v) * 100) / 100;
