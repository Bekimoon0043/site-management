// /custody — site material custody (spec M16, migration 20261230000010_custody.sql). Every store issue is held by a
// named person at a location until its use is verified, it is returned, handed over, lost or counted. Tabs:
//   On site       balances per holder × material × location → drawer with the holder's statement and actions
//   To do         what is waiting for me: accept, verify, count in, approve, fix held entries
//   Use vs allowed  planned quantity × progress against verified use per element
//   Discrepancies count shortages / surpluses and over-allowance use to resolve
import { useMemo, useState } from 'react';
import { ArrowLeftRight, Check, ClipboardCheck, Scale, Trash2, Undo2 } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups, type Lookups } from '../../lib/hooks';
import { ago, date, dateTime, money, num, qty } from '../../lib/format';
import {
  CUSTODY_CASE_LABELS, CUSTODY_KIND_LABELS, CUSTODY_STATUS_LABELS, canCustody,
  type CustodyBalance, type CustodyCase, type CustodyLine, type CustodyMove, type CustodyMoveStatus, type CustodyRecordKind,
} from '../../lib/contract-custody';
import { Attachments } from '../../components/Attachments';
import {
  Badge, Banner, DataTable, Drawer, Empty, ErrorBanner, Field, FilterBar, FilterSelect, FilterToggle, Kpi, Modal, Page, ReasonModal, Tabs,
  toast, useBusy, useHashTab, type Column, type Tone,
} from '../../components/ui';
import {
  balKey, custodyRpc, loadBalances, loadCases, loadCostingOn, loadHolderCounts, loadHolderMoves, loadOpenLines, loadOpenMoves, loadUsage, loadValues,
} from '../../components/custody/data';
import '../../components/custody/custody.css';
import { L } from '../../lib/i18n';
import { amLabels } from '../../components/flows/amLabels';

const TABS = ['site', 'todo', 'usage', 'cases'] as const;
const STATUS_TONE: Record<CustodyMoveStatus, Tone> = {
  reported: 'warning', verified: 'success', held: 'danger', in_transit: 'info', pending: 'warning', confirmed: 'success', rejected: 'neutral', reversed: 'neutral',
};

export const locLabel = (LK: Lookups, x: { block_id: string | null; level_id: string | null; zone_id: string | null }) =>
  [x.block_id ? LK.block(x.block_id) : null, x.level_id ? LK.level(x.level_id) : null, x.zone_id ? LK.zones.find((z) => z.id === x.zone_id)?.name : null]
    .filter(Boolean).join(' · ') || 'Site';

export function SiteCustody() {
  const auth = useAuth();
  const projectId = useProjectId();
  const role = auth.profile?.role;
  const LK = useLookups(projectId).data;
  const [tab, setTab] = useHashTab(TABS, 'site');
  const bal = useAsync(() => loadBalances(projectId), [projectId], { key: 'custody-balances' });
  const lines = useAsync(() => loadOpenLines(projectId), [projectId], { key: 'custody-lines' });
  const moves = useAsync(() => loadOpenMoves(projectId), [projectId], { key: 'custody-open-moves' });
  const cases = useAsync(() => loadCases(projectId, true), [projectId], { key: 'custody-cases-open' });
  const values = useAsync(() => loadValues(projectId), [projectId], { key: 'custody-values' });
  const costing = useAsync(() => loadCostingOn(projectId), [projectId], { key: 'custody-costing' });
  if (!canCustody(role, 'view')) return <Page title={L('Site custody')}><Empty title={L('No access')}>{L('Site custody is for site, store and office staff.')}</Empty></Page>;
  const me = auth.profile?.id ?? '';
  const todo = todoItems(lines.data ?? [], moves.data ?? [], me, role);
  const onSite = (bal.data ?? []).filter((b) => Number(b.expected) > 0.0005 || Number(b.incoming) > 0.0005);
  const value = (values.data ?? []).reduce((s, v) => ({ used: s.used + Number(v.used_value ?? 0), lost: s.lost + Number(v.loss_value ?? 0) }), { used: 0, lost: 0 });
  const [costingOpen, setCostingOpen] = useState(false);
  return (
    <Page title={L('Site custody')} subtitle={L('Who holds which material on site, from the store issue to verified use, returns and losses')}
      actions={canCustody(role, 'costing') ? (
        <button onClick={() => setCostingOpen(true)} title={L('When material becomes a cost of the work')}>
          Material cost: {costing.data ? 'on verified use' : 'at store issue'}
        </button>) : undefined}>
      {costingOpen && <CostingModal on={!!costing.data} onClose={() => setCostingOpen(false)} onSaved={() => { setCostingOpen(false); costing.reload(); }} />}
      <div className="kpis">
        <Kpi label={L('Holders with material')} value={String(new Set(onSite.map((b) => b.holder_id)).size)} />
        <Kpi label={L('To do')} value={String(todo.length)} status={todo.length ? 'warning' : undefined} />
        <Kpi label={L('Open discrepancies')} value={String((cases.data ?? []).length)} status={(cases.data ?? []).length ? 'danger' : undefined} />
        {(values.data ?? []).length > 0 && <Kpi label={L('Verified use')} value={money(value.used)} hint={`Losses ${money(value.lost)}`} />}
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[
        { key: 'site', label: L('On site'), count: onSite.length },
        { key: 'todo', label: L('To do'), count: todo.length, hot: todo.length > 0 },
        { key: 'usage', label: L('Use vs allowed') },
        { key: 'cases', label: L('Discrepancies'), count: (cases.data ?? []).length, hot: (cases.data ?? []).length > 0 },
      ]} />
      <div className="mt-3">
        <ErrorBanner error={bal.error ?? lines.error ?? moves.error} onRetry={() => { bal.reload(); lines.reload(); moves.reload(); }} />
        {!LK ? null : tab === 'site' ? <OnSite rows={bal.data ?? []} loading={bal.loading} LK={LK} />
          : tab === 'todo' ? <ToDo items={todo} LK={LK} loading={lines.loading || moves.loading} />
          : tab === 'usage' ? <Usage LK={LK} />
          : <Cases open={cases.data ?? []} LK={LK} />}
      </div>
    </Page>
  );
}

// ---------------------------------------------------------------------------
// On site
// ---------------------------------------------------------------------------
function OnSite({ rows, loading, LK }: { rows: CustodyBalance[]; loading: boolean; LK: Lookups }) {
  const auth = useAuth();
  const [holder, setHolder] = useState('');
  const [mine, setMine] = useState(false);
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<CustodyBalance | null>(null);
  const holders = [...new Set(rows.map((r) => r.holder_id))];
  const shown = rows.filter((r) => (all || Number(r.expected) > 0.0005 || Number(r.incoming) > 0.0005 || Number(r.held) > 0.0005)
    && (!holder || r.holder_id === holder) && (!mine || r.holder_id === auth.profile?.id));
  const u = (r: CustodyBalance) => LK.specUom(r.material_spec_id);
  const cols: Column<CustodyBalance>[] = [
    { key: 'holder', label: L('Held by'), value: (r) => LK.person(r.holder_id), render: (r) => <strong>{LK.person(r.holder_id)}</strong> },
    { key: 'material', label: L('Material'), value: (r) => LK.spec(r.material_spec_id) },
    { key: 'where', label: L('Where'), value: (r) => locLabel(LK, r) },
    { key: 'expected', label: L('In custody'), align: 'right', value: (r) => Number(r.expected), render: (r) => <strong>{qty(r.expected, u(r))}</strong> },
    { key: 'incoming', label: L('Not yet received'), align: 'right', value: (r) => Number(r.incoming), render: (r) => (Number(r.incoming) ? qty(r.incoming, u(r)) : '') },
    { key: 'attention', label: L('Needs attention'), value: (r) => Number(r.used_pending) + Number(r.disputed) + Number(r.held),
      render: (r) => {
        const parts = [
          Number(r.used_pending) ? <span key="p">{qty(r.used_pending, u(r))} {L('use to verify')}</span> : null,
          Number(r.held) ? <span key="h" className="cu-flag">{qty(r.held, u(r))} {L('held')}</span> : null,
          Number(r.disputed) ? <span key="d" className="cu-flag">{qty(r.disputed, u(r))} {L('missing')}</span> : null,
        ].filter(Boolean);
        return parts.length ? <div className="cu-attn">{parts}</div> : <span className="muted">—</span>;
      } },
    { key: 'count', label: L('Last count'), value: (r) => r.last_count_at ?? '', render: (r) => (r.last_count_at ? `${qty(r.last_counted, u(r))} · ${ago(r.last_count_at)}` : <span className="muted">{L('Never')}</span>) },
  ];
  return (
    <>
      <FilterBar active={(holder ? 1 : 0) + (mine ? 1 : 0)} onClear={() => { setHolder(''); setMine(false); }}>
        <FilterSelect label={L('Held by')} value={holder} onChange={setHolder} options={holders.map((h) => ({ value: h, label: LK.person(h) }))} />
        <FilterToggle label={L('Mine')} checked={mine} onChange={setMine} />
        <FilterToggle label={L('Include empty')} checked={all} onChange={setAll} />
      </FilterBar>
      <DataTable rows={shown} columns={cols} rowKey={balKey} loading={loading} onRowClick={setOpen} exportName="site-custody"
        filtered={!!holder || mine} onClearFilters={() => { setHolder(''); setMine(false); }}
        empty={{ title: L('Nothing in custody on site'), body: L('When the store issues material, it shows here under the person who received it, at the location it was issued for.') }} />
      {open && <HolderDrawer b={open} LK={LK} onClose={() => setOpen(null)} />}
    </>
  );
}

function HolderDrawer({ b, LK, onClose }: { b: CustodyBalance; LK: Lookups; onClose: () => void }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const role = auth.profile?.role;
  const mq = useAsync(() => loadHolderMoves(projectId, b.holder_id, b.material_spec_id), [projectId, b.holder_id, b.material_spec_id], { key: 'custody-holder-moves' });
  const cq = useAsync(() => loadHolderCounts(projectId, b.holder_id, b.material_spec_id), [projectId, b.holder_id, b.material_spec_id], { key: 'custody-holder-counts' });
  const [form, setForm] = useState<CustodyRecordKind | 'count' | null>(null);
  const { error, run } = useBusy();
  const uom = LK.specUom(b.material_spec_id);
  const mineOrBehalf = b.holder_id === auth.profile?.id || canCustody(role, 'onBehalf');
  const here = (mq.data ?? []).filter((m) => m.block_id === b.block_id && m.level_id === b.level_id && m.zone_id === b.zone_id);
  const close = () => void run(async () => {
    await custodyRpc('custody_close', { project_id: projectId, holder_id: b.holder_id, material_spec_id: b.material_spec_id });
    toast.success(`${LK.person(b.holder_id)}'s custody of ${LK.spec(b.material_spec_id)} closed`);
    onClose();
  });
  return (
    <Drawer size="lg" title={`${LK.person(b.holder_id)} · ${LK.spec(b.material_spec_id)}`} subtitle={locLabel(LK, b)} onClose={onClose}
      footer={mineOrBehalf ? (
        <div className="cu-actions">
          <button className="primary" onClick={() => setForm('use')} disabled={Number(b.expected) <= 0}><Check size={14} aria-hidden />{L('Record use')}</button>
          <button onClick={() => setForm('return')} disabled={Number(b.expected) <= 0}><Undo2 size={14} aria-hidden />{L('Return to store')}</button>
          <button onClick={() => setForm('transfer')} disabled={Number(b.expected) <= 0}><ArrowLeftRight size={14} aria-hidden />{L('Hand over')}</button>
          <button onClick={() => setForm('damage')} disabled={Number(b.expected) <= 0}><Trash2 size={14} aria-hidden />{L('Damage or loss')}</button>
          <button onClick={() => setForm('count')}><Scale size={14} aria-hidden />{L('Count')}</button>
        </div>) : undefined}>
      <ErrorBanner error={error ?? mq.error} onRetry={mq.reload} />
      {Number(b.disputed) > 0 && <Banner tone="warn">{qty(b.disputed, uom)} {L('missing at the last count — it stays in the book balance until a manager resolves it.')}</Banner>}
      {Number(b.held) > 0 && <Banner tone="warn">{qty(b.held, uom)} {L('entered offline was more than in custody and is held — open To do to fix it.')}</Banner>}
      <dl className="kv cu-kv">
        <dt>{L('In custody (book)')}</dt><dd><strong>{qty(b.expected, uom)}</strong></dd>
        <dt>{L('Not yet received')}</dt><dd>{qty(b.incoming, uom)}</dd>
        <dt>{L('Received')}</dt><dd>{qty(b.received, uom)}</dd>
        <dt>{L('Used (verified)')}</dt><dd>{qty(b.used_verified, uom)}{Number(b.used_pending) ? ` · ${qty(b.used_pending, uom)} to verify` : ''}</dd>
        <dt>{L('Returned')}</dt><dd>{qty(b.returned, uom)}{Number(b.leaving) ? ` · ${qty(b.leaving, uom)} on the way` : ''}</dd>
        <dt>{L('Damaged / lost')}</dt><dd>{qty(b.lost, uom)}{Number(b.loss_pending) ? ` · ${qty(b.loss_pending, uom)} to approve` : ''}</dd>
        <dt>{L('Last count')}</dt><dd>{b.last_count_at ? `${qty(b.last_counted, uom)} on ${dateTime(b.last_count_at)}` : L('Never counted')}</dd>
      </dl>
      <h3 className="cu-h">{L('Movements here')}</h3>
      <MovesTable rows={here} LK={LK} />
      {(cq.data ?? []).length > 0 && <>
        <h3 className="cu-h">{L('Counts')}</h3>
        <table className="cu-table"><thead><tr><th>{L('Cut-off')}</th><th className="num">{L('Expected')}</th><th className="num">{L('Counted')}</th><th className="num">{L('Difference')}</th><th>{L('Witness')}</th></tr></thead>
          <tbody>{(cq.data ?? []).map((c) => <tr key={c.id}><td>{dateTime(c.cut_off)}</td><td className="num">{qty(c.expected, uom)}</td><td className="num">{qty(c.counted, uom)}</td>
            <td className={`num${Number(c.counted) < Number(c.expected) ? ' cu-flag' : ''}`}>{num(Number(c.counted) - Number(c.expected), 3)}</td><td>{LK.person(c.witness_id)}</td></tr>)}</tbody></table>
      </>}
      {Number(b.expected) <= 0.0005 && Number(b.incoming) <= 0.0005 && canCustody(role, 'verify') && (
        <p className="mt-3"><button onClick={close}><ClipboardCheck size={14} aria-hidden />{L('Close this custody')}</button>
          <span className="muted"> {L('— reconciles received, used, returned, handed over and lost.')}</span></p>)}
      {form === 'count' ? <CountModal b={b} LK={LK} onClose={() => setForm(null)} />
        : form ? <RecordModal kind={form} b={b} LK={LK} onClose={() => setForm(null)} /> : null}
    </Drawer>
  );
}

function MovesTable({ rows, LK }: { rows: CustodyMove[]; LK: Lookups }) {
  if (!rows.length) return <p className="muted">{L('No movements yet.')}</p>;
  return (
    <table className="cu-table">
      <thead><tr><th>{L('When')}</th><th>{L('What')}</th><th className="num">{L('Qty')}</th><th>{L('On / to')}</th><th>{L('Status')}</th><th>{L('By')}</th></tr></thead>
      <tbody>{rows.map((m) => (
        <tr key={m.id}>
          <td>{dateTime(m.event_at)}</td>
          <td>{CUSTODY_KIND_LABELS[m.kind]}{m.cause ? <div className="muted small-text">{m.cause}</div> : null}</td>
          <td className="num">{num(m.qty, 3)}</td>
          <td>{m.kind === 'use' ? LK.element(m.element_id) : m.kind === 'transfer_out' ? LK.person(m.to_holder_id) : m.kind === 'return' ? LK.store(m.store_id) : ''}</td>
          <td><Badge tone={STATUS_TONE[m.status]} label={CUSTODY_STATUS_LABELS[m.status]} icon={null} />{m.decision_note ? <div className="muted small-text">{m.decision_note}</div> : null}</td>
          <td>{LK.person(m.recorded_by)}</td>
        </tr>))}
      </tbody>
    </table>
  );
}

const RECORD_TITLE: Record<CustodyRecordKind, string> = amLabels({
  use: 'Record use', return: 'Return to store', transfer: 'Hand over', damage: 'Report damage or loss', waste: 'Report waste', loss: 'Report loss',
});

function RecordModal({ kind: initial, b, LK, onClose }: { kind: CustodyRecordKind; b: CustodyBalance; LK: Lookups; onClose: () => void }) {
  const projectId = useProjectId();
  const [kind, setKind] = useState<CustodyRecordKind>(initial);
  const [id] = useState(() => crypto.randomUUID());
  const [q, setQ] = useState('');
  const [element, setElement] = useState('');
  const [store, setStore] = useState(LK.stores[0]?.id ?? '');
  const [toHolder, setToHolder] = useState('');
  const [toElement, setToElement] = useState('');
  const [cause, setCause] = useState('');
  const [note, setNote] = useState('');
  const { busy, error, run } = useBusy();
  const uom = LK.specUom(b.material_spec_id);
  const free = Number(b.expected) - Number(b.loss_pending);
  const elements = LK.elements.filter((e) => e.block_id === b.block_id && e.level_id === b.level_id && (!b.zone_id || e.zone_id === b.zone_id));
  const lossKind = kind === 'damage' || kind === 'waste' || kind === 'loss';
  const n = Number(q);
  const valid = n > 0 && (kind !== 'use' || !!element) && (kind !== 'return' || !!store) && (kind !== 'transfer' || !!toHolder || !!toElement) && (!lossKind || !!cause.trim());
  const save = () => void run(async () => {
    const r = await custodyRpc('custody_record', {
      id, project_id: projectId, kind, holder_id: b.holder_id, material_spec_id: b.material_spec_id, qty: n,
      block_id: b.block_id, level_id: b.level_id, zone_id: b.zone_id,
      element_id: kind === 'use' ? element : null, store_id: kind === 'return' ? store : null,
      to_holder_id: kind === 'transfer' ? (toHolder || null) : null, to_element_id: kind === 'transfer' ? (toElement || null) : null,
      cause: lossKind || kind === 'return' ? cause || null : null, note: note || null,
    });
    const st = String(r.status ?? '');
    if (st === 'held') toast.error(`Held: ${qty(n, uom)} is more than the ${qty(free, uom)} in custody here`);
    else toast.success(kind === 'use' ? L('Use recorded — someone else will verify it')
      : kind === 'return' ? L('Return recorded — the store keeper counts it in')
      : kind === 'transfer' ? (st === 'confirmed' ? L('Moved') : L('Handed over — the receiver must accept it')) : 'Reported — a manager will approve it');
    if (!lossKind || kind === 'waste') onClose();
    else setSaved(true);
  });
  const [saved, setSaved] = useState(false);
  if (saved) {
    return (
      <Modal title={L('Add the photo')} onClose={onClose} footer={<button className="primary" onClick={onClose}>{L('Done')}</button>}>
        <p>{L('Damage and losses are approved only with a dated photo. Add it now.')}</p>
        <Attachments entityType="custody_move" entityId={id} canAdd kinds={['photo']} addLabel="Add photo" />
      </Modal>
    );
  }
  return (
    <Modal title={RECORD_TITLE[kind]} subtitle={`${LK.spec(b.material_spec_id)} · ${LK.person(b.holder_id)} · ${locLabel(LK, b)}`} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={!valid || busy} onClick={save}>{busy ? L('Saving…') : L('Save')}</button></>}>
      <ErrorBanner error={error} />
      <p className="muted">{L('In custody here:')} <strong>{qty(free, uom)}</strong></p>
      {lossKind && (
        <Field label={L('What happened')}>
          <select value={kind} onChange={(e) => setKind(e.target.value as CustodyRecordKind)}>
            <option value="damage">{L('Damaged')}</option><option value="waste">{L('Wasted (offcuts, spillage)')}</option><option value="loss">{L('Lost / missing')}</option>
          </select>
        </Field>)}
      <Field label={L('Quantity')} required><input type="number" min={0} step="any" value={q} onChange={(e) => setQ(e.target.value)} data-autofocus /> <span className="muted">{uom}</span></Field>
      {kind === 'use' && (
        <Field label={L('Used on (element)')} required>
          <select value={element} onChange={(e) => setElement(e.target.value)}>
            <option value="">{L('Choose…')}</option>
            {elements.map((e) => <option key={e.id} value={e.id}>{e.code} · {e.element_type}</option>)}
          </select>
        </Field>)}
      {kind === 'return' && (
        <Field label={L('Back to store')} required>
          <select value={store} onChange={(e) => setStore(e.target.value)}>{LK.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
        </Field>)}
      {kind === 'transfer' && <>
        <Field label={L('Hand over to')} hint={L('Leave empty to only move it to another location')}>
          <select value={toHolder} onChange={(e) => setToHolder(e.target.value)}>
            <option value="">{L('Keep it myself')}</option>
            {LK.profiles.filter((p) => p.id !== b.holder_id && p.is_active).map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}
          </select>
        </Field>
        <Field label={L('New location (element)')}>
          <select value={toElement} onChange={(e) => setToElement(e.target.value)}>
            <option value="">{L('Same place')}</option>
            {LK.elements.map((e) => <option key={e.id} value={e.id}>{e.code} · {LK.level(e.level_id)}</option>)}
          </select>
        </Field>
      </>}
      {(lossKind || kind === 'return') && (
        <Field label={kind === 'return' ? L('Why (optional)') : L('Cause')} required={lossKind}>
          <input value={cause} onChange={(e) => setCause(e.target.value)} placeholder={kind === 'return' ? L('Surplus after the pour') : L('Rain soaked the bags')} />
        </Field>)}
      <Field label={L('Note')}><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}

function CountModal({ b, LK, onClose }: { b: CustodyBalance; LK: Lookups; onClose: () => void }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const [id] = useState(() => crypto.randomUUID());
  const [counted, setCounted] = useState('');
  const [witness, setWitness] = useState(auth.profile?.id !== b.holder_id ? auth.profile?.id ?? '' : '');
  const [note, setNote] = useState('');
  const { busy, error, run } = useBusy();
  const uom = LK.specUom(b.material_spec_id);
  const save = () => void run(async () => {
    const r = await custodyRpc('custody_count', { id, project_id: projectId, holder_id: b.holder_id, material_spec_id: b.material_spec_id,
      counted: Number(counted), witness_id: witness, block_id: b.block_id, level_id: b.level_id, zone_id: b.zone_id, note: note || null });
    const diff = Number(r.difference ?? 0);
    if (Math.abs(diff) < 0.0005) toast.success('Count matches the book balance');
    else toast.error(`${diff < 0 ? L('Short') : L('Over')} by ${qty(Math.abs(diff), uom)} — a discrepancy was opened`);
    onClose();
  });
  return (
    <Modal title={L('Count on site')} subtitle={`${LK.spec(b.material_spec_id)} · ${LK.person(b.holder_id)} · ${locLabel(LK, b)}`} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || counted === '' || !witness} onClick={save}>{busy ? L('Saving…') : L('Save count')}</button></>}>
      <ErrorBanner error={error} />
      <p className="muted">Count what is physically there. The book balance is compared after you save; differences are investigated, not adjusted.</p>
      <Field label={L('Counted')} required><input type="number" min={0} step="any" value={counted} onChange={(e) => setCounted(e.target.value)} data-autofocus /> <span className="muted">{uom}</span></Field>
      <Field label={L('Witness')} required hint={L('Someone other than the holder')}>
        <select value={witness} onChange={(e) => setWitness(e.target.value)}>
          <option value="">{L('Choose…')}</option>
          {LK.profiles.filter((p) => p.id !== b.holder_id && p.is_active).map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}
        </select>
      </Field>
      <Field label={L('Note')}><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// To do
// ---------------------------------------------------------------------------
type TodoKind = 'accept' | 'recall' | 'verify' | 'count_in' | 'take_over' | 'approve' | 'fix';
interface Todo { key: string; kind: TodoKind; line?: CustodyLine; move?: CustodyMove; at: string }
const TODO_LABEL: Record<TodoKind, string> = amLabels({
  accept: 'Accept from the store', recall: 'Not yet received on site', verify: 'Verify use', count_in: 'Count in a return',
  take_over: 'Accept a handover', approve: 'Approve damage or loss', fix: 'Held — fix or cancel',
});

function todoItems(lines: CustodyLine[], moves: CustodyMove[], me: string, role: string | undefined): Todo[] {
  const out: Todo[] = [];
  for (const l of lines) {
    if (l.holder_id === me && l.issued_by !== me) out.push({ key: `a${l.id}`, kind: 'accept', line: l, at: l.issued_at });
    else if (canCustody(role, 'store') && Date.now() - new Date(l.issued_at).getTime() > 24 * 3600e3) out.push({ key: `r${l.id}`, kind: 'recall', line: l, at: l.issued_at });
  }
  for (const m of moves) {
    if (m.kind === 'use' && m.status === 'reported' && canCustody(role, 'verify') && m.recorded_by !== me && m.holder_id !== me) out.push({ key: m.id, kind: 'verify', move: m, at: m.recorded_at });
    else if (m.kind === 'return' && m.status === 'in_transit' && canCustody(role, 'store')) out.push({ key: m.id, kind: 'count_in', move: m, at: m.recorded_at });
    else if (m.kind === 'transfer_out' && m.status === 'in_transit' && m.to_holder_id === me) out.push({ key: m.id, kind: 'take_over', move: m, at: m.recorded_at });
    else if (['damage', 'waste', 'loss'].includes(m.kind) && m.status === 'pending' && canCustody(role, 'approve') && m.recorded_by !== me && m.holder_id !== me) out.push({ key: m.id, kind: 'approve', move: m, at: m.recorded_at });
    else if (m.status === 'held' && (m.recorded_by === me || m.holder_id === me || canCustody(role, 'onBehalf'))) out.push({ key: m.id, kind: 'fix', move: m, at: m.recorded_at });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

function ToDo({ items, LK, loading }: { items: Todo[]; LK: Lookups; loading: boolean }) {
  const [open, setOpen] = useState<Todo | null>(null);
  const cols: Column<Todo>[] = [
    { key: 'what', label: L('To do'), value: (t) => TODO_LABEL[t.kind], render: (t) => <strong>{TODO_LABEL[t.kind]}</strong> },
    { key: 'material', label: L('Material'), value: (t) => LK.spec((t.line ?? t.move)!.material_spec_id) },
    { key: 'qty', label: L('Quantity'), align: 'right', value: (t) => todoQty(t),
      render: (t) => qty(todoQty(t), LK.specUom((t.line ?? t.move)!.material_spec_id)) },
    { key: 'who', label: L('Holder'), value: (t) => LK.person((t.line ?? t.move)!.holder_id) },
    { key: 'where', label: L('Where'), value: (t) => (t.move?.kind === 'use' ? LK.element(t.move.element_id) : locLabel(LK, (t.line ?? t.move)!)) },
    { key: 'at', label: L('Since'), value: (t) => t.at, render: (t) => ago(t.at) },
  ];
  return (
    <>
      <DataTable rows={items} columns={cols} rowKey={(t) => t.key} loading={loading} onRowClick={setOpen}
        empty={{ title: L('Nothing waiting for you'), body: L('Materials to accept, uses to verify, returns to count in and losses to approve appear here.') }} />
      {open && <TodoModal t={open} LK={LK} onClose={() => setOpen(null)} />}
    </>
  );
}

const todoQty = (t: Todo) => (t.line ? Number(t.line.issued_qty) - Number(t.line.accepted_qty) - Number(t.line.recalled_qty)
  : t.move ? Number(t.move.declared_qty ?? -t.move.qty) : 0);

function TodoModal({ t, LK, onClose }: { t: Todo; LK: Lookups; onClose: () => void }) {
  const { busy, error, run } = useBusy();
  const [q1, setQ1] = useState(String(todoQty(t)));
  const [q2, setQ2] = useState('0');
  const [reason, setReason] = useState<null | 'reject'>(null);
  const spec = (t.line ?? t.move)!.material_spec_id;
  const uom = LK.specUom(spec);
  const go = (p: Parameters<typeof custodyRpc<'custody_action'>>[1], msg: string) => void run(async () => {
    await custodyRpc('custody_action', p); toast.success(msg); onClose();
  });
  const m = t.move; const l = t.line;
  const rejectAction = t.kind === 'verify' ? 'reject' : t.kind === 'count_in' ? 'reject_return' : t.kind === 'take_over' ? 'reject_transfer' : t.kind === 'approve' ? 'reject_loss' : 'cancel';
  const primary = () => {
    if (l && t.kind === 'accept') go({ action: 'accept', line_id: l.id, qty: Number(q1) }, `${qty(Number(q1), uom)} accepted into your custody`);
    else if (l && t.kind === 'recall') go({ action: 'recall', line_id: l.id, qty: Number(q1) }, 'Back in store stock');
    else if (m && t.kind === 'verify') go({ action: 'verify', move_id: m.id }, 'Use verified');
    else if (m && t.kind === 'count_in') go({ action: 'confirm_return', move_id: m.id, good_qty: Number(q1), damaged_qty: Number(q2) }, 'Return counted in — store stock updated');
    else if (m && t.kind === 'take_over') go({ action: 'accept_transfer', move_id: m.id }, 'Handover accepted — it is now in your custody');
    else if (m && t.kind === 'approve') go({ action: 'approve', move_id: m.id }, 'Approved');
    else if (m && t.kind === 'fix') go({ action: 'resubmit', move_id: m.id, qty: Number(q1) }, 'Resubmitted');
  };
  const primaryLabel: Record<TodoKind, string> = {
    accept: 'Accept', recall: 'Take back into store', verify: 'Verify', count_in: 'Count in', take_over: 'Accept', approve: 'Approve', fix: 'Resubmit',
  };
  const editQty = t.kind === 'accept' || t.kind === 'recall' || t.kind === 'count_in' || t.kind === 'fix';
  return (
    <Modal title={TODO_LABEL[t.kind]} subtitle={`${LK.spec(spec)} · ${LK.person((l ?? m)!.holder_id)}`} onClose={onClose}
      footer={<>{t.kind !== 'accept' && t.kind !== 'recall' && <button className="danger" onClick={() => setReason('reject')}>{t.kind === 'fix' ? L('Cancel entry') : L('Reject')}</button>}
        <button className="primary" disabled={busy || (editQty && !(Number(q1) > 0 || Number(q2) > 0))} onClick={primary}>{busy ? L('Saving…') : primaryLabel[t.kind]}</button></>}>
      <ErrorBanner error={error} />
      <dl className="kv">
        {l && <><dt>{L('Issue voucher')}</dt><dd>{l.miv_number} · {dateTime(l.issued_at)} {L('by')} {LK.person(l.issued_by)}</dd>
          <dt>{L('Issued')}</dt><dd>{qty(l.issued_qty, uom)}{Number(l.accepted_qty) ? ` · ${qty(l.accepted_qty, uom)} already received` : ''}</dd>
          <dt>{L('For')}</dt><dd>{LK.element(l.element_id)} · {locLabel(LK, l)}</dd></>}
        {m && <><dt>{L('What')}</dt><dd>{CUSTODY_KIND_LABELS[m.kind]} · {qty(m.declared_qty ?? -m.qty, uom)}</dd>
          <dt>{m.kind === 'use' ? L('Used on') : L('Where')}</dt><dd>{m.kind === 'use' ? LK.element(m.element_id) : locLabel(LK, m)}</dd>
          {m.kind === 'transfer_out' && <><dt>{L('From')}</dt><dd>{LK.person(m.holder_id)}</dd></>}
          {m.cause && <><dt>{L('Cause')}</dt><dd>{m.cause}</dd></>}
          {m.note && <><dt>{L('Note')}</dt><dd>{m.note}</dd></>}
          <dt>{L('Recorded')}</dt><dd>{LK.person(m.recorded_by)} · {dateTime(m.event_at)}</dd></>}
      </dl>
      {t.kind === 'verify' && <p className="muted">{L('Check the work was done and the quantity is right. Verified use becomes the material cost of that work.')}</p>}
      {t.kind === 'accept' && <p className="muted">{L('Accept only what you actually received. The rest stays the store\'s responsibility while in transit.')}</p>}
      {editQty && (
        <Field label={t.kind === 'count_in' ? L('Good (back to stock)') : L('Quantity')}><input type="number" min={0} step="any" value={q1} onChange={(e) => setQ1(e.target.value)} /> <span className="muted">{uom}</span></Field>)}
      {t.kind === 'count_in' && <Field label={L('Damaged (to quarantine)')}><input type="number" min={0} step="any" value={q2} onChange={(e) => setQ2(e.target.value)} /> <span className="muted">{uom}</span></Field>}
      {m && t.kind === 'approve' && <Attachments entityType="custody_move" entityId={m.id} canAdd={false} emptyText={L('No photo attached — damage and losses need one before approval.')} />}
      {reason && m && (
        <ReasonModal title={t.kind === 'fix' ? L('Cancel this entry') : L('Reject')} label={L('Reason')} danger confirm={t.kind === 'fix' ? L('Cancel entry') : L('Reject')} onClose={() => setReason(null)}
          onSubmit={async (text) => { await custodyRpc('custody_action', { action: rejectAction as 'reject', move_id: m.id, reason: text }); toast.success('Done'); onClose(); }} />)}
    </Modal>
  );
}

function CostingModal({ on, onClose, onSaved }: { on: boolean; onClose: () => void; onSaved: () => void }) {
  const projectId = useProjectId();
  const [next, setNext] = useState(on);
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    if (next !== on) await custodyRpc('set_custody_costing', { project_id: projectId, on: next });
    toast.success(next ? L('Material becomes a cost when its use is verified') : L('Material becomes a cost when the store issues it'));
    onSaved();
  });
  return (
    <Modal title={L('When does material become a cost?')} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || next === on} onClick={save}>{busy ? L('Saving…') : L('Save')}</button></>}>
      <ErrorBanner error={error} />
      <label className="cu-choice"><input type="radio" checked={!next} onChange={() => setNext(false)} /> <strong>{L('At store issue')}</strong> (as before)
        <div className="muted small-text">{L('The cost is booked to the element as soon as the store issues the material.')}</div></label>
      <label className="cu-choice"><input type="radio" checked={next} onChange={() => setNext(true)} /> <strong>{L('On verified use')}</strong>
        <div className="muted small-text">Issued material stays in custody; the cost is booked only when its use is verified, or a loss is approved.</div></label>
      <p className="muted small-text mt-2">{L('This can only change while nothing is in custody or on the way from the store.')}</p>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Use vs allowance
// ---------------------------------------------------------------------------
function Usage({ LK }: { LK: Lookups }) {
  const projectId = useProjectId();
  const q = useAsync(() => loadUsage(projectId), [projectId], { key: 'custody-usage' });
  const [over, setOver] = useState(false);
  const rows = (q.data ?? []).filter((r) => !over || Number(r.excess_pct ?? 0) > Number(r.threshold_pct));
  const cols: Column<(typeof rows)[number]>[] = [
    { key: 'element', label: L('Element'), value: (r) => r.element_code, render: (r) => <div><strong>{r.element_code}</strong><div className="muted small-text">{locLabel(LK, r)}</div></div> },
    { key: 'material', label: L('Material'), value: (r) => LK.spec(r.material_spec_id) },
    { key: 'progress', label: L('Done'), align: 'right', value: (r) => Number(r.progress_pct), render: (r) => `${num(r.progress_pct, 0)}%` },
    { key: 'allowance', label: L('Allowed so far'), align: 'right', value: (r) => Number(r.allowance), render: (r) => qty(r.allowance, LK.specUom(r.material_spec_id)) },
    { key: 'used', label: L('Used (verified)'), align: 'right', value: (r) => Number(r.verified_use), render: (r) => qty(r.verified_use, LK.specUom(r.material_spec_id)) },
    { key: 'excess', label: L('Over / under'), align: 'right', value: (r) => Number(r.excess),
      render: (r) => { const bad = Number(r.excess_pct ?? 0) > Number(r.threshold_pct); return <span className={bad ? 'cu-flag' : Number(r.excess) < 0 ? 'muted' : ''}>{num(r.excess, 3)}{r.excess_pct != null ? ` (${num(r.excess_pct, 1)}%)` : ''}</span>; } },
    { key: 'losses', label: L('Damage & loss'), align: 'right', value: (r) => Number(r.losses), render: (r) => (Number(r.losses) ? qty(r.losses, LK.specUom(r.material_spec_id)) : '') },
  ];
  return (
    <>
      <p className="muted">Allowed so far = the element's planned quantity × its progress. Damage and losses are shown apart, not counted as use.</p>
      <FilterBar active={over ? 1 : 0} onClear={() => setOver(false)}><FilterToggle label={L('Over the tolerance only')} checked={over} onChange={setOver} /></FilterBar>
      <DataTable rows={rows} columns={cols} rowKey={(r) => `${r.element_id}|${r.material_spec_id}`} loading={q.loading} error={q.error} onRetry={q.reload}
        exportName="custody-use-vs-allowance" filtered={over} onClearFilters={() => setOver(false)}
        empty={{ title: L('No verified use yet'), body: L('Once foremen record what they used and it is verified, it is compared here with what the progress allows.') }} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Discrepancies
// ---------------------------------------------------------------------------
function Cases({ open, LK }: { open: CustodyCase[]; LK: Lookups }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const [showResolved, setShowResolved] = useState(false);
  const done = useAsync(() => (showResolved ? loadCases(projectId, false) : Promise.resolve([])), [projectId, showResolved], { key: 'custody-cases-done' });
  const [resolve, setResolve] = useState<CustodyCase | null>(null);
  const rows = useMemo(() => [...open, ...(done.data ?? [])], [open, done.data]);
  const canResolve = canCustody(auth.profile?.role, 'approve');
  const cols: Column<CustodyCase>[] = [
    { key: 'kind', label: L('Type'), value: (c) => CUSTODY_CASE_LABELS[c.kind], render: (c) => <Badge tone={c.status === 'open' ? (c.kind === 'surplus' ? 'info' : 'danger') : 'neutral'} label={CUSTODY_CASE_LABELS[c.kind]} icon={null} /> },
    { key: 'material', label: L('Material'), value: (c) => LK.spec(c.material_spec_id) },
    { key: 'qty', label: L('Quantity'), align: 'right', value: (c) => Number(c.qty), render: (c) => qty(c.qty, LK.specUom(c.material_spec_id)) },
    { key: 'who', label: L('Holder / element'), value: (c) => (c.holder_id ? LK.person(c.holder_id) : LK.element(c.element_id)),
      render: (c) => <>{c.holder_id ? LK.person(c.holder_id) : LK.element(c.element_id)}<div className="muted small-text">{locLabel(LK, c)}</div></> },
    { key: 'basis', label: L('Expected → actual'), value: (c) => `${c.expected} → ${c.actual}`, render: (c) => `${num(c.expected, 3)} → ${num(c.actual, 3)}` },
    { key: 'due', label: L('Due'), value: (c) => c.due_at ?? '', render: (c) => (c.status === 'open' ? <span className={c.due_at && c.due_at < new Date().toISOString() ? 'cu-flag' : ''}>{date(c.due_at)}</span> : `Resolved: ${c.resolution}`) },
  ];
  return (
    <>
      <FilterBar active={0} right={undefined}><FilterToggle label={L('Show resolved')} checked={showResolved} onChange={setShowResolved} /></FilterBar>
      <DataTable rows={rows} columns={cols} rowKey={(c) => c.id} onRowClick={(c) => (c.status === 'open' && canResolve ? setResolve(c) : undefined)}
        empty={{ title: L('No discrepancies'), body: L('Count differences and use above the allowance are opened here for investigation — they are never adjusted silently.') }} />
      {resolve && <ResolveModal c={resolve} LK={LK} onClose={() => setResolve(null)} />}
    </>
  );
}

function ResolveModal({ c, LK, onClose }: { c: CustodyCase; LK: Lookups; onClose: () => void }) {
  const opts: { v: 'found' | 'write_off' | 'accepted' | 'explained'; label: string }[] = c.kind === 'shortage'
    ? [{ v: 'found', label: L('Found — no change') }, { v: 'write_off', label: L('Write off as loss') }]
    : c.kind === 'surplus' ? [{ v: 'accepted', label: L('Accept the surplus into custody') }, { v: 'found', label: L('Counting error — no change') }]
    : [{ v: 'explained', label: L('Record the explanation') }];
  const [res, setRes] = useState(opts[0].v);
  const [note, setNote] = useState('');
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await custodyRpc('custody_action', { action: 'resolve_case', case_id: c.id, resolution: res, note });
    toast.success('Discrepancy resolved'); onClose();
  });
  return (
    <Modal title={`Resolve: ${CUSTODY_CASE_LABELS[c.kind]}`} subtitle={`${qty(c.qty, LK.specUom(c.material_spec_id))} ${LK.spec(c.material_spec_id)}`} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !note.trim()} onClick={save}>{busy ? L('Saving…') : L('Resolve')}</button></>}>
      <ErrorBanner error={error} />
      <Field label={L('Outcome')}>{opts.map((o) => <label key={o.v} className="cu-radio"><input type="radio" checked={res === o.v} onChange={() => setRes(o.v)} /> {o.label}</label>)}</Field>
      <Field label={L('What was found')} required><textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder={L('Investigation result, reference to report…')} /></Field>
    </Modal>
  );
}

