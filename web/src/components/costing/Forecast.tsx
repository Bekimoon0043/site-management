// Cost control: forecast (estimate to complete), budget versions and variance breakdown.
// Contract: lib/contract-budget.ts · migration 20261231000010_budget_versions.sql (spec M23 / M24 / A10.3).
import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus, Trash2 } from 'lucide-react';
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import { useAsync } from '../../lib/hooks';
import { money, num, qty } from '../../lib/format';
import type { AppRole } from '../../lib/contract';
import {
  BUDGET_ROLES, BUDGET_SOURCE_LABELS, BUDGET_STATUS_LABELS, COST_TYPES, COST_TYPE_LABELS, VARIANCE_HINTS, VARIANCE_LABELS, VARIANCE_PARTS,
  type BudgetVersion, type BudgetVersionLine, type CostForecast, type CostType, type CostVariances, type ForecastCodeRow, type ForecastRow,
  type PendingVariation, type RpcMapBudget, type VarianceDetail, type VarianceRow,
} from '../../lib/contract-budget';
import { Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, Kpi, Modal, ReasonModal, Tabs, toast, useBusy, type Tone } from '../ui';
import { withStepUp } from '../Mfa';

import { L } from '../../lib/i18n';
// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
async function call<T>(name: keyof RpcMapBudget, p: object): Promise<T> {
  const { data, error } = await supabase.rpc(name, { p });
  if (error) throw new Error(error.message);
  return data as T;
}
async function write(name: keyof RpcMapBudget, p: object) {
  const r = await withStepUp(() => call<Record<string, unknown>>(name, p));
  invalidateAfterWrite();
  return r;
}
export const canWriteBudget = (role?: AppRole | null) => !!role && (BUDGET_ROLES.write as readonly string[]).includes(role);
export const canApproveBudget = (role?: AppRole | null) => !!role && (BUDGET_ROLES.approve as readonly string[]).includes(role);

const STATUS_TONE: Record<BudgetVersion['status'], Tone> = { draft: 'neutral', submitted: 'warning', approved: 'success', rejected: 'danger' };
const signed = (v: number, cur: string) => {
  const r = Math.abs(v) < 0.005 ? 0 : v; // never show "-0.00"
  return `${r > 0 ? '+' : ''}${money(r, cur)}`;
};
const overTone = (v: number) => (v > 0.5 ? 'danger-text strong' : v < -0.5 ? 'ok-text' : undefined);

// ---------------------------------------------------------------------------
// Forecast (default tab)
// ---------------------------------------------------------------------------
export function ForecastView({ projectId, cur, onOpenVersions }: { projectId: string; cur: string; onOpenVersions: () => void }) {
  const [group, setGroup] = useState<'item' | 'cost_code'>('item');
  const [open, setOpen] = useState<ForecastRow | null>(null);
  const q = useAsync(() => call<CostForecast>('cost_forecast', { project_id: projectId }), [projectId], { key: 'cost-forecast' });
  const qc = useAsync(() => call<CostForecast<ForecastCodeRow>>('cost_forecast', { project_id: projectId, group: 'cost_code' }),
    [projectId, group], { key: 'cost-forecast-codes', enabled: group === 'cost_code' });
  const d = q.data, t = d?.totals;
  const noBudget = d && d.basis === 'none';
  return (
    <div className="stack">
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <div className="kpis">
        <Kpi label={L('Original budget')} value={money(t?.original ?? 0, cur)} loading={!d} />
        <Kpi label={L('Revised budget')} value={money(t?.revised ?? 0, cur)} loading={!d}
          hint={t && t.revised !== t.original ? `${signed(t.revised - t.original, cur)} ${L('approved changes')}` : L('no changes yet')} />
        <Kpi label={L('Pending changes')} value={money(t?.pending ?? 0, cur)} loading={!d} hint={L('variations not approved yet — not in the budget')} />
        <Kpi label={L('Actual cost')} value={money(t?.actual ?? 0, cur)} loading={!d} hint={t?.unallocated ? `${money(t.unallocated, cur)} ${L('not tied to a BoQ item')}` : undefined} />
        <Kpi label={L('Forecast final cost')} value={money(t?.forecast ?? 0, cur)} loading={!d} hint={L('actual + cost to complete')} />
        <Kpi label={L('Over / under at completion')} value={t ? signed(-(t.vac), cur) : '—'} loading={!d}
          status={t ? (t.vac < -0.5 ? 'danger' : 'ok') : undefined} hint={t && t.revised ? `${num(Math.abs(t.vac) < 0.005 ? 0 : (100 * -t.vac) / t.revised, 1)}% of the revised budget` : undefined} />
      </div>
      {noBudget && (
        <Banner tone="info" action={<button className="small" onClick={onOpenVersions}>{L('Set up the budget')}</button>}>
          {L('There is no budget yet. Freeze an estimate on the Estimating page — it becomes the original budget and the forecast starts here.')}
        </Banner>
      )}
      {d?.basis === 'budget_lines' && <Banner tone="info">{L('This forecast uses the hand-entered budget lines. Freeze an estimate to get budget versions and the cost split by type.')}</Banner>}
      <Card flush title={L('Cost to complete')} sub={L('Cost to complete = remaining quantity × budget cost per unit, or the open orders if they are larger — an order is never counted twice.')}
        actions={<Tabs variant="segmented" label={L('Group by')} value={group} onChange={setGroup}
          tabs={[{ key: 'item', label: L('By BoQ item') }, { key: 'cost_code', label: L('By cost code') }]} />}>
        {group === 'item' ? (
          <DataTable rows={d?.rows ?? []} rowKey={(r) => r.key} loading={!d} exportName="cost-forecast" stickyFirst onRowClick={setOpen}
            empty={{ title: L('Nothing to forecast yet'), body: L('Items appear here once the project has a budget.') }}
            rowClass={(r) => (r.vac < -0.5 ? 'row-error' : undefined)}
            columns={[
              { key: 'item', label: L('BoQ item'), id: true, value: (r) => `${r.item_code} ${r.description}`,
                render: (r) => <span><strong>{r.item_code}</strong> {r.description}<div className="muted small-text">{done(r)}</div></span> },
              { key: 'revised', label: L('Budget'), align: 'right', render: (r) => money(r.revised, cur) },
              { key: 'actual', label: L('Spent'), align: 'right', render: (r) => money(r.actual, cur) },
              { key: 'etc', label: L('To complete'), align: 'right', render: (r) => money(r.etc, cur) },
              { key: 'forecast', label: L('Forecast'), align: 'right', render: (r) => <strong>{money(r.forecast, cur)}</strong> },
              { key: 'vac', label: L('Over / under'), align: 'right', render: (r) => <span className={overTone(-r.vac)}>{signed(-r.vac, cur)}</span> },
              { key: 'pending', label: L('Pending'), align: 'right', hidden: true, render: (r) => money(r.pending, cur) },
              { key: 'committed', label: L('Open orders'), align: 'right', hidden: true, render: (r) => money(r.committed, cur) },
              { key: 'original', label: L('Original'), align: 'right', hidden: true, render: (r) => money(r.original, cur) },
              { key: 'cost_code', label: L('Cost code'), hidden: true },
            ]} />
        ) : (
          <DataTable rows={qc.data?.rows ?? []} rowKey={(r) => r.key} loading={!qc.data} error={qc.error} onRetry={qc.reload} exportName="cost-forecast-by-code"
            empty={{ title: L('No cost codes yet'), body: L('Give BoQ items a cost code (Setup data › Cost codes) to roll the forecast up.') }}
            columns={[
              { key: 'label', label: L('Cost code'), id: true, render: (r) => <span>{r.label}<div className="muted small-text">{r.items} {r.items === 1 ? L('item') : L('items')}</div></span> },
              { key: 'revised', label: L('Budget'), align: 'right', render: (r) => money(r.revised, cur) },
              { key: 'actual', label: L('Spent'), align: 'right', render: (r) => money(r.actual, cur) },
              { key: 'etc', label: L('To complete'), align: 'right', render: (r) => money(r.etc, cur) },
              { key: 'forecast', label: L('Forecast'), align: 'right', render: (r) => <strong>{money(r.forecast, cur)}</strong> },
              { key: 'vac', label: L('Over / under'), align: 'right', render: (r) => <span className={overTone(-r.vac)}>{signed(-r.vac, cur)}</span> },
            ]} />
        )}
      </Card>
      {open && (
        <Drawer title={`${open.item_code} ${open.description}`} subtitle={L('Forecast for this item')} onClose={() => setOpen(null)}>
          <dl className="kv">
            <dt>{L('Original budget')}</dt><dd>{money(open.original, cur)}</dd>
            <dt>{L('Revised budget')}</dt><dd>{money(open.revised, cur)}{open.budget_qty != null && <span className="muted"> · {qty(open.budget_qty, open.unit)} {open.unit}</span>}</dd>
            <dt>{L('Pending changes')}</dt><dd>{money(open.pending, cur)}</dd>
            <dt>{L('Work done')}</dt><dd>{done(open)}</dd>
            <dt>{L('Earned (budget value of work done)')}</dt><dd>{money(open.earned, cur)}</dd>
            <dt>{L('Spent so far')}</dt><dd>{money(open.actual, cur)}</dd>
            <dt>{L('Open orders')}</dt><dd>{money(open.committed, cur)}</dd>
            <dt>{L('Cost to complete')}</dt><dd>{money(open.etc, cur)}</dd>
            <dt>{L('Forecast final cost')}</dt><dd><strong>{money(open.forecast, cur)}</strong></dd>
            <dt>{L('Over / under')}</dt><dd className={overTone(-open.vac)}>{signed(-open.vac, cur)}</dd>
          </dl>
          <p className="muted small-text">{L('See the Variances tab for why this item is over or under.')}</p>
        </Drawer>
      )}
    </div>
  );
}
const done = (r: ForecastRow) => r.done_qty
  ? `${qty(r.done_qty, r.unit)}${r.budget_qty ? ` of ${qty(r.budget_qty, r.unit)}` : ''} ${r.unit ?? ''} done (${r.done_source === 'accepted' ? 'accepted by quality' : 'schedule progress'})`
  : 'Not started';

// ---------------------------------------------------------------------------
// Budget versions
// ---------------------------------------------------------------------------
export function BudgetVersionsView({ projectId, cur, role, handEntered }: { projectId: string; cur: string; role?: AppRole | null; handEntered: ReactNode }) {
  const nav = useNavigate();
  const q = useAsync(() => call<CostForecast>('cost_forecast', { project_id: projectId }), [projectId], { key: 'cost-forecast' });
  const [open, setOpen] = useState<BudgetVersion | null>(null);
  const [newChange, setNewChange] = useState(false);
  const [effect, setEffect] = useState<PendingVariation | null>(null);
  const { busy, error, run } = useBusy();
  const d = q.data;
  const canWrite = canWriteBudget(role), canApprove = canApproveBudget(role);
  const hasOriginal = !!d?.versions.some((v) => v.kind === 'original' && v.status === 'approved');
  const notInBudget = (d?.frozen_estimates ?? []).filter((e) => !e.in_budget);
  const useEstimate = (id: string) => run(async () => {
    await write('budget_from_estimate', { estimate_id: id });
    toast.success(L('The estimate is now the project budget'));
    q.reload();
  });
  return (
    <div className="stack">
      <ErrorBanner error={q.error ?? error} onRetry={q.reload} />
      {d && !hasOriginal && (
        <Banner tone="info" action={<button className="small" onClick={() => nav('/estimating')}>{L('Open Estimating')}</button>}>
          {L('No original budget yet. When a manager freezes an estimate, it becomes the original budget, split into material, labour, plant and subcontract.')}
        </Banner>
      )}
      {canApprove && notInBudget.length > 0 && (
        <Card title={L('Frozen estimates not used as the budget')} sub={L('Estimates frozen before budget versions existed, or kept as a comparison.')}>
          <div className="stack">
            {notInBudget.map((e) => (
              <div key={e.id} className="row">
                <span className="grow"><strong>{e.name} v{e.version}</strong> {L('· internal cost')}{' '}{money(e.internal_cost ?? 0, cur)}</span>
                <button className="small" disabled={busy} onClick={() => void useEstimate(e.id)}>{L('Use as project budget')}</button>
              </div>
            ))}
          </div>
        </Card>
      )}
      <Card flush title={L('Budget versions')} sub={L('The original never changes. Revised budget = original + approved changes.')}
        actions={canWrite && hasOriginal ? <button className="primary small" onClick={() => setNewChange(true)}><Plus size={14} aria-hidden />{L('New budget transfer')}</button> : undefined}>
        <DataTable rows={d?.versions ?? []} rowKey={(r) => r.id} loading={!d} onRowClick={setOpen} exportName="budget-versions"
          empty={{ title: L('No budget versions'), body: L('Freeze an estimate to create the original budget.') }}
          columns={[
            { key: 'number', label: L('No.'), id: true, render: (r) => `BUD-${String(r.number).padStart(2, '0')}` },
            { key: 'title', label: L('What changed'), render: (r) => <span>{r.title}<div className="muted small-text">{L(BUDGET_SOURCE_LABELS[r.source])}</div></span> },
            { key: 'kind', label: L('Type'), render: (r) => (r.kind === 'original' ? L('Original') : L('Revision')) },
            { key: 'status', label: L('Status'), render: (r) => <Badge tone={STATUS_TONE[r.status]} label={L(BUDGET_STATUS_LABELS[r.status])} /> },
            { key: 'total', label: L('Amount'), align: 'right', render: (r) => (r.kind === 'original' ? money(r.total, cur) : signed(r.total, cur)) },
            { key: 'approved_at', label: L('Approved'), render: (r) => (r.approved_at ? new Date(r.approved_at).toLocaleDateString() : '—') },
          ]} />
      </Card>
      <Card flush title={L('Pending variations')} sub={L('Shown as exposure only. When a variation is approved, it updates the budget, the schedule tasks and the forecast once.')}>
        <DataTable rows={d?.pending_variations ?? []} rowKey={(r) => r.id} loading={!d} maxHeight="none"
          onRowClick={canWrite ? setEffect : undefined}
          empty={{ title: L('No variations waiting'), body: L('Variations being prepared or waiting for the client appear here.') }}
          columns={[
            { key: 'number', label: L('Variation'), id: true },
            { key: 'title', label: L('Title') },
            { key: 'status', label: L('Status'), render: (r) => <Badge tone="warning" label={r.status === "draft" ? L('Draft') : L('Waiting for approval')} /> },
            { key: 'value', label: L('Client value'), align: 'right', render: (r) => money(r.value, cur) },
            { key: 'effect', label: L('Schedule effect'), value: (r) => (r.schedule_task_id ? `${r.task_name ?? 'Task'}${r.extra_days ? ` · +${r.extra_days} days` : ''}` : canWrite ? 'Click to set' : '—') },
          ]} />
      </Card>
      {!!d?.impacts.length && (
        <Card flush title={L('Applied variations')} sub={L('What each approved variation changed.')}>
          <DataTable rows={d.impacts} rowKey={(r) => r.variation_id} maxHeight="none" columns={[
            { key: 'number', label: L('Variation'), id: true, render: (r) => <span>{r.number}<div className="muted small-text">{r.title}</div></span> },
            { key: 'budget_change', label: L('Budget change'), align: 'right', render: (r) => signed(r.budget_change, cur) },
            { key: 'tasks', label: L('Schedule'), value: (r) => (r.tasks.length ? `${r.tasks.length} ${r.tasks.length === 1 ? L('task change') : L('task changes')}` : 'No task linked') },
            { key: 'forecast', label: L('Forecast'), align: 'right', render: (r) => (r.forecast_after != null && r.forecast_before != null ? signed(r.forecast_after - r.forecast_before, cur) : '—') },
            { key: 'applied_at', label: L('Applied'), render: (r) => new Date(r.applied_at).toLocaleDateString() },
          ]} />
        </Card>
      )}
      {d && d.basis !== 'versions' && handEntered}
      {open && <VersionDrawer v={open} projectId={projectId} cur={cur} canWrite={canWrite} canApprove={canApprove} onClose={() => { setOpen(null); q.reload(); }} />}
      {newChange && <TransferModal projectId={projectId} cur={cur} onClose={(saved) => { setNewChange(false); if (saved) q.reload(); }} />}
      {effect && <EffectModal projectId={projectId} v={effect} onClose={(saved) => { setEffect(null); if (saved) q.reload(); }} />}
    </div>
  );
}

function VersionDrawer({ v, projectId, cur, canWrite, canApprove, onClose }: {
  v: BudgetVersion; projectId: string; cur: string; canWrite: boolean; canApprove: boolean; onClose: () => void;
}) {
  const q = useAsync(() => call<{ version: BudgetVersion; lines: BudgetVersionLine[] }>('budget_version_lines_of', { id: v.id }), [v.id], { key: 'budget-version' });
  const { busy, error, run } = useBusy();
  const [reject, setReject] = useState(false);
  void projectId;
  const act = (action: 'submit' | 'approve' | 'reject' | 'delete', note?: string) => run(async () => {
    await write('budget_revision_action', { id: v.id, action, note });
    toast.success(action === 'submit' ? L('Sent to the manager') : action === 'approve' ? L('Budget change approved') : action === 'reject' ? L('Returned') : L('Deleted'));
    onClose();
  });
  const manual = v.source === 'manual';
  const footer = manual ? (
    <div className="row">
      {canWrite && (v.status === 'draft' || v.status === 'rejected') && <>
        <button disabled={busy} onClick={() => void act('delete')}><Trash2 size={14} aria-hidden />{L('Delete')}</button>
        <span className="grow" />
        <button className="primary" disabled={busy} onClick={() => void act('submit')}>{L('Send to manager')}</button></>}
      {canApprove && v.status === 'submitted' && <>
        <span className="grow" />
        <button disabled={busy} onClick={() => setReject(true)}>{L('Return…')}</button>
        <button className="primary" disabled={busy} onClick={() => void act('approve')}>{L('Approve')}</button></>}
    </div>
  ) : undefined;
  return (
    <Drawer size="lg" title={`BUD-${String(v.number).padStart(2, '0')} · ${v.title}`} subtitle={`${L(BUDGET_SOURCE_LABELS[v.source])} · ${L(BUDGET_STATUS_LABELS[v.status])}`} onClose={onClose} footer={footer}>
      <div className="stack">
        <ErrorBanner error={q.error ?? error} />
        {v.note && <p className="mb-0">{v.note}</p>}
        {v.decision_note && <Banner tone="warn">{L('Manager:')}{' '}{v.decision_note}</Banner>}
        <DataTable rows={q.data?.lines ?? []} rowKey={(r) => r.id} loading={!q.data} maxHeight="none" exportName="budget-version-lines" columns={[
          { key: 'item', label: L('BoQ item'), id: true, value: (r) => `${r.item_code} ${r.description}`, render: (r) => <span><strong>{r.item_code}</strong> {r.description}</span> },
          { key: 'category', label: L('Cost type'), render: (r) => L(COST_TYPE_LABELS[r.category]) },
          { key: 'item_qty', label: v.kind === 'original' ? L('Quantity') : L('Qty change'), align: 'right', render: (r) => (Number(r.item_qty) ? `${qty(r.item_qty, r.unit)} ${r.unit ?? ''}` : '—') },
          { key: 'amount', label: L('Amount'), align: 'right', render: (r) => (v.kind === 'original' ? money(r.amount, cur) : signed(Number(r.amount), cur)) },
        ]} />
        <p className="muted small-text mb-0">{L('Total')}{' '}{v.kind === 'original' ? money(v.total, cur) : signed(v.total, cur)}. {v.status === 'approved' ? L('Approved versions are a record and cannot be changed.') : ''}</p>
      </div>
      {reject && <ReasonModal title={L('Return the budget change')} label={L('What needs changing?')} confirm="Return" onClose={() => setReject(false)}
        onSubmit={async (note) => { setReject(false); await act('reject', note); }} />}
    </Drawer>
  );
}

interface TLine { key: string; boq_item_id: string; category: CostType; amount: string }
function TransferModal({ projectId, cur, onClose }: { projectId: string; cur: string; onClose: (saved: boolean) => void }) {
  const boq = useAsync(async () => check(await supabase.from('boq_items').select('id,item_no,description').eq('project_id', projectId).is('deleted_at', null).order('item_no')) as { id: string; item_no: string; description: string }[],
    [projectId], { key: 'boq-items-pick' });
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<TLine[]>([
    { key: crypto.randomUUID(), boq_item_id: '', category: 'material', amount: '' },
    { key: crypto.randomUUID(), boq_item_id: '', category: 'material', amount: '' },
  ]);
  const { busy, error, run } = useBusy();
  const total = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const set = (k: string, p: Partial<TLine>) => setLines(lines.map((l) => (l.key === k ? { ...l, ...p } : l)));
  const save = (submit: boolean) => run(async () => {
    if (!title.trim()) throw new Error('Give the change a title');
    const used = lines.filter((l) => l.boq_item_id && Number(l.amount));
    if (!used.length) throw new Error('Add at least one line with a BoQ item and an amount');
    const r = await write('save_budget_revision', { project_id: projectId, title: title.trim(), note: note.trim() || undefined,
      lines: used.map((l) => ({ boq_item_id: l.boq_item_id, category: l.category, amount: Number(l.amount) })) });
    if (submit) await write('budget_revision_action', { id: String(r.id), action: 'submit' });
    toast.success(submit ? L('Budget change sent to the manager') : L('Draft saved'));
    onClose(true);
  });
  return (
    <Modal size="lg" title={L('New budget transfer')} subtitle={L('Move budget between items or cost types. Use minus for the item that gives budget.')} onClose={() => onClose(false)}
      footer={<div className="row"><span className="grow muted">{L('Net change')}{' '}{signed(total, cur)}</span>
        <button disabled={busy} onClick={() => void save(false)}>{L('Save draft')}</button>
        <button className="primary" disabled={busy} onClick={() => void save(true)}>{L('Send to manager')}</button></div>}>
      <div className="stack">
        <ErrorBanner error={error ?? boq.error} />
        <Field label={L('Title')} required><input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={L('e.g. Move contingency to slab formwork')} /></Field>
        <Field label={L('Reason')}><textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        <table>
          <thead><tr><th>{L('BoQ item')}</th><th>{L('Cost type')}</th><th className="right">{L('Amount (')}{cur})</th><th /></tr></thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={l.key}>
                <td><select value={l.boq_item_id} onChange={(e) => set(l.key, { boq_item_id: e.target.value })} aria-label={`${L('Line')} ${i + 1} ${L('BoQ item')}`}>
                  <option value="">{L('Choose…')}</option>{(boq.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.item_no} — {b.description.slice(0, 50)}</option>)}</select></td>
                <td><select value={l.category} onChange={(e) => set(l.key, { category: e.target.value as CostType })} aria-label={`${L('Line')} ${i + 1} ${L('cost type')}`}>
                  {COST_TYPES.map((c) => <option key={c} value={c}>{L(COST_TYPE_LABELS[c])}</option>)}</select></td>
                <td className="right"><input type="number" step="any" className="num-input" value={l.amount} onChange={(e) => set(l.key, { amount: e.target.value })} aria-label={`${L('Line')} ${i + 1} ${L('amount')}`} /></td>
                <td><button className="icon-btn" aria-label={`${L('Remove line')} ${i + 1}`} onClick={() => setLines(lines.filter((x) => x.key !== l.key))}><Trash2 size={14} /></button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <div><button className="small" onClick={() => setLines([...lines, { key: crypto.randomUUID(), boq_item_id: '', category: 'material', amount: '' }])}><Plus size={14} aria-hidden />{L('Add line')}</button></div>
      </div>
    </Modal>
  );
}

function EffectModal({ projectId, v, onClose }: { projectId: string; v: PendingVariation; onClose: (saved: boolean) => void }) {
  const tasks = useAsync(async () => {
    const s = check(await supabase.from('schedules').select('id').eq('project_id', projectId).eq('status', 'active')) as { id: string }[];
    if (!s.length) return [];
    return fetchAll<{ id: string; name: string; wbs: string | null }>((a, b) => supabase.from('schedule_tasks').select('id,name,wbs')
      .eq('schedule_id', s[0].id).eq('is_summary', false).is('deleted_at', null).order('sort_order').range(a, b));
  }, [projectId], { key: 'variation-tasks' });
  const [task, setTask] = useState(v.schedule_task_id ?? '');
  const [days, setDays] = useState(v.extra_days?.toString() ?? '');
  const { busy, error, run } = useBusy();
  const save = () => run(async () => {
    await write('set_variation_schedule_effect', { variation_id: v.id, schedule_task_id: task || null, extra_days: days ? Number(days) : null });
    toast.success(L('Schedule effect saved — it is applied when the variation is approved'));
    onClose(true);
  });
  return (
    <Modal title={`${L('Schedule effect of')} ${v.number}`} subtitle={v.title} onClose={() => onClose(false)}
      footer={<div className="row"><span className="grow" /><button onClick={() => onClose(false)}>{L('Cancel')}</button><button className="primary" disabled={busy} onClick={() => void save()}>{L('Save')}</button></div>}>
      <div className="stack">
        <ErrorBanner error={error ?? tasks.error} />
        <p className="muted mb-0">{L('Quantity changes to existing BoQ items go to the tasks that already deliver them. Choose a task for new items and for extra days.')}</p>
        <Field label={L('Task')}>
          <select value={task} onChange={(e) => setTask(e.target.value)}>
            <option value="">{L('No task')}</option>{(tasks.data ?? []).map((t) => <option key={t.id} value={t.id}>{t.wbs ? `${t.wbs} ` : ''}{t.name}</option>)}
          </select>
        </Field>
        <Field label={L('Extra days')} hint={L('Lengthens the task when the variation is approved. Use minus to shorten.')}><input type="number" step={1} value={days} onChange={(e) => setDays(e.target.value)} disabled={!task} /></Field>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Variances
// ---------------------------------------------------------------------------
export function VariancesView({ projectId, cur }: { projectId: string; cur: string }) {
  const q = useAsync(() => call<CostVariances>('cost_variances', { project_id: projectId }), [projectId], { key: 'cost-variances' });
  const [open, setOpen] = useState<VarianceRow | null>(null);
  const d = q.data;
  const main = (r: VarianceRow) => {
    const best = VARIANCE_PARTS.map((k) => [k, r[k]] as const).filter(([k]) => k !== 'other').sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0];
    return best && Math.abs(best[1]) >= 0.5 ? `${L(VARIANCE_LABELS[best[0]])} ${signed(best[1], cur)}` : '—';
  };
  return (
    <div className="stack">
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <div className="kpis">
        {VARIANCE_PARTS.map((k) => <Kpi key={k} compact label={L(VARIANCE_LABELS[k])} value={d ? signed(d.totals[k], cur) : '—'} loading={!d} hint={L(VARIANCE_HINTS[k])}
          status={d && d.totals[k] > 0.5 ? 'warning' : undefined} />)}
      </div>
      {d && !d.has_norms && <Banner tone="info">{L('Price, quantity and productivity need the rate build-up of a frozen estimate. Until then the difference shows under Other.')}</Banner>}
      <Card flush title={L('Why items are over or under')} sub={L('Over / under = spent − budget value of the work done. Plus means overspent.')}>
        <DataTable rows={d?.rows ?? []} rowKey={(r) => r.boq_item_id} loading={!d} onRowClick={setOpen} exportName="cost-variances" stickyFirst
          empty={{ title: L('No cost or progress yet'), body: L('Variances appear once work is done or cost is recorded against BoQ items.') }}
          columns={[
            { key: 'item', label: L('BoQ item'), id: true, value: (r) => `${r.item_code} ${r.description}`, render: (r) => <span><strong>{r.item_code}</strong> {r.description}</span> },
            { key: 'earned', label: L('Budget value of work done'), align: 'right', render: (r) => money(r.earned, cur) },
            { key: 'actual', label: L('Spent'), align: 'right', render: (r) => money(r.actual, cur) },
            { key: 'variance', label: L('Over / under'), align: 'right', render: (r) => <span className={overTone(r.variance)}>{signed(r.variance, cur)}</span> },
            { key: 'main', label: L('Main cause'), value: main },
            ...VARIANCE_PARTS.map((k) => ({ key: k, label: L(VARIANCE_LABELS[k]), align: 'right' as const, hidden: true, render: (r: VarianceRow) => signed(r[k], cur) })),
          ]} />
      </Card>
      {open && <VarianceDrawer projectId={projectId} r={open} cur={cur} onClose={() => setOpen(null)} />}
    </div>
  );
}

function VarianceDrawer({ projectId, r, cur, onClose }: { projectId: string; r: VarianceRow; cur: string; onClose: () => void }) {
  const nav = useNavigate();
  const q = useAsync(() => call<VarianceDetail>('cost_variance_detail', { project_id: projectId, boq_item_id: r.boq_item_id }), [r.boq_item_id], { key: 'cost-variance-detail' });
  const max = useMemo(() => Math.max(1, ...VARIANCE_PARTS.map((k) => Math.abs(r[k]))), [r]);
  const openSource = (a: VarianceDetail['actual'][number]) => {
    if (a.source_type === 'custody') nav('/custody');
    else if (a.source_type === 'cost_entry') nav('/costs');
    else nav('/store');
  };
  return (
    <Drawer size="lg" title={`${r.item_code} ${r.description}`} subtitle={`${L('Over / under')} ${signed(r.variance, cur)} · ${qty(r.done_qty, r.unit)} ${r.unit ?? ''} ${L('done')}`} onClose={onClose}>
      <div className="stack">
        <ErrorBanner error={q.error} />
        <Card title={L('Where the difference comes from')}>
          <div className="stack">
            {VARIANCE_PARTS.map((k) => (
              <div key={k} className="row" title={L(VARIANCE_HINTS[k])}>
                <span style={{ width: 130 }}>{L(VARIANCE_LABELS[k])}</span>
                <span className="grow"><span style={{ display: 'inline-block', height: 8, borderRadius: 4, width: `${(100 * Math.abs(r[k])) / max}%`, background: r[k] > 0 ? 'var(--danger)' : 'var(--success)' }} /></span>
                <span className={`right ${overTone(r[k]) ?? ''}`} style={{ width: 140 }}>{signed(r[k], cur)}</span>
              </div>
            ))}
          </div>
        </Card>
        <Card flush title={L('Cost recorded')} sub={L('Click a line to open where it was recorded.')}>
          <DataTable rows={q.data?.actual ?? []} rowKey={(a) => `${a.source_type}:${a.source_id}:${a.amount}`} loading={!q.data} maxHeight="none" onRowClick={openSource}
            empty={L('No cost recorded against this item.')} exportName="variance-sources" columns={[
              { key: 'date', label: L('Date'), id: true, value: (a) => a.date ?? '' },
              { key: 'what', label: L('What'), value: (a) => `${L(COST_TYPE_LABELS[a.category])}${a.material ? ` · ${a.material}` : ''}${a.flag === 'waste' ? ' · waste / damage' : ''}` },
              { key: 'ref', label: L('Record'), value: (a) => a.ref ?? (a.source_type === 'custody' ? 'Site custody' : 'Store') },
              { key: 'qty', label: L('Quantity'), align: 'right', render: (a) => (a.qty != null ? `${qty(a.qty, a.uom)} ${a.uom ?? ''}` : '—') },
              { key: 'amount', label: L('Amount'), align: 'right', render: (a) => money(a.amount, cur) },
            ]} />
        </Card>
        {!!q.data?.rework.length && (
          <Card flush title={L('Rework (NCRs)')}>
            <DataTable rows={q.data.rework} rowKey={(x) => `${x.ncr_id}:${x.amount}:${x.date}`} maxHeight="none" onRowClick={(x) => nav(`/quality/ncr/${x.ncr_id}`)} columns={[
              { key: 'number', label: 'NCR', id: true },
              { key: 'description', label: L('What'), value: (x) => x.description ?? x.cost_type },
              { key: 'amount', label: L('Amount'), align: 'right', render: (x) => money(x.amount, cur) },
            ]} />
          </Card>
        )}
        {!!q.data?.norms.length && (
          <Card flush title={L('Estimate allowance per unit')}>
            <DataTable rows={q.data.norms} rowKey={(n) => `${n.kind}:${n.material ?? ''}`} maxHeight="none" columns={[
              { key: 'kind', label: L('Resource'), id: true, value: (n) => `${n.kind[0].toUpperCase()}${n.kind.slice(1)}${n.material ? ` · ${n.material}` : ''}` },
              { key: 'factor', label: L('Per unit'), align: 'right', render: (n) => num(n.factor, 3) },
              { key: 'rate', label: L('Rate'), align: 'right', render: (n) => money(n.rate, cur) },
            ]} />
          </Card>
        )}
        {q.data && !q.data.actual.length && !q.data.rework.length && <Empty inline>{L('No records yet.')}</Empty>}
      </div>
    </Drawer>
  );
}
