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
}

/** Who uploads sheet files / places pins (the server re-checks). Everyone on the project views. */
export const DRAWING_ROLES = {
  upload: ['office_engineer', 'coordinator', 'manager', 'admin'],
  pin: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
  moveAny: ['office_engineer', 'coordinator', 'manager', 'admin'],
} as const;
