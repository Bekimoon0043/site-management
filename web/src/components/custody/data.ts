// Site custody data layer (contract: lib/contract-custody.ts, migration 20261230000010_custody.sql).
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type {
  CustodyBalance, CustodyCase, CustodyCount, CustodyLine, CustodyMove, CustodyUsage, CustodyValue, RpcMapCustody,
} from '../../lib/contract-custody';

/** Omit that keeps unions (custody_action is a union of actions). */
type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export async function custodyRpc<N extends keyof RpcMapCustody>(name: N, payload: DistOmit<RpcMapCustody[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

export const loadBalances = (projectId: string) => fetchAll<CustodyBalance>((a, b) => supabase.from('v_custody_balance').select('*')
  .eq('project_id', projectId).order('last_move_at', { ascending: false }).range(a, b));

export const loadOpenLines = async (projectId: string) => check(await supabase.from('custody_lines').select('*')
  .eq('project_id', projectId).in('status', ['in_transit', 'partly_received']).order('issued_at')) as CustodyLine[];

/** Entries that someone still has to act on. */
export const loadOpenMoves = async (projectId: string) => check(await supabase.from('custody_moves').select('*')
  .eq('project_id', projectId).in('status', ['reported', 'held', 'in_transit', 'pending']).order('recorded_at').limit(500)) as CustodyMove[];

export const loadHolderMoves = async (projectId: string, holderId: string, specId: string) => check(await supabase.from('custody_moves').select('*')
  .eq('project_id', projectId).eq('holder_id', holderId).eq('material_spec_id', specId).order('event_at', { ascending: false }).limit(300)) as CustodyMove[];

export const loadHolderCounts = async (projectId: string, holderId: string, specId: string) => check(await supabase.from('custody_counts').select('*')
  .eq('project_id', projectId).eq('holder_id', holderId).eq('material_spec_id', specId).order('cut_off', { ascending: false }).limit(50)) as CustodyCount[];

export const loadCases = async (projectId: string, open: boolean) => {
  let q = supabase.from('custody_cases').select('*').eq('project_id', projectId);
  q = open ? q.eq('status', 'open') : q.eq('status', 'resolved');
  return check(await q.order('raised_at', { ascending: false }).limit(300)) as CustodyCase[];
};

export const loadUsage = (projectId: string) => fetchAll<CustodyUsage>((a, b) => supabase.from('v_custody_usage').select('*')
  .eq('project_id', projectId).order('element_code').range(a, b));

/** Price roles only (empty for everyone else). */
export const loadValues = async (projectId: string) => {
  const { data, error } = await supabase.from('v_custody_value').select('*').eq('project_id', projectId);
  return error ? [] : (data ?? []) as CustodyValue[];
};

export const loadCostingOn = async (projectId: string) => {
  const { data } = await supabase.from('project_settings').select('custody_costing').eq('project_id', projectId).maybeSingle();
  return !!(data as { custody_costing?: boolean } | null)?.custody_costing;
};

export const loadMove = async (id: string) => check(await supabase.from('custody_moves').select('*').eq('id', id).maybeSingle()) as CustodyMove | null;
export const loadLine = async (id: string) => check(await supabase.from('custody_lines').select('*').eq('id', id).maybeSingle()) as CustodyLine | null;
export const loadCase = async (id: string) => check(await supabase.from('custody_cases').select('*').eq('id', id).maybeSingle()) as CustodyCase | null;

/** Same location? (nulls equal). */
export const sameLoc = (a: { block_id: string | null; level_id: string | null; zone_id: string | null }, b: { block_id: string | null; level_id: string | null; zone_id: string | null }) =>
  a.block_id === b.block_id && a.level_id === b.level_id && a.zone_id === b.zone_id;

export const balKey = (b: Pick<CustodyBalance, 'holder_id' | 'material_spec_id' | 'block_id' | 'level_id' | 'zone_id'>) =>
  [b.holder_id, b.material_spec_id, b.block_id ?? '', b.level_id ?? '', b.zone_id ?? ''].join('|');
