// Safety data layer (contract: lib/contract-safety.ts, migration 20261230000040_safety.sql).
import { fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type { HseAction, RpcMapSafety, SafetyObservation, SafetyOfficer, SafetyWalk, StopWorkOrder } from '../../lib/contract-safety';
import type { Lookups } from '../../lib/hooks';

export async function safetyRpc<N extends keyof RpcMapSafety>(name: N, payload: Omit<RpcMapSafety[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

export async function setSafetyOfficer(projectId: string, userId: string, remove = false) {
  const { error } = await supabase.rpc('set_safety_officer', { p: { project_id: projectId, user_id: userId, remove } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
}

export const loadStops = (projectId: string) => fetchAll<StopWorkOrder>((a, b) => supabase.from('stop_work_orders').select('*')
  .eq('project_id', projectId).order('raised_at', { ascending: false }).range(a, b));
export const loadActions = (projectId: string) => fetchAll<HseAction>((a, b) => supabase.from('hse_actions').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));
export const loadObservations = (projectId: string) => fetchAll<SafetyObservation>((a, b) => supabase.from('safety_observations').select('*')
  .eq('project_id', projectId).order('observed_at', { ascending: false }).range(a, b));
export const loadWalks = (projectId: string) => fetchAll<SafetyWalk>((a, b) => supabase.from('safety_walks').select('*')
  .eq('project_id', projectId).order('walk_date', { ascending: false }).range(a, b));
export const loadOfficers = (projectId: string) => fetchAll<SafetyOfficer>((a, b) => supabase.from('project_safety_officers').select('*')
  .eq('project_id', projectId).range(a, b));

export interface TaskOption { id: string; name: string; wbs: string | null }
export const loadTaskOptions = (projectId: string) => fetchAll<TaskOption>((a, b) => supabase.from('schedule_tasks').select('id, name, wbs')
  .eq('project_id', projectId).eq('is_summary', false).order('wbs').range(a, b)).catch(() => [] as TaskOption[]);

export async function loadOne<T>(table: string, id: string): Promise<T | null> {
  const { data, error } = await supabase.from(table).select('*').eq('id', id).maybeSingle();
  if (error) throw new Error(error.message);
  return data as T | null;
}

/** Overdue reminders also run when the register opens (no cron on some installs). Best effort. */
export const runReminders = (projectId: string) => { void supabase.rpc('hse_reminders_now', { p_project: projectId }); };

/** "Block A · L2" style label for what a stop covers. */
export function stopTarget(s: StopWorkOrder, L: Lookups, tasks: TaskOption[] = []): string {
  switch (s.scope) {
    case 'project': return 'Whole site';
    case 'block': return `Block ${L.block(s.block_id)}`;
    case 'level': {
      const lv = L.levels.find((l) => l.id === s.level_id);
      return lv ? `${L.block(lv.block_id)} · ${lv.name || lv.code}` : 'Level';
    }
    case 'zone': return `Zone ${L.zones.find((z) => z.id === s.zone_id)?.name ?? ''}`;
    case 'element': return L.element(s.element_id);
    case 'task': return tasks.find((t) => t.id === s.task_id)?.name ?? 'Schedule task';
  }
}
