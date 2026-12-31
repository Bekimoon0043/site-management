// Contract for drawings with pins (migration 20261223000020_drawing_pins.sql). Copy next to contract.ts in each app
// (npm run sync:contract).
//
// Sheets = document register revisions (project_documents / document_revisions). The sheet file is an attachment on
// entity_type 'document_revision' (kind 'drawing'); photos of a note pin are attachments on entity_type 'drawing_pin'
// with entity_id = the pin's origin_id, so they follow the pin across revisions.

import type { SyncTable } from './contract';

export interface Op { op_id?: string }

/** Tables synced to the phone (no money): the register, its revisions and the pins. Sheet files ride on attachments. */
export const SYNC_TABLES_DRAWINGS: SyncTable[] = [
  { name: 'project_documents', pk: ['id'] },
  { name: 'document_revisions', pk: ['id'] },
  { name: 'drawing_pins', pk: ['id'] },
];

export type PinEntityType = 'note' | 'snag' | 'rfi' | 'inspection' | 'task' | 'element';
export const PIN_ENTITY_LABELS: Record<PinEntityType, string> = {
  note: 'Note / photo', snag: 'Snag', rfi: 'RFI / instruction', inspection: 'Inspection', task: 'Schedule task', element: 'Element',
};

/** v_drawing_pins row: the pin plus the linked record's label and status. x / y are 0–1 of the page. */
export interface DrawingPin {
  id: string; origin_id: string; project_id: string; document_id: string; revision_id: string; page: number;
  x: number; y: number; entity_type: PinEntityType; entity_id: string | null; note: string | null;
  needs_check: boolean; carried_from: string | null; created_by: string; created_at: string; updated_at: string;
  label: string | null; status: string | null; is_open: boolean; severity: string | null;
}

export interface NewSnagFromPlan {
  id?: string; number: string; title: string; severity?: 'low' | 'medium' | 'high' | 'critical'; description?: string;
  element_id?: string; assignee_user_id?: string; due_date?: string; location_text?: string;
}

/** New pin (revision_id + position + link), or an existing pin by id to move / re-note / confirm. */
export interface SaveDrawingPinPayload extends Op {
  id: string; revision_id?: string; page?: number; x: number; y: number;
  entity_type?: PinEntityType; entity_id?: string | null; note?: string | null; new_snag?: NewSnagFromPlan;
}
export interface DeleteDrawingPinPayload extends Op { id: string }

export interface RpcMapDrawings {
  save_drawing_pin: SaveDrawingPinPayload;     // → { ok, id, origin_id, entity_type, entity_id }
  delete_drawing_pin: DeleteDrawingPinPayload; // → { ok, id }
  save_drawing_link: SaveDrawingLinkPayload;     // → { ok, id } | { ok, removed }
  acknowledge_drawing: AcknowledgeDrawingPayload; // → { ok, revision_id, doc_no, rev }
  refresh_drawing_impact: RefreshDrawingImpactPayload; // → { ok, impacts }
  cite_drawing: CiteDrawingPayload;             // → { ok, superseded }
  set_drawing_rule: SetDrawingRulePayload;      // → { ok, rule }
  release_week: ReleaseWeekPayload;             // → { ok, released, blocked, total_released }
}

/** Who uploads sheet files / places pins (the server re-checks). Everyone on the project views. */
export const DRAWING_ROLES = {
  upload: ['office_engineer', 'coordinator', 'manager', 'admin'],
  pin: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
  moveAny: ['office_engineer', 'coordinator', 'manager', 'admin'],
} as const;

// ---- Revision impact, site acknowledgement, weekly release gate (migration 20261231000060) ----
export type ImpactEntityType = 'task' | 'element' | 'inspection' | 'material_request' | 'purchase_order' | 'lookahead_item' | 'permit';
export const IMPACT_LABELS: Record<ImpactEntityType, string> = {
  task: 'Schedule tasks', element: 'Elements', inspection: 'Open inspections', material_request: 'Material requests',
  purchase_order: 'Purchase orders', lookahead_item: 'Look-ahead items', permit: 'Permits to work',
};
export interface DrawingImpactRow { entity_type: ImpactEntityType; entity_id: string; label: string; via: string; owner_id: string | null; owner_name: string | null }
export interface DrawingLinkRow { id: string; task_id: string | null; element_id: string | null; block_id: string | null; level_id: string | null; zone_id: string | null; label: string | null }
export interface DrawingAckRow { user_id: string; name: string; role: string; acked_at: string | null }
export interface DrawingImpact {
  revision_id: string; document_id: string; doc_no: string; rev: string; current: boolean; previous_rev: string | null;
  impacts: DrawingImpactRow[]; links: DrawingLinkRow[]; acknowledgements: DrawingAckRow[]; my_ack: string | null;
}
export interface DrawingToAck { revision_id: string; document_id: string; doc_no: string; title: string; rev: string; received_on: string; impacts: number }

export type SaveDrawingLinkPayload =
  | { op_id: string; project_id: string; document_id: string; task_id?: string; element_id?: string; block_id?: string; level_id?: string; zone_id?: string }
  | { op_id: string; id: string; remove: true };
export interface AcknowledgeDrawingPayload { op_id: string; revision_id: string; note?: string }
export interface CiteDrawingPayload { op_id: string; entity_type: 'inspection' | 'permit' | 'progress'; entity_id: string; revision_id: string | null }
export interface SetDrawingRulePayload { op_id: string; project_id: string; rule: 'warn' | 'block' }
export interface RefreshDrawingImpactPayload { op_id: string; revision_id: string }
export interface ReleaseWeekPayload { op_id: string; week_id: string; commitment_ids?: string[] }

export interface ReleaseBlocker { check: string; label: string }
export interface ReleaseItem {
  commitment_id: string; description: string; task: string; wbs: string | null; responsible_id: string | null; responsible_name: string | null;
  target_pct: number | null; release_status: 'draft' | 'released' | 'blocked'; released_at: string | null;
  outcome: 'pending' | 'completed' | 'not_completed'; rnc_code: string | null; blockers: ReleaseBlocker[];
}
export interface ReleaseWeek {
  week_id: string; week_no: number; week_start: string; week_end: string; status: 'open' | 'committed' | 'closed';
  ppc: number | null; committed_count: number | null; completed_count: number | null; items: ReleaseItem[];
}
export interface ReleasedWork {
  commitment_id: string; description: string; task: string; wbs: string | null; week_id: string; week_no: number; week_start: string; week_end: string;
  target_pct: number | null; target_qty: number | null; target_uom: string | null; outcome: string; schedule_task_id: string | null;
}
export interface PpcHistory {
  weeks: { week_id: string; week_no: number; week_start: string; period: string; committed: number | null; completed: number | null; ppc: number | null; released: number }[];
  reasons: { code: string; label: string; count: number }[];
}
