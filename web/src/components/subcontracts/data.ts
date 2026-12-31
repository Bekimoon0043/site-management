// Subcontract controls data layer (contract: lib/contract-subcontracts.ts, migration 20261230000070_subcontract_controls.sql).
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type {
  InspectionRule, OverQtyRule, RpcMapSubcontracts, SubcontractAmendment, SubcontractAmendmentLine, SubcontractItemBalance,
  SubcontractOverlap, SubcontractStatement,
} from '../../lib/contract-subcontracts';

type Payload<N extends keyof RpcMapSubcontracts> = Omit<RpcMapSubcontracts[N], 'op_id'> & { op_id?: string };

export async function scRpc<N extends keyof RpcMapSubcontracts>(name: N, payload: Payload<N>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

export const loadStatements = (projectId: string) => fetchAll<SubcontractStatement>((a, b) => supabase.from('v_subcontract_statement').select('*')
  .eq('project_id', projectId).order('number').range(a, b));

export const loadStatement = async (subcontractId: string) =>
  check(await supabase.from('v_subcontract_statement').select('*').eq('subcontract_id', subcontractId).maybeSingle()) as SubcontractStatement | null;

export const loadItemBalances = async (subcontractId: string) =>
  check(await supabase.from('v_subcontract_item_balance').select('*').eq('subcontract_id', subcontractId).order('line_no')) as SubcontractItemBalance[];

export const loadOverlaps = async (projectId: string) =>
  check(await supabase.from('v_subcontract_overlaps').select('*').eq('project_id', projectId)) as SubcontractOverlap[];

export async function loadSubcontractOverlaps(subcontractId: string): Promise<{ key_type: string; label: string; subcontracts: number; total_qty: number; reference_qty: number | null }[]> {
  const { data, error } = await supabase.rpc('subcontract_overlaps', { p_subcontract: subcontractId });
  if (error) throw new Error(error.message);
  return (data ?? []) as never;
}

export const loadAmendments = (projectId: string) => fetchAll<SubcontractAmendment>((a, b) => supabase.from('subcontract_amendments').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));

export async function loadAmendment(id: string): Promise<{ a: SubcontractAmendment; lines: SubcontractAmendmentLine[] }> {
  const a = check(await supabase.from('subcontract_amendments').select('*').eq('id', id).single()) as SubcontractAmendment;
  const lines = check(await supabase.from('subcontract_amendment_lines').select('*').eq('amendment_id', id).order('line_no')) as SubcontractAmendmentLine[];
  return { a, lines };
}

export interface SubcontractRules { sc_over_qty_rule: OverQtyRule; sc_inspection_rule: InspectionRule }
export async function loadRules(projectId: string): Promise<SubcontractRules> {
  const { data } = await supabase.from('project_settings').select('sc_over_qty_rule, sc_inspection_rule').eq('project_id', projectId).maybeSingle();
  return { sc_over_qty_rule: (data?.sc_over_qty_rule as OverQtyRule) ?? 'block', sc_inspection_rule: (data?.sc_inspection_rule as InspectionRule) ?? 'warn' };
}
export async function saveRules(projectId: string, r: Partial<SubcontractRules>) {
  const { error } = await supabase.rpc('set_subcontract_rules', { p: { project_id: projectId, ...r } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
}
