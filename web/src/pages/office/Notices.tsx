// /notices — contractual notice register (spec M24): every notice sent or received under the contract, its deadline,
// delivery evidence and response. EOT claims appear here automatically (their notice is sent from the claim).
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Plus, Settings2 } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { supabase, fetchAll } from '../../lib/supabase';
import { useAsync, useLookups } from '../../lib/hooks';
import { invalidateAfterWrite } from '../../lib/query';
import { date } from '../../lib/format';
import {
  NOTICE_DELIVERY_LABELS, NOTICE_ROLES, NOTICE_SOURCE_LABELS, NOTICE_STATUS_LABELS, NOTICE_TYPE_LABELS, SENIOR_NOTICE_TYPES, noticeNext,
  type ContractNotice, type NoticeDelivery, type NoticeDirection, type NoticePeriod, type NoticeStatus, type NoticeType, type RpcMapNotices,
} from '../../lib/contract-notices';
import {
  Badge, Banner, Card, DataTable, Drawer, ErrorBanner, Field, Kpi, Modal, Page, ReasonModal, Tabs, toast, useBusy, type Tone,
} from '../../components/ui';
import { Attachments } from '../../components/Attachments';
import { todayEat } from '../../components/office/data';
import '../../components/office/office.css';

import { L } from '../../lib/i18n';
type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
async function noticeRpc<N extends keyof RpcMapNotices>(name: N, payload: DistOmit<RpcMapNotices[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}
const loadNotices = (projectId: string) => fetchAll<ContractNotice>((a, b) => supabase.from('v_contract_notices').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));
const loadPeriods = async (projectId: string) => {
  const { data, error } = await supabase.rpc('notice_periods_for', { p_project: projectId });
  if (error) throw new Error(error.message);
  return (data ?? []) as NoticePeriod[];
};

const STATUS_TONE: Record<NoticeStatus, Tone> = {
  draft: 'neutral', issued: 'info', acknowledged: 'info', responded: 'primary', closed: 'success', time_barred: 'danger',
};
const VIEWS = ['action', 'open', 'all'] as const;
type View = (typeof VIEWS)[number];
const TYPES = Object.keys(NOTICE_TYPE_LABELS) as NoticeType[];

const canEdit = (role: string | undefined) => !!role && (NOTICE_ROLES as readonly string[]).includes(role);
const canSenior = (role: string | undefined) => role === 'coordinator' || role === 'manager' || role === 'admin';

function DueCell({ n }: { n: ContractNotice }) {
  if (n.status === 'draft' && n.deadline) {
    const d = n.days_left ?? 0;
    return <span>{date(n.deadline)}<div className={`small-text ${n.is_overdue ? 'nt-bad' : d <= 3 ? 'nt-warn' : 'muted'}`}>
      {n.is_overdue ? `${-d} day${d === -1 ? '' : 's'} ${L('late')}` : d === 0 ? L('today') : `${d} ${d === 1 ? L('day') : L('days')} ${L('left')}`}</div></span>;
  }
  if ((n.status === 'issued' || n.status === 'acknowledged') && n.response_due) {
    return <span>{date(n.response_due)}<div className={`small-text ${n.response_overdue ? 'nt-bad' : 'muted'}`}>{n.response_overdue ? L('response overdue') : L('response due')}</div></span>;
  }
  return <span className="muted">—</span>;
}

export function Notices() {
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const q = useAsync(() => loadNotices(projectId), [projectId], { key: 'contract-notices' });
  const [view, setView] = useState<View>('action');
  const [type, setType] = useState<NoticeType | ''>('');
  const [open, setOpen] = useState<ContractNotice | 'new' | null>(null);
  const [periods, setPeriods] = useState(false);
  const rows = q.data ?? [];
  const needsAction = (n: ContractNotice) => n.status === 'draft' || n.response_overdue || (n.direction === 'incoming' && ['issued', 'acknowledged'].includes(n.status));
  const shown = useMemo(() => rows
    .filter((n) => (view === 'all' ? true : view === 'open' ? !['closed', 'time_barred'].includes(n.status) : needsAction(n)))
    .filter((n) => !type || n.notice_type === type)
    .sort((a, b) => (a.is_overdue === b.is_overdue ? (a.deadline ?? a.response_due ?? '9').localeCompare(b.deadline ?? b.response_due ?? '9') : a.is_overdue ? -1 : 1)),
  [rows, view, type]);
  const overdue = rows.filter((n) => n.is_overdue).length;
  const dueWeek = rows.filter((n) => n.status === 'draft' && !n.is_overdue && n.days_left != null && n.days_left <= 7).length;
  const awaiting = rows.filter((n) => ['issued', 'acknowledged'].includes(n.status)).length;
  const late = rows.filter((n) => n.issued_late).length;

  return (
    <Page title={L('Notices & deadlines')} subtitle={L('Every notice sent or received under the contract, with the date it must go out and the reply it is waiting for')}
      actions={<>
        {canSenior(role) && <button onClick={() => setPeriods(true)}><Settings2 size={14} aria-hidden />{L('Notice periods')}</button>}
        {canEdit(role) && <button className="primary" onClick={() => setOpen('new')}><Plus size={14} aria-hidden />{L('New notice')}</button>}
      </>}>
      <div className="stack">
        <div className="kpis">
          <Kpi label={L('Past the deadline')} value={overdue} status={overdue ? 'danger' : undefined} hint={L('not issued in time')} loading={!q.data} />
          <Kpi label={L('Due this week')} value={dueWeek} status={dueWeek ? 'warning' : undefined} hint={L('still to issue')} loading={!q.data} />
          <Kpi label={L('Waiting for a response')} value={awaiting} loading={!q.data} />
          <Kpi label={L('Issued late')} value={late} hint={L('recorded on the notice')} loading={!q.data} />
        </div>
        <ErrorBanner error={q.error} onRetry={q.reload} />
        <Card flush title={L('Notice register')}
          actions={<div className="row">
            <select aria-label={L('Notice type')} value={type} onChange={(e) => setType(e.target.value as NoticeType | '')}>
              <option value="">{L('All types')}</option>
              {TYPES.map((t) => <option key={t} value={t}>{L(NOTICE_TYPE_LABELS[t])}</option>)}
            </select>
            <Tabs variant="segmented" value={view} onChange={setView} tabs={[{ key: 'action', label: L('Needs action') }, { key: 'open', label: L('Open') }, { key: 'all', label: L('All') }]} />
          </div>}>
          <DataTable rows={shown} rowKey={(n) => n.id} loading={!q.data} onRowClick={(n) => setOpen(n)} exportName="contract-notices"
            empty={{ title: view === 'action' ? L('Nothing needs action') : L('No notices yet'),
              body: L('Record a notice as soon as an event happens: the register works out the deadline from the notice period and reminds the owner.') }}
            columns={[
              { key: 'number', label: L('No.'), id: true },
              { key: 'title', label: L('Notice'), render: (n) => <span><b>{n.title}</b><div className="muted small-text">{n.direction === 'incoming' ? `${L('From')} ${n.sender ?? L('the other party')}` : `${L('To')} ${n.recipient ?? '—'}`}</div></span> },
              { key: 'notice_type', label: L('Type'), value: (n) => n.type_label, render: (n) => n.type_label },
              { key: 'due', label: L('Deadline'), value: (n) => n.deadline ?? n.response_due ?? '', render: (n) => <DueCell n={n} /> },
              { key: 'status', label: L('Status'), value: (n) => L(NOTICE_STATUS_LABELS[n.status]), render: (n) => <span>
                <Badge tone={n.is_overdue ? 'danger' : STATUS_TONE[n.status]} label={L(NOTICE_STATUS_LABELS[n.status])} icon={null} />
                {n.issued_late && <div className="small-text nt-bad">{L('issued late')}</div>}</span> },
              { key: 'next', label: L('Next'), value: (n) => noticeNext(n), render: (n) => <span className="small-text">{noticeNext(n) || '—'}</span> },
            ]} />
        </Card>
      </div>
      {open && <NoticeDrawer key={open === 'new' ? 'new' : open.id} projectId={projectId} notice={open === 'new' ? null : open}
        onClose={() => { setOpen(null); q.reload(); }} />}
      {periods && <PeriodsModal projectId={projectId} onClose={() => { setPeriods(false); q.reload(); }} />}
    </Page>
  );
}

function NoticeDrawer({ projectId, notice, onClose }: { projectId: string; notice: ContractNotice | null; onClose: () => void }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const lk = useLookups(projectId);
  const fromEot = !!notice?.eot_claim_id;
  const editable = canEdit(role) && !fromEot && (!notice || notice.status === 'draft' || (notice.direction === 'incoming' && notice.status === 'issued'));
  const [f, setF] = useState({
    notice_type: notice?.notice_type ?? 'delay' as NoticeType, direction: notice?.direction ?? 'outgoing' as NoticeDirection,
    title: notice?.title ?? '', description: notice?.description ?? '', event_date: notice?.event_date ?? todayEat(),
    discovered_on: notice?.discovered_on ?? '', sender: notice?.sender ?? '', recipient: notice?.recipient ?? '',
    reference: notice?.reference ?? '', signatory: notice?.signatory ?? '', delivery_method: (notice?.delivery_method ?? '') as NoticeDelivery | '',
    owner_id: notice?.owner_id ?? auth.profile?.id ?? '', issued_on: notice?.issued_on ?? todayEat(),
  });
  const [issue, setIssue] = useState({ issued_on: todayEat(), reference: notice?.reference ?? '', delivery_method: (notice?.delivery_method ?? 'letter') as NoticeDelivery,
    signatory: notice?.signatory ?? '' });
  const [resp, setResp] = useState({ responded_on: todayEat(), response_ref: '', note: '' });
  const [reason, setReason] = useState<'close' | 'time_bar' | 'reopen' | null>(null);
  const { busy, error, run } = useBusy();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const people = lk.data?.profiles ?? [];

  const save = () => void run(async () => {
    const r = await noticeRpc('save_contract_notice', {
      id: notice?.id ?? crypto.randomUUID(), project_id: projectId, notice_type: f.notice_type, direction: f.direction, title: f.title,
      description: f.description || undefined, event_date: f.event_date || undefined, discovered_on: f.discovered_on || undefined,
      sender: f.sender || undefined, recipient: f.recipient || undefined, reference: f.reference || undefined, signatory: f.signatory || undefined,
      delivery_method: f.delivery_method || undefined, owner_id: f.owner_id || undefined,
      issued_on: f.direction === 'incoming' ? f.issued_on || undefined : undefined,
    });
    toast.success(`${String(r.number)} saved${r.deadline ? ` — ${L('deadline')} ${date(String(r.deadline))}` : ''}`);
    onClose();
  });
  const act = (action: 'issue' | 'acknowledge' | 'respond', extra: Record<string, unknown> = {}) => void run(async () => {
    const r = await noticeRpc('contract_notice_action', { notice_id: notice!.id, action, ...extra });
    toast.success(action === 'issue' ? (r.issued_late ? L('Issued — recorded as after the deadline') : L('Issued')) : action === 'acknowledge' ? L('Acknowledgement recorded') : L('Response recorded'));
    onClose();
  });
  const n = notice;
  const seniorOnly = n && SENIOR_NOTICE_TYPES.includes(n.notice_type) && !canSenior(role);

  return (
    <Drawer size="lg" onClose={onClose} title={n ? `${n.number} · ${n.title}` : L('New notice')}
      subtitle={n ? <span className="row"><Badge tone={n.is_overdue ? 'danger' : STATUS_TONE[n.status]} label={L(NOTICE_STATUS_LABELS[n.status])} icon={null} />
        <span className="muted small-text">{noticeNext(n)}</span></span> : L('Record it when the event happens — the deadline is worked out for you')}
      footer={editable ? <><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !f.title.trim()} onClick={save}>{busy && <span className="spinner" />}{L('Save')}</button></> : undefined}>
      <div className="stack">
        <ErrorBanner error={error} />
        {fromEot && <Banner tone="info">{L('This notice follows')}{' '}<Link to="/office#claims">{L('the EOT claim')}</Link>. Send the notice and record the decision on the claim; acknowledgement and response can be recorded here.</Banner>}
        {n?.is_overdue && <Banner tone="error">{L('The deadline was')}{' '}{date(n.deadline)}. Issue it now (it will be recorded as late) or, if it can no longer be given, mark it time-barred.</Banner>}
        {n?.closed_reason && <Banner tone="info">{n.status === 'time_barred' ? L('Time-barred') : L('Note')}: {n.closed_reason}</Banner>}

        {editable ? (
          <div className="form-grid">
            <Field label={L('Type')}><select value={f.notice_type} onChange={set('notice_type')}>{TYPES.filter((t) => t !== 'eot').map((t) => <option key={t} value={t}>{L(NOTICE_TYPE_LABELS[t])}</option>)}</select></Field>
            <Field label={L('Direction')}><select value={f.direction} onChange={set('direction')} disabled={!!n}>
              <option value="outgoing">{L('We send it')}</option><option value="incoming">{L('We received it')}</option></select></Field>
            <Field label={L('Title')} wide><input value={f.title} onChange={set('title')} placeholder={L('e.g. Late possession of Block B')} autoFocus={!n} /></Field>
            <Field label={L('Event date')} hint={L('When it happened')}><input type="date" value={f.event_date} max={todayEat()} onChange={set('event_date')} /></Field>
            <Field label={L('Discovered on')} hint={L('If you learned of it later')}><input type="date" value={f.discovered_on} max={todayEat()} onChange={set('discovered_on')} /></Field>
            {f.direction === 'incoming'
              ? <><Field label={L('From')}><input value={f.sender} onChange={set('sender')} placeholder={L('e.g. MH Engineering (Engineer)')} /></Field>
                  <Field label={L('Received on')}><input type="date" value={f.issued_on} max={todayEat()} onChange={set('issued_on')} /></Field></>
              : <Field label={L('To')}><input value={f.recipient} onChange={set('recipient')} placeholder={L('e.g. MH Engineering (Engineer)')} /></Field>}
            <Field label={L('Their / our reference')}><input value={f.reference} onChange={set('reference')} placeholder={L('e.g. LTR/APT/044')} /></Field>
            <Field label={L('Owner')} hint={L('Gets the reminders')}><select value={f.owner_id} onChange={set('owner_id')}>
              <option value="">—</option>{people.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select></Field>
            <Field label={L('What happened / what is notified')} wide><textarea rows={3} value={f.description} onChange={set('description')} /></Field>
          </div>
        ) : n && (
          <dl className="kv">
            <dt>{L('Type')}</dt><dd>{n.type_label} · {n.direction === 'incoming' ? L('received') : L('sent by us')}</dd>
            <dt>{L('Event')}</dt><dd>{date(n.event_date) || '—'}{n.discovered_on ? ` ${L('(discovered')} ${date(n.discovered_on)})` : ''}</dd>
            <dt>{L('Deadline')}</dt><dd>{n.deadline ? `${date(n.deadline)} · ${n.notice_days} ${L('days')}` : '—'}</dd>
            <dt>{n.direction === 'incoming' ? L('From') : L('To')}</dt><dd>{(n.direction === 'incoming' ? n.sender : n.recipient) ?? '—'}</dd>
            <dt>{n.direction === 'incoming' ? L('Received') : L('Issued')}</dt><dd>{n.issued_on ? `${date(n.issued_on)}${n.delivery_method ? ` · ${L(NOTICE_DELIVERY_LABELS[n.delivery_method])}` : ''}${n.reference ? ` · ${n.reference}` : ''}` : '—'}
              {n.issued_late && <span className="nt-bad"> {L('(after the deadline)')}</span>}</dd>
            {n.signatory && <><dt>{L('Signed by')}</dt><dd>{n.signatory}</dd></>}
            <dt>{L('Response due')}</dt><dd>{date(n.response_due) || '—'}</dd>
            {n.responded_on && <><dt>{L('Response')}</dt><dd>{date(n.responded_on)}{n.response_ref ? ` · ${n.response_ref}` : ''}{n.response_note ? ` — ${n.response_note}` : ''}</dd></>}
            {n.source_type && <><dt>{L('Comes from')}</dt><dd>{L(NOTICE_SOURCE_LABELS[n.source_type])}</dd></>}
            <dt>{L('Owner')}</dt><dd>{n.owner_name ?? '—'}</dd>
            {n.description && <><dt>{L('Details')}</dt><dd>{n.description}</dd></>}
          </dl>
        )}

        {n && canEdit(role) && n.status === 'draft' && !fromEot && (
          <Card title={L('Issue the notice')} sub={seniorOnly ? L('A claim, EOT, suspension or termination notice is issued by the coordinator or manager.') : L('Record when and how it went out — keep the stamped copy or email as evidence below.')}>
            <fieldset disabled={!!seniorOnly} className="form-grid" style={{ border: 0, padding: 0, margin: 0 }}>
              <Field label={L('Issued on')}><input type="date" value={issue.issued_on} max={todayEat()} onChange={(e) => setIssue({ ...issue, issued_on: e.target.value })} /></Field>
              <Field label={L('How')}><select value={issue.delivery_method} onChange={(e) => setIssue({ ...issue, delivery_method: e.target.value as NoticeDelivery })}>
                {(Object.keys(NOTICE_DELIVERY_LABELS) as NoticeDelivery[]).map((d) => <option key={d} value={d}>{L(NOTICE_DELIVERY_LABELS[d])}</option>)}</select></Field>
              <Field label={L('Letter reference')}><input value={issue.reference} onChange={(e) => setIssue({ ...issue, reference: e.target.value })} /></Field>
              <Field label={L('Signed by')}><input value={issue.signatory} onChange={(e) => setIssue({ ...issue, signatory: e.target.value })} placeholder={L('e.g. Project manager')} /></Field>
            </fieldset>
            <div className="row gap-2 mt-2">
              <button className="primary" disabled={busy || !!seniorOnly} onClick={() => act('issue', issue)}>{L('Issue notice')}</button>
              {canSenior(role) && <button disabled={busy} onClick={() => setReason('time_bar')}>{L('Mark time-barred…')}</button>}
            </div>
          </Card>
        )}

        {n && canEdit(role) && ['issued', 'acknowledged'].includes(n.status) && (
          <Card title={n.direction === 'incoming' ? L('Our response') : L('Their response')}>
            <div className="form-grid">
              <Field label={L('Response date')}><input type="date" value={resp.responded_on} max={todayEat()} onChange={(e) => setResp({ ...resp, responded_on: e.target.value })} /></Field>
              <Field label={L('Reference')}><input value={resp.response_ref} onChange={(e) => setResp({ ...resp, response_ref: e.target.value })} /></Field>
              <Field label={L('Summary')} wide><input value={resp.note} onChange={(e) => setResp({ ...resp, note: e.target.value })} /></Field>
            </div>
            <div className="row gap-2 mt-2">
              <button className="primary" disabled={busy} onClick={() => act('respond', resp)}>{L('Record response')}</button>
              {n.status === 'issued' && n.direction === 'outgoing' && <button disabled={busy} onClick={() => act('acknowledge')}>{L('Receipt acknowledged')}</button>}
            </div>
          </Card>
        )}

        {n && canEdit(role) && !fromEot && <div className="row">
          {!['closed', 'time_barred', 'draft'].includes(n.status) && <button disabled={busy} onClick={() => setReason('close')}>{L('Close notice…')}</button>}
          {['closed', 'time_barred'].includes(n.status) && canSenior(role) && <button disabled={busy} onClick={() => setReason('reopen')}>{L('Reopen…')}</button>}
        </div>}

        {n && <Card title={L('Evidence')} sub={L('Stamped copy, delivery receipt, email, the other party\'s reply.')}>
          <Attachments entityType="contract_notice" entityId={n.id} canAdd={canEdit(role)} kinds={['document', 'signed_certificate', 'photo']} emptyText={L('No evidence attached yet.')} />
        </Card>}
      </div>
      {reason && n && <ReasonModal title={reason === 'close' ? `${L('Close')} ${n.number}` : reason === 'time_bar' ? `${L('Mark')} ${n.number} time-barred` : `${L('Reopen')} ${n.number}`}
        label={reason === 'close' ? L('Why is it closed') : reason === 'time_bar' ? L('Why can it no longer be given') : L('Why reopen it')}
        onClose={() => setReason(null)}
        onSubmit={async (why) => { await noticeRpc('contract_notice_action', { notice_id: n.id, action: reason, reason: why }); setReason(null); toast.success(L('Saved')); onClose(); }} />}
    </Drawer>
  );
}

function PeriodsModal({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const q = useAsync(() => loadPeriods(projectId), [projectId], { key: 'notice-periods' });
  const [edit, setEdit] = useState<Record<string, { notice_days: string; response_days: string }>>({});
  const { busy, error, run } = useBusy();
  const rows = q.data ?? [];
  const val = (p: NoticePeriod, k: 'notice_days' | 'response_days') => edit[p.notice_type]?.[k] ?? String(p[k]);
  const setV = (p: NoticePeriod, k: 'notice_days' | 'response_days', v: string) =>
    setEdit({ ...edit, [p.notice_type]: { notice_days: val(p, 'notice_days'), response_days: val(p, 'response_days'), [k]: v } });
  return (
    <Modal title={L('Notice periods')} size="lg" onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !Object.keys(edit).length} onClick={() => void run(async () => {
        await noticeRpc('save_notice_periods', { project_id: projectId, periods: Object.entries(edit).map(([t, v]) => ({
          notice_type: t as NoticeType, notice_days: Number(v.notice_days), response_days: Number(v.response_days) })) });
        toast.success(L('Notice periods saved — open notices follow the new deadlines'));
        onClose();
      })}>{busy && <span className="spinner" />}{L('Save')}</button></>}>
      <ErrorBanner error={error ?? q.error} />
      <p className="muted small-text">{L('Copy the periods from the Special Conditions of Contract. The deadline is counted from the event (or the day it was discovered).')}</p>
      <DataTable rows={rows} rowKey={(p) => p.notice_type} loading={!q.data}
        columns={[
          { key: 'label', label: L('Notice') },
          { key: 'notice_days', label: L('Give notice within (days)'), align: 'right', render: (p) => <input className="nt-days" type="number" min={1} max={365}
            aria-label={`${p.label} ${L('notice days')}`} value={val(p, 'notice_days')} onChange={(e) => setV(p, 'notice_days', e.target.value)} /> },
          { key: 'response_days', label: L('Response within (days)'), align: 'right', render: (p) => <input className="nt-days" type="number" min={1} max={365}
            aria-label={`${p.label} ${L('response days')}`} value={val(p, 'response_days')} onChange={(e) => setV(p, 'response_days', e.target.value)} /> },
          { key: 'is_default', label: '', render: (p) => (p.is_default && !edit[p.notice_type] ? <span className="muted small-text">default</span> : null) },
        ]} />
    </Modal>
  );
}
