// Labour administration data layer (contract: lib/contract-labour.ts, migration 20261230000080_labour_admin.sql).
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type {
  CrewRoster, CrewRosterLine, PayrollCorrection, RosterCompare, RpcMapLabour, SiteAdminRequest, WorkerLeave,
} from '../../lib/contract-labour';

export async function labourRpc<N extends keyof RpcMapLabour>(name: N, payload: Omit<RpcMapLabour[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

export async function rosterCompare(projectId: string, workDate: string): Promise<RosterCompare> {
  const { data, error } = await supabase.rpc('get_roster_compare', { p: { project_id: projectId, work_date: workDate } });
  if (error) throw new Error(error.message);
  return data as RosterCompare;
}

export const loadLeave = (projectId: string) => fetchAll<WorkerLeave>((a, b) => supabase.from('worker_leave').select('*')
  .eq('project_id', projectId).order('from_date', { ascending: false }).range(a, b));
export const loadLeaveRow = async (id: string) => check(await supabase.from('worker_leave').select('*').eq('id', id).maybeSingle()) as WorkerLeave | null;

export async function loadRosters(projectId: string, day: string) {
  const rosters = check(await supabase.from('crew_rosters').select('*').eq('project_id', projectId).eq('work_date', day)) as CrewRoster[];
  const lines = rosters.length
    ? check(await supabase.from('crew_roster_lines').select('*').in('roster_id', rosters.map((r) => r.id))) as CrewRosterLine[] : [];
  return rosters.map((r) => ({ ...r, lines: lines.filter((l) => l.roster_id === r.id) }));
}
export type RosterWithLines = CrewRoster & { lines: CrewRosterLine[] };

export const loadCorrections = (projectId: string) => fetchAll<PayrollCorrection>((a, b) => supabase.from('payroll_corrections').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));
export const loadCorrection = async (id: string) => check(await supabase.from('payroll_corrections').select('*').eq('id', id).maybeSingle()) as PayrollCorrection | null;

export interface PaidPayroll { id: string; number: string; period_from: string; period_to: string; status: string; ot_multiplier: number }
export const loadPaidPayrolls = async (projectId: string) => check(await supabase.from('labour_payrolls')
  .select('id, number, period_from, period_to, status, ot_multiplier').eq('project_id', projectId).eq('status', 'paid')
  .order('period_to', { ascending: false }).limit(60)) as PaidPayroll[];
export interface PayLine { worker_id: string; days: number; ot_hours: number; daily_rate: number; gross: number; tax_pct: number; net: number }
export const loadPayLines = async (payrollId: string) => check(await supabase.from('labour_payroll_lines')
  .select('worker_id, days, ot_hours, daily_rate, gross, tax_pct, net').eq('payroll_id', payrollId)) as PayLine[];

export const loadSiteRequests = (projectId: string) => fetchAll<SiteAdminRequest>((a, b) => supabase.from('site_admin_requests').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));
export const loadSiteRequest = async (id: string) => check(await supabase.from('site_admin_requests').select('*').eq('id', id).maybeSingle()) as SiteAdminRequest | null;
