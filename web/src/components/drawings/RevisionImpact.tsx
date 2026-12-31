// Side panel on a drawing sheet: what this revision changes on site, who has acknowledged it, and the links
// that decide which work a drawing governs (migration 20261231000060_drawing_impact_release.sql).
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Link2, RefreshCw } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { dateTime } from '../../lib/format';
import { IMPACT_LABELS, type ImpactEntityType } from '../../lib/contract-drawings';
import { Badge, Card, Drawer, ErrorBanner, Field, toast, useBusy } from '../ui';
import { canDrawing, drawingRpc, impactLink, loadImpact, loadLinkOptions } from './data';

import { L } from '../../lib/i18n';
const ORDER: ImpactEntityType[] = ['task', 'lookahead_item', 'element', 'inspection', 'permit', 'material_request', 'purchase_order'];

export function RevisionImpact({ projectId, revisionId, superseded }: { projectId: string; revisionId: string; superseded: boolean }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const q = useAsync(() => loadImpact(revisionId), [revisionId], { key: 'drawing-impact' });
  const [linking, setLinking] = useState(false);
  const { busy, error, run } = useBusy();
  const d = q.data;
  const canLink = canDrawing(role, 'upload');

  const ack = () => void run(async () => {
    await drawingRpc('acknowledge_drawing', { revision_id: revisionId });
    toast.success(`${L("Thanks")} — ${d?.doc_no} rev ${d?.rev} ${L("acknowledged")}`);
    q.reload();
  });
  const refresh = () => void run(async () => {
    const r = await drawingRpc('refresh_drawing_impact', { revision_id: revisionId });
    toast.success(`${r.impacts ?? 0} ${L("affected item(s)")}`);
    q.reload();
  });
  const unlink = (id: string) => void run(async () => {
    await drawingRpc('save_drawing_link', { id, remove: true });
    q.reload();
  });

  if (q.error) return <Card title={L("Changes on site")}><ErrorBanner error={q.error} onRetry={q.reload} /></Card>;
  if (!d) return null;
  const groups = ORDER.map((t) => ({ t, rows: d.impacts.filter((i) => i.entity_type === t) })).filter((g) => g.rows.length);
  const pending = d.acknowledgements.filter((a) => !a.acked_at);

  return (
    <>
      <Card title={d.previous_rev ? `${L("Changes in rev")} ${d.rev}` : L("Work on this drawing")}
        sub={d.previous_rev ? `${L("Compared with rev")} ${d.previous_rev}` : L("First issue — nothing to compare yet")}
        actions={canLink && !superseded ? <button className="small" disabled={busy} onClick={refresh} title={L("Recalculate")}><RefreshCw size={14} aria-hidden /></button> : undefined}>
        <ErrorBanner error={error} />
        {!superseded && !d.my_ack && d.previous_rev && (
          <div className="dw-ack">
            <p className="mb-0 small-text">{L("Withdraw the old prints of rev")}{' '}{d.previous_rev}{L(", then confirm you have rev")}{' '}{d.rev}{' '}{L("on site.")}</p>
            <button className="primary" disabled={busy} onClick={ack}><CheckCircle2 size={16} aria-hidden />{L("I have rev")}{' '}{d.rev}</button>
          </div>
        )}
        {d.my_ack && <p className="small-text muted mb-0"><CheckCircle2 size={14} aria-hidden />{' '}{L("You acknowledged this revision")}{' '}{dateTime(d.my_ack)}.</p>}
        {groups.length ? (
          <div className="stack mt-2">
            {groups.map((g) => (
              <details key={g.t} open={g.rows.length <= 4}>
                <summary className="small-text"><b>{L(IMPACT_LABELS[g.t])}</b> · {g.rows.length}</summary>
                <ul className="dw-impact">
                  {g.rows.map((r) => {
                    const to = impactLink(r);
                    return (
                      <li key={r.entity_id}>
                        {to ? <Link to={to}>{r.label}</Link> : r.label}
                        {r.owner_name && <span className="muted small-text"> · {r.owner_name}</span>}
                      </li>
                    );
                  })}
                </ul>
              </details>
            ))}
          </div>
        ) : d.previous_rev ? (
          <p className="muted small-text mt-2 mb-0">{L("No linked work found.")}{' '}{canLink ? L("Link the drawing to tasks or elements below, then recalculate.") : ''}</p>
        ) : null}
      </Card>

      {d.previous_rev && d.acknowledgements.length > 0 && (
        <Card title={L("On site")} sub={pending.length ? `${pending.length} ${L("still to acknowledge")}` : L("Everyone has the current revision")} flush>
          <ul className="dw-list">
            {d.acknowledgements.map((a) => (
              <li key={a.user_id} className="row" style={{ padding: '6px 12px' }}>
                <span className="grow">{a.name || L("Unnamed")}</span>
                {a.acked_at ? <Badge tone="success" label={dateTime(a.acked_at)} icon={null} /> : <Badge tone="warning" label={L("Not yet")} icon={null} />}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {canLink && (
        <Card title={L("Linked work")} sub={L("Decides which tasks and elements this drawing governs")} flush
          actions={<button className="small" onClick={() => setLinking(true)}><Link2 size={14} aria-hidden />{L("Link")}</button>}>
          {d.links.length ? (
            <ul className="dw-list">
              {d.links.map((l) => (
                <li key={l.id} className="row" style={{ padding: '6px 12px' }}>
                  <span className="grow">{l.label ?? '—'} <span className="muted small-text">{l.task_id ? L("Task") : l.element_id ? L("Element") : L("Location")}</span></span>
                  <button className="small" disabled={busy} onClick={() => unlink(l.id)}>{L("Remove")}</button>
                </li>
              ))}
            </ul>
          ) : <p className="muted small-text" style={{ padding: 12 }}>{L("Elements whose drawing reference names")}{' '}{d.doc_no}{' '}{L("are linked automatically.")}</p>}
        </Card>
      )}
      {linking && <LinkDrawer projectId={projectId} documentId={d.document_id} docNo={d.doc_no}
        onClose={() => setLinking(false)} onDone={() => { setLinking(false); q.reload(); }} />}
    </>
  );
}

function LinkDrawer({ projectId, documentId, docNo, onClose, onDone }: { projectId: string; documentId: string; docNo: string; onClose: () => void; onDone: () => void }) {
  const [kind, setKind] = useState<'task' | 'element'>('task');
  const [id, setId] = useState('');
  const opts = useAsync(() => loadLinkOptions(projectId, kind), [projectId, kind], { key: 'drawing-link-opts' });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    if (!id) throw new Error(kind === 'task' ? L("Choose a task") : L("Choose an element"));
    await drawingRpc('save_drawing_link', { project_id: projectId, document_id: documentId, ...(kind === 'task' ? { task_id: id } : { element_id: id }) });
    toast.success(`${docNo} ${L("linked")}`);
    onDone();
  });
  return (
    <Drawer title={`${L("Link")} ${docNo}`} subtitle={L("A new revision then lists this work and tells its owner")} onClose={onClose}
      footer={<><button onClick={onClose}>{L("Cancel")}</button><button className="primary" disabled={busy || !id} onClick={save}>{busy && <span className="spinner" />}{L("Link")}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={L("Link to")}>
          <select value={kind} onChange={(e) => { setKind(e.target.value as 'task' | 'element'); setId(''); }}>
            <option value="task">{L("Schedule task")}</option><option value="element">{L("Element")}</option>
          </select>
        </Field>
        <Field label={kind === 'task' ? L("Task") : L("Element")} required wide>
          <select value={id} onChange={(e) => setId(e.target.value)} disabled={!opts.data}>
            <option value="">{opts.data ? L("Choose…") : L("Loading…")}</option>
            {(opts.data ?? []).map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </Field>
      </div>
    </Drawer>
  );
}
