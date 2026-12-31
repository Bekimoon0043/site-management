// /estimating/:id — one estimate version: BoQ items with their rate build-up, the ordered additions (waste, freight,
// overhead, contingency, escalation, profit, VAT), comparison with another version, Excel import with row-by-row
// checks, and the check → submit → freeze route. Spec M10, migration 20261230000020_estimating.sql.
import { Fragment, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Copy, Download, GitBranch, Plus, Printer, Trash2 } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { cellStr, dateTime, money, num, pick } from '../../lib/format';
import {
  ALLOWANCE_KIND_LABELS, COST_ALLOWANCES, RESOURCE_KIND_LABELS, calcItem, extension, itemVariance, orderAllowances,
  type AllowanceKind, type EstimateAllowance, type EstimateItemSummary, type EstimateResource, type EstimateSummary, type ResourceKind,
} from '../../lib/contract-estimating';
import {
  Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, Kpi, Loading, Menu, Modal, Page, Popover, PrintHeader, ReasonModal, Tabs, confirm, toast, useBusy, useHashTab,
} from '../../components/ui';
import { ImportWizard, type ImportRow } from '../../components/ImportWizard';
import { STATUS_TONE, canEstimate, canFreeze, editable, estRpc, exportEstimate, loadEstimates, loadResources, loadSummary, statusLabel } from '../../components/estimating/data';
import '../../components/estimating/estimating.css';

import { L } from '../../lib/i18n';
const TABS = ['items', 'additions', 'compare', 'import'] as const;
type TabKey = (typeof TABS)[number];

export function EstimateDetail() {
  const { id = '' } = useParams();
  const projectId = useProjectId();
  const auth = useAuth();
  const lk = useLookups(projectId);
  const nav = useNavigate();
  const role = auth.profile?.role;
  const q = useAsync(() => loadSummary(id), [id], { key: 'estimate-summary' });
  const [tab, setTab] = useHashTab(TABS, 'items');
  const [dlg, setDlg] = useState<'return' | 'scenario' | null>(null);
  const [item, setItem] = useState<EstimateItemSummary | 'new' | null>(null);
  const { busy, error, run } = useBusy();

  if (!q.data) {
    return <Page title={L('Estimate')} breadcrumbs={[{ label: L('Estimating'), to: '/estimating' }, { label: '…' }]}>
      {q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={10} />}</Page>;
  }
  const s = q.data;
  const e = s.estimate;
  const t = s.totals;
  const cur = e.currency;
  const writer = canEstimate(role, auth.canSeePrices);
  const canEdit = writer && editable(e.status);
  const me = auth.profile?.id;

  const act = (action: 'check' | 'uncheck' | 'submit' | 'approve' | 'return' | 'revise' | 'scenario' | 'delete', extra: { note?: string; name?: string } = {}) => run(async () => {
    const r = await estRpc('estimate_action', { id: e.id, action, ...extra });
    toast.success({
      check: 'Marked as checked', uncheck: 'Back to working', submit: 'Sent to the manager to freeze', approve: 'Frozen as the cost baseline',
      return: 'Returned for correction', revise: 'New version created', scenario: 'Scenario copy created', delete: 'Estimate deleted',
    }[action]);
    if (action === 'delete') nav('/estimating');
    else if (action === 'revise' || action === 'scenario') nav(`/estimating/${String(r.id)}`);
    else q.reload();
  });

  const tabs = [
    { key: 'items' as const, label: L('Items & rates'), count: s.items.length },
    { key: 'additions' as const, label: L('Additions & prices') },
    { key: 'compare' as const, label: L('Compare versions') },
    ...(canEdit ? [{ key: 'import' as const, label: L('Import from Excel') }] : []),
  ];
  const showTab: TabKey = tab === 'import' && !canEdit ? 'items' : tab;

  return (
    <Page title={`${e.name} · v${e.version}`} titleExtra={<Badge tone={STATUS_TONE[e.status]} label={statusLabel(e)} icon={null} />}
      breadcrumbs={[{ label: L('Estimating'), to: '/estimating' }, { label: `${e.name} v${e.version}` }]}
      actions={<>
        {writer && e.status === 'frozen' && <button className="primary" disabled={busy} onClick={() => void act('revise')}><GitBranch size={14} aria-hidden />{L('Revise')}</button>}
        {writer && e.status === 'working' && e.created_by !== me && <button className="primary" disabled={busy} onClick={() => void act('check')}>{L('Mark as checked')}</button>}
        {writer && e.status === 'checked' && <button disabled={busy} onClick={() => void act('uncheck')}>{L('Undo check')}</button>}
        {writer && e.status === 'checked' && !e.is_scenario && <button className="primary" disabled={busy || t.incomplete_items > 0}
          title={t.incomplete_items > 0 ? L('Complete every item first') : undefined} onClick={() => void act('submit')}>{L('Submit for approval')}</button>}
        {canFreeze(role) && e.status === 'submitted' && e.submitted_by !== me && <>
          <button disabled={busy} onClick={() => setDlg('return')}>{L('Return…')}</button>
          <button className="primary" disabled={busy} onClick={() => void act('approve')}>{busy && <span className="spinner" />}{L('Approve and freeze')}</button>
        </>}
        <Popover align="right" trigger={(p) => <button {...p} aria-label={L('More actions')}>⋯</button>}>
          {(close) => <Menu items={[
            { label: L('Print'), icon: <Printer size={14} />, onClick: () => { close(); window.print(); } },
            { label: L('Export to Excel'), icon: <Download size={14} />, onClick: () => { close(); void exportEstimate(s); } },
            writer ? { label: L('Scenario copy…'), icon: <Copy size={14} />, onClick: () => { close(); setDlg('scenario'); } } : null,
            writer && editable(e.status) ? { label: L('Delete this version…'), icon: <Trash2 size={14} />, danger: true, onClick: () => {
              close();
              void confirm({ title: `${L('Delete')} ${e.name} v${e.version}?`, body: L('All items and rate build-ups of this version are removed.'), danger: true, confirm: 'Delete' }).then((yes) => yes && act('delete'));
            } } : null,
          ].filter((x): x is NonNullable<typeof x> => !!x)} />}
        </Popover>
      </>}>
      <PrintHeader title={`${L('Estimate')} ${e.name} v${e.version} · ${statusLabel(e)}`} />
      <ErrorBanner error={error} />
      {e.return_comment && e.status === 'working' && <Banner tone="warn">{L('Returned by the manager:')}{' '}{e.return_comment}</Banner>}
      {e.status === 'frozen' && <Banner tone="ok">{L('Frozen baseline — approved by')}{' '}{lk.data?.person(e.approved_by)} on {dateTime(e.approved_at)}. Read-only; use Revise for changes.</Banner>}
      {e.status === 'superseded' && <Banner tone="info">{L('Superseded by a later frozen version. Kept for the record.')}</Banner>}
      {e.status === 'submitted' && <Banner tone="info">{L('Waiting for the manager to approve and freeze. Read-only until then.')}</Banner>}
      {e.status === 'working' && e.created_by === me && t.incomplete_items === 0 && t.items > 0 && <Banner tone="info">{L('Ready for checking — ask a colleague with price access to open this estimate and mark it as checked.')}</Banner>}
      {t.incomplete_items > 0 && editable(e.status) && <Banner tone="warn">{t.incomplete_items} of {t.items} {L('items have no rate build-up yet or a line without quantity or rate. They must be complete before it can be submitted.')}</Banner>}

      <div className="kpis">
        <Kpi label={L('Direct cost')} value={money(t.direct, cur)} hint={L('Materials, labour, plant')} />
        <Kpi label={L('Internal cost')} value={money(t.internal_cost, cur)} hint={L('Direct + waste, freight, overhead…')} />
        <Kpi label={L('Tender (excl. VAT)')} value={money(t.tender, cur)} hint={`${L('Profit')} ${money(t.profit, cur)}`} />
        <Kpi label={L('Tender incl. VAT')} value={money(t.tender_incl_tax, cur)} hint={`VAT ${money(t.tax, cur)}`} />
        {Number(t.selling) !== Number(t.internal_cost) && <Kpi label={L('Selling price')} value={money(t.selling, cur)} hint={L('Separate from the tender')} />}
      </div>

      <div className="no-print"><Tabs tabs={tabs} value={showTab} onChange={setTab} /></div>
      {showTab === 'items' && <ItemsTab s={s} canEdit={canEdit} onOpen={setItem} />}
      {showTab === 'additions' && <AdditionsTab key={e.updated_at} s={s} canEdit={canEdit} reload={q.reload} />}
      {showTab === 'compare' && <CompareTab s={s} projectId={projectId} />}
      {showTab === 'import' && canEdit && <ImportTab s={s} reload={q.reload} />}

      {item && <ItemDrawer key={item === 'new' ? 'new' : item.id} s={s} item={item === 'new' ? null : item} canEdit={canEdit}
        onClose={() => setItem(null)} onSaved={() => { setItem(null); q.reload(); }} />}
      {dlg === 'return' && <ReasonModal title={`${L('Return')} ${e.name} v${e.version}`} label={L('What needs correcting')} confirm="Return"
        onClose={() => setDlg(null)} onSubmit={async (note) => { await act('return', { note }); setDlg(null); }} />}
      {dlg === 'scenario' && <ScenarioModal name={`${e.name} — scenario`} onClose={() => setDlg(null)} onSubmit={(name) => { setDlg(null); void act('scenario', { name }); }} />}
    </Page>
  );
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------
function ItemsTab({ s, canEdit, onOpen }: { s: EstimateSummary; canEdit: boolean; onOpen: (i: EstimateItemSummary | 'new') => void }) {
  const cur = s.estimate.currency;
  const unmapped = s.items.filter((i) => !i.in_project_boq || !i.task_linked).length;
  return (
    <div className="stack">
      {unmapped > 0 && s.items.length > 0 && (
        <p className="muted small-text">{unmapped} {L('item(s) are not yet in the project BoQ or not linked to a schedule task — link them before the baseline is used for progress and cost control.')}</p>
      )}
      <Card flush title={L('BoQ items')} actions={canEdit ? <button onClick={() => onOpen('new')}><Plus size={14} aria-hidden />{L('Add item')}</button> : undefined}>
        <DataTable rows={s.items} rowKey={(r) => r.id} onRowClick={(r) => onOpen(r)} exportName={`${s.estimate.name}-items`}
          empty={{ title: L('No items yet'), body: canEdit ? L('Add items one by one, or import them from Excel.') : L('This version has no items.') }}
          columns={[
            { key: 'code', label: L('Item'), id: true },
            { key: 'description', label: L('Description'), render: (r) => <span>{r.description}{r.cost_code ? <span className="muted small-text"> · {r.cost_code}</span> : null}</span> },
            { key: 'qty', label: L('Quantity'), align: 'right', value: (r) => Number(r.qty), render: (r) => `${num(r.qty, 2)} ${r.unit}` },
            { key: 'cost', label: `Unit cost (${cur})`, align: 'right', value: (r) => Number(r.rates.internal_cost), render: (r) => (r.lines ? num(r.rates.internal_cost, 2) : <span className="muted">—</span>) },
            { key: 'tender', label: `Tender rate (${cur})`, align: 'right', value: (r) => Number(r.rates.tender), render: (r) => (r.lines ? num(r.rates.tender, 2) : <span className="muted">—</span>) },
            { key: 'amount', label: `Amount (${cur})`, align: 'right', value: (r) => Number(r.rates.tender) * Number(r.qty), render: (r) => (r.lines ? num(Number(r.rates.tender) * Number(r.qty), 2) : <span className="muted">—</span>) },
            { key: 'state', label: '', value: (r) => (r.incomplete ? 'incomplete' : ''),
              render: (r) => (r.incomplete ? <Badge tone="warning" label={r.lines ? L('Missing input') : L('No build-up')} icon={null} />
                : !r.in_project_boq ? <Badge tone="neutral" label={L('Not in project BoQ')} icon={null} /> : null) },
          ]} />
      </Card>
    </div>
  );
}

type Line = EstimateResource & { key: string };
const newLine = (kind: ResourceKind = 'material'): Line => ({ key: crypto.randomUUID(), kind, description: '', unit: '', factor: null, rate: null, waste_pct: 0, delivered: true, price_source: '', price_date: '' });
const KINDS: ResourceKind[] = ['material', 'labour', 'plant', 'subcontract'];
const numOrNull = (v: string) => (v.trim() === '' || Number.isNaN(Number(v)) ? null : Number(v));

function ItemDrawer({ s, item, canEdit, onClose, onSaved }: {
  s: EstimateSummary; item: EstimateItemSummary | null; canEdit: boolean; onClose: () => void; onSaved: () => void;
}) {
  const cur = s.estimate.currency;
  const resQ = useAsync(() => (item ? loadResources(item.id) : Promise.resolve([])), [item?.id ?? 'new'], { key: 'estimate-resources' });
  const [f, setF] = useState({ code: item?.code ?? '', description: item?.description ?? '', unit: item?.unit ?? '', qty: item ? String(item.qty) : '',
    cost_code: item?.cost_code ?? '', selling_rate: item?.selling_rate != null ? String(item.selling_rate) : '' });
  const [lines, setLines] = useState<Line[] | null>(null);
  const { busy, error, run } = useBusy();
  const current: Line[] = lines ?? (resQ.data ?? []).map((r) => ({ ...r, key: r.id }));
  const calc = useMemo(() => calcItem(current, s.allowances, Number(s.estimate.selling_margin_pct), numOrNull(f.selling_rate)),
    [current, s.allowances, s.estimate.selling_margin_pct, f.selling_rate]);
  const setLine = (k: string, patch: Partial<Line>) => setLines(current.map((l) => (l.key === k ? { ...l, ...patch } : l)));
  const [focusKey, setFocusKey] = useState('');
  const [showSrc, setShowSrc] = useState(() => (resQ.data ?? []).some((r) => r.price_source || r.price_date));
  const add = (kind: ResourceKind) => { const l = newLine(kind); setFocusKey(l.key); setLines([...current, l]); };

  const save = () => void run(async () => {
    await estRpc('save_estimate_item', {
      id: item?.id ?? crypto.randomUUID(), estimate_id: s.estimate.id, code: f.code.trim(), description: f.description.trim(), unit: f.unit.trim(),
      qty: Number(f.qty || 0), cost_code: f.cost_code.trim() || null, selling_rate: numOrNull(f.selling_rate),
      resources: current.map(({ key: _k, ...l }) => ({ ...l, price_date: l.price_date || null, price_source: l.price_source || null })),
    });
    toast.success(`${L('Item')} ${f.code} ${L('saved')}`);
    onSaved();
  });
  const remove = () => void run(async () => {
    if (!item || !(await confirm({ title: `${L('Remove item')} ${item.code}?`, body: L('Its rate build-up is removed from this version.'), danger: true, confirm: 'Remove' }))) return;
    await estRpc('estimate_action', { id: s.estimate.id, action: 'delete_item', item_id: item.id });
    toast.success(`${L('Item')} ${item.code} ${L('removed')}`);
    onSaved();
  });

  return (
    <Drawer size="lg" title={item ? `${item.code} · ${item.description}` : L('New item')} subtitle={item ? `${num(item.qty, 2)} ${item.unit}` : undefined} onClose={onClose}
      footer={canEdit ? <>
        {item && <button className="danger" disabled={busy} onClick={remove}>{L('Remove item')}</button>}
        <span style={{ flex: 1 }} />
        <button onClick={onClose}>{L('Cancel')}</button>
        <button className="primary" disabled={busy || !f.code.trim() || !f.description.trim() || !f.unit.trim()} onClick={save}>{busy && <span className="spinner" />}{L('Save item')}</button>
      </> : <button onClick={onClose}>{L('Close')}</button>}>
      <ErrorBanner error={error ?? resQ.error} />
      <fieldset disabled={!canEdit} className="est-fieldset stack">
        <div className="form-grid">
          <Field label={L('Item no.')} required><input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} placeholder="3.01" /></Field>
          <Field label={L('Quantity')}><input inputMode="decimal" value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} /></Field>
          <Field label={L('Unit')} required><input value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })} placeholder="m3" /></Field>
          <Field label={L('Description')} required wide><input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
          <Field label={L('Cost code')}><input value={f.cost_code} onChange={(e) => setF({ ...f, cost_code: e.target.value })} placeholder="optional" /></Field>
          <Field label={L('Selling rate')} hint={L('Leave empty to use internal cost + selling margin')}><input inputMode="decimal" value={f.selling_rate} onChange={(e) => setF({ ...f, selling_rate: e.target.value })} /></Field>
        </div>

        <h3 className="est-h">{L('Rate build-up per')}{' '}{f.unit || 'unit'}</h3>
        {!resQ.data && item ? <Loading lines={3} /> : (
          <div className="est-lines">
            <label className="est-check est-toggle"><input type="checkbox" checked={showSrc} onChange={(e) => setShowSrc(e.target.checked)} />{L('Show price sources')}</label>
            <table className="table est-table">
              <thead><tr><th>{L('Resource')}</th><th className="num">{L('Qty per')}{' '}{f.unit || 'unit'}</th><th>{L('Unit')}</th><th className="num">{L('Rate')}</th><th className="num">{L('Waste %')}</th><th className="num">{L('Amount (')}{cur})</th><th aria-label={L('Remove')} /></tr></thead>
              {KINDS.map((kind) => {
                const group = current.filter((l) => l.kind === kind);
                if (!group.length && !canEdit) return null;
                const subtotal = group.reduce((t, l) => t + (extension(l) ?? 0), 0);
                return (
                  <tbody key={kind} className="est-group">
                    <tr className="est-group-head"><th colSpan={7}>{L(RESOURCE_KIND_LABELS[kind])}</th></tr>
                    {group.map((l, i) => {
                      const x = extension(l);
                      const last = i === group.length - 1;
                      const onEnter = (ev: React.KeyboardEvent) => { if (ev.key === 'Enter' && canEdit && last) { ev.preventDefault(); add(kind); } };
                      return (
                        <Fragment key={l.key}>
                          <tr>
                            <td><input aria-label={`${L(RESOURCE_KIND_LABELS[kind])} ${L('resource')}`} autoFocus={l.key === focusKey} value={l.description} onChange={(e) => setLine(l.key, { description: e.target.value })}
                              placeholder={kind === 'labour' ? L('e.g. Mason') : kind === 'plant' ? L('e.g. Mixer 750 L') : kind === 'subcontract' ? L('e.g. Rebar fixing') : L('e.g. Cement OPC')} /></td>
                            <td><input aria-label={L('Quantity per unit')} className="num" inputMode="decimal" value={l.factor ?? ''} onKeyDown={onEnter} onChange={(e) => setLine(l.key, { factor: numOrNull(e.target.value) })} /></td>
                            <td><input aria-label={L('Unit')} className="short" value={l.unit ?? ''} onChange={(e) => setLine(l.key, { unit: e.target.value })} placeholder={kind === 'labour' || kind === 'plant' ? 'hr' : kind === 'subcontract' ? f.unit || 'unit' : 'bag'} /></td>
                            <td><input aria-label={L('Rate')} className="num" inputMode="decimal" value={l.rate ?? ''} onKeyDown={onEnter} onChange={(e) => setLine(l.key, { rate: numOrNull(e.target.value) })} /></td>
                            <td className="num">{kind === 'material' ? <input aria-label={L('Waste %')} className="num short" inputMode="decimal" value={l.waste_pct ?? 0} onKeyDown={onEnter} onChange={(e) => setLine(l.key, { waste_pct: numOrNull(e.target.value) ?? 0 })} /> : <span className="muted">—</span>}</td>
                            <td className="num">{x == null ? <Badge tone="warning" label={L('Missing')} icon={null} /> : num(x, 2)}</td>
                            <td>{canEdit && <button className="icon" aria-label={L('Remove line')} onClick={() => setLines(current.filter((y) => y.key !== l.key))}><Trash2 size={14} aria-hidden /></button>}</td>
                          </tr>
                          {showSrc && <tr className="est-src-row"><td colSpan={7}><div className="est-source">
                            <input aria-label={L('Price source')} value={l.price_source ?? ''} onChange={(e) => setLine(l.key, { price_source: e.target.value })} placeholder={L('Price source — quote, supplier, price list')} />
                            <input aria-label={L('Price date')} type="date" value={l.price_date ?? ''} onChange={(e) => setLine(l.key, { price_date: e.target.value })} />
                            {kind === 'material' && <label className="est-check"><input type="checkbox" checked={l.delivered !== false} onChange={(e) => setLine(l.key, { delivered: e.target.checked })} />{L('Price is delivered to site')}</label>}
                          </div></td></tr>}
                        </Fragment>
                      );
                    })}
                    <tr className="est-group-foot">
                      <td colSpan={5}><div className="est-foot">{canEdit && <button className="link-btn" onClick={() => add(kind)}><Plus size={13} aria-hidden />{L('Add')}{' '}{L(RESOURCE_KIND_LABELS[kind]).toLowerCase()}</button>}
                        {group.length > 0 && <span className="muted small-text est-sub-label">{L(RESOURCE_KIND_LABELS[kind])} subtotal</span>}</div></td>
                      <td className="num">{group.length ? <strong title={`${L(RESOURCE_KIND_LABELS[kind])} ${L('subtotal')}`}>{num(subtotal, 2)}</strong> : <span className="muted">—</span>}</td><td />
                    </tr>
                  </tbody>
                );
              })}
            </table>
            {current.length === 0 && <p className="muted small-text">{L('Add the materials, labour and plant needed for one')}{' '}{f.unit || 'unit'}. Press Enter in the last line of a group to add another.</p>}
          </div>
        )}
      </fieldset>

      <h3 className="est-h">{L('Rate per')}{' '}{f.unit || 'unit'}</h3>
      <RateSummary calc={calc} cur={cur} qty={Number(f.qty || 0)} />
    </Drawer>
  );
}

function RateSummary({ calc, cur, qty }: { calc: ReturnType<typeof calcItem>; cur: string; qty: number }) {
  const cost = calc.breakdown.filter((b) => (COST_ALLOWANCES as readonly string[]).includes(b.kind) && b.pct);
  const profit = calc.breakdown.filter((b) => b.kind === 'profit' && b.pct);
  const tax = calc.breakdown.filter((b) => b.kind === 'tax' && b.pct);
  const row = (label: string, v: number, cls = '', note?: string) => (
    <tr key={label} className={cls}><td>{label}{note ? <span className="muted small-text"> · {note}</span> : null}</td><td className="num">{money(v, cur)}</td><td className="num muted">{money(v * qty, cur)}</td></tr>
  );
  return (
    <div className="stack">
      {calc.incomplete && <Banner tone="warn">{L('The rate is incomplete — every line needs a quantity and a rate.')}</Banner>}
      <table className="table est-sum">
        <thead><tr><th /><th className="num">{L('Per unit')}</th><th className="num">× {num(qty, 2)}</th></tr></thead>
        <tbody>
          {row('Direct cost', calc.direct, 'est-strong')}
          {cost.map((b) => row(`${b.label || L(ALLOWANCE_KIND_LABELS[b.kind])} ${num(b.pct, 2)} %`, b.amount, '', `of ${money(b.base, cur)}`))}
          {row('Internal cost', calc.internal_cost, 'est-strong')}
          {profit.map((b) => row(`${L('Profit')} ${num(b.pct, 2)} %`, b.amount, '', `of ${money(b.base, cur)}`))}
          {row('Tender rate (excl. VAT)', calc.tender, 'est-strong')}
          {tax.map((b) => row(`VAT ${num(b.pct, 2)} %`, b.amount))}
          {tax.length > 0 && row('Tender rate incl. VAT', calc.tender_incl_tax)}
          {calc.selling !== calc.internal_cost && row('Selling rate', calc.selling, 'muted')}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Additions (ordered markup stack) and selling margin
// ---------------------------------------------------------------------------
const STACK: AllowanceKind[] = ['waste', 'freight', 'overhead', 'contingency', 'escalation', 'profit', 'tax'];
const APPLIES: Partial<Record<AllowanceKind, string>> = {
  waste: 'Materials that have no waste % of their own', freight: 'Materials not priced delivered to site', tax: 'Tender price',
};

function AdditionsTab({ s, canEdit, reload }: { s: EstimateSummary; canEdit: boolean; reload: () => void }) {
  const e = s.estimate;
  const initial = (): EstimateAllowance[] => STACK.map((k, i) => {
    const a = s.allowances.find((x) => x.kind === k);
    return { kind: k, label: a?.label ?? null, basis: a?.basis ?? 'running', pct: Number(a?.pct ?? 0), seq: a?.seq ?? i + 1 };
  });
  const [list, setList] = useState<EstimateAllowance[]>(initial);
  const [head, setHead] = useState({ margin: String(e.selling_margin_pct ?? 0), currency: e.currency, assumptions: e.assumptions ?? '' });
  const { busy, error, run } = useBusy();
  const example = calcItem([{ kind: 'material', description: 'x', factor: 1, rate: 100, delivered: false }], list);
  const save = () => void run(async () => {
    await estRpc('save_estimate_allowances', { estimate_id: e.id, allowances: orderAllowances(list).map((a, i) => ({ ...a, seq: i + 1 })) });
    await estRpc('save_estimate', { id: e.id, project_id: e.project_id, selling_margin_pct: Number(head.margin || 0), currency: head.currency.trim() || 'ETB', assumptions: head.assumptions });
    toast.success(L('Additions saved'));
    reload();
  });
  return (
    <div className="stack">
      <ErrorBanner error={error} />
      <Card title={L('Additions, in the order they are applied')} sub={L('Each addition is applied once. Its base is the direct cost or the subtotal so far.')}>
        <table className="table est-stack">
          <thead><tr><th>{L('Addition')}</th><th>{L('Applied to')}</th><th className="num">%</th><th className="num">{L('On 100 of material')}</th></tr></thead>
          <tbody>
            {orderAllowances(list).map((a) => {
              const b = example.breakdown.find((x) => x.kind === a.kind);
              return (
                <tr key={a.kind} className={a.kind === 'profit' ? 'est-divider' : ''}>
                  <td>{L(ALLOWANCE_KIND_LABELS[a.kind])}</td>
                  <td>{APPLIES[a.kind] ?? (
                    <select value={a.basis} disabled={!canEdit} aria-label={`${L(ALLOWANCE_KIND_LABELS[a.kind])} ${L('base')}`}
                      onChange={(ev) => setList(list.map((x) => (x.kind === a.kind ? { ...x, basis: ev.target.value as 'direct' | 'running' } : x)))}>
                      <option value="running">{L('Subtotal so far')}</option><option value="direct">{L('Direct cost only')}</option>
                    </select>)}</td>
                  <td className="num"><input className="num short" inputMode="decimal" disabled={!canEdit} aria-label={`${L(ALLOWANCE_KIND_LABELS[a.kind])} %`} value={a.pct}
                    onChange={(ev) => setList(list.map((x) => (x.kind === a.kind ? { ...x, pct: Number(ev.target.value) || 0 } : x)))} /></td>
                  <td className="num muted">{b ? num(b.amount, 2) : '—'}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr><td colSpan={3}>{L('Internal cost / tender excl. VAT / incl. VAT, for 100 of material')}</td>
              <td className="num">{num(example.internal_cost, 2)} / {num(example.tender, 2)} / {num(example.tender_incl_tax, 2)}</td></tr>
          </tfoot>
        </table>
      </Card>
      <Card title={L('Prices and assumptions')}>
        <div className="form-grid">
          <Field label={L('Selling margin on internal cost %')} hint={L('For the selling price only — it does not change internal cost or the tender')}>
            <input inputMode="decimal" disabled={!canEdit} value={head.margin} onChange={(ev) => setHead({ ...head, margin: ev.target.value })} /></Field>
          <Field label={L('Currency')}><input disabled={!canEdit} value={head.currency} onChange={(ev) => setHead({ ...head, currency: ev.target.value })} /></Field>
        </div>
        <Field label={L('Assumptions')} hint={L('Price date, exclusions, working hours — kept with the frozen version')}>
          <textarea rows={3} disabled={!canEdit} value={head.assumptions} onChange={(ev) => setHead({ ...head, assumptions: ev.target.value })} /></Field>
      </Card>
      {canEdit && <div className="row"><button className="primary" disabled={busy} onClick={save}>{busy && <span className="spinner" />}{L('Save additions')}</button></div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Compare versions
// ---------------------------------------------------------------------------
function CompareTab({ s, projectId }: { s: EstimateSummary; projectId: string }) {
  const list = useAsync(() => loadEstimates(projectId), [projectId], { key: 'estimates' });
  const others = (list.data ?? []).filter((r) => r.id !== s.estimate.id);
  const def = others.find((r) => r.id === s.estimate.prior_id) ?? others.find((r) => r.status === 'frozen') ?? others[0];
  const [otherId, setOtherId] = useState('');
  const chosen = otherId || def?.id || '';
  const other = useAsync(() => (chosen ? loadSummary(chosen) : Promise.resolve(null)), [chosen], { key: 'estimate-summary' });
  const cur = s.estimate.currency;
  if (list.data && !others.length) return <Empty title={L('Nothing to compare yet')}>{L('Make a revision or a scenario copy, then compare it with this version here.')}</Empty>;
  const a = other.data; // A = the other (earlier) version, B = this version
  const rows = a ? [...new Set([...a.items.map((i) => i.code), ...s.items.map((i) => i.code)])].map((code) => {
    const ia = a.items.find((i) => i.code === code), ib = s.items.find((i) => i.code === code);
    const qa = Number(ia?.qty ?? 0), ra = Number(ia?.rates.tender ?? 0), qb = Number(ib?.qty ?? 0), rb = Number(ib?.rates.tender ?? 0);
    return { code, description: ib?.description ?? ia?.description ?? '', unit: ib?.unit ?? ia?.unit ?? '', qa, ra, qb, rb, ...itemVariance(qa, ra, qb, rb),
      change: !ia ? 'added' : !ib ? 'removed' : '' };
  }) : [];
  const sum = (k: 'quantity' | 'price' | 'total') => rows.reduce((t, r) => t + r[k], 0);
  return (
    <div className="stack">
      <Card>
        <Field label={L('Compare this version with')}>
          <select value={chosen} onChange={(e) => setOtherId(e.target.value)}>
            {others.map((r) => <option key={r.id} value={r.id}>{r.name} v{r.version} · {statusLabel(r)}</option>)}
          </select>
        </Field>
      </Card>
      {a && <div className="kpis">
        <Kpi label={`${L('Tender')} ${a.estimate.name} v${a.estimate.version}`} value={money(a.totals.tender, cur)} />
        <Kpi label={L('Tender this version')} value={money(s.totals.tender, cur)} />
        <Kpi label={L('Change from quantities')} value={money(sum('quantity'), cur)} />
        <Kpi label={L('Change from rates')} value={money(sum('price'), cur)} />
      </div>}
      <Card flush>
        <DataTable rows={rows} rowKey={(r) => r.code} loading={!!chosen && !a} exportName="estimate-compare"
          empty={{ title: L('No items'), body: L('Neither version has items.') }}
          columns={[
            { key: 'code', label: L('Item'), id: true },
            { key: 'description', label: L('Description'), render: (r) => <span>{r.description} {r.change && <Badge tone={r.change === 'added' ? 'info' : 'neutral'} label={r.change} icon={null} />}</span> },
            { key: 'qa', label: L('Qty before'), align: 'right', render: (r) => num(r.qa, 2) },
            { key: 'qb', label: L('Qty now'), align: 'right', render: (r) => num(r.qb, 2) },
            { key: 'ra', label: L('Rate before'), align: 'right', render: (r) => money(r.ra, cur) },
            { key: 'rb', label: L('Rate now'), align: 'right', render: (r) => money(r.rb, cur) },
            { key: 'quantity', label: L('From quantity'), align: 'right', value: (r) => r.quantity, render: (r) => <Delta v={r.quantity} cur={cur} /> },
            { key: 'price', label: L('From rate'), align: 'right', value: (r) => r.price, render: (r) => <Delta v={r.price} cur={cur} /> },
            { key: 'total', label: L('Total change'), align: 'right', value: (r) => r.total, render: (r) => <Delta v={r.total} cur={cur} /> },
          ]} />
      </Card>
      <p className="muted small-text">Rates are tender rates excl. VAT. From quantity = (qty now − qty before) × rate before; from rate = (rate now − rate before) × qty now.</p>
    </div>
  );
}
const Delta = ({ v, cur }: { v: number; cur: string }) => (Math.abs(v) < 0.005 ? <span className="muted">—</span>
  : <span className={v > 0 ? 'est-up' : 'est-down'}>{v > 0 ? '+' : ''}{money(v, cur)}</span>);

// ---------------------------------------------------------------------------
// Import (server checks every row first; any error → nothing is written)
// ---------------------------------------------------------------------------
interface ImpRow { code: string; description: string; unit: string; qty: string; cost_code?: string }
function ImportTab({ s, reload }: { s: EstimateSummary; reload: () => void }) {
  const validate = async (raw: Record<string, unknown>[]): Promise<ImportRow<ImpRow>[]> => {
    const recs: ImpRow[] = raw.map((r) => ({
      code: cellStr(pick(r, 'Item no', 'Item', 'No')), description: cellStr(pick(r, 'Description')), unit: cellStr(pick(r, 'Unit')),
      qty: cellStr(pick(r, 'Quantity', 'Qty')).replace(/,/g, ''), cost_code: cellStr(pick(r, 'Cost code')) || undefined,
    }));
    const res = recs.length ? await estRpc('estimate_import', { estimate_id: s.estimate.id, dry_run: true, rows: recs }) : { errors: [] };
    const errs = (res.errors ?? []) as { row: number; problem: string }[];
    return recs.map((rec, i) => {
      const errors = errs.filter((x) => x.row === i + 1).map((x) => x.problem);
      return { rowNo: i + 2, errors, record: errors.length ? null : rec,
        display: { 'Item no': rec.code, Description: rec.description, Unit: rec.unit, Quantity: rec.qty, 'Cost code': rec.cost_code ?? '' } };
    });
  };
  const commit = async (recs: ImpRow[]) => {
    const r = await estRpc('estimate_import', { estimate_id: s.estimate.id, rows: recs });
    if (!r.ok) throw new Error(`The file has ${(r.errors as unknown[]).length} problem(s) — nothing was imported`);
    reload();
    return `Imported ${String(r.rows)} rows: ${String(r.added)} new items, ${String(r.updated)} updated. Now add the rate build-up of each item.`;
  };
  return (
    <ImportWizard key="estimate" title={L('Import BoQ items into this estimate')} templateFile="estimate-boq-template.xlsx"
      headers={['Item no', 'Description', 'Unit', 'Quantity', 'Cost code']} required={['Item no', 'Description', 'Unit', 'Quantity']}
      aliases={{ 'Item no': ['Item', 'No'], Quantity: ['Qty'] }} example={['3.01', 'C25 concrete in slab', 'm3', 120, '03-CONC']}
      validate={validate} commit={commit}
      note={L('Every row is checked first: repeated item numbers, unknown units and missing quantities are listed by row and nothing is imported until they are fixed. Items with the same item no. are updated.')} />
  );
}

function ScenarioModal({ name, onClose, onSubmit }: { name: string; onClose: () => void; onSubmit: (name: string) => void }) {
  const [v, setV] = useState(name);
  return (
    <Modal title={L('Scenario copy')} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={!v.trim()} onClick={() => onSubmit(v.trim())}>{L('Create copy')}</button></>}>
      <p className="muted">{L('A separate copy for "what if" pricing — e.g. a different supplier or method. It is never submitted and does not change this version.')}</p>
      <Field label={L('Name')}><input autoFocus value={v} onChange={(e) => setV(e.target.value)} /></Field>
    </Modal>
  );
}
