// Monthly progress report + price adjustment data layer (contract: lib/contract-reports.ts;
// migrations 20261223000030_monthly_reports.sql, 20261223000031_price_adjustment.sql).
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import { withStepUp } from '../Mfa';
import type { AppRole } from '../../lib/contract';
import type { AttachmentRow } from '../../lib/contract-photos';
import {
  REPORT_ROLES, type MonthlyReport, type MprMoney, type PaFormula, type PaFormulaTerm, type PriceIndexSeries, type PriceIndexValue, type RpcMapReports,
} from '../../lib/contract-reports';

export async function reportRpc<N extends keyof RpcMapReports>(name: N, payload: Omit<RpcMapReports[N], 'op_id'>): Promise<Record<string, unknown>> {
  const data = await withStepUp(async () => {
    const { data: d, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
    if (error) throw new Error(error.message);
    return d;
  });
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

export const canReport = (role: AppRole | null | undefined, what: keyof typeof REPORT_ROLES) =>
  !!role && (REPORT_ROLES[what] as readonly string[]).includes(role);

/** First day of the month, YYYY-MM-01. */
export const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
export const monthLabel = (m: string) => new Date(`${m.slice(0, 7)}-15T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
/** Previous calendar month (East Africa time), YYYY-MM-01. */
export function lastMonth(): string {
  const now = new Date(Date.now() + 3 * 3600_000);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
}
export const thisMonth = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7) + '-01';

export async function loadReports(projectId: string) {
  return check(await supabase.from('monthly_reports').select('id, project_id, number, month, status, revision, publish_to_client, generated_at, prepared_by, submitted_at, issued_by, issued_at, return_comment, created_at, updated_at')
    .eq('project_id', projectId).order('month', { ascending: false })) as Omit<MonthlyReport, 'data' | 'summary' | 'issues' | 'next_steps' | 'photo_ids'>[];
}
export async function loadReport(id: string) {
  const r = check(await supabase.from('monthly_reports').select('*').eq('id', id).single()) as MonthlyReport;
  const m = check(await supabase.from('monthly_report_money').select('data').eq('report_id', id).maybeSingle()) as { data: MprMoney } | null;
  return { r, money: m?.data ?? null };
}

/** Photos of the project taken / uploaded in the report month (candidates), newest first. */
export async function loadMonthPhotos(projectId: string, month: string) {
  const from = monthStart(month);
  const to = new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)), 1)).toISOString().slice(0, 10);
  return check(await supabase.from('attachments').select('*').eq('project_id', projectId).is('deleted_at', null).like('mime_type', 'image/%')
    .gte('created_at', `${from}T00:00:00+03:00`).lt('created_at', `${to}T00:00:00+03:00`).order('created_at', { ascending: false }).limit(300)) as AttachmentRow[];
}
export async function loadAttachmentsById(ids: string[]) {
  if (!ids.length) return [];
  const rows = check(await supabase.from('attachments').select('*').in('id', ids).is('deleted_at', null)) as AttachmentRow[];
  return ids.map((id) => rows.find((r) => r.id === id)).filter((r): r is AttachmentRow => !!r);
}

// ---- price adjustment ----------------------------------------------------------------------------------------
export async function loadIndexSeries() {
  return check(await supabase.from('price_index_series').select('*').order('category').order('code')) as PriceIndexSeries[];
}
export const loadIndexValues = () => fetchAll<PriceIndexValue>((a, b) => supabase.from('price_index_values').select('*')
  .order('month', { ascending: false }).range(a, b), 20000);
export async function loadFormula(projectId: string) {
  const f = check(await supabase.from('pa_formulas').select('*').eq('project_id', projectId).maybeSingle()) as PaFormula | null;
  const terms = f ? check(await supabase.from('pa_formula_terms').select('*').eq('project_id', projectId)) as PaFormulaTerm[] : [];
  return { f, terms };
}
