// Quality (M19) — data layer. Contract: lib/contract-quality.ts; migration 20261230000030_quality_acceptance_ncr.sql.
// Every write goes through an RPC; the database checks roles, independence and the 'quality' module for externals.
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type {
  AcceptedQuantity, NcrStatus, QualityAcceptance, QualityInspectionRow, QualityItp, QualityItpItem, QualityNcr, QualityNcrCost,
  QualityNcrEvent, QualitySummary, QualityWitness, RpcMapQuality,
} from '../../lib/contract-quality';
import type { Tone } from '../ui';

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export async function qualityRpc<N extends keyof RpcMapQuality>(name: N, payload: DistOmit<RpcMapQuality[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

export const OPEN_NCR: NcrStatus[] = ['open', 'in_progress', 'verification'];

export const loadSummary = async (projectId: string) => {
  const { data, error } = await supabase.rpc('quality_summary', { p: { project_id: projectId } });
  if (error) throw new Error(error.message);
  return data as QualitySummary;
};
export const loadAccepted = (projectId: string) => fetchAll<AcceptedQuantity>((a, b) => supabase.from('v_accepted_quantities').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));
export const loadAcceptances = async (measurementId: string) => check(await supabase.from('quality_acceptances').select('*')
  .eq('measurement_id', measurementId).order('seq')) as QualityAcceptance[];
export const loadNcrs = (projectId: string) => fetchAll<QualityNcr>((a, b) => supabase.from('quality_ncrs').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));
export async function loadNcr(id: string) {
  const ncr = check(await supabase.from('quality_ncrs').select('*').eq('id', id).single()) as QualityNcr;
  const [events, costs] = await Promise.all([
    supabase.from('quality_ncr_events').select('*').eq('ncr_id', id).order('created_at').then(check) as Promise<QualityNcrEvent[]>,
    // price roles only (RLS returns nothing to others)
    supabase.from('quality_ncr_costs').select('*').eq('ncr_id', id).is('deleted_at', null).order('created_at').then(check) as Promise<QualityNcrCost[]>,
  ]);
  return { ncr, events, costs };
}
export const loadItps = async (projectId: string) => check(await supabase.from('quality_itps').select('*')
  .or(`project_id.is.null,project_id.eq.${projectId}`).is('deleted_at', null).order('code')) as QualityItp[];
export const loadItpItems = async (itpId: string) => check(await supabase.from('quality_itp_items').select('*')
  .eq('itp_id', itpId).is('deleted_at', null).order('seq')) as QualityItpItem[];
export const loadQualityInspections = (projectId: string) => fetchAll<QualityInspectionRow>((a, b) => supabase.from('v_quality_inspections').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));
export const loadWitnesses = async (inspectionId: string) => check(await supabase.from('quality_inspection_witnesses').select('*')
  .eq('inspection_id', inspectionId).order('created_at')) as QualityWitness[];
/** Element labels for external readers (they cannot read the elements table). */
export async function loadExternalElements(projectId: string) {
  const rows = check(await supabase.from('v_quality_elements').select('*').eq('project_id', projectId).order('code')) as
    { id: string; code: string; element_type: string; block_code: string | null; level_code: string | null }[];
  return new Map(rows.map((r) => [r.id, [r.block_code, r.level_code, r.code].filter(Boolean).join(' · ')]));
}

export const NCR_TONE: Record<NcrStatus, Tone> = { open: 'warning', in_progress: 'info', verification: 'violet', closed: 'success', cancelled: 'neutral' };
export const MEAS_TONE: Record<string, Tone> = { open: 'info', partly_accepted: 'warning', accepted: 'success', rejected: 'danger', void: 'neutral' };
export const ACC_TONE: Record<string, Tone> = { proposed: 'info', approved: 'success', declined: 'neutral', reversed: 'danger' };
export const CLASS_TONE: Record<string, Tone> = { minor: 'neutral', major: 'warning', critical: 'danger' };

/** NCR flow shown as a stepper: Raised → Decision → Fix → Ready → Verified → Closed. */
export const NCR_STEPS = ['Raised', 'Decision', 'Fix', 'Ready', 'Verified', 'Closed'];
/** Index of the current step (steps before it are done). */
export function ncrStep(n: Pick<QualityNcr, 'status' | 'disposition_status'>): number {
  if (n.status === 'closed') return 6;
  if (n.status === 'verification') return 4;
  if (n.status === 'in_progress') return 2;
  return 1;
}
/** One plain sentence: who has to act next on this NCR. */
export function ncrNext(n: QualityNcr, person: (id: string | null) => string): string {
  if (n.status === 'cancelled') return 'Cancelled — no further action.';
  if (n.status === 'closed') return `Closed${n.verified_by ? ` — verified by ${person(n.verified_by)}` : ''}.`;
  if (n.status === 'verification') return `Next: someone other than ${person(n.ready_by)} checks the corrected work and closes the NCR.`;
  if (n.status === 'in_progress') {
    const who = n.owner_user_id ? person(n.owner_user_id) : n.responsible_party || 'the owner';
    return `Next: ${who} does the fix, then marks it done with retest evidence${n.due_date ? ` (due ${n.due_date})` : ''}.`;
  }
  if (n.disposition_status === 'proposed') return `Next: an approver other than ${person(n.disposition_by)} approves or declines the decision.`;
  return 'Next: QA decides how to resolve it — rework, repair, accept as is or reject.';
}
