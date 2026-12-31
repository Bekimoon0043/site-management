// Baselines (performance measurement baseline): propose (set_baseline) → approve / reject (approve_baseline), with history.
import { useState } from 'react';
import { Flag, Plus } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { useAsync, type Lookups } from '../../lib/hooks';
import { date, dateTime, money, num } from '../../lib/format';
import type { BaselineCostSource } from '../../lib/contract-schedule';
import { Badge, Banner, Card, DataTable, ErrorBanner, Field, Modal, ReasonModal, toast, useBusy } from '../ui';
import { BASELINE_APPROVE_ROLES, SCHEDULE_EDIT_ROLES, loadBaselines, schedRpc, todayStr, type BaselineRow, type SchedHeader } from './data';

import { L as tx } from '../../lib/i18n';
const COST_SOURCES: { value: BaselineCostSource; label: string; hint: string }[] = [
  { value: 'value', get label() { return tx('Contract value (BoQ × rate)'); }, get hint() { return tx('Budget = linked BoQ quantity × rate'); } },
  { value: 'value_less_margin', get label() { return tx('Contract value less margin'); }, get hint() { return tx('Uses the project margin setting'); } },
  { value: 'budget_lines', get label() { return tx('Cost budget lines'); }, get hint() { return tx('Spreads the cost budget over linked tasks'); } },
  { value: 'msp_baseline_cost', get label() { return tx('MS Project baseline cost'); }, get hint() { return tx('Cost stored in the MS Project baseline'); } },
];

export function BaselinePanel({ schedule, L, hasFileBaseline }: { schedule: SchedHeader; L: Lookups; hasFileBaseline: boolean }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const me = auth.session?.user.id;
  const canPropose = !!role && SCHEDULE_EDIT_ROLES.includes(role);
  const canApprove = !!role && BASELINE_APPROVE_ROLES.includes(role);
  const q = useAsync(() => loadBaselines(schedule.id), [schedule.id], { key: 'sched-baselines' });
  const [adding, setAdding] = useState(false);
  const [rejecting, setRejecting] = useState<BaselineRow | null>(null);
  const { busy, error, run } = useBusy();
  const rows = q.data ?? [];
  const pending = rows.find((b) => b.status === 'proposed');
  const approved = rows.find((b) => b.status === 'approved');

  const approve = (b: BaselineRow) => void run(async () => {
    await schedRpc('approve_baseline', { baseline_id: b.id, approve: true });
    toast.success(`${tx('Baseline')} ${b.baseline_no} “${b.name}” approved — earned value now measures against it`);
  });

  return (
    <div className="stack">
      <Banner tone="info">
        {tx('The baseline is the plan progress is measured against (planned value, “days behind”). An office engineer proposes it; a coordinator or manager approves it.')}
        {approved ? <> {tx('In force:')}{' '}<b>#{approved.baseline_no} {approved.name}</b> since {date(approved.effective_from)}.</> : <> {tx('No baseline is approved yet — the file\'s own baseline dates are shown until then.')}</>}
      </Banner>
      <ErrorBanner error={error ?? q.error} onRetry={q.reload} />
      {pending && (
        <Card title={<><Flag size={16} aria-hidden /> {tx('Waiting for approval: #')}{pending.baseline_no} {pending.name}</>}
          sub={`${pending.task_count} ${tx('tasks · proposed by')} ${L.person(pending.proposed_by)} ${dateTime(pending.proposed_at)}${pending.reason ? ` · “${pending.reason}”` : ''}`}
          actions={canApprove && (pending.proposed_by !== me || role === 'admin') ? <>
            <button disabled={busy} onClick={() => setRejecting(pending)}>{tx('Reject…')}</button>
            <button className="primary" disabled={busy} onClick={() => approve(pending)}>{busy && <span className="spinner" />}{tx('Approve baseline')}</button>
          </> : undefined}>
          <p className="muted mb-0">{canApprove ? (pending.proposed_by === me && role !== 'admin' ? tx('You proposed this baseline — another coordinator or manager must approve it.') : tx('Approving replaces the baseline in force for every task.')) : tx('A coordinator or manager approves it from the Approvals inbox.')}</p>
        </Card>
      )}
      <Card title={tx('Baseline history')} flush actions={canPropose && <button onClick={() => setAdding(true)} disabled={!!pending} title={pending ? tx('A proposed baseline is still waiting for approval') : undefined}><Plus size={14} />{tx('Propose baseline')}</button>}>
        <DataTable rows={rows} loading={!q.data} maxHeight="none" rowKey={(b) => b.id}
          empty={{ title: tx('No baselines yet'), body: hasFileBaseline ? tx('Propose one from the baseline saved in the MS Project file.') : tx('Propose one from the current plan to start measuring progress.') }}
          columns={[
            { key: 'baseline_no', label: '#', id: true, render: (b) => `BL-${b.baseline_no}` },
            { key: 'name', label: tx('Name') },
            { key: 'status', label: tx('Status'), render: (b) => <Badge value={b.status === 'proposed' ? 'pending' : b.status} label={b.status === 'proposed' ? tx('Proposed') : undefined} /> },
            { key: 'source', label: tx('From'), render: (b) => (b.source === 'msp_baseline' ? `${tx('MS Project baseline')} ${b.msp_baseline_number ?? 0}` : tx('Current plan')) },
            { key: 'effective_from', label: tx('Effective'), render: (b) => date(b.effective_from) },
            { key: 'task_count', label: tx('Tasks'), align: 'right', render: (b) => num(b.task_count, 0) },
            { key: 'reason', label: tx('Reason'), render: (b) => b.reason ?? '' },
            { key: 'proposed_by', label: tx('Proposed'), value: (b) => `${L.person(b.proposed_by)} ${b.proposed_at}`, render: (b) => <>{L.person(b.proposed_by)}<div className="muted xs-text">{dateTime(b.proposed_at)}</div></> },
            { key: 'approved_by', label: tx('Decided'), value: (b) => (b.approved_by ? `${L.person(b.approved_by)} ${b.approved_at}` : ''),
              render: (b) => (b.approved_by ? <>{L.person(b.approved_by)}<div className="muted xs-text">{dateTime(b.approved_at)}{b.decision_comment ? ` · ${b.decision_comment}` : ''}</div></> : '') },
          ]} />
      </Card>
      {adding && <ProposeModal schedule={schedule} first={!rows.some((b) => b.status === 'approved' || b.status === 'superseded')} hasFileBaseline={hasFileBaseline} onClose={() => setAdding(false)} />}
      {rejecting && (
        <ReasonModal title={`Reject baseline #${rejecting.baseline_no}`} label={tx('Why is it rejected?')} confirm="Reject baseline" danger onClose={() => setRejecting(null)}
          onSubmit={async (text) => {
            await schedRpc('approve_baseline', { baseline_id: rejecting.id, approve: false, comment: text });
            toast.success(`${tx('Baseline')} ${rejecting.baseline_no} ${tx('rejected')}`);
            setRejecting(null);
          }} />
      )}
    </div>
  );
}

function ProposeModal({ schedule, first, hasFileBaseline, onClose }: { schedule: SchedHeader; first: boolean; hasFileBaseline: boolean; onClose: () => void }) {
  const auth = useAuth();
  const [name, setName] = useState(first ? 'Contract baseline' : '');
  const [source, setSource] = useState<'msp_baseline' | 'current_plan'>(hasFileBaseline ? 'msp_baseline' : 'current_plan');
  const [bn, setBn] = useState('0');
  const [eff, setEff] = useState(schedule.status_date ?? (first ? schedule.planned_start ?? todayStr() : todayStr()));
  const [reason, setReason] = useState('');
  const [cost, setCost] = useState<BaselineCostSource>('value');
  const { busy, error, setError, run } = useBusy();
  const submit = () => {
    if (!first && !reason.trim()) { setError(tx('A re-baseline needs a reason (e.g. approved change order or recovery programme).')); return; }
    void run(async () => {
      const r = await schedRpc('set_baseline', {
        id: crypto.randomUUID(), schedule_id: schedule.id, name: name.trim() || undefined, source,
        msp_baseline_number: source === 'msp_baseline' ? Number(bn) : undefined, effective_from: eff || undefined,
        reason: reason.trim() || undefined, cost_source: auth.canSeePrices ? cost : undefined,
      });
      const nofile = Number(r.without_file_baseline ?? 0);
      toast.success(`${tx('Baseline')} ${r.baseline_no} ${tx('proposed for')} ${num(r.tasks, 0)} tasks${nofile ? ` (${nofile} ${tx('without a file baseline used their current dates)')}` : ''}${r.bac_value != null ? ` · ${tx('budget')} ${money(r.bac_value, schedule.currency_code)}` : ''} — ${tx('waiting for approval')}`);
      onClose();
    });
  };
  return (
    <Modal title={first ? tx('Propose the first baseline') : tx('Propose a re-baseline')} onClose={onClose} size="md"
      footer={<><button onClick={onClose}>{tx('Cancel')}</button><button className="primary" disabled={busy} onClick={submit}>{busy && <span className="spinner" />}{tx('Propose baseline')}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={tx('Name')} wide><input value={name} onChange={(e) => setName(e.target.value)} placeholder={first ? tx('Contract baseline') : tx('Re-baseline after change order 3')} data-autofocus /></Field>
        <Field label={tx('Take the dates from')} wide>
          <select value={source} onChange={(e) => setSource(e.target.value as typeof source)}>
            <option value="msp_baseline" disabled={!hasFileBaseline}>{tx('The baseline saved in the MS Project file')}{hasFileBaseline ? '' : tx(' (none in this file)')}</option>
            <option value="current_plan">{tx('The current plan dates')}</option>
          </select>
        </Field>
        {source === 'msp_baseline' && (
          <Field label={tx('MS Project baseline')}>
            <select value={bn} onChange={(e) => setBn(e.target.value)}>{Array.from({ length: 11 }, (_, i) => <option key={i} value={i}>{i === 0 ? 'Baseline' : `Baseline ${i}`}</option>)}</select>
          </Field>
        )}
        <Field label={tx('Effective from')}><input type="date" value={eff} onChange={(e) => setEff(e.target.value)} /></Field>
        {auth.canSeePrices && (
          <Field label={tx('Budget basis')} wide hint={COST_SOURCES.find((c) => c.value === cost)?.hint}>
            <select value={cost} onChange={(e) => setCost(e.target.value as BaselineCostSource)}>{COST_SOURCES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</select>
          </Field>
        )}
        <Field label={tx('Reason')} wide required={!first} hint={first ? tx('Optional for the first baseline') : tx('Required: approved change order, recovery programme…')}>
          <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}
