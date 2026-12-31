// Drawings with pins — data layer (contract: lib/contract-drawings.ts; migration 20261223000020_drawing_pins.sql).
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type { AppRole } from '../../lib/contract';
import { DRAWING_ROLES, type DrawingImpact, type DrawingImpactRow, type DrawingPin, type DrawingToAck, type PinEntityType, type RpcMapDrawings } from '../../lib/contract-drawings';
import type { DocumentRevision, ProjectDocument } from '../../lib/contract-office';
import type { AttachmentRow } from '../../lib/contract-photos';

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export async function drawingRpc<N extends keyof RpcMapDrawings>(name: N, payload: DistOmit<RpcMapDrawings[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

export const canDrawing = (role: AppRole | null | undefined, what: keyof typeof DRAWING_ROLES) =>
  !!role && (DRAWING_ROLES[what] as readonly string[]).includes(role);

export interface DrawingRow extends ProjectDocument { current_revision_id: string | null; open_pins: number; check_pins: number }

/** Drawings of the project with their current revision and open / to-check pin counts. */
export async function loadDrawings(projectId: string): Promise<DrawingRow[]> {
  const [docs, revs, pins] = await Promise.all([
    fetchAll<ProjectDocument>((a, b) => supabase.from('project_documents').select('*').eq('project_id', projectId)
      .eq('doc_type', 'drawing').is('deleted_at', null).order('doc_no').range(a, b)),
    fetchAll<Pick<DocumentRevision, 'id' | 'document_id' | 'superseded_at' | 'created_at'>>((a, b) => supabase.from('document_revisions')
      .select('id, document_id, superseded_at, created_at').eq('project_id', projectId).is('superseded_at', null).range(a, b)),
    fetchAll<Pick<DrawingPin, 'revision_id' | 'is_open' | 'needs_check'>>((a, b) => supabase.from('v_drawing_pins')
      .select('revision_id, is_open, needs_check').eq('project_id', projectId).range(a, b)),
  ]);
  const current = new Map<string, string>();
  for (const r of [...revs].sort((x, y) => x.created_at.localeCompare(y.created_at))) current.set(r.document_id, r.id);
  return docs.map((d) => {
    const rid = current.get(d.id) ?? null;
    const mine = rid ? pins.filter((p) => p.revision_id === rid) : [];
    return { ...d, current_revision_id: rid, open_pins: mine.filter((p) => p.is_open).length, check_pins: mine.filter((p) => p.needs_check).length };
  });
}

export interface SheetData {
  revision: DocumentRevision; document: ProjectDocument; revisions: DocumentRevision[];
  file: (AttachmentRow & { url: string | null }) | null; pins: DrawingPin[];
}

/** One revision: its document, all revisions of that document, the sheet file (signed URL, 1 h) and the pins. */
export async function loadSheet(revisionId: string): Promise<SheetData> {
  const revision = check(await supabase.from('document_revisions').select('*').eq('id', revisionId).single()) as DocumentRevision;
  const [document, revisions, files, pins] = await Promise.all([
    supabase.from('project_documents').select('*').eq('id', revision.document_id).single().then(check) as Promise<ProjectDocument>,
    supabase.from('document_revisions').select('*').eq('document_id', revision.document_id).order('created_at', { ascending: false }).then(check) as Promise<DocumentRevision[]>,
    supabase.from('attachments').select('*').eq('entity_type', 'document_revision').eq('entity_id', revisionId).is('deleted_at', null)
      .order('created_at', { ascending: false }).limit(1).then(check) as Promise<AttachmentRow[]>,
    supabase.from('v_drawing_pins').select('*').eq('revision_id', revisionId).order('created_at').then(check) as Promise<DrawingPin[]>,
  ]);
  let file: SheetData['file'] = null;
  if (files[0]) {
    const { data } = await supabase.storage.from('attachments').createSignedUrl(files[0].storage_path, 3600);
    file = { ...files[0], url: data?.signedUrl ?? null };
  }
  return { revision, document, revisions, file, pins };
}

export interface LinkOption { id: string; label: string }

/** Records a pin can link to, for the picker (open snags / RFIs first; at most 500 each). */
export async function loadLinkOptions(projectId: string, type: Exclude<PinEntityType, 'note'>): Promise<LinkOption[]> {
  const q = {
    snag: () => supabase.from('snags').select('id, number, title, status').eq('project_id', projectId).order('created_at', { ascending: false }).limit(500),
    rfi: () => supabase.from('rfis').select('id, number, subject, status').eq('project_id', projectId).neq('status', 'void').order('raised_on', { ascending: false }).limit(500),
    inspection: () => supabase.from('inspections').select('id, number, status, result').eq('project_id', projectId).order('created_at', { ascending: false }).limit(500),
    task: () => supabase.from('schedule_tasks').select('id, name, wbs, is_summary').eq('project_id', projectId).is('deleted_at', null).eq('is_summary', false).order('sort_order').limit(500),
    element: () => supabase.from('elements').select('id, code, element_type').eq('project_id', projectId).is('deleted_at', null).order('code').limit(500),
  }[type];
  const rows = check((await q()) as unknown as { data: Record<string, string | null>[] | null; error: { message: string } | null }) ?? [];
  return rows.map((r) => ({
    id: String(r.id),
    label: type === 'snag' ? `${r.number} · ${r.title} (${r.status})`
      : type === 'rfi' ? `${r.number} · ${r.subject} (${r.status})`
      : type === 'inspection' ? `${r.number} (${r.result ?? r.status})`
      : type === 'task' ? `${r.wbs ? `${r.wbs} ` : ''}${r.name}`
      : `${r.code} · ${r.element_type}`,
  }));
}

/** Where a pin's record opens in the console. */
export function recordLink(p: Pick<DrawingPin, 'entity_type' | 'entity_id'>): string | null {
  if (!p.entity_id) return null;
  switch (p.entity_type) {
    case 'snag': return `/quality?peek=${p.entity_id}#snags`;
    case 'inspection': return `/quality/inspections/${p.entity_id}`;
    case 'rfi': return '/office#rfis';
    case 'task': return `/schedule?peek=${p.entity_id}`;
    case 'element': return `/elements?peek=${p.entity_id}`;
    default: return null;
  }
}

export const isPdfFile = (f: { mime_type: string | null; storage_path: string }) =>
  f.mime_type === 'application/pdf' || /\.pdf$/i.test(f.storage_path);

// ---- Revision impact & acknowledgement (migration 20261231000060) ----
export async function loadImpact(revisionId: string): Promise<DrawingImpact> {
  const { data, error } = await supabase.rpc('get_drawing_impact', { p_revision: revisionId });
  if (error) throw new Error(error.message);
  return data as DrawingImpact;
}

/** Reissued drawings the signed-in person has not acknowledged yet. */
export async function loadDrawingsToAck(projectId: string): Promise<DrawingToAck[]> {
  const { data, error } = await supabase.rpc('my_drawings_to_acknowledge', { p_project: projectId });
  if (error) throw new Error(error.message);
  return (data ?? []) as DrawingToAck[];
}

/** Where an impact row opens in the console. */
export function impactLink(i: Pick<DrawingImpactRow, 'entity_type' | 'entity_id'>): string | null {
  switch (i.entity_type) {
    case 'task': return `/schedule?peek=${i.entity_id}`;
    case 'element': return `/elements?peek=${i.entity_id}`;
    case 'inspection': return `/quality/inspections/${i.entity_id}`;
    case 'material_request': return `/requests/${i.entity_id}`;
    case 'purchase_order': return `/procurement/po/${i.entity_id}`;
    case 'lookahead_item': return '/lookahead';
    case 'permit': return '/safety#permits';
    default: return null;
  }
}
