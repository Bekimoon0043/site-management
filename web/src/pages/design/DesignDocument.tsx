// /design/doc/:id — one design document: viewer with comment pins, revisions (P01 → P02 / C01 / A …), ISO 19650 state,
// review rounds (parallel / sequential, A–D outcomes), threaded comments with @mentions, printable comment-response
// sheet, history, and publishing an approved drawing to the construction Drawings register.
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Download, FilePlus2, MapPin, Printer, Send, Upload } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { date, dateTime, dueIn, humanize, today } from '../../lib/format';
import type { DrawingPin } from '../../lib/contract-drawings';
import {
  LEVEL_LABELS, OUTCOME_LABELS, PURPOSE_LABELS, REVISION_STATUS_LABELS, STATE_LABELS, SUITABILITY_LABELS, designCan,
  type DesignComment, type DesignPerson, type DesignRevision, type ReviewMode, type ReviewOutcome, type ReviewPurpose, type Suitability,
} from '../../lib/contract-design';
import {
  Badge, Banner, Card, Drawer, Empty, ErrorBanner, Field, Loading, Modal, Page, PrintHeader, ReasonModal, Tabs, confirm, toast, useBusy,
} from '../../components/ui';
import { SheetCanvas } from '../../components/drawings/SheetCanvas';
import { DiscussButton } from '../../components/messages/Discuss';
import '../../components/drawings/drawings.css';
import '../../components/design/design.css';
import {
  DESIGN_ACCEPT, copyFileToDrawing, designRpc, downloadFile, isPdf, isViewable, loadDocPeople, loadDocument, uploadDesignFile,
  type DocumentData, type FileRow,
} from '../../components/design/data';
import { STATE_TONE, STATUS_TONE, personName } from './Design';

import { L } from '../../lib/i18n';
type Side = 'comments' | 'reviews' | 'revisions' | 'history';
const PUBLISHERS = ['office_engineer', 'coordinator', 'manager', 'admin'];

export function DesignDocument() {
  const { id = '' } = useParams();
  const auth = useAuth();
  const me = auth.profile?.id ?? '';
  const role = auth.profile?.role ?? null;
  const nav = useNavigate();
  const q = useAsync(() => loadDocument(id), [id], { key: 'design-doc' });
  const people = useAsync(() => loadDocPeople(id), [id], { key: 'design-people', staleTime: 120_000 });
  const [revId, setRevId] = useState<string | null>(null);
  const hash = (typeof window !== 'undefined' ? window.location.hash.replace('#', '') : '') as Side;
  const [side, setSide] = useState<Side>(['comments', 'reviews', 'revisions', 'history'].includes(hash) ? hash : 'comments');
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [selComment, setSelComment] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  const [pin, setPin] = useState<{ x: number; y: number; page: number } | null>(null);
  const [dlg, setDlg] = useState<null | 'revision' | 'submit' | 'decide' | 'cancel' | 'upload' | 'delete'>(null);
  const { busy, run } = useBusy();

  if (q.error && !q.data) return <div className="page"><ErrorBanner error={q.error} onRetry={q.reload} /><Link to="/design">{L("← Back to the design register")}</Link></div>;
  if (!q.data) return <div className="page"><Loading lines={10} /></div>;
  const d: DocumentData = q.data;
  const doc = d.doc;
  const level = doc.my_level;
  const can = (w: Parameters<typeof designCan>[1]) => designCan(level, w);
  const rev = d.revisions.find((r) => r.id === (revId ?? doc.current_revision_id)) ?? d.revisions[0] ?? null;
  const isCurrent = !!rev && rev.id === doc.current_revision_id;
  const files = rev ? d.files.get(rev.id) ?? [] : [];
  const sheet = files.find(isViewable) ?? null;
  const reviewsOfRev = rev ? d.reviews.filter((r) => r.revision_id === rev.id) : [];
  const openReview = reviewsOfRev.find((r) => r.status === 'open') ?? null;
  const myStep = openReview?.steps.find((s) => s.reviewer_id === me && s.status === 'pending') ?? null;
  const amReviewer = !!openReview?.steps.some((s) => s.reviewer_id === me);
  const canComment = can('comment') || amReviewer;
  const canUpload = can('upload');
  const roots = rev ? d.comments.filter((c) => c.revision_id === rev.id && !c.parent_id) : [];
  const replies = (cid: string) => d.comments.filter((c) => c.parent_id === cid);
  const pins: DrawingPin[] = roots.filter((c) => c.x !== null && c.y !== null && (c.page ?? 1) === page).map((c, i) => ({
    id: c.id, origin_id: c.id, project_id: c.project_id, document_id: c.document_id, revision_id: c.revision_id, page: c.page ?? 1,
    x: Number(c.x), y: Number(c.y), entity_type: 'note', entity_id: null, note: c.body, needs_check: false, carried_from: null,
    created_by: c.created_by, created_at: c.created_at, updated_at: c.updated_at, label: `${i + 1}. ${c.body.slice(0, 60)}`, status: c.status,
    is_open: c.status !== 'closed', severity: null,
  }));
  const reload = () => { q.reload(); people.reload(); };
  const setState = (state: 'wip' | 'shared' | 'published' | 'archived', suitability?: Suitability) => void run(async () => {
    if (!rev) return;
    await designRpc('set_design_revision_state', { id: rev.id, state, suitability });
    toast.success(`${doc.doc_no} rev ${rev.rev}: ${L(STATE_LABELS[state])}${suitability ? ` (${suitability})` : ''}`);
    reload();
  });
  const publishToDrawings = () => void run(async () => {
    if (!rev || !sheet) throw new Error('The revision needs a PDF or image sheet to go to the Drawings register');
    if (!(await confirm({ title: `Publish ${doc.doc_no} rev ${rev.rev} to Drawings?`, body: <p className="muted mb-0">{L("The site team gets it as the current construction drawing (pins on the previous revision are carried over to be checked).")}</p>, confirm: L("Publish") }))) return;
    const r = await designRpc('publish_design_to_drawings', { revision_id: rev.id });
    await copyFileToDrawing(sheet, doc.project_id, String(r.document_revision_id));
    toast.success(`${doc.doc_no} rev ${rev.rev} ${L("is now in the Drawings register")}`);
    reload();
  });
  const canPublishDrawing = !!rev && doc.doc_type === 'drawing' && !!role && PUBLISHERS.includes(role) && rev.state === 'published'
    && (rev.status === 'approved' || rev.status === 'approved_with_comments') && !rev.superseded_at && !rev.published_drawing_revision_id;
  const latest = d.revisions[0];
  const canNewRevision = canUpload && (!latest || latest.status !== 'under_review');
  const canSubmit = !!rev && isCurrent && rev.status === 'draft' && !openReview && files.length > 0 && (canUpload || rev.created_by === me);
  const overdue = (due: string | null) => !!due && due < today();

  return (
    <Page title={<>{doc.doc_no} <span className="muted">rev {rev?.rev ?? '—'}</span></>} subtitle={doc.title}
      breadcrumbs={[{ label: L("Design"), to: '/design' }, { label: doc.folder_name ?? 'Folder', to: `/design?folder=${doc.folder_id}` }, { label: doc.doc_no }]}
      titleExtra={rev && <span className="row">
        <Badge tone={STATE_TONE[rev.state]} icon={null} label={L(STATE_LABELS[rev.state])} />
        <Badge tone="neutral" icon={null} label={rev.suitability} title={L(SUITABILITY_LABELS[rev.suitability])} outline />
        <Badge tone={STATUS_TONE[rev.status]} icon={null} label={L(REVISION_STATUS_LABELS[rev.status])} />
        {rev.superseded_at && <Badge tone="danger" icon={null} label={L("Superseded")} />}
      </span>}
      actions={<div className="row dz-screen">
        <DiscussButton entityType="design_document" entityId={doc.id} small={false} />
        {canNewRevision && <button onClick={() => setDlg('revision')}><FilePlus2 size={16} aria-hidden />{L("New revision")}</button>}
        {canSubmit && <button className="primary" onClick={() => setDlg('submit')}><Send size={16} aria-hidden />{L("Submit for review")}</button>}
        {myStep && <button className="primary" onClick={() => setDlg('decide')}>{L("Give my outcome")}</button>}
        {rev && rev.state === 'wip' && canUpload && files.length > 0 && <button disabled={busy} onClick={() => setState('shared', 'S1')}>{L("Share (S1 coordination)")}</button>}
        {rev && rev.state === 'shared' && canUpload && !reviewsOfRev.length && <button disabled={busy} onClick={() => setState('wip', 'S0')}>{L("Back to WIP")}</button>}
        {rev && rev.state !== 'published' && can('approve') && (rev.status === 'approved' || rev.status === 'approved_with_comments') && <button disabled={busy} onClick={() => setState('published')}>{L("Publish")}</button>}
        {rev && rev.state !== 'archived' && can('manage') && !isCurrent && <button disabled={busy} onClick={() => setState('archived')}>{L("Archive")}</button>}
        {canPublishDrawing && <button className="primary" disabled={busy} onClick={publishToDrawings}>{L("Publish to Drawings register")}</button>}
        {can('manage') && <button className="danger" onClick={() => setDlg('delete')}>{L("Delete")}</button>}
      </div>}>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      {rev?.published_drawing_revision_id && <Banner tone="ok">{L("This revision is in the construction")}{' '}<Link to={`/drawings/${rev.published_drawing_revision_id}`}>{L("Drawings register")}</Link>.</Banner>}
      {rev && !isCurrent && <Banner tone="warn" action={<button className="small" onClick={() => setRevId(null)}>{L("Show current")}</button>}>{L("You are looking at an older revision (")}{rev.rev}{L("). It is superseded.")}</Banner>}
      {openReview && <Banner tone={overdue(openReview.due_date) ? 'error' : 'info'}>
        {openReview.number} {L(PURPOSE_LABELS[openReview.purpose]).toLowerCase()} · {openReview.mode} · {openReview.steps.filter((s) => s.status === 'done').length}/{openReview.steps.length} outcomes
        {openReview.due_date ? ` ${L("· due")} ${date(openReview.due_date)}${overdue(openReview.due_date) ? ' — OVERDUE' : ''}` : ''}
      </Banner>}
      <div className="dz-doc dz-screen">
        <div className="stack tight" style={{ minWidth: 0 }}>
          <div className="row">
            <label className="row nowrap">{L("Revision")}
              <select value={rev?.id ?? ''} onChange={(e) => { setRevId(e.target.value); setPage(1); setSelComment(null); }}>
                {d.revisions.map((r) => <option key={r.id} value={r.id}>{r.rev} · {L(STATE_LABELS[r.state])} · {L(REVISION_STATUS_LABELS[r.status])}{r.id === doc.current_revision_id ? L(" (current)") : ''}</option>)}
              </select>
            </label>
            {sheet && isPdf(sheet) && pages > 1 && <label className="row nowrap">{L("Page")}
              <select value={page} onChange={(e) => setPage(Number(e.target.value))}>{Array.from({ length: pages }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}</select>
            </label>}
            {canComment && sheet && <button className={placing ? 'primary small' : 'small'} onClick={() => { setPlacing(!placing); setSide('comments'); }}>
              <MapPin size={14} aria-hidden />{placing ? L("Click the sheet…") : L("Pin a comment")}</button>}
            {rev && canUpload && rev.status === 'draft' && <button className="small" onClick={() => setDlg('upload')}><Upload size={14} aria-hidden />{L("Add file")}</button>}
          </div>
          {sheet?.url ? (
            <SheetCanvas url={sheet.url} isPdf={isPdf(sheet)} page={page} onPageCount={setPages} pins={pins} selectedId={selComment}
              onSelect={(p) => { setSelComment(p?.id ?? null); if (p) setSide('comments'); }}
              placing={placing} onPlace={(x, y) => { setPin({ x, y, page }); setPlacing(false); }} />
          ) : (
            <div className="dz-file">{files.length ? <span>{L("This revision's file cannot be shown in the browser — download it below.")}</span>
              : <span className="muted">{L("No file on this revision yet")}{canUpload && rev?.status === 'draft' ? L(" — add one with “Add file”.") : '.'}</span>}</div>
          )}
          {files.length > 0 && (
            <Card title={L("Files")} flush>
              <ul className="stack tight" style={{ padding: 12, margin: 0, listStyle: 'none' }}>
                {files.map((f) => <FileLine key={f.id} f={f} />)}
              </ul>
            </Card>
          )}
          <Card title={L("Details")}>
            <div className="stack tight">
              <div><b>{L("Type:")}</b> {humanize(doc.doc_type)} · <b>{L("Discipline:")}</b> {humanize(doc.discipline)} · <b>{L("Originator:")}</b> {doc.originator ?? '—'}</div>
              {doc.description && <div style={{ whiteSpace: 'pre-wrap' }}>{doc.description}</div>}
              <div className="muted small-text">{L("Your access:")}{' '}{L(LEVEL_LABELS[level])}{amReviewer && !can('comment') ? L(" + reviewer on this round") : ''}</div>
              {rev?.notes && <div><b>{L("Revision notes:")}</b> {rev.notes}</div>}
            </div>
          </Card>
        </div>
        <div className="dz-side">
          <Tabs label={L("Document")} value={side} onChange={setSide} tabs={[
            { key: 'comments', label: L("Comments"), count: roots.filter((c) => c.status !== 'closed').length },
            { key: 'reviews', label: L("Reviews"), count: d.reviews.length },
            { key: 'revisions', label: L("Revisions"), count: d.revisions.length },
            { key: 'history', label: L("History") },
          ]} />
          {side === 'comments' && rev && (
            <Comments rev={rev} roots={roots} replies={replies} names={d.names} people={people.data ?? []} me={me} canComment={canComment}
              canReview={can('review') || amReviewer} canManage={can('manage')} selected={selComment} onSelect={setSelComment}
              pin={pin} clearPin={() => setPin(null)} openReviewId={openReview?.id ?? null} reload={reload} />
          )}
          {side === 'reviews' && (
            <div className="stack tight">
              {!d.reviews.length && <Empty inline title={L("No reviews yet")}>{canSubmit ? L("Submit the current revision for review or approval.") : ''}</Empty>}
              {d.reviews.map((r) => (
                <div key={r.id} className="dz-thread">
                  <div className="row"><b>{r.number}</b><span className="muted">rev {d.revisions.find((x) => x.id === r.revision_id)?.rev}</span>
                    <Badge tone={r.status === 'open' ? 'warning' : r.status === 'cancelled' ? 'neutral' : r.outcome === 'A' || r.outcome === 'B' ? 'success' : 'danger'} icon={null}
                      label={r.status === 'open' ? L("Open") : r.status === 'cancelled' ? L("Cancelled") : L(OUTCOME_LABELS[r.outcome as ReviewOutcome])} /></div>
                  <div className="small-text">{L(PURPOSE_LABELS[r.purpose])} · {r.mode}{' '}{L("· submitted")}{' '}{dateTime(r.submitted_at)} by {personName(d.names, r.submitted_by)}
                    {r.due_date ? <>{' '}{L("· due")}{' '}<span className={r.status === 'open' && overdue(r.due_date) ? 'danger-text' : ''}>{date(r.due_date)}</span></> : ''}</div>
                  {r.message && <div className="small-text" style={{ whiteSpace: 'pre-wrap' }}>{r.message}</div>}
                  <div className="dz-steps">
                    {r.steps.map((s) => (
                      <div key={s.id} className="dz-step">
                        <span>{s.step_no}.</span><span>{personName(d.names, s.reviewer_id)}</span>
                        {s.outcome ? <Badge tone={s.outcome === 'A' || s.outcome === 'B' ? 'success' : 'danger'} icon={null} label={s.outcome} />
                          : <Badge tone={s.status === 'pending' ? 'warning' : 'neutral'} icon={null} label={humanize(s.status)} />}
                        {s.due_date && s.status === 'pending' && <span className={overdue(s.due_date) ? 'danger-text' : 'muted'}>{dueIn(s.due_date).text}</span>}
                        {s.comment && <span className="muted">— {s.comment}</span>}
                      </div>
                    ))}
                  </div>
                  {r.cancelled_reason && <div className="small-text muted">{L("Cancelled:")}{' '}{r.cancelled_reason}</div>}
                  {r.status === 'open' && (r.submitted_by === me || can('manage')) && <div><button className="small" onClick={() => setDlg('cancel')}>{L("Cancel review")}</button></div>}
                  {r.status === 'completed' && (r.outcome === 'C' || r.outcome === 'D') && r.revision_id === doc.current_revision_id && canUpload &&
                    <div><button className="small primary" onClick={() => setDlg('revision')}>{L("Resubmit as a new revision")}</button></div>}
                </div>
              ))}
            </div>
          )}
          {side === 'revisions' && (
            <div className="stack tight">
              {d.revisions.map((r) => (
                <button key={r.id} type="button" className={`dz-thread${r.id === rev?.id ? ' sel' : ''}`} style={{ textAlign: 'left', background: 'none', cursor: 'pointer' }}
                  onClick={() => { setRevId(r.id); setPage(1); }}>
                  <div className="row"><b>{r.rev}</b>{r.id === doc.current_revision_id && <Badge tone="primary" icon={null} label={L("Latest")} />}
                    <Badge tone={STATE_TONE[r.state]} icon={null} label={L(STATE_LABELS[r.state])} /><span className="muted">{r.suitability}</span>
                    {r.superseded_at && <Badge tone="neutral" icon={null} label={L("Superseded")} />}</div>
                  <div className="small-text">{L(REVISION_STATUS_LABELS[r.status])} · {dateTime(r.created_at)} · {personName(d.names, r.created_by)} · {(d.files.get(r.id) ?? []).length}{' '}{L("file(s)")}</div>
                  {r.notes && <div className="small-text muted">{r.notes}</div>}
                  {r.resubmits_review_id && <div className="small-text muted">{L("Resubmission after")}{' '}{d.reviews.find((x) => x.id === r.resubmits_review_id)?.number ?? L("a review")}</div>}
                </button>
              ))}
            </div>
          )}
          {side === 'history' && (
            <ul className="stack tight" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
              {d.activity.map((a) => <li key={a.id} className="small-text"><b>{humanize(a.action)}</b> · {a.detail} <span className="muted">— {personName(d.names, a.actor)}, {dateTime(a.created_at)}</span></li>)}
            </ul>
          )}
        </div>
      </div>
      {rev && <CommentSheet docNo={doc.doc_no} title={doc.title} rev={rev} roots={roots} replies={replies} names={d.names} />}

      {dlg === 'revision' && <NewRevision documentId={doc.id} projectId={doc.project_id} onClose={() => setDlg(null)} onDone={(rid) => { setDlg(null); setRevId(rid); reload(); }} />}
      {dlg === 'upload' && rev && <UploadFile projectId={doc.project_id} revision={rev} onClose={() => setDlg(null)} onDone={() => { setDlg(null); reload(); }} />}
      {dlg === 'submit' && rev && <SubmitReview revision={rev} people={people.data ?? []} me={me} onClose={() => setDlg(null)} onDone={() => { setDlg(null); setSide('reviews'); reload(); }} />}
      {dlg === 'decide' && openReview && <Decide reviewId={openReview.id} number={openReview.number} onClose={() => setDlg(null)} onDone={() => { setDlg(null); reload(); }} />}
      {dlg === 'cancel' && openReview && <ReasonModal title={`${L("Cancel")} ${openReview.number}`} confirm="Cancel review" danger onClose={() => setDlg(null)}
        onSubmit={async (reason) => { await designRpc('cancel_design_review', { review_id: openReview.id, reason }); toast.success(`${openReview.number} ${L("cancelled")}`); setDlg(null); reload(); }} />}
      {dlg === 'delete' && <ReasonModal title={`${L("Delete")} ${doc.doc_no}?`} label={L("Type the document number to confirm")} danger confirm="Delete" onClose={() => setDlg(null)}
        onSubmit={async (text) => {
          if (text.trim() !== doc.doc_no) throw new Error('The document number does not match');
          await designRpc('delete_design_document', { id: doc.id }); toast.success(`${doc.doc_no} ${L("deleted")}`); nav('/design');
        }} />}
    </Page>
  );
}

function FileLine({ f }: { f: FileRow }) {
  const { busy, run } = useBusy();
  return (
    <li className="row">
      <span className="grow">{f.file_name ?? f.storage_path.split('/').pop()} <span className="muted small-text">{f.size_bytes ? `${(f.size_bytes / 1048576).toFixed(1)} MB` : ''} · {dateTime(f.created_at)}</span></span>
      <button className="small" disabled={busy} onClick={() => void run(() => downloadFile(f))}><Download size={14} aria-hidden />{L("Download")}</button>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------
function Mentioned({ text, people }: { text: string; people: DesignPerson[] }) {
  const parts = text.split(/(@[\p{L}][\p{L}.'-]*(?: [\p{L}][\p{L}.'-]*)?)/u);
  return <>{parts.map((p, i) => (p.startsWith('@') && people.some((x) => p.slice(1).startsWith(x.full_name.split(' ')[0])) ? <span key={i} className="dz-mention">{p}</span> : p))}</>;
}

function Compose({ revisionId, parentId, pin, clearPin, reviewId, people, onDone, placeholder }: {
  revisionId: string; parentId?: string; pin?: { x: number; y: number; page: number } | null; clearPin?: () => void; reviewId: string | null;
  people: DesignPerson[]; onDone: () => void; placeholder: string;
}) {
  const [body, setBody] = useState('');
  const [mentions, setMentions] = useState<DesignPerson[]>([]);
  const { busy, error, run } = useBusy();
  const can = people.filter((p) => designCan(p.level, 'view'));
  const send = () => void run(async () => {
    await designRpc('save_design_comment', {
      id: crypto.randomUUID(), revision_id: revisionId, parent_id: parentId ?? null, body: body.trim(),
      page: pin?.page ?? null, x: pin?.x ?? null, y: pin?.y ?? null, review_id: reviewId, mentions: mentions.map((m) => m.user_id),
    });
    setBody(''); setMentions([]); clearPin?.();
    onDone();
  });
  return (
    <div className="stack tight">
      <ErrorBanner error={error} />
      {pin && <div className="row small-text"><MapPin size={14} aria-hidden />{L("Pinned on page")}{' '}{pin.page}<button className="small" onClick={clearPin}>{L("Remove pin")}</button></div>}
      <textarea rows={parentId ? 2 : 3} value={body} onChange={(e) => setBody(e.target.value)} placeholder={placeholder} maxLength={4000} aria-label={placeholder} />
      <div className="row">
        <select aria-label={L("Mention someone")} value="" onChange={(e) => {
          const p = can.find((x) => x.user_id === e.target.value);
          if (p && !mentions.some((m) => m.user_id === p.user_id)) { setMentions([...mentions, p]); setBody((b) => `${b}${b && !b.endsWith(' ') ? ' ' : ''}@${p.full_name} `); }
        }}>
          <option value="">{L("@ Mention…")}</option>
          {can.map((p) => <option key={p.user_id} value={p.user_id}>{p.full_name} ({humanize(p.role)})</option>)}
        </select>
        {mentions.map((m) => <Badge key={m.user_id} tone="primary" icon={null} label={`@${m.full_name}`} />)}
        <span className="grow" />
        <button className="small primary" disabled={busy || !body.trim()} onClick={send}>{busy && <span className="spinner" />}{parentId ? L("Reply") : L("Comment")}</button>
      </div>
    </div>
  );
}

function Comments({ rev, roots, replies, names, people, me, canComment, canReview, canManage, selected, onSelect, pin, clearPin, openReviewId, reload }: {
  rev: DesignRevision; roots: DesignComment[]; replies: (id: string) => DesignComment[]; names: DocumentData['names']; people: DesignPerson[]; me: string;
  canComment: boolean; canReview: boolean; canManage: boolean; selected: string | null; onSelect: (id: string | null) => void;
  pin: { x: number; y: number; page: number } | null; clearPin: () => void; openReviewId: string | null; reload: () => void;
}) {
  const [filter, setFilter] = useState<'open' | 'all'>('open');
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const { run } = useBusy();
  const shown = roots.filter((c) => filter === 'all' || c.status !== 'closed');
  const setStatus = (c: DesignComment, status: 'open' | 'closed') => void run(async () => { await designRpc('set_design_comment_status', { id: c.id, status }); reload(); });
  const del = (c: DesignComment) => void run(async () => {
    if (!(await confirm({ title: L("Delete this comment?"), danger: true, confirm: L("Delete") }))) return;
    await designRpc('delete_design_comment', { id: c.id }); reload();
  });
  const pinNo = useMemo(() => new Map(roots.filter((c) => c.x !== null).map((c, i) => [c.id, i + 1])), [roots]);
  return (
    <div className="stack tight">
      <div className="row">
        <select aria-label={L("Show")} value={filter} onChange={(e) => setFilter(e.target.value as 'open' | 'all')}>
          <option value="open">{L("Open and answered")}</option><option value="all">{L("All, closed too")}</option>
        </select>
        <span className="grow" />
        <button className="small" onClick={() => window.print()}><Printer size={14} aria-hidden />{L("Comment-response sheet")}</button>
      </div>
      {canComment ? <Compose revisionId={rev.id} pin={pin} clearPin={clearPin} reviewId={openReviewId} people={people} onDone={reload}
        placeholder={pin ? L("Comment at the pin…") : L("Add a comment on this revision (pin it with “Pin a comment”)…")} />
        : <p className="muted small-text">{L("You can read comments; your access does not include commenting.")}</p>}
      {!shown.length && <Empty inline title={filter === 'open' ? L("No open comments") : L("No comments")} />}
      {shown.map((c) => (
        <div key={c.id} className={`dz-thread${selected === c.id ? ' sel' : ''}${c.status === 'closed' ? ' closed' : ''}`} onClick={() => onSelect(c.id)}>
          <div className="dz-msg">
            <div className="who row">
              {pinNo.has(c.id) && <Badge tone="primary" icon={null} label={`📍${pinNo.get(c.id)}`} />}
              <b>{personName(names, c.created_by)}</b> · {dateTime(c.created_at)}{c.edited_at ? L(" · edited") : ''}
              <Badge tone={c.status === 'open' ? 'warning' : c.status === 'answered' ? 'info' : 'neutral'} icon={null} label={humanize(c.status)} />
            </div>
            <div className="body"><Mentioned text={c.body} people={people} /></div>
          </div>
          {replies(c.id).map((r) => (
            <div key={r.id} className="dz-msg reply">
              <div className="who"><b>{personName(names, r.created_by)}</b> · {dateTime(r.created_at)}</div>
              <div className="body"><Mentioned text={r.body} people={people} /></div>
              {(r.created_by === me || canManage) && <div><button className="small link" onClick={(e) => { e.stopPropagation(); del(r); }}>{L("Delete")}</button></div>}
            </div>
          ))}
          <div className="row" onClick={(e) => e.stopPropagation()}>
            {canComment && c.status !== 'closed' && <button className="small" onClick={() => setReplyTo(replyTo === c.id ? null : c.id)}>{L("Reply")}</button>}
            {(c.created_by === me || canReview) && (c.status === 'closed'
              ? <button className="small" onClick={() => setStatus(c, 'open')}>{L("Reopen")}</button>
              : <button className="small" onClick={() => setStatus(c, 'closed')}>{L("Close")}</button>)}
            {(c.created_by === me || canManage) && <button className="small link" onClick={() => del(c)}>{L("Delete")}</button>}
          </div>
          {replyTo === c.id && <div onClick={(e) => e.stopPropagation()}>
            <Compose revisionId={rev.id} parentId={c.id} reviewId={openReviewId} people={people} onDone={() => { setReplyTo(null); reload(); }} placeholder={L("Your response…")} />
          </div>}
        </div>
      ))}
    </div>
  );
}

/** Print-only comment-response sheet for the revision. */
function CommentSheet({ docNo, title, rev, roots, replies, names }: {
  docNo: string; title: string; rev: DesignRevision; roots: DesignComment[]; replies: (id: string) => DesignComment[]; names: DocumentData['names'];
}) {
  return (
    <div className="dz-print">
      <PrintHeader title={`${L("Comment-response sheet —")} ${docNo} rev ${rev.rev}`} />
      <p><b>{docNo}</b> rev {rev.rev} — {title} · {L(STATE_LABELS[rev.state])} · {rev.suitability} · {L(REVISION_STATUS_LABELS[rev.status])}</p>
      <table>
        <thead><tr><th>#</th><th>{L("Page / pin")}</th><th>{L("Comment")}</th><th>{L("By / date")}</th><th>{L("Response")}</th><th>{L("Status")}</th></tr></thead>
        <tbody>
          {roots.map((c, i) => (
            <tr key={c.id}>
              <td>{i + 1}</td>
              <td>{c.x !== null ? `p.${c.page ?? 1} (${Math.round(Number(c.x) * 100)}%, ${Math.round(Number(c.y) * 100)}%)` : '—'}</td>
              <td style={{ whiteSpace: 'pre-wrap' }}>{c.body}</td>
              <td>{personName(names, c.created_by)}<br />{date(c.created_at)}</td>
              <td style={{ whiteSpace: 'pre-wrap' }}>{replies(c.id).map((r) => `${personName(names, r.created_by)} (${date(r.created_at)}): ${r.body}`).join('\n\n') || '—'}</td>
              <td>{humanize(c.status)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="signatures" aria-hidden><div>{L("Designer")}</div><div>{L("Reviewer")}</div><div>{L("Approved")}</div></div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------
function NewRevision({ documentId, projectId, onClose, onDone }: { documentId: string; projectId: string; onClose: () => void; onDone: (revId: string) => void }) {
  const [rev, setRev] = useState('');
  const [notes, setNotes] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    const id = crypto.randomUUID();
    const r = await designRpc('add_design_revision', { id, document_id: documentId, rev: rev.trim() || undefined, notes: notes.trim() || undefined });
    if (file) await uploadDesignFile(file, { projectId, entityType: 'design_revision', entityId: id });
    toast.success(`${L("Revision")} ${r.rev ?? ''} ${L("added as work in progress")}`);
    onDone(id);
  });
  return (
    <Modal title={L("New revision")} subtitle={L("The previous revision is marked superseded. Leave the code empty for the next one (P01 → P02, A → B).")} onClose={onClose}
      footer={<><button onClick={onClose}>{L("Cancel")}</button><button className="primary" disabled={busy} onClick={save}>{busy && <span className="spinner" />}{L("Add revision")}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={L("Revision code")} hint={L("Empty = next in sequence; C01 for the first construction issue")}><input value={rev} onChange={(e) => setRev(e.target.value)} maxLength={10} placeholder="auto" /></Field>
        <Field label={L("What changed")} wide><input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={L("Comments 1–6 of DR-0003 addressed")} /></Field>
        <Field label={L("File")} wide><input type="file" accept={DESIGN_ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></Field>
      </div>
    </Modal>
  );
}

function UploadFile({ projectId, revision, onClose, onDone }: { projectId: string; revision: DesignRevision; onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const { busy, error, run } = useBusy();
  return (
    <Modal title={`${L("Add a file to rev")} ${revision.rev}`} onClose={onClose}
      footer={<><button onClick={onClose}>{L("Cancel")}</button><button className="primary" disabled={busy || !file} onClick={() => void run(async () => {
        await uploadDesignFile(file!, { projectId, entityType: 'design_revision', entityId: revision.id }); toast.success(L(L("File uploaded"))); onDone();
      })}>{busy && <span className="spinner" />}{L("Upload")}</button></>}>
      <ErrorBanner error={error} />
      <Field label={L("File")} hint={L("PDF / image (viewer) or DWG, DXF, IFC, RVT, XLSX, DOCX, ZIP (download), max 50 MB")}>
        <input type="file" accept={DESIGN_ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </Field>
    </Modal>
  );
}

function SubmitReview({ revision, people, me, onClose, onDone }: { revision: DesignRevision; people: DesignPerson[]; me: string; onClose: () => void; onDone: () => void }) {
  const [purpose, setPurpose] = useState<ReviewPurpose>('for_review');
  const [mode, setMode] = useState<ReviewMode>('parallel');
  const [due, setDue] = useState('');
  const [message, setMessage] = useState('');
  const [order, setOrder] = useState<string[]>([]);
  const need = purpose === 'for_approval' || purpose === 'for_construction' ? 'approve' : 'review';
  const eligible = people.filter((p) => p.user_id !== me && designCan(p.level, need));
  const { busy, error, run } = useBusy();
  const submit = () => void run(async () => {
    const r = await designRpc('submit_design_review', {
      id: crypto.randomUUID(), revision_id: revision.id, purpose, mode, due_date: due || null, message: message.trim() || null,
      reviewers: order.map((user_id) => ({ user_id, due_date: due || null })),
    });
    toast.success(`${r.number}: ${order.length === 1 ? L("sent to 1 reviewer") : `${L("sent to reviewers")}: ${order.length}`}`);
    onDone();
  });
  return (
    <Drawer title={`${L("Submit rev")} ${revision.rev} ${L("for review")}`} subtitle={L("Reviewers are notified and see it in Approvals; outcomes A / B approve, C / D return it for a new revision")} onClose={onClose}
      footer={<><button onClick={onClose}>{L("Cancel")}</button><button className="primary" disabled={busy || !order.length} onClick={submit}>{busy && <span className="spinner" />}{L("Submit")}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={L("Purpose")}>
          <select value={purpose} onChange={(e) => { setPurpose(e.target.value as ReviewPurpose); setOrder([]); }}>
            {(['for_review', 'for_approval', 'for_construction'] as ReviewPurpose[]).map((p) => <option key={p} value={p}>{L(PURPOSE_LABELS[p])}</option>)}
          </select>
        </Field>
        <Field label={L("Order")} hint={mode === 'sequential' ? L("One after another, in the order chosen; a C or D stops the round") : L("Everyone at once; the worst outcome counts")}>
          <select value={mode} onChange={(e) => setMode(e.target.value as ReviewMode)}><option value="parallel">{L("Parallel")}</option><option value="sequential">{L("Sequential")}</option></select>
        </Field>
        <Field label={L("Due date")}><input type="date" min={today()} value={due} onChange={(e) => setDue(e.target.value)} /></Field>
        <Field label={L("Message")} wide><textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} /></Field>
      </div>
      <h4>{L("Reviewers")}{' '}{order.length ? `(${order.length})` : ''}</h4>
      {!eligible.length ? <Banner tone="warn">{L("Nobody on this project has the “")}{need}{L("” level on this folder. The administrator sets it under Design access.")}</Banner> : (
        <div className="stack tight">
          {eligible.map((p) => {
            const i = order.indexOf(p.user_id);
            return (
              <label key={p.user_id} className="row nowrap">
                <input type="checkbox" checked={i >= 0} onChange={() => setOrder(i >= 0 ? order.filter((x) => x !== p.user_id) : [...order, p.user_id])} />
                <span>{i >= 0 && mode === 'sequential' ? <b>{i + 1}. </b> : null}{p.full_name} <span className="muted">· {humanize(p.role)} · {L(LEVEL_LABELS[p.level])}</span></span>
              </label>
            );
          })}
        </div>
      )}
    </Drawer>
  );
}

function Decide({ reviewId, number, onClose, onDone }: { reviewId: string; number: string; onClose: () => void; onDone: () => void }) {
  const [outcome, setOutcome] = useState<ReviewOutcome | ''>('');
  const [comment, setComment] = useState('');
  const { busy, error, run } = useBusy();
  const needsComment = outcome === 'B' || outcome === 'C' || outcome === 'D';
  return (
    <Modal title={`${L("My outcome on")} ${number}`} onClose={onClose}
      footer={<><button onClick={onClose}>{L("Cancel")}</button><button className={outcome === 'C' || outcome === 'D' ? 'danger' : 'primary'} disabled={busy || !outcome || (needsComment && !comment.trim())}
        onClick={() => void run(async () => {
          const r = await designRpc('decide_design_review', { review_id: reviewId, outcome: outcome as ReviewOutcome, comment: comment.trim() || null });
          toast.success(r.review_status === 'completed' ? `${number} ${L("completed")}: ${r.outcome}` : `${L("Outcome")} ${outcome} ${L("recorded")}`);
          onDone();
        })}>{busy && <span className="spinner" />}{L("Record outcome")}</button></>}>
      <ErrorBanner error={error} />
      <div className="stack tight">
        {(Object.keys(OUTCOME_LABELS) as ReviewOutcome[]).map((o) => (
          <label key={o} className="row nowrap"><input type="radio" name="outcome" checked={outcome === o} onChange={() => setOutcome(o)} />{L(OUTCOME_LABELS[o])}</label>
        ))}
        <Field label={L("Comment")} required={needsComment} hint={needsComment ? L("Required for B, C and D — it is added to the comment thread") : L("Optional")}>
          <textarea rows={3} value={comment} onChange={(e) => setComment(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}
