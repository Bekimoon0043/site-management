// Design section — data layer (contract: lib/contract-design.ts; migrations 20261228000010_external_access.sql,
// 20261228000011_design.sql). Every write goes through an RPC; the database re-checks the folder access level.
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type { AppRole } from '../../lib/contract';
import type {
  DesignAccessCell, DesignAccessLog, DesignActivity, DesignChange, DesignComment, DesignDocumentRow, DesignFolderGrant, DesignFolderRow,
  DesignPerson, DesignReview, DesignReviewStep, DesignRevision, DesignTransmittal, DesignTransmittalItem, DesignTransmittalRecipient,
  ExternalModule, RpcMapDesign,
} from '../../lib/contract-design';
import { DESIGN_FILE_EXTENSIONS, DESIGN_MAX_FILE_BYTES } from '../../lib/contract-design';
import type { AttachmentRow } from '../../lib/contract-photos';

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export async function designRpc<N extends keyof RpcMapDesign>(name: N, payload: DistOmit<RpcMapDesign[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

export interface PersonName { id: string; full_name: string; role: AppRole }

/** Names for a set of user ids (external accounts only see people on their own projects). */
export async function loadNames(ids: Iterable<string | null | undefined>): Promise<Map<string, PersonName>> {
  const list = [...new Set([...ids].filter((x): x is string => !!x))];
  const out = new Map<string, PersonName>();
  for (let i = 0; i < list.length; i += 200) {
    const rows = check(await supabase.from('profiles').select('id, full_name, role').in('id', list.slice(i, i + 200))) as PersonName[];
    for (const r of rows ?? []) out.set(r.id, r);
  }
  return out;
}

export async function loadFolders(projectId: string): Promise<DesignFolderRow[]> {
  return check(await supabase.from('v_design_folders').select('*').eq('project_id', projectId).order('sort_order').order('name')) as DesignFolderRow[];
}

export async function loadDocuments(projectId: string): Promise<DesignDocumentRow[]> {
  return fetchAll<DesignDocumentRow>((a, b) => supabase.from('v_design_documents').select('*').eq('project_id', projectId)
    .is('deleted_at', null).order('doc_no').range(a, b));
}

export type FileRow = AttachmentRow & { url: string | null };

export interface DocumentData {
  doc: DesignDocumentRow; revisions: DesignRevision[]; reviews: (DesignReview & { steps: DesignReviewStep[] })[];
  comments: DesignComment[]; activity: DesignActivity[]; files: Map<string, FileRow[]>; names: Map<string, PersonName>;
}

/** One document with its revisions, reviews (and steps), comments, history, files (signed URLs, 1 h) and the names involved. */
export async function loadDocument(id: string): Promise<DocumentData> {
  const doc = check(await supabase.from('v_design_documents').select('*').eq('id', id).maybeSingle()) as DesignDocumentRow | null;
  if (!doc) throw new Error('This design document does not exist or you have no access to it');
  const [revisions, reviews, comments, activity] = await Promise.all([
    supabase.from('design_revisions').select('*').eq('document_id', id).order('seq', { ascending: false }).then(check) as Promise<DesignRevision[]>,
    supabase.from('design_reviews').select('*').eq('document_id', id).order('submitted_at', { ascending: false }).then(check) as Promise<DesignReview[]>,
    supabase.from('design_comments').select('*').eq('document_id', id).is('deleted_at', null).order('created_at').then(check) as Promise<DesignComment[]>,
    supabase.from('design_activity').select('*').eq('document_id', id).order('created_at', { ascending: false }).limit(300).then(check) as Promise<DesignActivity[]>,
  ]);
  const steps = reviews.length
    ? check(await supabase.from('design_review_steps').select('*').in('review_id', reviews.map((r) => r.id)).order('step_no')) as DesignReviewStep[]
    : [];
  const files = new Map<string, FileRow[]>();
  if (revisions.length) {
    const atts = check(await supabase.from('attachments').select('*').eq('entity_type', 'design_revision').in('entity_id', revisions.map((r) => r.id))
      .is('deleted_at', null).order('created_at', { ascending: false })) as AttachmentRow[];
    const signed = atts.length ? (await supabase.storage.from('attachments').createSignedUrls(atts.map((a) => a.storage_path), 3600)).data ?? [] : [];
    const urls = new Map(signed.map((s) => [s.path, s.signedUrl]));
    for (const a of atts) files.set(a.entity_id, [...(files.get(a.entity_id) ?? []), { ...a, url: urls.get(a.storage_path) ?? null }]);
  }
  const names = await loadNames([
    doc.created_by, ...revisions.map((r) => r.created_by), ...reviews.map((r) => r.submitted_by), ...steps.map((s) => s.reviewer_id),
    ...comments.flatMap((c) => [c.created_by, c.closed_by, ...c.mentions]), ...activity.map((a) => a.actor),
  ]);
  return {
    doc, revisions, comments, activity, files, names,
    reviews: reviews.map((r) => ({ ...r, steps: steps.filter((s) => s.review_id === r.id) })),
  };
}

/** People on the document's project with their level on its folder (reviewer / mention / transmittal pickers). */
export async function loadDocPeople(documentId: string): Promise<DesignPerson[]> {
  const { data, error } = await supabase.rpc('design_people', { p_document: documentId });
  if (error) throw new Error(error.message);
  return (data ?? []) as DesignPerson[];
}

export interface MyReviewRow { step: DesignReviewStep; review: DesignReview; doc: DesignDocumentRow | null }

/** Review steps waiting for me (the reviewer) on this project. */
export async function loadMyReviews(projectId: string, me: string): Promise<MyReviewRow[]> {
  const steps = check(await supabase.from('design_review_steps').select('*').eq('project_id', projectId).eq('reviewer_id', me)
    .eq('status', 'pending').order('due_date', { ascending: true, nullsFirst: false })) as DesignReviewStep[];
  if (!steps.length) return [];
  const reviews = check(await supabase.from('design_reviews').select('*').in('id', steps.map((s) => s.review_id)).eq('status', 'open')) as DesignReview[];
  const docs = reviews.length ? check(await supabase.from('v_design_documents').select('*').in('id', reviews.map((r) => r.document_id))) as DesignDocumentRow[] : [];
  return steps.flatMap((s) => {
    const review = reviews.find((r) => r.id === s.review_id);
    return review ? [{ step: s, review, doc: docs.find((d) => d.id === review.document_id) ?? null }] : [];
  });
}

export interface TransmittalRow extends DesignTransmittal { items: (DesignTransmittalItem & { label: string })[]; recipients: DesignTransmittalRecipient[] }

export async function loadTransmittals(projectId: string): Promise<{ rows: TransmittalRow[]; names: Map<string, PersonName> }> {
  const [ts, items, recips] = await Promise.all([
    supabase.from('design_transmittals').select('*').eq('project_id', projectId).order('sent_at', { ascending: false }).then(check) as Promise<DesignTransmittal[]>,
    supabase.from('design_transmittal_items').select('*').eq('project_id', projectId).then(check) as Promise<DesignTransmittalItem[]>,
    supabase.from('design_transmittal_recipients').select('*').eq('project_id', projectId).then(check) as Promise<DesignTransmittalRecipient[]>,
  ]);
  const revIds = [...new Set(items.map((i) => i.revision_id))];
  const revs = revIds.length ? check(await supabase.from('design_revisions').select('id, rev, document_id').in('id', revIds)) as Pick<DesignRevision, 'id' | 'rev' | 'document_id'>[] : [];
  const docIds = [...new Set(revs.map((r) => r.document_id))];
  const docs = docIds.length ? check(await supabase.from('design_documents').select('id, doc_no, title').in('id', docIds)) as { id: string; doc_no: string; title: string }[] : [];
  const label = (rid: string) => {
    const r = revs.find((x) => x.id === rid);
    const d = r && docs.find((x) => x.id === r.document_id);
    return d && r ? `${d.doc_no} rev ${r.rev} — ${d.title}` : 'Revision you cannot open';
  };
  const names = await loadNames([...ts.map((t) => t.sent_by), ...recips.map((r) => r.user_id)]);
  return {
    names,
    rows: ts.map((t) => ({
      ...t, items: items.filter((i) => i.transmittal_id === t.id).map((i) => ({ ...i, label: label(i.revision_id) })),
      recipients: recips.filter((r) => r.transmittal_id === t.id),
    })),
  };
}

export interface ChangeRow extends DesignChange { document_ids: string[] }

export async function loadChanges(projectId: string): Promise<{ rows: ChangeRow[]; names: Map<string, PersonName> }> {
  const [cs, links] = await Promise.all([
    supabase.from('design_changes').select('*').eq('project_id', projectId).order('created_at', { ascending: false }).then(check) as Promise<DesignChange[]>,
    supabase.from('design_change_documents').select('change_id, document_id').eq('project_id', projectId).then(check) as Promise<{ change_id: string; document_id: string }[]>,
  ]);
  const names = await loadNames(cs.flatMap((c) => [c.raised_by, c.decided_by]));
  return { names, rows: cs.map((c) => ({ ...c, document_ids: links.filter((l) => l.change_id === c.id).map((l) => l.document_id) })) };
}

export async function loadProjectActivity(projectId: string): Promise<{ rows: DesignActivity[]; names: Map<string, PersonName> }> {
  const rows = check(await supabase.from('design_activity').select('*').eq('project_id', projectId).order('created_at', { ascending: false }).limit(500)) as DesignActivity[];
  return { rows, names: await loadNames(rows.map((r) => r.actor)) };
}

// ---------------------------------------------------------------------------
// Access control (administrator)
// ---------------------------------------------------------------------------
export interface AccessData {
  matrix: DesignAccessCell[]; grants: DesignFolderGrant[]; log: DesignAccessLog[]; modules: { user_id: string; module: ExternalModule }[];
  names: Map<string, PersonName>;
}
export async function loadAccess(projectId: string): Promise<AccessData> {
  const [m, grants, log, modules] = await Promise.all([
    supabase.rpc('design_access_matrix', { p_project: projectId }),
    supabase.from('design_folder_grants').select('*').eq('project_id', projectId).then(check) as Promise<DesignFolderGrant[]>,
    supabase.from('design_access_log').select('*').eq('project_id', projectId).order('created_at', { ascending: false }).limit(300).then(check) as Promise<DesignAccessLog[]>,
    supabase.from('user_module_access').select('user_id, module').eq('project_id', projectId).then(check) as Promise<{ user_id: string; module: ExternalModule }[]>,
  ]);
  if (m.error) throw new Error(m.error.message);
  const names = await loadNames([...log.flatMap((l) => [l.actor, l.target_user])]);
  return { matrix: (m.data ?? []) as DesignAccessCell[], grants, log, modules, names };
}

/** Read-only modules the administrator opened to me (external accounts) on this project. */
export async function loadMyModules(projectId: string, me: string): Promise<ExternalModule[]> {
  const { data, error } = await supabase.from('user_module_access').select('module').eq('project_id', projectId).eq('user_id', me);
  if (error) return [];
  return (data ?? []).map((r) => r.module as ExternalModule);
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------
const ext = (name: string) => (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
const MIME: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  dwg: 'application/acad', dxf: 'application/dxf', ifc: 'application/x-step', zip: 'application/zip',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', doc: 'application/msword',
};
export const DESIGN_ACCEPT = DESIGN_FILE_EXTENSIONS.map((e) => `.${e}`).join(',');

export function designFileProblem(f: File): string | null {
  if (!DESIGN_FILE_EXTENSIONS.includes(ext(f.name))) return `${f.name}: allowed types are ${DESIGN_FILE_EXTENSIONS.join(', ').toUpperCase()}`;
  if (f.size > DESIGN_MAX_FILE_BYTES) return `${f.name}: file is too large (max ${Math.round(DESIGN_MAX_FILE_BYTES / 1048576)} MB)`;
  if (f.size === 0) return `${f.name}: the file is empty`;
  return null;
}

async function sha256Hex(blob: Blob) {
  const d = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Upload a design file unchanged (no image re-encoding: drawings must stay exact) and register its attachments row.
 * entityType 'design_revision' (the revision's sheet / model) or 'design_comment' (a markup or photo on a comment).
 */
export async function uploadDesignFile(f: File, t: { projectId: string; entityType: 'design_revision' | 'design_comment'; entityId: string }): Promise<string> {
  const bad = designFileProblem(f);
  if (bad) throw new Error(bad);
  const id = crypto.randomUUID();
  const e = ext(f.name);
  const mime = MIME[e] ?? (f.type || 'application/octet-stream');
  const path = `${t.projectId}/${t.entityType}/${id}.${e}`;
  const up = await supabase.storage.from('attachments').upload(path, f, { contentType: mime, upsert: false });
  if (up.error) throw new Error(`${f.name}: ${up.error.message}`);
  check(await supabase.from('attachments').insert({
    id, project_id: t.projectId, entity_type: t.entityType, entity_id: t.entityId,
    kind: e === 'pdf' || ['png', 'jpg', 'jpeg', 'webp', 'dwg', 'dxf', 'ifc'].includes(e) ? 'drawing' : 'document',
    storage_path: path, mime_type: mime, captured_at: new Date(f.lastModified || Date.now()).toISOString(),
    sha256: await sha256Hex(f), source: 'upload', file_name: f.name.slice(0, 200), size_bytes: f.size,
    created_by: (await supabase.auth.getUser()).data.user?.id,
  }));
  invalidateAfterWrite();
  return id;
}

export const isViewable = (f: { mime_type: string | null; storage_path: string }) =>
  f.mime_type === 'application/pdf' || (f.mime_type ?? '').startsWith('image/') || /\.(pdf|png|jpe?g|webp)$/i.test(f.storage_path);
export const isPdf = (f: { mime_type: string | null; storage_path: string }) => f.mime_type === 'application/pdf' || /\.pdf$/i.test(f.storage_path);

/** Fetch then save (the download attribute is ignored for cross-origin signed URLs). */
export async function downloadFile(f: FileRow): Promise<void> {
  if (!f.url) throw new Error('The file link has expired — reload the page');
  const res = await fetch(f.url);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url; a.download = f.file_name || f.storage_path.split('/').pop() || 'design-file';
  document.body.appendChild(a); a.click(); a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Copy the published revision's sheet into the Drawings register revision returned by publish_design_to_drawings. */
export async function copyFileToDrawing(file: FileRow, projectId: string, drawingRevisionId: string): Promise<void> {
  if (!file.url) throw new Error('The file link has expired — reload the page');
  const blob = await (await fetch(file.url)).blob();
  const id = crypto.randomUUID();
  const e = ext(file.storage_path) || 'pdf';
  const path = `${projectId}/document_revision/${id}.${e}`;
  const up = await supabase.storage.from('attachments').upload(path, blob, { contentType: file.mime_type ?? 'application/pdf', upsert: false });
  if (up.error) throw new Error(up.error.message);
  check(await supabase.from('attachments').insert({
    id, project_id: projectId, entity_type: 'document_revision', entity_id: drawingRevisionId, kind: 'drawing', storage_path: path,
    mime_type: file.mime_type, captured_at: new Date().toISOString(), sha256: file.sha256, source: 'upload',
    file_name: file.file_name, size_bytes: blob.size, created_by: (await supabase.auth.getUser()).data.user?.id,
  }));
}

/** Where a design notification / inbox item opens. */
export function designLink(entityType: string, entityId: string | null): string {
  switch (entityType) {
    case 'design_document': return entityId ? `/design/doc/${entityId}` : '/design';
    case 'design_review': return entityId ? `/design/review/${entityId}` : '/design#reviews';
    case 'design_transmittal': return `/design${entityId ? `?tr=${entityId}` : ''}#transmittals`;
    case 'design_change': return `/design${entityId ? `?dc=${entityId}` : ''}#changes`;
    default: return '/design';
  }
}
