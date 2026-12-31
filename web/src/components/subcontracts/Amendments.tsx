// Subcontract amendments (spec M25): once a subcontract has certified work, quantities, rates and new lines change only
// through an amendment the manager approves. List, editor drawer and the approvals-inbox preview.
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, Plus, Send, Trash2, X } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { useAsync, type Lookups } from '../../lib/hooks';
import { date, dateTime, num } from '../../lib/format';
import type { PlanQueueRow } from '../../lib/approvals';
import type { SubcontractRow } from '../../lib/contract-payments';
import {
  AMENDMENT_CHANGE_LABELS, AMENDMENT_STATUS_LABELS, type AmendmentChange, type AmendmentStatus, type SubcontractAmendment,
} from '../../lib/contract-subcontracts';
import { Badge, Banner, Card, DataTable, Drawer, ErrorBanner, Field, Loading, ReasonModal, toast, useBusy, type Tone } from '../ui';
import { etb, loadSubcontracts } from '../payments/data';
import { loadAmendment, loadAmendments, loadItemBalances, scRpc } from './data';

import { L as tx } from '../../lib/i18n';
const TONE: Record<AmendmentStatus, Tone> = { draft: 'neutral', submitted: 'info', approved: 'success', rejected: 'danger', cancelled: 'neutral' };
export function AmendmentStatusBadge({ status }: { status: AmendmentStatus }) {
  return <Badge tone={TONE[status]} label={tx(AMENDMENT_STATUS_LABELS[status])} icon={null} />;
}

const PREPARERS = ['office_engineer', 'coordinator', 'manager', 'admin'];
const APPROVERS = ['manager', 'admin'];

export function AmendmentList({ projectId, newFor = null, onNewClosed }: { projectId: string; newFor?: SubcontractRow | null; onNewClosed?: () => void }) {
  const q = useAsync(() => loadAmendments(projectId), [projectId], { key: 'sc-amendments' });
  const sq = useAsync(() => loadSubcontracts(projectId), [projectId], { key: 'subcontracts' });
  const [open, setOpen] = useState<{ sc: SubcontractRow; id: string | null } | null>(null);
  const scById = useMemo(() => new Map((sq.data ?? []).map((s) => [s.id, s])), [sq.data]);
  return (
    <div className="stack">
      <ErrorBanner error={q.error ?? sq.error} onRetry={q.reload} />
      <Card flush>
        <DataTable rows={q.data ?? []} rowKey={(a: SubcontractAmendment) => a.id} loading={!q.data || !sq.data} exportName="subcontract-amendments"
          empty={{ title: tx('No amendments yet'), body: tx('After work is certified, a subcontract\'s quantities and rates change only through an amendment the manager approves.') }}
          onRowClick={(a) => { const sc = scById.get(a.subcontract_id); if (sc) setOpen({ sc, id: a.id }); }}
          columns={[
            { key: 'number', label: tx('Amendment'), id: true },
            { key: 'sub', label: tx('Subcontractor'), value: (a) => scById.get(a.subcontract_id)?.subcontractor_name ?? '' },
            { key: 'title', label: tx('Change') },
            { key: 'value_change', label: tx('Value change'), align: 'right', render: (a) => <b>{Number(a.value_change) > 0 ? '+' : ''}{etb(a.value_change)}</b> },
            { key: 'status', label: tx('Status'), render: (a) => <AmendmentStatusBadge status={a.status} /> },
            { key: 'decided_at', label: tx('Decided'), value: (a) => a.decided_at ?? '', render: (a) => (a.decided_at ? date(a.decided_at) : '—') },
          ]} />
      </Card>
      {open && <AmendmentDrawer key={open.id ?? 'new'} sc={open.sc} amendmentId={open.id} onClose={() => setOpen(null)} />}
      {!open && newFor && <AmendmentDrawer key={`new-${newFor.id}`} sc={newFor} amendmentId={null} onClose={() => onNewClosed?.()} />}
    </div>
  );
}

interface LineDraft { key: string; change: AmendmentChange; item: string; qty: string; rate: string; description: string; unit: string }

export function AmendmentDrawer({ sc, amendmentId, onClose }: { sc: SubcontractRow; amendmentId: string | null; onClose: () => void }) {
  const auth = useAuth();
  const role = auth.profile?.role ?? '';
  const aq = useAsync(() => (amendmentId ? loadAmendment(amendmentId) : Promise.resolve(null)), [amendmentId], { key: 'sc-amendment' });
  const bq = useAsync(() => loadItemBalances(sc.id), [sc.id], { key: 'sc-item-balance' });
  const [id] = useState(() => amendmentId ?? crypto.randomUUID());
  const [h, setH] = useState<{ title: string; reason: string; instruction_ref: string; new_end_date: string } | null>(null);
  const [lines, setLines] = useState<LineDraft[] | null>(null);
  const [reject, setReject] = useState(false);
  const { busy, error, run } = useBusy();
  const a = aq.data?.a ?? null;
  const status: AmendmentStatus = a?.status ?? 'draft';
  const editable = status === 'draft' && PREPARERS.includes(role);
  const items = bq.data ?? [];
  const itemById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const head = h ?? { title: a?.title ?? '', reason: a?.reason ?? '', instruction_ref: a?.instruction_ref ?? '', new_end_date: a?.new_end_date ?? '' };
  const rows: LineDraft[] = lines ?? (aq.data?.lines ?? []).map((l) => ({
    key: l.id, change: l.change, item: l.subcontract_item_id ?? '', qty: l.new_qty != null ? String(Number(l.new_qty)) : '',
    rate: l.new_rate != null ? String(Number(l.new_rate)) : '', description: l.description ?? '', unit: l.unit ?? '',
  }));
  const setRow = (i: number, patch: Partial<LineDraft>) => setLines(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const valueOf = (r: LineDraft) => {
    const it = itemById.get(r.item);
    if (r.change === 'add') return (Number(r.qty) || 0) * (Number(r.rate) || 0);
    if (!it) return 0;
    if (r.change === 'qty') return ((Number(r.qty) || 0) - Number(it.qty)) * Number(it.rate);
    return Number(it.qty) * ((Number(r.rate) || 0) - Number(it.rate));
  };
  const total = rows.reduce((s, r) => s + valueOf(r), 0);
  const payload = () => ({
    id, subcontract_id: sc.id, title: head.title, reason: head.reason, instruction_ref: head.instruction_ref || undefined, new_end_date: head.new_end_date || null,
    lines: rows.map((r) => (r.change === 'add'
      ? { change: r.change, description: r.description, unit: r.unit, new_qty: Number(r.qty), new_rate: Number(r.rate) }
      : { change: r.change, subcontract_item_id: r.item, ...(r.change === 'qty' ? { new_qty: Number(r.qty) } : { new_rate: Number(r.rate) }) })),
  });
  const save = (submit: boolean) => void run(async () => {
    const r = await scRpc('save_sc_amendment', payload());
    if (submit) {
      await scRpc('sc_amendment_action', { id, action: 'submit' });
      toast.success(`${String(r.number)} ${tx('sent to the manager')}`);
      onClose();
    } else {
      toast.success(`${String(r.number)} ${tx('saved')}`);
      setLines(null); setH(null); aq.reload();
    }
  });
  const act = (action: 'approve' | 'cancel', comment?: string) => run(async () => {
    const r = await scRpc('sc_amendment_action', { id, action, comment });
    const overlaps = (r.overlaps as unknown[] | undefined) ?? [];
    toast.success(action === 'approve' ? `${a?.number} ${tx('approved — subcontract updated')}${overlaps.length ? ` · ${overlaps.length} item(s) also let to another subcontract` : ''}` : `${a?.number} ${tx('cancelled')}`);
    onClose();
  });
  if ((amendmentId && !aq.data) || !bq.data) return <Drawer title={tx('Amendment')} onClose={onClose} size="lg">{aq.error || bq.error ? <ErrorBanner error={aq.error ?? bq.error} /> : <Loading lines={6} />}</Drawer>;
  const footer = (
    <>
      <button onClick={onClose}>{tx('Close')}</button>
      {editable && <button disabled={busy || !head.title.trim() || !head.reason.trim()} onClick={() => save(false)}>{tx('Save draft')}</button>}
      {editable && <button className="primary" disabled={busy || !head.title.trim() || !head.reason.trim() || (!rows.length && !head.new_end_date)} onClick={() => save(true)}>
        {busy ? <span className="spinner" /> : <Send size={14} aria-hidden />}{tx('Send for approval')}</button>}
      {a && status === 'submitted' && APPROVERS.includes(role) && <>
        <button className="danger" disabled={busy} onClick={() => setReject(true)}><X size={14} aria-hidden />{tx('Reject')}</button>
        <button className="primary" disabled={busy || (a.prepared_by === auth.profile?.id && role !== 'admin')} onClick={() => void act('approve')}>
          {busy ? <span className="spinner" /> : <Check size={14} aria-hidden />}{tx('Approve and apply')}</button>
      </>}
      {a && (status === 'draft' || status === 'submitted') && PREPARERS.includes(role) && (editable || a.prepared_by === auth.profile?.id) && <button disabled={busy} onClick={() => void act('cancel')}>{tx('Withdraw')}</button>}
    </>
  );
  return (
    <Drawer size="lg" onClose={onClose} footer={footer}
      title={<>{a ? a.number : `${tx('New amendment')} · ${sc.number}`} {a && <AmendmentStatusBadge status={a.status} />}</>}
      subtitle={`${sc.subcontractor_name} · ${sc.title}`}>
      <ErrorBanner error={error} />
      {a?.decision_comment && <Banner tone={a.status === 'rejected' ? 'error' : 'info'}>{a.status === 'rejected' ? tx('Rejected') : tx('Decision')}: “{a.decision_comment}”</Banner>}
      {a && status === 'submitted' && a.prepared_by === auth.profile?.id && role !== 'admin' && APPROVERS.includes(role) && <Banner tone="info">{tx('You prepared this amendment — another manager must approve it.')}</Banner>}
      {!editable && a ? (
        <div className="stack">
          <dl className="kv">
            <dt>{tx('What changes')}</dt><dd>{a.title}</dd>
            {a.instruction_ref && <><dt>{tx('Instruction')}</dt><dd>{a.instruction_ref}</dd></>}
            <dt>{tx('Why')}</dt><dd>{a.reason}</dd>
            {a.new_end_date && <><dt>{tx('New finish date')}</dt><dd>{date(a.new_end_date)}{sc.end_date ? <span className="muted">{' '}{tx('(was')}{' '}{date(sc.end_date)})</span> : null}</dd></>}
          </dl>
          <Card flush title={<>{tx('Changes')}{' '}<span className="muted small-text">{tx('· value change')}{' '}{Number(a.value_change) > 0 ? '+' : ''}{etb(a.value_change)} ETB</span></>}>
            <table className="table">
              <thead><tr><th>{tx('Line')}</th><th className="right">{tx('Before')}</th><th className="right">{tx('After')}</th><th className="right">{tx('Value change')}</th></tr></thead>
              <tbody>
                {(aq.data?.lines ?? []).map((l) => (
                  <tr key={l.id}>
                    <td style={{ whiteSpace: 'normal' }}>{l.description}<div className="small-text muted">{tx(AMENDMENT_CHANGE_LABELS[l.change as AmendmentChange])}</div></td>
                    <td className="right">{l.change === 'add' ? '—' : l.change === 'qty' ? `${num(l.old_qty, 2)} ${l.unit}` : etb(l.old_rate)}</td>
                    <td className="right">{l.change === 'add' ? `${num(l.new_qty, 2)} ${l.unit} × ${etb(l.new_rate)}` : l.change === 'qty' ? `${num(l.new_qty, 2)} ${l.unit}` : etb(l.new_rate)}</td>
                    <td className="right"><b>{Number(l.value_change) > 0 ? '+' : ''}{etb(l.value_change)}</b></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </div>
      ) : <>
      <div className="form-grid">
        <Field label={tx('What changes')} required><input value={head.title} disabled={!editable} placeholder={tx('e.g. Deeper foundations, Block B')} onChange={(e) => setH({ ...head, title: e.target.value })} /></Field>
        <Field label={tx('Instruction / variation reference')}><input value={head.instruction_ref} disabled={!editable} placeholder={tx('SI-012, VO-03, letter …')} onChange={(e) => setH({ ...head, instruction_ref: e.target.value })} /></Field>
        <Field label={tx('Why')} required wide><input value={head.reason} disabled={!editable} placeholder={tx('Reason for the change')} onChange={(e) => setH({ ...head, reason: e.target.value })} /></Field>
        <Field label={tx('New finish date')} hint={sc.end_date ? `${tx('Now')} ${date(sc.end_date)}` : tx('Leave empty to keep it')}><input type="date" value={head.new_end_date} disabled={!editable} onChange={(e) => setH({ ...head, new_end_date: e.target.value })} /></Field>
      </div>
      <h3 className="mt-3">{tx('Changes')}{' '}<span className="muted small-text">{tx('· value change')}{' '}{total > 0 ? '+' : ''}{etb(total)} ETB</span></h3>
      {!rows.length && <p className="muted small-text">{tx('No line changes yet. Add one below.')}</p>}
      {rows.length > 0 && (
        <div className="table-wrap pay-table"><div className="table-scroll">
          <table>
            <thead><tr><th>{tx('Change')}</th><th>{tx('Line')}</th><th className="right">{tx('Now')}</th><th className="right">{tx('Certified')}</th><th className="right">{tx('New')}</th><th className="right">{tx('Value change')}</th><th /></tr></thead>
            <tbody>
              {rows.map((r, i) => {
                const it = itemById.get(r.item);
                return (
                  <tr key={r.key}>
                    <td><select value={r.change} disabled={!editable} onChange={(e) => setRow(i, { change: e.target.value as AmendmentChange })}>
                      {(Object.keys(AMENDMENT_CHANGE_LABELS) as AmendmentChange[]).map((k) => <option key={k} value={k}>{tx(AMENDMENT_CHANGE_LABELS[k])}</option>)}</select></td>
                    <td>{r.change === 'add'
                      ? <div className="row" style={{ gap: 6 }}>
                          <input value={r.description} disabled={!editable} placeholder={tx('Description of the new work')} style={{ minWidth: 200 }} onChange={(e) => setRow(i, { description: e.target.value })} />
                          <input value={r.unit} disabled={!editable} placeholder={tx('Unit')} style={{ width: 60 }} onChange={(e) => setRow(i, { unit: e.target.value })} />
                        </div>
                      : <select value={r.item} disabled={!editable} onChange={(e) => setRow(i, { item: e.target.value })} style={{ minWidth: 220 }}>
                          <option value="">{tx('Choose a line…')}</option>
                          {items.map((x) => <option key={x.id} value={x.id}>{x.line_no}. {x.description}</option>)}
                        </select>}</td>
                    <td className="right">{r.change === 'add' ? '—' : it ? (r.change === 'qty' ? `${num(it.qty, 2)} ${it.unit}` : etb(it.rate)) : ''}</td>
                    <td className="right">{r.change === 'add' || !it ? '—' : `${num(it.certified_qty, 2)} ${it.unit}`}</td>
                    <td className="right">
                      {(r.change === 'add' || r.change === 'qty') && <input type="number" min={0} step="any" value={r.qty} disabled={!editable} placeholder={tx('Qty')} style={{ width: 90 }} onChange={(e) => setRow(i, { qty: e.target.value })} />}
                      {(r.change === 'add' || r.change === 'rate') && <input type="number" min={0} step="any" value={r.rate} disabled={!editable} placeholder={tx('Rate')} style={{ width: 100, marginLeft: 4 }} onChange={(e) => setRow(i, { rate: e.target.value })} />}
                      {r.change === 'rate' && it && Number(it.certified_qty) > 0 && <div className="warn-text small-text">{tx('Certified at this rate — add a new line instead')}</div>}
                      {r.change === 'qty' && it && Number(r.qty) < Number(it.certified_qty) && r.qty !== '' && <div className="warn-text small-text">{tx('Below the certified quantity')}</div>}
                    </td>
                    <td className="right">{etb(valueOf(r))}</td>
                    <td>{editable && <button className="icon-btn" aria-label={tx('Remove change')} onClick={() => setLines(rows.filter((_, j) => j !== i))}><Trash2 size={14} /></button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div></div>
      )}
      </>}
      {editable && <button className="mt-2" onClick={() => setLines([...rows, { key: crypto.randomUUID(), change: 'qty', item: '', qty: '', rate: '', description: '', unit: '' }])}><Plus size={14} aria-hidden />{tx('Add a change')}</button>}
      {reject && <ReasonModal title={`${tx('Reject')} ${a?.number}`} confirm={tx('Reject')} danger onClose={() => setReject(false)}
        onSubmit={async (text) => { await scRpc('sc_amendment_action', { id, action: 'reject', comment: text }); toast.success(`${a?.number} ${tx('rejected')}`); onClose(); }} />}
    </Drawer>
  );
}

/** Approvals inbox: a subcontract amendment waiting for the manager (v_my_approvals kind 'payment', entity_type 'sc_amendment'). */
export function AmendmentPreview({ row, L, onDone, onActions }: { row: PlanQueueRow; L: Lookups; onDone: (msg: string) => void; onActions: (a: object) => void }) {
  const auth = useAuth();
  const q = useAsync(() => loadAmendment(row.entity_id), [row.entity_id], { key: 'sc-amendment-preview' });
  const [reject, setReject] = useState(false);
  const { busy, error, run } = useBusy();
  useEffect(() => { onActions({}); });
  if (!q.data) return q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={6} />;
  const { a, lines } = q.data;
  const own = a.prepared_by === auth.profile?.id && auth.profile?.role !== 'admin';
  return (
    <>
      <div className="inbox-preview-head">
        <h2>{a.number} <AmendmentStatusBadge status={a.status} /></h2>
        <div className="meta">{tx('Subcontract amendment · by')}{' '}{L.person(a.prepared_by)} · {dateTime(row.requested_at)} · <Link to="/payments/subcontracts#amendments">{tx('Open amendments')}</Link></div>
      </div>
      <div className="inbox-preview-body stack">
        <ErrorBanner error={error} />
        <p className="mt-0"><b>{a.title}</b>{a.instruction_ref ? ` · ${a.instruction_ref}` : ''}<br /><span className="muted">{a.reason}</span></p>
        <ul className="mt-0">
          {lines.map((l) => (
            <li key={l.id}>{l.change === 'add' ? `${tx('New')}: ${l.description} — ${num(l.new_qty, 2)} ${l.unit} × ${etb(l.new_rate)}`
              : l.change === 'qty' ? `${l.description}: ${num(l.old_qty, 2)} → ${num(l.new_qty, 2)} ${l.unit}`
              : `${l.description}: ${tx('rate')} ${etb(l.old_rate)} → ${etb(l.new_rate)}`} <span className="muted">({etb(l.value_change)})</span></li>
          ))}
          {a.new_end_date && <li>{tx('New finish date')}{' '}{date(a.new_end_date)}</li>}
        </ul>
        <p className="mb-0"><b>{tx('Value change')}{' '}{Number(a.value_change) > 0 ? '+' : ''}{etb(a.value_change)} ETB</b></p>
        {own && <Banner tone="info">{tx('You prepared it — another manager must approve.')}</Banner>}
        {a.status === 'submitted' && APPROVERS.includes(auth.profile?.role ?? '') && (
          <div className="row">
            <button className="primary" disabled={busy || own} onClick={() => void run(async () => { await scRpc('sc_amendment_action', { id: a.id, action: 'approve' }); onDone(`${a.number} approved`); })}>
              {busy ? <span className="spinner" /> : <Check size={14} aria-hidden />}{tx('Approve and apply')}</button>
            <button className="danger" disabled={busy} onClick={() => setReject(true)}><X size={14} aria-hidden />{tx('Reject')}</button>
          </div>
        )}
      </div>
      {reject && <ReasonModal title={`${tx('Reject')} ${a.number}`} confirm={tx('Reject')} danger onClose={() => setReject(false)}
        onSubmit={async (text) => { await scRpc('sc_amendment_action', { id: a.id, action: 'reject', comment: text }); onDone(`${a.number} rejected`); }} />}
    </>
  );
}
