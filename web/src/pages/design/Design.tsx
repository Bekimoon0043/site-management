// /design — design register by folder (ISO 19650 states, suitability, revisions), my reviews, transmittals,
// design change register and history. /design/review/:id opens the document of a review (links from the inbox).
// What each person sees and may do is decided per folder by the administrator (Design access); the database enforces it.
import { useMemo, useState } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { FilePlus2, FolderPlus, Printer, Send, ShieldCheck, Map as MapIcon } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { check, supabase } from '../../lib/supabase';
import { date, dateTime, dueIn, humanize, today } from '../../lib/format';
import { isExternalRole } from '../../lib/contract';
import {
  CHANGE_ORIGIN_LABELS, DESIGN_DISCIPLINES, DESIGN_DOC_TYPES, DISCIPLINE_LABELS, DOC_TYPE_LABELS, LEVEL_LABELS, PURPOSE_LABELS,
  REVISION_STATUS_LABELS, STATE_LABELS, designCan,
  type ChangeOrigin, type DesignDiscipline, type DesignDocType, type DesignDocumentRow, type DesignFolderRow, type DesignState, type ReviewPurpose,
  type RevisionStatus, type DesignPerson,
} from '../../lib/contract-design';
import {
  Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, Loading, Modal, Page, PrintHeader, ReasonModal, SearchInput, Tabs, toast,
  useBusy, useHashTab, type Tone,
} from '../../components/ui';
import {
  DESIGN_ACCEPT, designRpc, loadChanges, loadDocPeople, loadDocuments, loadFolders, loadMyModules, loadMyReviews, loadProjectActivity,
  loadTransmittals, uploadDesignFile, type ChangeRow, type PersonName, type TransmittalRow,
} from '../../components/design/data';
import '../../components/design/design.css';

export const STATE_TONE: Record<DesignState, Tone> = { wip: 'neutral', shared: 'info', published: 'success', archived: 'neutral' };
export const STATUS_TONE: Record<RevisionStatus, Tone> = {
  draft: 'neutral', under_review: 'warning', approved: 'success', approved_with_comments: 'success', revise_resubmit: 'danger', rejected: 'danger',
};
const TABS = ['register', 'reviews', 'transmittals', 'changes', 'activity'] as const;
const MANAGEMENT = ['admin', 'manager', 'coordinator', 'office_engineer'];

export const personName = (names: Map<string, PersonName>, id: string | null | undefined) => (id ? names.get(id)?.full_name ?? 'Someone' : '—');

export function Design() {
  const projectId = useProjectId();
  const auth = useAuth();
  const me = auth.profile?.id ?? '';
  const role = auth.profile?.role;
  const [tab, setTab] = useHashTab(TABS, 'register');
  const folders = useAsync(() => loadFolders(projectId), [projectId], { key: 'design-folders' });
  const docs = useAsync(() => loadDocuments(projectId), [projectId], { key: 'design-docs' });
  const mine = useAsync(() => loadMyReviews(projectId, me), [projectId, me], { key: 'design-my-reviews', enabled: !!me });
  const modules = useAsync(() => loadMyModules(projectId, me), [projectId, me], { key: 'my-modules', enabled: !!me && isExternalRole(role) });
  const canSetup = !!role && MANAGEMENT.includes(role);
  const { busy, run } = useBusy();
  const ensure = () => void run(async () => {
    const r = await designRpc('design_ensure_folders', { project_id: projectId });
    toast.success(`${r.created ?? 0} folders created`);
    folders.reload();
  });
  const pending = mine.data?.length ?? 0;
  return (
    <Page title="Design" subtitle="Design documents, revisions, reviews, comments and transmittals — each person sees only the folders opened to them"
      actions={<>
        {isExternalRole(role) && modules.data?.includes('drawings') && <Link className="button" to="/drawings"><MapIcon size={16} aria-hidden />Drawings register</Link>}
        {role === 'admin' && <Link className="button" to="/design/access"><ShieldCheck size={16} aria-hidden />Access control</Link>}
      </>}>
      <Tabs label="Design" value={tab} onChange={setTab} tabs={[
        { key: 'register', label: 'Register', count: docs.data?.length },
        { key: 'reviews', label: 'My reviews', count: pending, hot: pending > 0 },
        { key: 'transmittals', label: 'Transmittals' },
        { key: 'changes', label: 'Design changes' },
        { key: 'activity', label: 'History' },
      ]} />
      <ErrorBanner error={folders.error ?? docs.error} onRetry={() => { folders.reload(); docs.reload(); }} />
      {tab === 'register' && (!folders.data ? <Loading lines={8} /> : !folders.data.length ? (
        <Empty title="No design folders yet" action={canSetup ? <button className="primary" disabled={busy} onClick={ensure}><FolderPlus size={16} aria-hidden />Create the standard folders</button> : undefined}>
          {canSetup ? 'Start with one folder per discipline (Architectural, Structural, MEP, Civil, Landscape, Interior, Other) — you can add your own later.'
            : 'No design folder has been opened to you on this project yet. Ask the administrator for access.'}
        </Empty>
      ) : <Register projectId={projectId} folders={folders.data} docs={docs.data} reload={() => { folders.reload(); docs.reload(); }} canSetup={canSetup} />)}
      {tab === 'reviews' && <MyReviews rows={mine.data} />}
      {tab === 'transmittals' && <Transmittals projectId={projectId} docs={docs.data ?? []} folders={folders.data ?? []} me={me} />}
      {tab === 'changes' && <Changes projectId={projectId} docs={docs.data ?? []} me={me} role={role ?? null} />}
      {tab === 'activity' && <History projectId={projectId} docs={docs.data ?? []} />}
    </Page>
  );
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------
function Register({ projectId, folders, docs, reload, canSetup }: {
  projectId: string; folders: DesignFolderRow[]; docs: DesignDocumentRow[] | undefined; reload: () => void; canSetup: boolean;
}) {
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const visible = folders.filter((f) => designCan(f.my_level, 'view') && !f.archived_at);
  const folderId = sp.get('folder') ?? '';
  const folder = visible.find((f) => f.id === folderId) ?? null;
  const [q, setQ] = useState('');
  const [state, setState] = useState('');
  const [adding, setAdding] = useState(false);
  const [newFolder, setNewFolder] = useState<{ parent: DesignFolderRow | null } | null>(null);
  const descendants = (id: string): string[] => [id, ...folders.filter((f) => f.parent_id === id).flatMap((f) => descendants(f.id))];
  const inFolder = folder ? new Set(descendants(folder.id)) : null;
  const rows = (docs ?? []).filter((d) => (!inFolder || inFolder.has(d.folder_id)) && (!state || d.current_state === state)
    && (!q || `${d.doc_no} ${d.title} ${d.originator ?? ''}`.toLowerCase().includes(q.toLowerCase())));
  const top = visible.filter((f) => !f.parent_id || !visible.some((p) => p.id === f.parent_id));
  const canUploadHere = folder ? designCan(folder.my_level, 'upload') : visible.some((f) => designCan(f.my_level, 'upload'));
  const canFolder = folder ? designCan(folder.my_level, 'manage') : canSetup;
  const pick = (id: string) => setSp((p) => { const n = new URLSearchParams(p); if (id) n.set('folder', id); else n.delete('folder'); return n; }, { replace: true });
  const overdue = (d: DesignDocumentRow) => !!d.review_due && d.review_due < today() && d.last_review_status === 'open';
  return (
    <div className="dz-layout">
      <Card title="Folders" flush>
        <nav className="dz-folders" aria-label="Design folders">
          <button type="button" className={`dz-folder${!folder ? ' active' : ''}`} onClick={() => pick('')}>All documents<span className="n">{docs?.length ?? ''}</span></button>
          {top.map((f) => (
            <div key={f.id}>
              <button type="button" className={`dz-folder${folder?.id === f.id ? ' active' : ''}`} onClick={() => pick(f.id)} title={`Your access: ${LEVEL_LABELS[f.my_level]}`}>
                <span>{f.code ? `${f.code} · ` : ''}{f.name}</span><span className="n">{f.documents}</span>
              </button>
              {visible.filter((c) => c.parent_id === f.id).map((c) => (
                <button key={c.id} type="button" className={`dz-folder child${folder?.id === c.id ? ' active' : ''}`} onClick={() => pick(c.id)} title={`Your access: ${LEVEL_LABELS[c.my_level]}`}>
                  <span>{c.name}</span><span className="n">{c.documents}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>
        {canFolder && (
          <div style={{ padding: 8 }}>
            <button className="small" onClick={() => setNewFolder({ parent: folder })}><FolderPlus size={14} aria-hidden />{folder ? 'Sub-folder' : 'New folder'}</button>
          </div>
        )}
      </Card>
      <div className="stack tight" style={{ minWidth: 0 }}>
        <PrintHeader title="Design document register" filters={folder ? `Folder ${folder.name}` : 'All folders'} />
        <Card flush title={folder ? folder.name : 'All documents'} sub={folder ? `Your access: ${LEVEL_LABELS[folder.my_level]}` : undefined}
          actions={<div className="row">
            <SearchInput value={q} onChange={setQ} placeholder="Doc no., title…" width={200} />
            <select aria-label="State" value={state} onChange={(e) => setState(e.target.value)}>
              <option value="">All states</option>{(Object.keys(STATE_LABELS) as DesignState[]).map((s) => <option key={s} value={s}>{STATE_LABELS[s]}</option>)}
            </select>
            <button className="small" onClick={() => window.print()}><Printer size={14} aria-hidden />Print register</button>
            {canUploadHere && <button className="small primary" onClick={() => setAdding(true)}><FilePlus2 size={14} aria-hidden />New document</button>}
          </div>}>
          <DataTable rows={rows} rowKey={(r) => r.id} loading={!docs} exportName="design-register" onRowClick={(r) => nav(`/design/doc/${r.id}`)}
            empty={{ title: 'No documents here', body: canUploadHere ? 'Register a drawing, specification or report and upload its first revision.' : 'Nothing has been shared with you in this folder yet.' }}
            columns={[
              { key: 'doc_no', label: 'Doc no.', id: true },
              { key: 'title', label: 'Title' },
              { key: 'folder_name', label: 'Folder', value: (r) => r.folder_name ?? '' },
              { key: 'doc_type', label: 'Type', value: (r) => DOC_TYPE_LABELS[r.doc_type] },
              { key: 'current_rev', label: 'Rev', value: (r) => r.current_rev ?? '' },
              { key: 'current_state', label: 'State', value: (r) => (r.current_state ? STATE_LABELS[r.current_state] : ''),
                render: (r) => (r.current_state ? <Badge tone={STATE_TONE[r.current_state]} icon={null} label={STATE_LABELS[r.current_state]} /> : '—') },
              { key: 'current_suitability', label: 'Code', value: (r) => r.current_suitability ?? '' },
              { key: 'current_status', label: 'Status', value: (r) => (r.current_status ? REVISION_STATUS_LABELS[r.current_status] : ''),
                render: (r) => (r.current_status ? <Badge tone={STATUS_TONE[r.current_status]} icon={null} label={REVISION_STATUS_LABELS[r.current_status]} /> : '—') },
              { key: 'review', label: 'Review', value: (r) => r.last_review_no ?? '',
                render: (r) => (r.last_review_no ? <span>{r.last_review_no}{r.last_review_status === 'open' && r.review_due ? <> · <span className={overdue(r) ? 'danger-text' : 'muted'}>{overdue(r) ? 'overdue' : `due ${date(r.review_due)}`}</span></> : ''}</span> : '—') },
              { key: 'open_comments', label: 'Open comments', align: 'right', value: (r) => r.open_comments, render: (r) => (r.open_comments ? <b>{r.open_comments}</b> : '—') },
              { key: 'current_rev_at', label: 'Revised', value: (r) => r.current_rev_at ?? '', render: (r) => date(r.current_rev_at) },
            ]} />
        </Card>
      </div>
      {adding && <NewDocument projectId={projectId} folders={visible.filter((f) => designCan(f.my_level, 'upload'))} folderId={folder && designCan(folder.my_level, 'upload') ? folder.id : ''}
        onClose={() => setAdding(false)} onDone={(id) => { setAdding(false); reload(); nav(`/design/doc/${id}`); }} />}
      {newFolder && <FolderDialog projectId={projectId} parent={newFolder.parent} onClose={() => setNewFolder(null)} onDone={() => { setNewFolder(null); reload(); }} />}
    </div>
  );
}

function FolderDialog({ projectId, parent, onClose, onDone }: { projectId: string; parent: DesignFolderRow | null; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: '', code: '', discipline: (parent?.discipline ?? 'other') as DesignDiscipline });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await designRpc('save_design_folder', { id: crypto.randomUUID(), project_id: projectId, parent_id: parent?.id ?? null, name: f.name.trim(), code: f.code.trim() || null, discipline: f.discipline });
    toast.success(`Folder ${f.name.trim()} created`);
    onDone();
  });
  return (
    <Modal title={parent ? `New sub-folder in ${parent.name}` : 'New design folder'} subtitle="It inherits the access of its parent until the administrator sets its own" onClose={onClose}
      footer={<><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !f.name.trim()} onClick={save}>{busy && <span className="spinner" />}Create</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label="Name" required><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Fire protection" /></Field>
        <Field label="Code"><input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} placeholder="FP" maxLength={20} /></Field>
        <Field label="Discipline">
          <select value={f.discipline} onChange={(e) => setF({ ...f, discipline: e.target.value as DesignDiscipline })}>
            {DESIGN_DISCIPLINES.map((d) => <option key={d} value={d}>{DISCIPLINE_LABELS[d]}</option>)}
          </select>
        </Field>
      </div>
    </Modal>
  );
}

function NewDocument({ projectId, folders, folderId, onClose, onDone }: {
  projectId: string; folders: DesignFolderRow[]; folderId: string; onClose: () => void; onDone: (id: string) => void;
}) {
  const [f, setF] = useState({ folder_id: folderId || folders[0]?.id || '', doc_no: '', title: '', doc_type: 'drawing' as DesignDocType, originator: '', description: '', rev: 'P01', notes: '' });
  const [file, setFile] = useState<File | null>(null);
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    const id = crypto.randomUUID();
    const revId = crypto.randomUUID();
    await designRpc('save_design_document', {
      id, project_id: projectId, folder_id: f.folder_id, doc_no: f.doc_no.trim(), title: f.title.trim(), doc_type: f.doc_type,
      originator: f.originator.trim() || null, description: f.description.trim() || null,
      revision: { id: revId, rev: f.rev.trim() || undefined, notes: f.notes.trim() || undefined },
    });
    if (file) await uploadDesignFile(file, { projectId, entityType: 'design_revision', entityId: revId });
    toast.success(`${f.doc_no.trim()} registered${file ? ' with its file' : ''} — work in progress until you share it`);
    onDone(id);
  });
  return (
    <Drawer title="New design document" subtitle="Registered as work in progress (S0): only the author team sees it until it is shared" onClose={onClose}
      footer={<><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !f.folder_id || !f.doc_no.trim() || !f.title.trim()} onClick={save}>{busy && <span className="spinner" />}Save</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label="Folder" required>
          <select value={f.folder_id} onChange={(e) => setF({ ...f, folder_id: e.target.value })}>
            {folders.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </Field>
        <Field label="Document no." required hint="Project-Originator-Zone-Level-Type-Role-Number, or your own scheme">
          <input value={f.doc_no} onChange={(e) => setF({ ...f, doc_no: e.target.value })} placeholder="PRJ-ARC-ZZ-01-DR-A-1001" />
        </Field>
        <Field label="Title" required wide><input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="First floor plan" /></Field>
        <Field label="Type">
          <select value={f.doc_type} onChange={(e) => setF({ ...f, doc_type: e.target.value as DesignDocType })}>
            {DESIGN_DOC_TYPES.map((t) => <option key={t} value={t}>{DOC_TYPE_LABELS[t]}</option>)}
          </select>
        </Field>
        <Field label="Originator"><input value={f.originator} onChange={(e) => setF({ ...f, originator: e.target.value })} placeholder="Design firm" /></Field>
        <Field label="First revision" hint="P01 = preliminary, C01 = construction, or A"><input value={f.rev} onChange={(e) => setF({ ...f, rev: e.target.value })} maxLength={10} /></Field>
        <Field label="Revision notes" wide><input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="First issue" /></Field>
        <Field label="Description" wide><textarea rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <Field label="File" wide hint="PDF or image opens in the viewer; DWG, DXF, IFC, RVT, Office and ZIP are kept for download (max 50 MB)">
          <input type="file" accept={DESIGN_ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </Field>
      </div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// My reviews
// ---------------------------------------------------------------------------
function MyReviews({ rows }: { rows: Awaited<ReturnType<typeof loadMyReviews>> | undefined }) {
  const nav = useNavigate();
  return (
    <Card flush title="Reviews waiting for my outcome" sub="Overdue first — open the document to read it, comment and give A / B / C / D">
      <DataTable rows={rows ?? []} rowKey={(r) => r.step.id} loading={!rows} exportName="my-design-reviews"
        onRowClick={(r) => nav(`/design/doc/${r.review.document_id}#reviews`)}
        empty={{ title: 'Nothing to review', body: 'When a document is submitted to you for review or approval it appears here and in Approvals.' }}
        columns={[
          { key: 'number', label: 'Review', id: true, value: (r) => r.review.number },
          { key: 'doc', label: 'Document', value: (r) => (r.doc ? `${r.doc.doc_no} rev ${r.doc.current_rev ?? ''} — ${r.doc.title}` : '') },
          { key: 'purpose', label: 'Purpose', value: (r) => PURPOSE_LABELS[r.review.purpose] },
          { key: 'mode', label: 'Mode', value: (r) => humanize(r.review.mode) },
          { key: 'due', label: 'Due', value: (r) => r.step.due_date ?? r.review.due_date ?? '',
            render: (r) => { const d = r.step.due_date ?? r.review.due_date; if (!d) return '—'; const x = dueIn(d); return <span className={x.late ? 'danger-text' : ''}>{date(d)} · {x.text}</span>; } },
          { key: 'submitted', label: 'Submitted', value: (r) => r.review.submitted_at, render: (r) => dateTime(r.review.submitted_at) },
        ]} />
    </Card>
  );
}

/** /design/review/:id — open the document a review belongs to. */
export function DesignReviewRedirect() {
  const { id = '' } = useParams();
  const q = useAsync(async () => check(await supabase.from('design_reviews').select('document_id').eq('id', id).maybeSingle()) as { document_id: string } | null, [id], { key: 'design-review-doc' });
  if (q.error) return <div className="page"><ErrorBanner error={q.error} /></div>;
  if (!q.data && q.loading) return <div className="page"><Loading lines={4} /></div>;
  if (!q.data) return <div className="page"><Empty title="Review not found">It was removed or you no longer have access to it.</Empty></div>;
  return <Navigate to={`/design/doc/${q.data.document_id}#reviews`} replace />;
}

// ---------------------------------------------------------------------------
// Transmittals
// ---------------------------------------------------------------------------
function Transmittals({ projectId, docs, folders, me }: { projectId: string; docs: DesignDocumentRow[]; folders: DesignFolderRow[]; me: string }) {
  const q = useAsync(() => loadTransmittals(projectId), [projectId], { key: 'design-transmittals' });
  const [sp] = useSearchParams();
  const [open, setOpen] = useState<string | null>(sp.get('tr'));
  const [sending, setSending] = useState(false);
  const canSend = folders.some((f) => designCan(f.my_level, 'upload'));
  const { run } = useBusy();
  const ack = (t: TransmittalRow) => void run(async () => {
    await designRpc('acknowledge_design_transmittal', { id: t.id });
    toast.success(`${t.number} acknowledged`);
    q.reload();
  });
  const names = q.data?.names ?? new Map<string, PersonName>();
  const cur = q.data?.rows.find((t) => t.id === open) ?? null;
  return (
    <>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush title="Transmittals" sub="Formal issue of document revisions to named people, with acknowledgement of receipt"
        actions={canSend ? <button className="small primary" onClick={() => setSending(true)}><Send size={14} aria-hidden />New transmittal</button> : undefined}>
        <DataTable rows={q.data?.rows ?? []} rowKey={(r) => r.id} loading={!q.data} exportName="transmittals" onRowClick={(r) => setOpen(r.id)}
          empty={{ title: 'No transmittals yet', body: canSend ? 'Send shared or published revisions to the consultant, client or site team.' : 'Transmittals sent to you appear here.' }}
          columns={[
            { key: 'number', label: 'No.', id: true },
            { key: 'subject', label: 'Subject' },
            { key: 'purpose', label: 'Purpose', value: (r) => PURPOSE_LABELS[r.purpose] },
            { key: 'items', label: 'Documents', align: 'right', value: (r) => r.items.length },
            { key: 'to', label: 'To', value: (r) => r.recipients.map((x) => personName(names, x.user_id)).join(', ') },
            { key: 'ack', label: 'Acknowledged', value: (r) => `${r.recipients.filter((x) => x.acknowledged_at).length}/${r.recipients.length}`,
              render: (r) => { const n = r.recipients.filter((x) => x.acknowledged_at).length; return <Badge tone={n === r.recipients.length ? 'success' : 'warning'} icon={null} label={`${n}/${r.recipients.length}`} />; } },
            { key: 'sent', label: 'Sent', value: (r) => r.sent_at, render: (r) => `${dateTime(r.sent_at)} · ${personName(names, r.sent_by)}` },
          ]} />
      </Card>
      {cur && (
        <Drawer title={`${cur.number} — ${cur.subject}`} subtitle={`${PURPOSE_LABELS[cur.purpose]} · sent ${dateTime(cur.sent_at)} by ${personName(names, cur.sent_by)}`} onClose={() => setOpen(null)}
          footer={<>
            <button onClick={() => window.print()}><Printer size={14} aria-hidden />Print</button>
            {cur.recipients.some((x) => x.user_id === me && !x.acknowledged_at) && <button className="primary" onClick={() => ack(cur)}>Acknowledge receipt</button>}
          </>}>
          <PrintHeader title={`Transmittal ${cur.number}`} />
          <div className="stack tight">
            {cur.recipient_company && <div><b>To company:</b> {cur.recipient_company}</div>}
            {cur.message && <p style={{ whiteSpace: 'pre-wrap' }}>{cur.message}</p>}
            <h4>Documents</h4>
            <ul>{cur.items.map((i) => {
              const d = docs.find((x) => i.label.startsWith(x.doc_no));
              return <li key={i.revision_id}>{d ? <Link to={`/design/doc/${d.id}`}>{i.label}</Link> : i.label}</li>;
            })}</ul>
            <h4>Recipients</h4>
            <ul>{cur.recipients.map((x) => <li key={x.user_id}>{personName(names, x.user_id)} — {x.acknowledged_at ? `acknowledged ${dateTime(x.acknowledged_at)}` : <span className="danger-text">not yet acknowledged</span>}</li>)}</ul>
          </div>
        </Drawer>
      )}
      {sending && <NewTransmittal projectId={projectId} docs={docs.filter((d) => d.current_revision_id && designCan(d.my_level, 'upload'))}
        onClose={() => setSending(false)} onDone={() => { setSending(false); q.reload(); }} />}
    </>
  );
}

function NewTransmittal({ projectId, docs, onClose, onDone }: { projectId: string; docs: DesignDocumentRow[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ subject: '', purpose: 'for_information' as ReviewPurpose, message: '', recipient_company: '' });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [to, setTo] = useState<Set<string>>(new Set());
  const first = docs.find((d) => picked.has(d.id));
  const people = useAsync(() => (first ? loadDocPeople(first.id) : Promise.resolve([] as DesignPerson[])), [first?.id ?? ''], { key: 'design-people' });
  const { busy, error, run } = useBusy();
  const toggle = (s: Set<string>, set: (x: Set<string>) => void, id: string) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); set(n); };
  const send = () => void run(async () => {
    const r = await designRpc('send_design_transmittal', {
      id: crypto.randomUUID(), project_id: projectId, subject: f.subject.trim(), purpose: f.purpose, message: f.message.trim() || null,
      recipient_company: f.recipient_company.trim() || null, revision_ids: docs.filter((d) => picked.has(d.id)).map((d) => d.current_revision_id!), recipients: [...to],
    });
    toast.success(`${r.number} sent to ${r.recipients} ${Number(r.recipients) === 1 ? 'person' : 'people'}`);
    onDone();
  });
  return (
    <Drawer size="lg" title="New transmittal" subtitle="The current revision of each document is issued; work-in-progress revisions are shared first" onClose={onClose}
      footer={<><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !f.subject.trim() || !picked.size || !to.size} onClick={send}>{busy && <span className="spinner" />}Send</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label="Subject" required wide><input value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} placeholder="Structural drawings for construction — Block A" /></Field>
        <Field label="Purpose">
          <select value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value as ReviewPurpose })}>
            {(Object.keys(PURPOSE_LABELS) as ReviewPurpose[]).map((p) => <option key={p} value={p}>{PURPOSE_LABELS[p]}</option>)}
          </select>
        </Field>
        <Field label="To company"><input value={f.recipient_company} onChange={(e) => setF({ ...f, recipient_company: e.target.value })} /></Field>
        <Field label="Message" wide><textarea rows={3} value={f.message} onChange={(e) => setF({ ...f, message: e.target.value })} /></Field>
      </div>
      <h4>Documents ({picked.size})</h4>
      <div className="stack tight" style={{ maxHeight: 240, overflow: 'auto' }}>
        {docs.length ? docs.map((d) => (
          <label key={d.id} className="row nowrap"><input type="checkbox" checked={picked.has(d.id)} onChange={() => toggle(picked, setPicked, d.id)} />
            <span>{d.doc_no} rev {d.current_rev} — {d.title} <span className="muted">({d.current_state ? STATE_LABELS[d.current_state] : ''})</span></span></label>
        )) : <span className="muted">You have no documents you can issue.</span>}
      </div>
      <h4>Recipients ({to.size})</h4>
      {!first ? <p className="muted">Choose a document first: only people who may view its folder can receive it.</p>
        : !people.data ? <Loading lines={3} /> : (
          <div className="stack tight" style={{ maxHeight: 240, overflow: 'auto' }}>
            {people.data.filter((p) => designCan(p.level, 'view')).map((p) => (
              <label key={p.user_id} className="row nowrap"><input type="checkbox" checked={to.has(p.user_id)} onChange={() => toggle(to, setTo, p.user_id)} />
                <span>{p.full_name} <span className="muted">· {humanize(p.role)}</span></span></label>
            ))}
          </div>
        )}
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Design change register
// ---------------------------------------------------------------------------
const CHANGE_TONE: Record<string, Tone> = { proposed: 'warning', approved: 'success', rejected: 'danger', implemented: 'primary', withdrawn: 'neutral' };

function Changes({ projectId, docs, me, role }: { projectId: string; docs: DesignDocumentRow[]; me: string; role: string | null }) {
  const q = useAsync(() => loadChanges(projectId), [projectId], { key: 'design-changes' });
  const [sp] = useSearchParams();
  const [open, setOpen] = useState<string | null>(sp.get('dc'));
  const [adding, setAdding] = useState(false);
  const [rejecting, setRejecting] = useState<ChangeRow | null>(null);
  const { run } = useBusy();
  const names = q.data?.names ?? new Map<string, PersonName>();
  const cur = q.data?.rows.find((c) => c.id === open) ?? null;
  const canRaise = docs.some((d) => designCan(d.my_level, 'comment')) || (!!role && MANAGEMENT.includes(role));
  const canDecide = (c: ChangeRow) => c.status === 'proposed' && (role === 'admin' || (c.raised_by !== me && (role === 'manager' || role === 'coordinator'
    || (isExternalRole(role as never) && docs.some((d) => designCan(d.my_level, 'approve'))))));
  const decide = (c: ChangeRow, decision: 'approved' | 'implemented' | 'withdrawn', note?: string) => void run(async () => {
    await designRpc('decide_design_change', { id: c.id, decision, note: note ?? null });
    toast.success(`${c.number} ${decision}`);
    q.reload();
  });
  return (
    <>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush title="Design change register" sub="Proposed design changes with their reason, cost / time impact and decision"
        actions={canRaise ? <button className="small primary" onClick={() => setAdding(true)}><FilePlus2 size={14} aria-hidden />Propose a change</button> : undefined}>
        <DataTable rows={q.data?.rows ?? []} rowKey={(r) => r.id} loading={!q.data} exportName="design-changes" onRowClick={(r) => setOpen(r.id)}
          empty={{ title: 'No design changes', body: 'Record each change to the design — client request, site condition, coordination clash — and its impact.' }}
          columns={[
            { key: 'number', label: 'No.', id: true },
            { key: 'title', label: 'Change' },
            { key: 'origin', label: 'Origin', value: (r) => CHANGE_ORIGIN_LABELS[r.origin] },
            { key: 'impact', label: 'Impact', value: (r) => [r.cost_impact && 'cost', r.time_impact && 'time'].filter(Boolean).join(' + ') || 'none' },
            { key: 'docs', label: 'Documents', align: 'right', value: (r) => r.document_ids.length },
            { key: 'status', label: 'Status', value: (r) => r.status, render: (r) => <Badge tone={CHANGE_TONE[r.status]} icon={null} label={humanize(r.status)} /> },
            { key: 'raised', label: 'Raised', value: (r) => r.created_at, render: (r) => `${date(r.created_at)} · ${personName(names, r.raised_by)}` },
          ]} />
      </Card>
      {cur && (
        <Drawer title={`${cur.number} — ${cur.title}`} subtitle={`${CHANGE_ORIGIN_LABELS[cur.origin]} · ${humanize(cur.status)}`} onClose={() => setOpen(null)}
          footer={<>
            {canDecide(cur) && <><button className="danger" onClick={() => setRejecting(cur)}>Reject</button><button className="primary" onClick={() => decide(cur, 'approved')}>Approve</button></>}
            {cur.status === 'approved' && docs.some((d) => cur.document_ids.includes(d.id) && designCan(d.my_level, 'upload')) && <button className="primary" onClick={() => decide(cur, 'implemented')}>Mark implemented</button>}
            {cur.status === 'proposed' && cur.raised_by === me && <button onClick={() => decide(cur, 'withdrawn')}>Withdraw</button>}
          </>}>
          <div className="stack tight">
            {cur.reason && <div><b>Reason:</b> {cur.reason}</div>}
            {cur.description && <p style={{ whiteSpace: 'pre-wrap' }}>{cur.description}</p>}
            <div><b>Cost impact:</b> {cur.cost_impact ? `yes${cur.cost_note ? ` — ${cur.cost_note}` : ''}` : 'no'}</div>
            <div><b>Time impact:</b> {cur.time_impact ? `yes${cur.time_days ? ` — ${cur.time_days} days` : ''}` : 'no'}</div>
            <div><b>Raised:</b> {dateTime(cur.created_at)} by {personName(names, cur.raised_by)}</div>
            {cur.decided_at && <div><b>Decision:</b> {humanize(cur.status)} {dateTime(cur.decided_at)} by {personName(names, cur.decided_by)}{cur.decision_note ? ` — ${cur.decision_note}` : ''}</div>}
            <h4>Affected documents</h4>
            <ul>{cur.document_ids.map((id) => { const d = docs.find((x) => x.id === id); return <li key={id}>{d ? <Link to={`/design/doc/${d.id}`}>{d.doc_no} — {d.title}</Link> : 'A document you cannot open'}</li>; })}</ul>
            {(cur.cost_impact || cur.time_impact) && cur.status === 'approved' && <Banner tone="info">Cost or time impact: raise the variation / EOT claim in Contract administration.</Banner>}
          </div>
        </Drawer>
      )}
      {rejecting && <ReasonModal title={`Reject ${rejecting.number}`} label="Reason" danger confirm="Reject" onClose={() => setRejecting(null)}
        onSubmit={async (note) => { await designRpc('decide_design_change', { id: rejecting.id, decision: 'rejected', note }); toast.success(`${rejecting.number} rejected`); setRejecting(null); q.reload(); }} />}
      {adding && <NewChange projectId={projectId} docs={docs} onClose={() => setAdding(false)} onDone={() => { setAdding(false); q.reload(); }} />}
    </>
  );
}

function NewChange({ projectId, docs, onClose, onDone }: { projectId: string; docs: DesignDocumentRow[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ title: '', reason: '', description: '', origin: 'design_development' as ChangeOrigin, cost_impact: false, time_impact: false, cost_note: '', time_days: '' });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    const r = await designRpc('save_design_change', {
      id: crypto.randomUUID(), project_id: projectId, title: f.title.trim(), reason: f.reason.trim() || null, description: f.description.trim() || null,
      origin: f.origin, cost_impact: f.cost_impact, time_impact: f.time_impact, cost_note: f.cost_note.trim() || null,
      time_days: f.time_days ? Number(f.time_days) : null, document_ids: [...picked],
    });
    toast.success(`${r.number} proposed`);
    onDone();
  });
  return (
    <Drawer title="Propose a design change" onClose={onClose}
      footer={<><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !f.title.trim()} onClick={save}>{busy && <span className="spinner" />}Propose</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label="Change" required wide><input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Move the stair core 600 mm east" /></Field>
        <Field label="Origin">
          <select value={f.origin} onChange={(e) => setF({ ...f, origin: e.target.value as ChangeOrigin })}>
            {(Object.keys(CHANGE_ORIGIN_LABELS) as ChangeOrigin[]).map((o) => <option key={o} value={o}>{CHANGE_ORIGIN_LABELS[o]}</option>)}
          </select>
        </Field>
        <Field label="Reason" wide><input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
        <Field label="Description" wide><textarea rows={3} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <Field label="Cost impact" check><input type="checkbox" checked={f.cost_impact} onChange={(e) => setF({ ...f, cost_impact: e.target.checked })} /></Field>
        {f.cost_impact && <Field label="Cost note"><input value={f.cost_note} onChange={(e) => setF({ ...f, cost_note: e.target.value })} placeholder="Extra formwork, ≈ 2 days of crane" /></Field>}
        <Field label="Time impact" check><input type="checkbox" checked={f.time_impact} onChange={(e) => setF({ ...f, time_impact: e.target.checked })} /></Field>
        {f.time_impact && <Field label="Days"><input type="number" min={0} max={3650} value={f.time_days} onChange={(e) => setF({ ...f, time_days: e.target.value })} /></Field>}
      </div>
      <h4>Affected documents</h4>
      <div className="stack tight" style={{ maxHeight: 260, overflow: 'auto' }}>
        {docs.map((d) => (
          <label key={d.id} className="row nowrap"><input type="checkbox" checked={picked.has(d.id)}
            onChange={() => setPicked((s) => { const n = new Set(s); if (n.has(d.id)) n.delete(d.id); else n.add(d.id); return n; })} />
            <span>{d.doc_no} — {d.title}</span></label>
        ))}
      </div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------
function History({ projectId, docs }: { projectId: string; docs: DesignDocumentRow[] }) {
  const q = useAsync(() => loadProjectActivity(projectId), [projectId], { key: 'design-activity' });
  const byId = useMemo(() => new Map(docs.map((d) => [d.id, d])), [docs]);
  return (
    <Card flush title="Design history" sub="Every upload, state change, review, comment, transmittal and decision (latest 500)">
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <DataTable rows={q.data?.rows ?? []} rowKey={(r) => r.id} loading={!q.data} exportName="design-history"
        empty={{ title: 'Nothing yet' }}
        columns={[
          { key: 'created_at', label: 'When', render: (r) => dateTime(r.created_at) },
          { key: 'doc', label: 'Document', value: (r) => (r.document_id ? byId.get(r.document_id)?.doc_no ?? '' : ''),
            render: (r) => { const d = r.document_id ? byId.get(r.document_id) : null; return d ? <Link to={`/design/doc/${d.id}`}>{d.doc_no}</Link> : '—'; } },
          { key: 'action', label: 'Action', value: (r) => humanize(r.action) },
          { key: 'detail', label: 'Detail', value: (r) => r.detail ?? '' },
          { key: 'actor', label: 'By', value: (r) => personName(q.data!.names, r.actor) },
        ]} />
    </Card>
  );
}
