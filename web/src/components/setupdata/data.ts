// Setup data layer: exchange rates and cost codes (contract: lib/contract-setup-data.ts;
// migration 20261231000080_setup_data.sql).
import { check, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type { AppRole } from '../../lib/contract';
import {
  COST_CODE_ROLES, FX_ROLES, type CostCode, type CostCodeRollup, type FxRate, type PoCurrencyRow, type PoFxCheck,
  type RpcMapSetupData, type SupplierInvoiceFx,
} from '../../lib/contract-setup-data';
import type { Tone } from '../Badge';

export async function sdRpc<N extends keyof RpcMapSetupData>(name: N, payload: Omit<RpcMapSetupData[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

const has = (list: readonly string[], role: AppRole | null | undefined) => !!role && list.includes(role);
export const canEnterRates = (role: AppRole | null | undefined) => has(FX_ROLES.enter, role);
export const canApproveRates = (role: AppRole | null | undefined) => has(FX_ROLES.approve, role);
export const canEditCodes = (role: AppRole | null | undefined, scope: 'company' | 'project') => has(COST_CODE_ROLES[scope], role);

export const FX_TONE: Record<FxRate['status'], Tone> = { pending: 'warning', approved: 'success', rejected: 'neutral' };

export async function loadRates(): Promise<FxRate[]> {
  return check(await supabase.from('fx_rates').select('*').order('effective_date', { ascending: false }).order('entered_at', { ascending: false }).limit(500)) as FxRate[];
}

/** Codes of the company list plus the project's own codes. */
export async function loadCostCodes(projectId: string | null): Promise<CostCode[]> {
  let q = supabase.from('cost_codes').select('id, project_id, code, name, parent_id, level, kind, is_active, sort_order');
  q = projectId ? q.or(`project_id.is.null,project_id.eq.${projectId}`) : q.is('project_id', null);
  return check(await q.order('code')) as CostCode[];
}

export async function loadRollup(projectId: string): Promise<CostCodeRollup[]> {
  return check(await supabase.from('v_cost_code_rollup').select('*').eq('project_id', projectId)) as CostCodeRollup[];
}

export interface BoqLite { id: string; item_no: string; description: string; unit: string; cost_code_id: string | null }
export async function loadBoqItems(projectId: string): Promise<BoqLite[]> {
  return check(await supabase.from('boq_items').select('id, item_no, description, unit, cost_code_id')
    .eq('project_id', projectId).is('deleted_at', null).order('item_no').limit(5000)) as BoqLite[];
}

export async function poFxCheck(poId: string): Promise<PoFxCheck> {
  const { data, error } = await supabase.rpc('po_fx_check', { p_po: poId });
  if (error) throw new Error(error.message);
  return data as PoFxCheck;
}

export async function loadPoCurrency(poId: string): Promise<PoCurrencyRow | null> {
  return (check(await supabase.from('v_po_currency').select('*').eq('po_id', poId).maybeSingle()) as PoCurrencyRow | null) ?? null;
}

export async function loadInvoiceFx(invoiceId: string): Promise<SupplierInvoiceFx | null> {
  return (check(await supabase.from('supplier_invoice_fx').select('*').eq('invoice_id', invoiceId).maybeSingle()) as SupplierInvoiceFx | null) ?? null;
}

/** "1 USD = 120.50 ETB" */
export const rateText = (quote: string, rate: number | null | undefined, base = 'ETB') =>
  rate == null ? '—' : `1 ${quote} = ${Number(rate).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${base}`;

/** Latest approved rate (1 quote = rate × base) on or before the date, or null. With a project: that project's own
 *  approved rate first (e.g. a contract-fixed rate), else the company rate — the same rule the database uses. */
export async function latestApprovedRate(base: string, quote: string, onDate: string, projectId?: string | null): Promise<FxRate | null> {
  if (!quote || quote === base) return null;
  if (projectId) {
    const { data, error } = await supabase.rpc('fx_rate_for_project', { p_project: projectId, p_quote: quote, p_date: onDate });
    if (error) throw error;
    return (data as FxRate | null) ?? null;
  }
  const rows = check(await supabase.from('fx_rates').select('*').is('project_id', null).eq('base_currency', base).eq('quote_currency', quote)
    .eq('status', 'approved').lte('effective_date', onDate).order('effective_date', { ascending: false }).limit(1)) as FxRate[];
  return rows[0] ?? null;
}

/** Currency already stored on a PO and the original (foreign) line prices. */
export interface DocFx { currency: string | null; fx_rate: number | null; fx_rate_date: string | null; fx_source: string | null; origs: Record<string, string> }
export async function loadPoFx(poId: string): Promise<DocFx> {
  const [po, pr] = await Promise.all([
    supabase.from('purchase_orders').select('currency, fx_rate, fx_rate_date, fx_source').eq('id', poId).maybeSingle().then(check),
    supabase.from('po_line_prices').select('po_line_id, orig_unit_price, po_lines!inner(po_id)').eq('po_lines.po_id', poId).then(check),
  ]);
  const h = (po ?? {}) as Partial<DocFx>;
  const origs: Record<string, string> = {};
  for (const r of (pr ?? []) as { po_line_id: string; orig_unit_price: number | null }[]) if (r.orig_unit_price != null) origs[r.po_line_id] = String(r.orig_unit_price);
  return { currency: h.currency ?? null, fx_rate: h.fx_rate ?? null, fx_rate_date: h.fx_rate_date ?? null, fx_source: h.fx_source ?? null, origs };
}

/** Common purchase currencies offered in forms (any approved rate's currency is added too). */
export const COMMON_CURRENCIES = ['USD', 'EUR', 'CNY', 'GBP', 'AED', 'INR', 'TRY'];
