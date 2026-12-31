// Gate control + commissioning / handover / warranty data layer
// (contract: lib/contract-handover.ts; migrations 20261231000070_gate_control.sql, 20261231000071_handover.sql).
import { fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type {
  CommissioningSystem, CommissioningTest, ExpectedDelivery, GateArrival, GateReport, HandoverPack, PackStatus, SiteVisitor, WarrantyClaim,
} from '../../lib/contract-handover';

/** Write RPC with a fresh op_id (safe to retry); refreshes cached lists. */
export async function hoRpc(name: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

async function readRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}

// ---- gate
export const loadExpected = (projectId: string, day?: string) =>
  readRpc<ExpectedDelivery[]>('gate_expected_deliveries', { p_project: projectId, p_date: day ?? null }).then((r) => r ?? []);
export const loadArrivals = (projectId: string) => fetchAll<GateArrival>((a, b) => supabase.from('gate_arrivals').select('*')
  .eq('project_id', projectId).order('arrived_at', { ascending: false }).range(a, b), 2000);
export const loadVisitors = (projectId: string) => fetchAll<SiteVisitor>((a, b) => supabase.from('site_visitors').select('*')
  .eq('project_id', projectId).order('time_in', { ascending: false }).range(a, b), 2000);
export const loadGateReport = (projectId: string, from: string, to: string) =>
  readRpc<GateReport>('gate_report', { p_project: projectId, p_from: from, p_to: to });

// ---- handover
export const loadSystems = (projectId: string) => fetchAll<CommissioningSystem>((a, b) => supabase.from('commissioning_systems').select('*')
  .eq('project_id', projectId).order('number').range(a, b));
export const loadTests = (systemId: string) => fetchAll<CommissioningTest>((a, b) => supabase.from('commissioning_tests').select('*')
  .eq('system_id', systemId).order('created_at').range(a, b));
export const loadPacks = (projectId: string) => fetchAll<HandoverPack>((a, b) => supabase.from('handover_packs').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));
export const loadPackStatus = (packId: string) => readRpc<PackStatus>('handover_pack_status', { p_pack: packId });
export const loadClaims = (projectId: string) => fetchAll<WarrantyClaim>((a, b) => supabase.from('v_warranty_claims').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));

export interface Party { id: string; name: string }
export const loadSubcontractors = () => fetchAll<Party>((a, b) => supabase.from('subcontractors').select('id, name').order('name').range(a, b))
  .catch(() => [] as Party[]);

/** "2 h 15 min" since a moment. */
export function waited(at: string): string {
  const m = Math.max(0, Math.round((Date.now() - new Date(at).getTime()) / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} d ${h % 24} h`;
}
