// /drawings — drawing sheets with pins (snags, RFIs, inspections, tasks, elements, notes with photos).
// /drawings/:revisionId — one revision: pan / zoom, filter pins, place / move / remove pins, raise a snag on the plan.
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { FilePlus2, MapPin, Upload } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { date, humanize } from '../../lib/format';
import { uploadFile } from '../../lib/photos';
import { nextNumber } from '../../lib/fieldx';
import { PIN_ENTITY_LABELS, type DrawingPin, type PinEntityType } from '../../lib/contract-drawings';
import { DISCIPLINES, REV_STATUS_LABELS, type Discipline, type RevStatus } from '../../lib/contract-office';
import { officeRpc } from '../../components/office/data';
import {
  Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, Loading, Page, toast, useBusy,
} from '../../components/ui';
import { Attachments } from '../../components/Attachments';
import { SheetCanvas } from '../../components/drawings/SheetCanvas';
import { canDrawing, drawingRpc, isPdfFile, loadDrawings, loadLinkOptions, loadSheet, recordLink, type DrawingRow } from '../../components/drawings/data';
import '../../components/drawings/drawings.css';

const TYPES: PinEntityType[] = ['note', 'snag', 'rfi', 'inspection', 'task', 'element'];

export function Drawings() {
  const projectId = useProjectId();
  const auth = useAuth();
  const nav = useNavigate();
  const q = useAsync(() => loadDrawings(projectId), [projectId], { key: 'drawings' });
  const [adding, setAdding] = useState(false);
  const [disc, setDisc] = useState('');
  const rows = (q.data ?? []).filter((d) => !disc || d.discipline === disc);
  const canUpload = canDrawing(auth.profile?.role, 'upload');
  return (
    <Page title="Drawings" subtitle="Current sheets with pins — snags, RFIs, inspections, tasks and photos placed where they are"
      actions={canUpload ? <button className="primary" onClick={() => setAdding(true)}><FilePlus2 size={16} aria-hidden />Add drawing</button> : undefined}>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush actions={
        <select aria-label="Discipline" value={disc} onChange={(e) => setDisc(e.target.value)}>
          <option value="">All disciplines</option>
          {DISCIPLINES.map((d) => <option key={d} value={d}>{humanize(d)}</option>)}
        </select>}>
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!q.data} exportName="drawings"
          onRowClick={(r) => (r.current_revision_id ? nav(`/drawings/${r.current_revision_id}`) : toast.error(`${r.doc_no} has no revision yet`))}
          empty={{ title: 'No drawings yet', body: canUpload ? 'Add the construction drawings (PDF or image) to start pinning.' : 'The office engineer adds the construction drawings here.' }}
          columns={[
            { key: 'doc_no', label: 'Drawing no.', id: true },
            { key: 'title', label: 'Title' },
            { key: 'discipline', label: 'Discipline', value: (r) => r.discipline ?? '', render: (r) => humanize(r.discipline) || '—' },
            { key: 'current_rev', label: 'Rev', value: (r) => r.current_rev ?? '' },
            { key: 'current_status', label: 'Status', value: (r) => r.current_status ?? '', render: (r) => (r.current_status ? REV_STATUS_LABELS[r.current_status] : '—') },
            { key: 'open_pins', label: 'Open pins', align: 'right', value: (r) => r.open_pins, render: (r) => (r.open_pins ? <b>{r.open_pins}</b> : '—') },
            { key: 'check_pins', label: 'To check', align: 'right', value: (r) => r.check_pins,
              render: (r) => (r.check_pins ? <Badge tone="warning" label={String(r.check_pins)} icon={null} /> : '—') },
          ]} />
      </Card>
      {adding && <SheetDrawer projectId={projectId} onClose={() => setAdding(false)} onDone={(rid) => { setAdding(false); q.reload(); nav(`/drawings/${rid}`); }} />}
    </Page>
  );
}

/** Register a drawing (or a new revision of one) and upload its sheet file in one step. */
function SheetDrawer({ projectId, doc, onClose, onDone }: { projectId: string; doc?: Pick<DrawingRow, 'id' | 'doc_no' | 'title' | 'discipline' | 'current_rev'>; onClose: () => void; onDone: (revisionId: string) => void }) {
  const [f, setF] = useState({ doc_no: doc?.doc_no ?? '', title: doc?.title ?? '', discipline: (doc?.discipline ?? '') as Discipline | '', rev: '', status: 'for_construction' as RevStatus });
  const [file, setFile] = useState<File | null>(null);
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    if (!file) throw new Error('Choose the sheet file (PDF or image)');
    if (!f.rev.trim()) throw new Error('Enter the revision (e.g. A, B, 01)');
    const id = doc?.id ?? crypto.randomUUID();
    await officeRpc('save_document', { id, project_id: projectId, doc_no: f.doc_no.trim(), title: f.title.trim(), discipline: f.discipline, doc_type: 'drawing',
      revision: { rev: f.rev.trim(), status: f.status } });
    const sheet = await loadDrawings(projectId).then((ds) => ds.find((d) => d.id === id));
    if (!sheet?.current_revision_id) throw new Error('The revision was not registered');
    await uploadFile(file, { projectId, entityType: 'document_revision', entityId: sheet.current_revision_id, kind: 'drawing' });
    toast.success(`${f.doc_no} rev ${f.rev.trim().toUpperCase()} added${doc ? ' — pins were carried over, check their positions' : ''}`);
    onDone(sheet.current_revision_id);
  });
  return (
    <Drawer title={doc ? `New revision of ${doc.doc_no}` : 'Add drawing'} subtitle={doc ? `Current rev ${doc.current_rev ?? '—'} will be superseded` : undefined} onClose={onClose}
      footer={<><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !f.doc_no.trim() || !f.title.trim()} onClick={save}>{busy && <span className="spinner" />}Save</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label="Drawing no." required><input value={f.doc_no} disabled={!!doc} onChange={(e) => setF({ ...f, doc_no: e.target.value })} placeholder="S-101" /></Field>
        <Field label="Title" required><input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Ground floor slab layout" /></Field>
        <Field label="Discipline">
          <select value={f.discipline} onChange={(e) => setF({ ...f, discipline: e.target.value as Discipline | '' })}>
            <option value="">—</option>{DISCIPLINES.map((d) => <option key={d} value={d}>{humanize(d)}</option>)}
          </select>
        </Field>
        <Field label="Revision" required><input value={f.rev} onChange={(e) => setF({ ...f, rev: e.target.value })} placeholder="A" /></Field>
        <Field label="Status">
          <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as RevStatus })}>
            {(Object.keys(REV_STATUS_LABELS) as RevStatus[]).map((s) => <option key={s} value={s}>{REV_STATUS_LABELS[s]}</option>)}
          </select>
        </Field>
        <Field label="Sheet file" required hint="PDF or image (JPG, PNG)" wide>
          <input type="file" accept="application/pdf,image/png,image/jpeg,image/webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </Field>
      </div>
    </Drawer>
  );
}

type Mode =
  | { kind: 'place'; type: PinEntityType; snag: boolean }
  | { kind: 'form'; type: PinEntityType; snag: boolean; x: number; y: number }
  | { kind: 'move'; pin: DrawingPin };

export function DrawingSheet() {
  const { revisionId = '' } = useParams();
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const q = useAsync(() => loadSheet(revisionId), [revisionId], { key: 'drawing-sheet' });
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [show, setShow] = useState<Set<PinEntityType>>(new Set(TYPES));
  const [openOnly, setOpenOnly] = useState(true);
  const [selId, setSelId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [newRev, setNewRev] = useState(false);
  const { busy, error, run } = useBusy();
  const nav = useNavigate();

  const pins = useMemo(() => (q.data?.pins ?? []).filter((p) => p.page === page && show.has(p.entity_type) && (!openOnly || p.is_open || p.needs_check)),
    [q.data, page, show, openOnly]);
  if (!q.data) return <Page title="Drawing">{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={8} />}</Page>;
  const { revision: rev, document: doc, revisions, file } = q.data;
  const superseded = !!rev.superseded_at;
  const current = revisions.find((r) => !r.superseded_at);
  const canPin = canDrawing(role, 'pin') && !superseded;
  const sel = q.data.pins.find((p) => p.id === selId) ?? null;
  const mine = (p: DrawingPin) => p.created_by === auth.profile?.id || canDrawing(role, 'moveAny');

  const place = (x: number, y: number) => {
    if (!mode) return;
    if (mode.kind === 'place') setMode({ ...mode, kind: 'form', x, y });
    else if (mode.kind === 'move') void run(async () => {
      await drawingRpc('save_drawing_pin', { id: mode.pin.id, x, y, page });
      setMode(null); toast.success('Pin moved'); q.reload();
    });
  };
  const confirmPos = (p: DrawingPin) => void run(async () => {
    await drawingRpc('save_drawing_pin', { id: p.id, x: Number(p.x), y: Number(p.y), page: p.page });
    toast.success('Position confirmed'); q.reload();
  });
  const remove = (p: DrawingPin) => void run(async () => {
    await drawingRpc('delete_drawing_pin', { id: p.id });
    setSelId(null); toast.success('Pin removed'); q.reload();
  });

  const toolbar = (
    <div className="dw-filters">
      {TYPES.map((t) => (
        <label key={t} className={`dw-chip t-${t}`}>
          <input type="checkbox" checked={show.has(t)} onChange={(e) => { const n = new Set(show); if (e.target.checked) n.add(t); else n.delete(t); setShow(n); }} />
          {PIN_ENTITY_LABELS[t]}
        </label>
      ))}
      <label className="dw-chip"><input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} />Open only</label>
      {pages > 1 && (
        <select aria-label="Page" value={page} onChange={(e) => setPage(Number(e.target.value))}>
          {Array.from({ length: pages }, (_, i) => <option key={i} value={i + 1}>Page {i + 1} of {pages}</option>)}
        </select>
      )}
    </div>
  );

  return (
    <Page title={`${doc.doc_no} · ${doc.title}`} titleExtra={<Badge tone={superseded ? 'neutral' : 'success'} label={`Rev ${rev.rev}${superseded ? ' · superseded' : ''}`} icon={null} />}
      breadcrumbs={[{ label: 'Drawings', to: '/drawings' }, { label: doc.doc_no }]}
      subtitle={`${REV_STATUS_LABELS[rev.status]} · received ${date(rev.received_on)}${doc.discipline ? ` · ${humanize(doc.discipline)}` : ''}`}
      actions={<>
        {canPin && file && <AddPinMenu disabled={busy} onPick={(type, snag) => { setSelId(null); setMode({ kind: 'place', type, snag }); }} />}
        {canDrawing(role, 'upload') && !superseded && <button onClick={() => setNewRev(true)}><Upload size={14} aria-hidden />New revision</button>}
      </>}>
      <ErrorBanner error={error} />
      {superseded && <Banner tone="warn" action={current ? <Link to={`/drawings/${current.id}`}>Open rev {current.rev} →</Link> : undefined}>
        Rev {rev.rev} was superseded on {date(rev.superseded_at)} — read only. Do not build from it.</Banner>}
      {mode?.kind === 'place' && <Banner tone="info" action={<button className="small" onClick={() => setMode(null)}>Cancel</button>}>
        Tap the sheet where the {mode.snag ? 'new snag' : PIN_ENTITY_LABELS[mode.type].toLowerCase()} is.</Banner>}
      {mode?.kind === 'move' && <Banner tone="info" action={<button className="small" onClick={() => setMode(null)}>Cancel</button>}>Tap the new position of the pin.</Banner>}
      {!file ? (
        <Empty title="No sheet file for this revision" action={canDrawing(role, 'upload') && !superseded ? <UploadSheet projectId={projectId} revisionId={rev.id} onDone={q.reload} /> : undefined}>
          {canDrawing(role, 'upload') ? 'Upload the PDF or image of this revision to start pinning.' : 'Ask the office engineer to upload the sheet.'}
        </Empty>
      ) : (
        <div className="dw-layout">
          <div className="dw-main">
            {toolbar}
            {file.url
              ? <SheetCanvas url={file.url} isPdf={isPdfFile(file)} page={page} onPageCount={setPages} pins={pins} selectedId={selId}
                  onSelect={(p) => setSelId(p?.id ?? null)} placing={mode?.kind === 'place' || mode?.kind === 'move'} onPlace={place} />
              : <Banner tone="error">The sheet link has expired — reload the page.</Banner>}
          </div>
          <aside className="dw-side">
            {sel ? (
              <Card title={sel.label ?? PIN_ENTITY_LABELS[sel.entity_type]} sub={PIN_ENTITY_LABELS[sel.entity_type]}
                actions={<button className="small" onClick={() => setSelId(null)}>Close</button>}>
                <div className="stack">
                  <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                    {sel.status && sel.entity_type !== 'note' && <Badge tone={sel.is_open ? 'warning' : 'success'} label={humanize(sel.status)} icon={null} />}
                    {sel.severity && <Badge tone={sel.severity === 'critical' || sel.severity === 'high' ? 'danger' : 'neutral'} label={humanize(sel.severity)} icon={null} />}
                  </div>
                  {sel.note && sel.entity_type !== 'note' && <p className="mb-0">{sel.note}</p>}
                  {sel.needs_check && (
                    <Banner tone="warn">Carried over from the previous revision — check the position on this sheet.</Banner>
                  )}
                  <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                    {recordLink(sel) && <button className="small" onClick={() => nav(recordLink(sel)!)}>Open {PIN_ENTITY_LABELS[sel.entity_type].toLowerCase()}</button>}
                    {canPin && mine(sel) && sel.needs_check && <button className="small primary" disabled={busy} onClick={() => confirmPos(sel)}>Position is right</button>}
                    {canPin && mine(sel) && <button className="small" disabled={busy} onClick={() => setMode({ kind: 'move', pin: sel })}>Move</button>}
                    {canPin && mine(sel) && <button className="small" disabled={busy} onClick={() => remove(sel)}>Remove pin</button>}
                  </div>
                  {sel.entity_type === 'note' && (
                    <Attachments entityType="drawing_pin" entityId={sel.origin_id} canAdd={canPin} kinds={['photo', 'document']}
                      tags={['issue', 'progress', 'before', 'after', 'other']} emptyText="No photos on this pin yet." />
                  )}
                </div>
              </Card>
            ) : (
              <Card title={`Pins (${pins.length})`} sub={canPin ? 'Use “Add pin”, then tap the sheet.' : undefined} flush>
                {pins.length ? (
                  <ul className="dw-list">
                    {pins.map((p) => (
                      <li key={p.id}><button type="button" onClick={() => setSelId(p.id)}>
                        <span className={`dw-dot t-${p.entity_type}${p.is_open ? '' : ' closed'}`} aria-hidden />
                        <span className="grow">{p.label ?? PIN_ENTITY_LABELS[p.entity_type]}</span>
                        {p.needs_check && <Badge tone="warning" label="check" icon={null} />}
                      </button></li>
                    ))}
                  </ul>
                ) : <p className="muted small-text" style={{ padding: 12 }}>No pins match the filters.</p>}
              </Card>
            )}
            <Card title="Revisions" flush>
              <ul className="dw-list">
                {revisions.map((r) => (
                  <li key={r.id}><Link to={`/drawings/${r.id}`} className={r.id === rev.id ? 'strong' : undefined}>
                    Rev {r.rev} · {REV_STATUS_LABELS[r.status]} · {date(r.received_on)}{r.superseded_at ? ' (superseded)' : ' (current)'}
                  </Link></li>
                ))}
              </ul>
            </Card>
          </aside>
        </div>
      )}
      {mode?.kind === 'form' && (
        <PinForm projectId={projectId} revisionId={rev.id} page={page} mode={mode} docRef={`${doc.doc_no} rev ${rev.rev}`}
          onClose={() => setMode(null)} onSaved={(id) => { setMode(null); q.reload(); setSelId(id); }} />
      )}
      {newRev && <SheetDrawer projectId={projectId} doc={{ ...doc, current_rev: rev.rev }} onClose={() => setNewRev(false)}
        onDone={(rid) => { setNewRev(false); nav(`/drawings/${rid}`); }} />}
    </Page>
  );
}

function AddPinMenu({ onPick, disabled }: { onPick: (type: PinEntityType, snag: boolean) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const items: [string, PinEntityType, boolean][] = [
    ['New snag', 'snag', true], ['Note or photo', 'note', false], ['Existing snag', 'snag', false], ['RFI / instruction', 'rfi', false],
    ['Inspection', 'inspection', false], ['Schedule task', 'task', false], ['Element', 'element', false],
  ];
  return (
    <span className="dw-menu">
      <button className="primary" disabled={disabled} aria-expanded={open} onClick={() => setOpen(!open)}><MapPin size={16} aria-hidden />Add pin</button>
      {open && (
        <ul role="menu" className="dw-menu-list">
          {items.map(([label, t, snag]) => <li key={label}><button role="menuitem" type="button" onClick={() => { setOpen(false); onPick(t, snag); }}>{label}</button></li>)}
        </ul>
      )}
    </span>
  );
}

function PinForm({ projectId, revisionId, page, mode, docRef, onClose, onSaved }: {
  projectId: string; revisionId: string; page: number; mode: Extract<Mode, { kind: 'form' }>; docRef: string;
  onClose: () => void; onSaved: (id: string) => void;
}) {
  const auth = useAuth();
  const linkType = mode.type === 'note' || mode.snag ? null : (mode.type as Exclude<PinEntityType, 'note'>);
  const opts = useAsync(() => (linkType ? loadLinkOptions(projectId, linkType) : Promise.resolve([])), [projectId, linkType], { key: 'pin-links' });
  const [entity, setEntity] = useState('');
  const [note, setNote] = useState('');
  const [title, setTitle] = useState('');
  const [severity, setSeverity] = useState<'low' | 'medium' | 'high' | 'critical'>('medium');
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    const id = crypto.randomUUID();
    if (mode.snag) {
      if (!title.trim()) throw new Error('Give the snag a title');
      const number = await nextNumber(auth.project?.code ?? 'PRJ', 'SNG', 'snags');
      await drawingRpc('save_drawing_pin', { id, revision_id: revisionId, page, x: mode.x, y: mode.y,
        new_snag: { number, title: title.trim(), severity, description: note.trim() || undefined, location_text: docRef } });
      toast.success(`${number} raised and pinned`);
    } else {
      await drawingRpc('save_drawing_pin', { id, revision_id: revisionId, page, x: mode.x, y: mode.y, entity_type: mode.type,
        entity_id: linkType ? entity : null, note: note.trim() || null });
      toast.success('Pin placed');
    }
    onSaved(id);
  });
  const title0 = mode.snag ? 'New snag on the plan' : mode.type === 'note' ? 'Note or photo pin' : `Pin ${PIN_ENTITY_LABELS[mode.type].toLowerCase()}`;
  return (
    <Drawer title={title0} subtitle={docRef} onClose={onClose}
      footer={<><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy || (!!linkType && !entity) || (mode.snag ? !title.trim() : mode.type === 'note' && !note.trim())} onClick={save}>{busy && <span className="spinner" />}Place pin</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        {mode.snag && <>
          <Field label="Snag title" required wide><input data-autofocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Honeycombing at column base" /></Field>
          <Field label="Severity">
            <select value={severity} onChange={(e) => setSeverity(e.target.value as typeof severity)}>
              {(['low', 'medium', 'high', 'critical'] as const).map((s) => <option key={s} value={s}>{humanize(s)}</option>)}
            </select>
          </Field>
        </>}
        {linkType && (
          <Field label={PIN_ENTITY_LABELS[linkType]} required wide>
            {opts.data ? (
              <select data-autofocus value={entity} onChange={(e) => setEntity(e.target.value)}>
                <option value="">Choose…</option>
                {opts.data.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
              </select>
            ) : <Loading lines={1} />}
          </Field>
        )}
        <Field label={mode.type === 'note' && !mode.snag ? 'What is here?' : mode.snag ? 'Description' : 'Note (optional)'} required={mode.type === 'note' && !mode.snag} wide>
          <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder={mode.type === 'note' ? 'e.g. Crack at grid C/4 — photos attached' : undefined} />
        </Field>
      </div>
      {mode.type === 'note' && !mode.snag && <p className="small-text muted">Add photos to the pin after placing it.</p>}
    </Drawer>
  );
}

function UploadSheet({ projectId, revisionId, onDone }: { projectId: string; revisionId: string; onDone: () => void }) {
  const { busy, error, run } = useBusy();
  return (
    <span className="stack">
      <ErrorBanner error={error} />
      <label className="button primary">
        {busy ? <span className="spinner" /> : <Upload size={14} aria-hidden />}Upload sheet
        <input type="file" hidden accept="application/pdf,image/png,image/jpeg,image/webp" disabled={busy} onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void run(async () => { await uploadFile(f, { projectId, entityType: 'document_revision', entityId: revisionId, kind: 'drawing' }); toast.success('Sheet uploaded'); onDone(); });
        }} />
      </label>
    </span>
  );
}
