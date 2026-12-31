// Project stages (spec M03). Mirrors supabase/migrations/20261231000050_project_stages.sql.
// Copy of shared/contract-stages.ts — keep web/src/lib and mobile/src/lib in step (npm run sync:contract).

export type ProjectStage =
  | 'planning' | 'mobilization' | 'execution' | 'suspended' | 'handover' | 'defects' | 'closed' | 'cancelled';

export const STAGE_ORDER: ProjectStage[] = ['planning', 'mobilization', 'execution', 'handover', 'defects', 'closed'];

export const STAGE_LABEL: Record<ProjectStage, string> = {
  planning: 'Planning', mobilization: 'Mobilization', execution: 'Execution', suspended: 'On hold',
  handover: 'Handover', defects: 'Defects period', closed: 'Closed', cancelled: 'Cancelled',
};

export const STAGE_HELP: Record<ProjectStage, string> = {
  planning: 'Concept and design. Purchasing is open for early orders.',
  mobilization: 'Setting up the site: people, stores, safety and controls.',
  execution: 'Construction is under way.',
  suspended: 'On hold. New requests, orders and store issues are blocked. Deliveries against existing orders, returns, counts and payments already approved still go ahead.',
  handover: 'Areas are being handed over to the client.',
  defects: 'Handed over. Defects are repaired until the liability period ends.',
  closed: 'Closed. Nothing new can be started; an admin can reopen it.',
  cancelled: 'Cancelled. Nothing new can be started; an admin can reopen it.',
};

/** Badge tone used on the project header. */
export const STAGE_TONE: Record<ProjectStage, 'neutral' | 'info' | 'success' | 'warning' | 'danger'> = {
  planning: 'neutral', mobilization: 'info', execution: 'success', suspended: 'danger',
  handover: 'info', defects: 'warning', closed: 'neutral', cancelled: 'neutral',
};

/** Allowed moves — the database enforces the same list (app.stage_next). */
export const STAGE_NEXT: Record<ProjectStage, ProjectStage[]> = {
  planning: ['mobilization', 'execution', 'cancelled'],
  mobilization: ['execution', 'planning', 'suspended', 'cancelled'],
  execution: ['suspended', 'handover', 'cancelled'],
  suspended: ['mobilization', 'execution', 'handover', 'defects', 'cancelled'],
  handover: ['defects', 'execution', 'suspended'],
  defects: ['closed', 'handover'],
  closed: ['defects'],
  cancelled: ['planning'],
};

export function stageOf(p: { stage?: string | null } | null | undefined): ProjectStage {
  const s = (p?.stage ?? 'execution') as ProjectStage;
  return s in STAGE_LABEL ? s : 'execution';
}

/** New requests, RFQs, orders and store issues are refused in these stages. */
export function isOnHold(p: { stage?: string | null } | null | undefined): boolean {
  const s = stageOf(p);
  return s === 'suspended' || s === 'closed' || s === 'cancelled';
}

/** The message shown when a new request is refused (offline as well as online). */
export function holdMessage(p: { code?: string; stage?: string | null } | null | undefined): string {
  const s = stageOf(p);
  const code = p?.code ?? 'This project';
  if (s === 'suspended') return `${code} is on hold. New requests, orders and store issues wait until the project restarts.`;
  return `${code} is ${STAGE_LABEL[s].toLowerCase()}. New requests, orders and store issues cannot be started.`;
}

export interface StageEvent {
  id: string; project_id: string; from_stage: ProjectStage | null; to_stage: ProjectStage; reason: string;
  effective_date: string; readiness_note: string | null; restart_by: string | null; override_reason: string | null;
  decided_by: string | null; decided_at: string;
}

export interface ClosureItem {
  key: string; group: string; label: string; count: number; blocking: boolean; todo: string; link: string | null; detail?: string | null;
}
export interface ClosureChecklist { project_id: string; items: ClosureItem[]; blocking: number; clear: boolean }
