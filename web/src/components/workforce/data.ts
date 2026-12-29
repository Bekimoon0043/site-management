// Workforce data layer (contract: lib/contract-workforce.ts, migration 20261223000040_workforce.sql).
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type {
  Crew, CrewMember, GateCheckResult, RosterWorker, RpcMapWorkforce, TaskCrewDay, TimeCard, TimeCardAttendancePayload, TimeCardAttendanceRow,
  TimeCardLine, WorkerCertificate, WorkerGateCheckPayload, WorkerGateScan, WorkerInduction,
} from '../../lib/contract-workforce';

export async function wfRpc<N extends keyof RpcMapWorkforce>(name: N, payload: Omit<RpcMapWorkforce[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

export async function gateCheck(p: WorkerGateCheckPayload): Promise<GateCheckResult> {
  const { data, error } = await supabase.rpc('worker_gate_check', { p });
  if (error) throw new Error(error.message);
  return data as GateCheckResult;
}

export async function timeCardAttendance(p: TimeCardAttendancePayload): Promise<TimeCardAttendanceRow[]> {
  const { data, error } = await supabase.rpc('get_time_card_attendance', { p });
  if (error) throw new Error(error.message);
  return (data ?? []) as TimeCardAttendanceRow[];
}

export async function signWorkerQr(projectId: string, workerId: string): Promise<string> {
  const { data, error } = await supabase.rpc('sign_qr', { p: { project_id: projectId, entity_type: 'labour_worker', entity_id: workerId } });
  if (error) throw new Error(error.message);
  return (data as { code: string }).code;
}

export const loadRoster = (projectId: string) => fetchAll<RosterWorker>((a, b) => supabase.from('v_worker_roster').select('*')
  .eq('project_id', projectId).order('badge_no').range(a, b));
export const loadInductions = async (workerId: string) => check(await supabase.from('worker_inductions').select('*')
  .eq('worker_id', workerId).order('inducted_on', { ascending: false })) as WorkerInduction[];
export const loadCertificates = async (workerId: string) => check(await supabase.from('worker_certificates').select('*')
  .eq('worker_id', workerId).is('deleted_at', null).order('cert_type')) as WorkerCertificate[];
export const loadGateScans = async (projectId: string, workerId: string) => check(await supabase.from('worker_gate_scans').select('*')
  .eq('project_id', projectId).eq('worker_id', workerId).order('scanned_at', { ascending: false }).limit(20)) as WorkerGateScan[];
export const loadScansOn = async (projectId: string, day: string) => check(await supabase.from('worker_gate_scans').select('worker_id, scanned_at')
  .eq('project_id', projectId).gte('scanned_at', `${day}T00:00:00+03:00`).lt('scanned_at', `${day}T23:59:59+03:00`)) as Pick<WorkerGateScan, 'worker_id' | 'scanned_at'>[];
/** Register fields that payment screens don't load (labour_workers is readable by payment roles and site engineers). */
export const loadWorkerProfile = async (workerId: string) => check(await supabase.from('labour_workers')
  .select('id, badge_no, status, status_reason, joined_on, emergency_name, emergency_phone, phone, id_no').eq('id', workerId).maybeSingle()) as
  { id: string; badge_no: string | null; status: string; status_reason: string | null; joined_on: string | null; emergency_name: string | null;
    emergency_phone: string | null; phone: string | null; id_no: string | null } | null;

export const loadCrews = async (projectId: string) => {
  const [crews, members] = await Promise.all([
    supabase.from('crews').select('*').eq('project_id', projectId).order('name').then(check) as Promise<Crew[]>,
    supabase.from('crew_members').select('*').eq('project_id', projectId).then(check) as Promise<CrewMember[]>,
  ]);
  return crews.map((c) => ({ ...c, members: members.filter((m) => m.crew_id === c.id).map((m) => m.worker_id) }));
};
export type CrewWithMembers = Crew & { members: string[] };

export async function loadTimeCards(projectId: string, from: string, to: string) {
  const cards = await fetchAll<TimeCard>((a, b) => supabase.from('time_cards').select('*').eq('project_id', projectId)
    .gte('work_date', from).lte('work_date', to).order('work_date', { ascending: false }).order('number').range(a, b));
  const ids = cards.map((c) => c.id);
  const lines: TimeCardLine[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    lines.push(...(check(await supabase.from('time_card_lines').select('*').in('time_card_id', ids.slice(i, i + 200))) as TimeCardLine[]));
  }
  return cards.map((c) => ({ ...c, lines: lines.filter((l) => l.time_card_id === c.id) }));
}
export type TimeCardWithLines = TimeCard & { lines: TimeCardLine[] };
export const loadTimeCard = async (id: string) => {
  const c = check(await supabase.from('time_cards').select('*').eq('id', id).maybeSingle()) as TimeCard | null;
  if (!c) return null;
  const lines = check(await supabase.from('time_card_lines').select('*').eq('time_card_id', id)) as TimeCardLine[];
  return { ...c, lines } as TimeCardWithLines;
};
export const loadTaskCrewDays = async (projectId: string, from: string, to: string) => check(await supabase.from('v_task_crew_days').select('*')
  .eq('project_id', projectId).gte('work_date', from).lte('work_date', to)) as TaskCrewDay[];

export interface TaskOpt { id: string; name: string; wbs: string | null }
export const loadTaskOptions = (projectId: string) => fetchAll<TaskOpt>((a, b) => supabase.from('schedule_tasks').select('id, name, wbs')
  .eq('project_id', projectId).is('deleted_at', null).eq('is_summary', false).order('sort_order').range(a, b));
export const loadTrades = async () => check(await supabase.from('labour_trades').select('id, name, name_am, required_certs')
  .is('deleted_at', null).order('sort_order')) as { id: string; name: string; name_am: string | null; required_certs: string[] }[];

export const etToday = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => new Date(new Date(`${d}T00:00:00Z`).getTime() + n * 86400_000).toISOString().slice(0, 10);
