// Cost control summary on the phone (spec M23), read only: cost_forecast (per top-level cost code and per item),
// cost_variances (per item, rolled up here to the item's top-level cost code) and the cost-code tree. Online; the last
// result is kept in kv so the summary opens offline. Only price roles that open /cost-control on the web
// (web nav: prices.view + coordinator / manager / procurement / admin); the server checks app.bud_can_read.
import { kvGet, kvSet } from './db';
import { supabase } from './supabase';
import type { AppRole } from './contract';
import { canSeePrices } from './pc';
import { VARIANCE_PARTS, type CostForecast, type CostVariances, type ForecastCodeRow, type ForecastRow, type VariancePart, type VarianceRow } from './contract-budget';

export const COST_VIEW_ROLES: AppRole[] = ['coordinator', 'manager', 'procurement', 'admin'];
export const canSeeCost = (role: AppRole | null | undefined) => !!role && COST_VIEW_ROLES.includes(role) && canSeePrices(role);

export type Parts = Record<VariancePart, number>;
export interface CodeSummary extends ForecastCodeRow { variance: number; parts: Parts; earnedV: number; actualV: number; top: VarianceRow[] }
export interface CostSummary {
  at: string; basis: CostForecast['basis']; totals: CostForecast['totals']; codes: CodeSummary[];
  variance: { total: number; parts: Parts; has_norms: boolean };
}

const key = (projectId: string) => `cache:cost:${projectId}`;
const zero = (): Parts => Object.fromEntries(VARIANCE_PARTS.map((p) => [p, 0])) as Parts;
const n = (v: unknown) => Number(v ?? 0) || 0;

export function cachedCost(projectId: string): CostSummary | null {
  try { const raw = kvGet(key(projectId)); return raw ? JSON.parse(raw) as CostSummary : null; } catch { return null; }
}

async function rpc<T>(name: string, p: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(name, { p });
  if (error) throw new Error(error.message);
  return data as T;
}

export async function refreshCost(projectId: string): Promise<CostSummary> {
  const [byCode, byItem, variances, codesRes] = await Promise.all([
    rpc<CostForecast<ForecastCodeRow>>('cost_forecast', { project_id: projectId, group: 'cost_code' }),
    rpc<CostForecast<ForecastRow>>('cost_forecast', { project_id: projectId, group: 'item' }),
    rpc<CostVariances>('cost_variances', { project_id: projectId }),
    supabase.from('cost_codes').select('id, parent_id'),
  ]);
  if (codesRes.error) throw new Error(codesRes.error.message);
  const parent = new Map<string, string | null>(((codesRes.data ?? []) as { id: string; parent_id: string | null }[]).map((c) => [c.id, c.parent_id]));
  const top = (id: string | null): string => {
    if (!id) return 'none';
    let cur = id; let guard = 0;
    while (parent.get(cur) && guard++ < 10) cur = parent.get(cur)!;
    return cur;
  };
  const itemCode = new Map<string, string>();
  for (const r of byItem.rows ?? []) if (r.boq_item_id) itemCode.set(r.boq_item_id, top(r.cost_code_id));

  const codes = new Map<string, CodeSummary>();
  for (const r of byCode.rows ?? []) {
    codes.set(r.key, { ...r, variance: 0, parts: zero(), earnedV: 0, actualV: 0, top: [] });
  }
  const totalParts = zero();
  let total = 0;
  for (const v of variances.rows ?? []) {
    const k = itemCode.get(v.boq_item_id) ?? 'none';
    let c = codes.get(k);
    if (!c) {
      c = { key: k, code: null, label: '', original: 0, revised: 0, pending: 0, actual: 0, committed: 0, etc: 0, forecast: 0, vac: 0, earned: 0, items: 0,
        variance: 0, parts: zero(), earnedV: 0, actualV: 0, top: [] };
      codes.set(k, c);
    }
    c.variance += n(v.variance); c.earnedV += n(v.earned); c.actualV += n(v.actual); total += n(v.variance);
    for (const p of VARIANCE_PARTS) { c.parts[p] += n(v[p]); totalParts[p] += n(v[p]); }
    c.top.push(v);
  }
  for (const c of codes.values()) c.top = c.top.sort((a, b) => Math.abs(n(b.variance)) - Math.abs(n(a.variance))).slice(0, 8);
  const summary: CostSummary = {
    at: new Date().toISOString(), basis: byCode.basis, totals: byCode.totals,
    codes: [...codes.values()],
    variance: { total, parts: totalParts, has_norms: !!variances.has_norms },
  };
  kvSet(key(projectId), JSON.stringify(summary));
  return summary;
}
