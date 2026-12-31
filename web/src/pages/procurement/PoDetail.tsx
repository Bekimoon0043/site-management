import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Check, Copy, FileDown, Pencil, Printer, Send, Share2, Truck } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { DELIVERY_STATUS_LABELS, PO_STATUS_LABELS, canProcure, type DeliveryStatus, type PoActionPayload } from '../../lib/contract-procurement';
import { OPEN_PO, PO_AMENDABLE, PO_EDITABLE, copyText, loadPoDetail, poSummary, procRpc, telegramShare, whatsappShare } from '../../lib/procurement';
import { date, dateTime, humanize, money, num, qty, today, since } from '../../lib/format';
import { pushRecent } from '../../lib/prefs';
import {
  Badge, Banner, Bar, Card, DataTable, Empty, ErrorBanner, Field, Loading, Menu, Modal, Page, Popover, PrintHeader, ReasonModal, Signatures, toast, useBusy,
} from '../../components/ui';
import { DelayedBadge, DeliveryBadge, PoBadge } from '../../components/procurement/badges';
import { NotifyDeliveryModal } from '../../components/flows/FlowDialogs';
import { canFlow } from '../../lib/contract-flows';
import { Attachments } from '../../components/Attachments';
import { PoCurrencyNote } from '../../components/setupdata/CurrencyNotes';
import { L } from '../../lib/i18n';

type Dialog = 'reject' | 'cancel' | 'close' | 'delivery' | 'share' | null;

export function PoDetail() {
  const { id = '' } = useParams();
  const [params] = useSearchParams();
  const fromInbox = params.get('from') === 'approvals';
  const nav = useNavigate();
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const lk = useLookups(projectId);
  const withPrices = auth.canSeePrices;
  const q = useAsync(() => loadPoDetail(id, withPrices), [id, withPrices], { key: 'po-detail' });
  const [dialog, setDialog] = useState<Dialog>(null);
  const [notify, setNotify] = useState(false);
  const { busy, error, run } = useBusy();

  useEffect(() => { if (q.data) pushRecent({ label: q.data.po.number, hint: L('Purchase order'), to: `/procurement/po/${id}` }); }, [q.data, id]);

  if (!q.data || !lk.data) {
    return <Page title={L('Purchase order')} breadcrumbs={[{ label: L('Procurement'), to: '/procurement#pos' }, { label: '…' }]}>{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={8} />}</Page>;
  }
  const d = q.data;
  const { po } = d;
  const LK = lk.data;
  const cur = d.totals?.currency ?? auth.project?.currency ?? 'ETB';
  const act = (action: PoActionPayload['action'], comment?: string) => procRpc('po_action', { po_id: po.id, action, comment }).then((r) => {
    const label = { submit: 'submitted for approval', approve: 'approved', reject: 'rejected', send: 'marked as sent to the supplier', cancel: 'cancelled', close: 'closed' }[action];
    toast.success(`${po.number} ${label}`, fromInbox ? { action: { label: L('Next in queue'), onClick: () => nav('/approvals?type=po') } } : undefined);
    if (fromInbox && (action === 'approve' || action === 'reject')) nav('/approvals?type=po');
    else q.reload();
    return r;
  });

  const canCreate = canProcure(role, 'po.create') && withPrices;
  const canApprove = canProcure(role, 'po.approve') && po.status === 'submitted';
  const canSend = canProcure(role, 'po.send') && po.status === 'approved';
  const canEdit = canCreate && PO_EDITABLE.includes(po.status);
  const canAmend = canCreate && PO_AMENDABLE.includes(po.status);
  const canDelivery = canProcure(role, 'po.delivery') && OPEN_PO.includes(po.status);
  const received = d.lines.some((l) => Number(l.qty_received) > 0);
  const canCancel = canProcure(role, 'po.send') && ['draft', 'submitted', 'approved', 'rejected', 'sent'].includes(po.status) && !received;
  const canClose = canProcure(role, 'po.send') && ['approved', 'sent', 'partially_received', 'received'].includes(po.status);
  const delayed = OPEN_PO.includes(po.status) && (po.delivery_status === 'delayed' || (!!(po.eta ?? po.expected_date) && (po.eta ?? po.expected_date)! < today()));
  const pctReceived = (() => {
    const tot = d.lines.reduce((s, l) => s + Number(l.qty), 0);
    return tot ? (100 * d.lines.reduce((s, l) => s + Math.min(Number(l.qty_accepted), Number(l.qty)), 0)) / tot : 0;
  })();
  const summary = () => poSummary(d, { company: auth.companyName, projectName: auth.project?.name ?? '', specLabel: LK.spec, specUom: LK.specUom, storeName: LK.store(po.delivery_store_id), currency: cur, withPrices });

  const overflow = [
    { label: L('Share…'), icon: <Share2 size={14} />, onClick: () => setDialog('share') },
    { label: L('Print / PDF (A4)'), icon: <Printer size={14} />, onClick: () => window.print() },
    canAmend ? { label: L('Amend…'), icon: <Pencil size={14} />, onClick: () => nav(`/procurement/po/${po.id}/edit?amend=1`) } : null,
    canDelivery && po.status === 'approved' ? { label: L('Delivery update…'), icon: <Truck size={14} />, onClick: () => setDialog('delivery') } : null,
    canFlow(role, 'delivery.notify') && OPEN_PO.includes(po.status) ? { label: L('Notify store of delivery…'), icon: <Truck size={14} />, onClick: () => setNotify(true) } : null,
    canClose ? { label: po.status === 'received' ? L('Close PO') : L('Short-close…'), onClick: () => (po.status === 'received' ? void run(() => act('close')) : setDialog('close')) } : null,
    canCancel ? { label: L('Cancel PO…'), danger: true, onClick: () => (po.status === 'draft' ? void run(() => act('cancel')) : setDialog('cancel')) } : null,
  ].filter((x): x is NonNullable<typeof x> => !!x);

  return (
    <Page width="dash" title={po.number}
      titleExtra={<span className="badges"><PoBadge status={po.status} />{po.revision > 0 && <Badge tone="neutral" label={`Rev ${po.revision}`} icon={null} />}{OPEN_PO.includes(po.status) && <DeliveryBadge status={po.delivery_status} />}{delayed && <DelayedBadge />}</span>}
      breadcrumbs={[{ label: L('Procurement'), to: '/procurement#pos' }, { label: po.number }]}
      subtitle={<>{d.supplier?.name ?? '?'} {L('· deliver to')} {LK.store(po.delivery_store_id)} {L('· ordered')} {date(po.order_date)}{(po.eta ?? po.expected_date) && <> {L('· expected')} {date(po.eta ?? po.expected_date)}</>}</>}
      actions={<>
        {canEdit && <button disabled={busy} onClick={() => nav(`/procurement/po/${po.id}/edit`)}><Pencil size={14} aria-hidden />{L('Edit')}</button>}
        {canEdit && <button className="primary" disabled={busy} onClick={() => void run(() => act('submit'))}><Send size={14} aria-hidden />{L('Submit for approval')}</button>}
        {canApprove && <button disabled={busy || !!po.approved_at} title={po.approved_at ? L('Amended POs cannot be rejected after first approval — cancel or amend instead') : undefined} onClick={() => setDialog('reject')}>{L('Reject…')}</button>}
        {canApprove && <button className="primary" disabled={busy} onClick={() => void run(() => act('approve'))}><Check size={14} aria-hidden />{L('Approve')}</button>}
        {canSend && <button className="primary" disabled={busy} onClick={() => setDialog('share')}><Send size={14} aria-hidden />{L('Send to supplier…')}</button>}
        {canDelivery && po.status !== 'approved' && <button className="primary" disabled={busy} onClick={() => setDialog('delivery')}><Truck size={14} aria-hidden />{L('Delivery update')}</button>}
        <Popover align="right" trigger={(p) => <button {...p} aria-label={L('More actions')}>⋯</button>}>
          {(close) => <Menu items={overflow.map((o) => ({ ...o, onClick: () => { close(); o.onClick(); } }))} />}
        </Popover>
      </>}>
      <div className="print-doc">
        <PrintHeader title={`Purchase order ${po.number}${po.revision ? ` · Rev ${po.revision}` : ''}`} />
        <ErrorBanner error={error} />
        {po.status === 'rejected' && po.status_reason === null && d.events[0]?.comment && <Banner tone="warn">{L('Rejected:')} {d.events[0].comment}</Banner>}
        {po.status_reason && ['cancelled', 'closed'].includes(po.status) && <Banner tone="info">{humanize(po.status)}: {po.status_reason}</Banner>}
        {!withPrices && <Banner tone="info">{L('Prices are restricted for your role — quantities only.')}</Banner>}
        <PoCurrencyNote poId={po.id} status={po.status} />
        <div className="print-only">
          <dl className="kv">
            <dt>{L('Supplier')}</dt><dd>{d.supplier?.name}{d.supplier?.tin ? ` · TIN ${d.supplier.tin}` : ''}{d.supplier?.address ? ` · ${d.supplier.address}` : ''}{d.supplier?.phone ? ` · ${d.supplier.phone}` : ''}</dd>
            <dt>{L('Deliver to')}</dt><dd>{LK.store(po.delivery_store_id)} · {auth.project?.name}{auth.project?.location ? `, ${auth.project.location}` : ''}</dd>
            <dt>{L('Order date')}</dt><dd>{date(po.order_date)}{po.expected_date ? ` · Expected ${date(po.eta ?? po.expected_date)}` : ''}</dd>
            {po.payment_terms && <><dt>{L('Payment')}</dt><dd>{po.payment_terms}{po.advance_pct ? ` · advance ${num(po.advance_pct)}%` : ''}</dd></>}
            {po.delivery_terms && <><dt>{L('Delivery terms')}</dt><dd>{po.delivery_terms}</dd></>}
          </dl>
        </div>
        <div className="detail-layout mt-3">
          <div className="stack">
            <Card title={L('Lines')} flush sub={OPEN_PO.includes(po.status) || po.status === 'received' ? `${num(pctReceived, 1)}% received` : undefined}>
              <DataTable rows={d.lines} maxHeight="none" columns={[
                { key: 'line_no', label: '#', align: 'right', width: 36 },
                { key: 'spec', label: L('Material / grade'), value: (l) => LK.spec(l.material_spec_id), render: (l) => <>{LK.spec(l.material_spec_id)}{l.mr_line_id && <div className="xs-text muted no-print">{L('from request')}</div>}</> },
                { key: 'qty', label: L('Ordered'), align: 'right', render: (l) => <>{qty(l.qty, l.uom || LK.specUom(l.material_spec_id))}<span className="unit">{l.uom || LK.specUom(l.material_spec_id)}</span></> },
                ...(withPrices ? [
                  { key: 'unit_price', label: L('Unit price'), align: 'right' as const, value: (l: typeof d.lines[number]) => d.prices.get(l.id)?.unit_price, render: (l: typeof d.lines[number]) => <>{money(d.prices.get(l.id)?.unit_price, cur)}{d.prices.get(l.id)?.vat_applicable === false && <div className="xs-text muted">{L('no VAT')}</div>}</> },
                  { key: 'amount', label: L('Amount'), align: 'right' as const, value: (l: typeof d.lines[number]) => Number(l.qty) * Number(d.prices.get(l.id)?.unit_price ?? 0), render: (l: typeof d.lines[number]) => money(Number(l.qty) * Number(d.prices.get(l.id)?.unit_price ?? 0), cur) },
                ] : []),
                { key: 'qty_accepted', label: L('Received'), align: 'right', render: (l) => <>{qty(l.qty_accepted, l.uom)}{Number(l.qty_rejected) > 0 && <div className="xs-text danger-text">{qty(l.qty_rejected, l.uom)} {L('rejected')}</div>}</> },
                { key: 'outstanding', label: L('Outstanding'), align: 'right', value: (l) => d.status.get(l.id)?.outstanding_qty, render: (l) => qty(d.status.get(l.id)?.outstanding_qty, l.uom) },
                { key: 'progress', label: L('Progress'), noExport: true, render: (l) => <Bar pct={Number(l.qty) ? (100 * Math.min(Number(l.qty_accepted), Number(l.qty))) / Number(l.qty) : 0} /> },
                { key: 'expected_date', label: L('Expected'), render: (l) => <>{date(d.status.get(l.id)?.expected_date ?? l.expected_date)}{d.status.get(l.id)?.is_delayed && <> <DelayedBadge /></>}</> },
              ]} />
            </Card>
            {withPrices && d.totals && (
              <Card title={L('Totals')}>
                <dl className="kv">
                  <dt>{L('Subtotal')}</dt><dd className="right">{money(d.totals.subtotal, cur)}</dd>
                  <dt>{L('VAT')} {num(d.totals.vat_rate)}%</dt><dd className="right">{money(d.totals.vat, cur)}</dd>
                  <dt className="strong">{L('Total')}</dt><dd className="right strong">{money(d.totals.total, cur)}</dd>
                  <dt>{L('Withholding')} {num(d.totals.withholding_rate)}%</dt><dd className="right">−{money(d.totals.withholding, cur)}</dd>
                  <dt className="strong">{L('Net payable')}</dt><dd className="right strong">{money(d.totals.net_payable, cur)}</dd>
                </dl>
              </Card>
            )}
            <Card title={L('Receipts (GRN)')} flush className="no-print">
              <DataTable rows={d.grns} maxHeight="none" empty="Nothing received against this PO yet." onRowClick={(g) => nav(`/store?open=${g.id}#grn`)} columns={[
                { key: 'number', label: L('GRN'), id: true },
                { key: 'received_at', label: L('Received'), render: (g) => dateTime(g.received_at) },
                { key: 'delivery_note_no', label: L('Delivery note') },
                { key: 'lines', label: L('Lines'), align: 'right', value: (g) => g.grn_lines.filter((x) => x.po_line_id).length },
                { key: 'rejected', label: L('Rejected'), align: 'right', value: (g) => g.grn_lines.reduce((s, x) => s + Number(x.qty_rejected), 0), render: (g) => num(g.grn_lines.reduce((s, x) => s + Number(x.qty_rejected), 0), 3) },
                { key: 'status', label: L('Status'), render: (g) => <Badge value={g.status} /> },
              ]} />
            </Card>
          </div>
          <div className="side-panel no-print">
            <Card title={L('Details')}>
              <dl className="kv">
                <dt>{L('Supplier')}</dt><dd>{d.supplier?.name}{d.supplier?.phone && <div className="small-text muted">{d.supplier.phone}</div>}</dd>
                <dt>{L('TIN')}</dt><dd>{d.supplier?.tin || <span className="warn-text">{L('Not on file')}</span>}</dd>
                <dt>{L('Payment')}</dt><dd>{po.payment_terms || '—'}{po.advance_pct ? ` · ${num(po.advance_pct)}% advance` : ''}</dd>
                <dt>{L('Delivery terms')}</dt><dd>{po.delivery_terms || '—'}</dd>
                {po.rfq_id && <><dt>{L('RFQ')}</dt><dd><Link to={`/procurement/rfq/${po.rfq_id}`}>{L('Open RFQ')}</Link></dd></>}
                <dt>{L('Created')}</dt><dd>{LK.person(po.created_by)} · {dateTime(po.created_at)}</dd>
                <dt>{L('Submitted')}</dt><dd>{dateTime(po.submitted_at) || '—'}</dd>
                <dt>{L('Approved')}</dt><dd>{po.approved_by ? `${LK.person(po.approved_by)} · ${dateTime(po.approved_at)}` : '—'}</dd>
                <dt>{L('Sent')}</dt><dd>{dateTime(po.sent_at) || '—'}</dd>
                {po.remarks && <><dt>{L('Remarks')}</dt><dd>{po.remarks}</dd></>}
              </dl>
            </Card>
            <Card title={L('Delivery')} actions={canDelivery ? <button className="small" onClick={() => setDialog('delivery')}>{L('Update')}</button> : undefined}>
              <dl className="kv">
                <dt>{L('Status')}</dt><dd><DeliveryBadge status={po.delivery_status} /></dd>
                <dt>{L('ETA')}</dt><dd>{date(po.eta) || '—'}</dd>
              </dl>
              {d.deliveries.length > 0 && (
                <ul className="timeline mt-3">
                  {d.deliveries.map((u) => (
                    <li key={u.id}>
                      <div><strong>{DELIVERY_STATUS_LABELS[u.status]}</strong>{u.eta && <> {L('· ETA')} {date(u.eta)}</>}</div>
                      <div className="t-meta">{LK.person(u.created_by)} · <span title={dateTime(u.created_at)}>{since(u.created_at)}</span></div>
                      {u.note && <div className="t-comment">{u.note}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            {withPrices && d.revisions.length > 0 && (
              <Card title={L('Revisions')}>
                <ul className="timeline">
                  {d.revisions.map((r) => {
                    const t = (r.snapshot as { totals?: { total?: number } } | null)?.totals;
                    return (
                      <li key={r.id}>
                        <div><strong>{L('Rev')} {r.revision} → {r.revision + 1}</strong>{t?.total !== undefined && <span className="muted"> {L('· was')} {money(t.total, cur)}</span>}</div>
                        <div className="t-meta">{LK.person(r.created_by)} · {dateTime(r.created_at)}</div>
                        <div className="t-comment">{r.reason}</div>
                      </li>
                    );
                  })}
                </ul>
              </Card>
            )}
            {withPrices && (
              <Card title={L('Documents')} className="no-print" sub="Signed PO, supplier invoice / receipt, proforma, delivery notes">
                <Attachments entityType="purchase_order" entityId={po.id} canAdd={canProcure(role, 'po.create') || ['coordinator', 'manager', 'admin', 'finance'].includes(role ?? '')}
                  kinds={['invoice', 'delivery_note', 'proforma', 'signed_certificate', 'document', 'photo']} emptyText={L('No documents yet.')} />
              </Card>
            )}
            <Card title={L('Activity')}>
              {!d.events.length ? <Empty inline>{L('No activity yet.')}</Empty> : (
                <ul className="timeline">
                  {d.events.map((e) => (
                    <li key={e.id}>
                      <div><strong>{humanize(e.action)}</strong>{e.to_status && e.to_status !== e.from_status && <> → {PO_STATUS_LABELS[e.to_status] ?? e.to_status}</>}</div>
                      <div className="t-meta">{LK.person(e.actor) || 'system'} · <span title={dateTime(e.created_at)}>{since(e.created_at)}</span></div>
                      {e.comment && <div className="t-comment">{e.comment}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
        </div>
        <Signatures />
      </div>

      {dialog === 'reject' && <ReasonModal title={`Reject ${po.number}`} danger confirm="Reject PO" onClose={() => setDialog(null)} onSubmit={(c) => act('reject', c).then(() => undefined)} />}
      {dialog === 'cancel' && <ReasonModal title={`Cancel ${po.number}`} danger confirm="Cancel PO" onClose={() => setDialog(null)} onSubmit={(c) => act('cancel', c).then(() => undefined)} />}
      {dialog === 'close' && <ReasonModal title={`Short-close ${po.number}`} label={L('Reason (outstanding quantities will not be delivered)')} confirm="Close PO" onClose={() => setDialog(null)} onSubmit={(c) => act('close', c).then(() => undefined)} />}
      {dialog === 'delivery' && <DeliveryModal poId={po.id} number={po.number} current={po.delivery_status} eta={po.eta ?? po.expected_date} onClose={() => { setDialog(null); q.reload(); }} />}
      {dialog === 'share' && <ShareModal text={summary()} phone={d.supplier?.phone} number={po.number} canSend={canSend}
        onSent={() => run(() => act('send')).then(() => setDialog(null))} onClose={() => setDialog(null)} />}
      {notify && <NotifyDeliveryModal poId={po.id} poNumber={po.number} L={LK} onClose={() => setNotify(false)} onDone={() => q.reload()} />}
    </Page>
  );
}

function DeliveryModal({ poId, number, current, eta, onClose }: { poId: string; number: string; current: DeliveryStatus; eta: string | null; onClose: () => void }) {
  const [status, setStatus] = useState<DeliveryStatus>(current === 'pending' ? 'confirmed' : current);
  const [newEta, setEta] = useState(eta ?? '');
  const [note, setNote] = useState('');
  const { busy, error, run } = useBusy();
  const go = () => run(async () => {
    if (status === 'delayed' && !note.trim() && !newEta) throw new Error('Give a new ETA or a note for a delay');
    await procRpc('update_po_delivery', { id: crypto.randomUUID(), po_id: poId, status, eta: newEta || undefined, note: note.trim() || undefined });
    toast.success(`${number}: ${DELIVERY_STATUS_LABELS[status]} — requester and store notified`);
    onClose();
  });
  return (
    <Modal title={`Delivery update · ${number}`} onClose={onClose} footer={<><button onClick={onClose} disabled={busy}>{L('Cancel')}</button><button className="primary" disabled={busy} onClick={() => void go()}>{busy && <span className="spinner" />}{L('Save update')}</button></>}>
      <div className="stack tight">
        <ErrorBanner error={error} />
        <Field label={L('Status')}>
          <select value={status} onChange={(e) => setStatus(e.target.value as DeliveryStatus)} data-autofocus>
            {(['pending', 'confirmed', 'dispatched', 'delayed', 'delivered'] as DeliveryStatus[]).map((s) => <option key={s} value={s}>{DELIVERY_STATUS_LABELS[s]}</option>)}
          </select>
        </Field>
        <Field label={L('ETA')}><input type="date" value={newEta} onChange={(e) => setEta(e.target.value)} /></Field>
        <Field label={L('Note')} required={status === 'delayed' && !newEta}><textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder={L('e.g. truck loaded, arriving tomorrow morning')} /></Field>
      </div>
    </Modal>
  );
}

function ShareModal({ text, phone, number, canSend, onSent, onClose }: { text: string; phone?: string | null; number: string; canSend: boolean; onSent: () => Promise<unknown>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const copy = () => void copyText(text).then(() => toast.success('PO summary copied'));
  return (
    <Modal size="md" title={`Share ${number}`} subtitle={L('Send the summary by Telegram / WhatsApp and attach the printed PDF.')} onClose={onClose}
      footer={<>
        <button onClick={onClose}>{L('Close')}</button>
        {canSend && <button className="primary" disabled={busy} onClick={() => { setBusy(true); void onSent().finally(() => setBusy(false)); }}>{busy && <span className="spinner" />}{L('Mark as sent to supplier')}</button>}
      </>}>
      <div className="stack tight">
        <textarea readOnly rows={12} value={text} aria-label={L('PO summary')} style={{ width: '100%', fontFamily: 'var(--font-mono, monospace)', fontSize: 'var(--fs-sm)' }} />
        <div className="row">
          <button onClick={copy}><Copy size={14} aria-hidden />{L('Copy text')}</button>
          <button onClick={() => window.open(telegramShare(text), '_blank', 'noopener')}><Send size={14} aria-hidden />{L('Telegram')}</button>
          <button onClick={() => window.open(whatsappShare(text, phone), '_blank', 'noopener')}><Share2 size={14} aria-hidden />{L('WhatsApp')}</button>
          <button onClick={() => { onClose(); setTimeout(() => window.print(), 50); }}><FileDown size={14} aria-hidden />{L('Download PDF')}</button>
        </div>
        <p className="muted small-text mb-0">{L('"Download PDF" opens the print dialog — choose')} <strong>{L('Save as PDF')}</strong>{L('. The A4 layout includes the company header, totals and signature blocks.')}</p>
      </div>
    </Modal>
  );
}
