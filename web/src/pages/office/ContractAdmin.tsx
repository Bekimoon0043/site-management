// Contract administration registers and the project's configurable response / claim deadlines.
import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { supabase } from '../../lib/supabase';
import { useAsync, useLookups } from '../../lib/hooks';
import { date, humanize, money, num } from '../../lib/format';
import {
  EOT_CAUSE_LABELS, EOT_STATUS_LABELS, RISK_CATEGORIES, type ContractAdminSettings, type EotCause, type EotClaim, type EotStatus,
  type Risk, type RiskCategory,
} from '../../lib/contract-office';
import {
  Badge, Banner, Card, DataTable, Drawer, ErrorBanner, Field, Kpi, Loading, Page, ReasonModal, Tabs, toast, useBusy, useHashTab, type Tone,
} from '../../components/ui';
import { Attachments } from '../../components/Attachments';
import { Rfis } from '../../components/office/Rfis';
import { DocumentRegister, Submittals } from '../../components/office/Documents';
import { Meetings } from '../../components/office/Meetings';
import { addDays, canOffice, loadClaims, loadEvidence, loadRisks, loadSettings, officeRpc, todayEat } from '../../components/office/data';

import { L } from '../../lib/i18n';
const TABS = ['rfis', 'documents', 'submittals', 'meetings', 'risks', 'claims', 'settings'] as const;
type Tab = (typeof TABS)[number];

export function ContractAdmin() {
  const projectId = useProjectId();
  const [tab, setTab] = useHashTab<Tab>(TABS, 'rfis');
  return (
    <Page title={L('Contract administration')} subtitle={L('RFIs, instructions, controlled documents, approvals, actions, risks and delay claims')}>
      <Tabs label={L('Contract administration sections')} value={tab} onChange={setTab} tabs={[
        { key: 'rfis', label: L('RFIs & instructions') }, { key: 'documents', label: L('Documents') }, { key: 'submittals', label: L('Submittals') },
        { key: 'meetings', label: L('Meetings & actions') }, { key: 'risks', label: L('Risks & issues') }, { key: 'claims', label: L('EOT / delay claims') },
        { key: 'settings', label: L('Deadlines') },
      ]} />
      <div className="mt-3">
        {tab === 'rfis' && <Rfis projectId={projectId} />}
        {tab === 'documents' && <DocumentRegister projectId={projectId} />}
        {tab === 'submittals' && <Submittals projectId={projectId} />}
        {tab === 'meetings' && <Meetings projectId={projectId} />}
        {tab === 'risks' && <Risks projectId={projectId} />}
        {tab === 'claims' && <Claims projectId={projectId} />}
        {tab === 'settings' && <AdminSettings projectId={projectId} />}
      </div>
    </Page>
  );
}

const RISK_TONE: Record<Risk['status'], Tone> = { open: 'warning', occurred: 'danger', closed: 'neutral' };

function Risks({ projectId }: { projectId: string }) {
  const auth = useAuth();
  const lk = useLookups(projectId);
  const q = useAsync(() => loadRisks(projectId), [projectId], { key: 'risks' });
  const [view, setView] = useState<'open' | 'issues' | 'all'>('open');
  const [open, setOpen] = useState<Risk | 'new' | null>(null);
  const rows = q.data ?? [];
  const shown = rows.filter((r) => view === 'all' || (view === 'issues' ? r.kind === 'issue' && r.status !== 'closed' : r.status !== 'closed'));
  const active = rows.filter((r) => r.status !== 'closed');
  const high = active.filter((r) => r.score >= 15).length;
  const reviewDue = active.filter((r) => r.review_by && r.review_by <= todayEat()).length;
  return (
    <div className="stack">
      <div className="kpis">
        <Kpi label={L('Open risks & issues')} value={active.length} />
        <Kpi label={L('High exposure (score ≥ 15)')} value={high} status={high ? 'danger' : 'ok'} />
        <Kpi label={L('Reviews due')} value={reviewDue} status={reviewDue ? 'warning' : 'ok'} />
        <Kpi label={L('Open issues')} value={active.filter((r) => r.kind === 'issue').length} />
      </div>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <Tabs variant="segmented" value={view} onChange={setView} tabs={[{ key: 'open', label: L('Open') }, { key: 'issues', label: L('Issues') }, { key: 'all', label: L('All') }]} />
        {canOffice(auth.profile?.role, 'createRisk') && <button className="primary small" onClick={() => setOpen('new')}><Plus size={14} aria-hidden />{L('New risk / issue')}</button>}
      </div>
      <Card flush>
        <DataTable rows={shown} rowKey={(r) => r.id} loading={!q.data} onRowClick={(r) => setOpen(r)} exportName="risk-issue-register"
          rowClass={(r) => (r.status !== 'closed' && (r.score >= 15 || (r.review_by != null && r.review_by <= todayEat())) ? 'row-warn' : undefined)}
          empty={{ title: L('No risks or issues here'), body: L('Record exposure before it becomes delay or cost; give every item an owner, response and review date.') }}
          columns={[
            { key: 'number', label: L('No.'), id: true },
            { key: 'kind', label: L('Type'), render: (r) => <Badge tone={r.kind === 'issue' ? 'danger' : 'info'} label={humanize(r.kind)} icon={null} /> },
            { key: 'title', label: L('Risk / issue') },
            { key: 'category', label: L('Category'), render: (r) => humanize(r.category) },
            { key: 'score', label: L('Score'), align: 'right', render: (r) => <span className={r.score >= 15 ? 'danger-text strong' : undefined}>{r.score} <span className="muted small-text">({r.likelihood} × {r.impact})</span></span> },
            { key: 'owner', label: L('Owner'), value: (r) => lk.data?.person(r.owner_id) ?? '', render: (r) => lk.data?.person(r.owner_id) || L('Unassigned') },
            { key: 'response_type', label: L('Response'), value: (r) => r.response_type ?? '', render: (r) => (r.response_type ? humanize(r.response_type) : '—') },
            { key: 'review_by', label: L('Review by'), value: (r) => r.review_by ?? '', render: (r) => (r.review_by ? date(r.review_by) : '—') },
            { key: 'status', label: L('Status'), render: (r) => <Badge tone={RISK_TONE[r.status]} label={humanize(r.status)} icon={null} /> },
          ]} />
      </Card>
      {open && <RiskDrawer key={open === 'new' ? 'new' : open.id} projectId={projectId} risk={open === 'new' ? null : open} onClose={() => { setOpen(null); q.reload(); }} />}
    </div>
  );
}

function RiskDrawer({ projectId, risk, onClose }: { projectId: string; risk: Risk | null; onClose: () => void }) {
  const auth = useAuth();
  const lk = useLookups(projectId);
  const editable = risk ? risk.owner_id === auth.profile?.id || canOffice(auth.profile?.role, 'office') : canOffice(auth.profile?.role, 'createRisk');
  const [f, setF] = useState({
    kind: risk?.kind ?? 'risk' as Risk['kind'], title: risk?.title ?? '', description: risk?.description ?? '', category: risk?.category ?? 'other' as RiskCategory,
    likelihood: String(risk?.likelihood ?? 3), impact: String(risk?.impact ?? 3), owner_id: risk?.owner_id ?? '', response_type: risk?.response_type ?? '' as Risk['response_type'] | '',
    response: risk?.response ?? '', cost_exposure: risk?.cost_exposure == null ? '' : String(risk.cost_exposure),
    time_exposure_days: risk?.time_exposure_days == null ? '' : String(risk.time_exposure_days), review_by: risk?.review_by ?? '', status: risk?.status ?? 'open' as Risk['status'],
    client_summary: risk?.client_summary ?? '', client_mitigation: risk?.client_mitigation ?? '',
  });
  const { busy, error, run } = useBusy();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const optional = (v: string) => (v === '' ? null : Number(v));
  const save = () => void run(async () => {
    const r = await officeRpc('save_risk', {
      id: risk?.id ?? crypto.randomUUID(), project_id: projectId, ...f, likelihood: Number(f.likelihood), impact: Number(f.impact), owner_id: f.owner_id || null,
      cost_exposure: optional(f.cost_exposure), time_exposure_days: optional(f.time_exposure_days), review_by: f.review_by || null,
    });
    toast.success(`${String(r.number)} ${L('saved')}`);
    onClose();
  });
  const publish = (visible: boolean) => void run(async () => {
    if (!risk) return;
    const { error: publishError } = await supabase.rpc('set_risk_client_visibility', { p: {
      id: risk.id, visible, summary: f.client_summary, mitigation: f.client_mitigation,
    } });
    if (publishError) throw new Error(publishError.message);
    toast.success(visible ? L('Client-safe risk summary published') : L('Risk removed from the client portal'));
    onClose();
  });
  return (
    <Drawer size="lg" onClose={onClose} title={risk ? `${risk.number} · ${risk.title}` : L('New risk / issue')}
      subtitle={risk ? <Badge tone={RISK_TONE[risk.status]} label={`${humanize(risk.kind)} · ${humanize(risk.status)}`} icon={null} /> : L('Likelihood × impact, each scored 1–5')}>
      <ErrorBanner error={error} />
      <fieldset disabled={!editable} className="form-grid" style={{ border: 0, padding: 0, margin: 0 }}>
        <Field label={L('Type')}><select value={f.kind} onChange={set('kind')}><option value="risk">{L('Risk — may happen')}</option><option value="issue">{L('Issue — has happened')}</option></select></Field>
        <Field label={L('Title')} required wide><input value={f.title} onChange={set('title')} placeholder={L('e.g. Cement shortage in rainy season')} /></Field>
        <Field label={L('Description / cause')} wide><textarea rows={3} value={f.description} onChange={set('description')} /></Field>
        <Field label={L('Category')}><select value={f.category} onChange={set('category')}>{RISK_CATEGORIES.map((c) => <option key={c} value={c}>{humanize(c)}</option>)}</select></Field>
        <Field label={L('Owner')}><select value={f.owner_id} onChange={set('owner_id')}><option value="">{L('Unassigned')}</option>{(lk.data?.profiles ?? []).map((p) => <option key={p.id} value={p.id}>{p.full_name} ({humanize(p.role)})</option>)}</select></Field>
        <Field label={L('Likelihood (1–5)')}><input type="number" min={1} max={5} step={1} value={f.likelihood} onChange={set('likelihood')} /></Field>
        <Field label={L('Impact (1–5)')}><input type="number" min={1} max={5} step={1} value={f.impact} onChange={set('impact')} /></Field>
        <Field label={L('Response')}><select value={f.response_type ?? ''} onChange={set('response_type')}><option value="">—</option><option value="avoid">{L('Avoid')}</option><option value="reduce">{L('Reduce')}</option><option value="transfer">{L('Transfer')}</option><option value="accept">{L('Accept')}</option></select></Field>
        <Field label={L('Response / mitigation')} wide><textarea rows={3} value={f.response} onChange={set('response')} /></Field>
        <Field label={L('Cost exposure (ETB)')}><input type="number" min={0} step="0.01" value={f.cost_exposure} onChange={set('cost_exposure')} /></Field>
        <Field label={L('Time exposure (days)')}><input type="number" min={0} step="0.5" value={f.time_exposure_days} onChange={set('time_exposure_days')} /></Field>
        <Field label={L('Next review')}><input type="date" value={f.review_by} onChange={set('review_by')} /></Field>
        {risk && <Field label={L('Status')}><select value={f.status} onChange={set('status')}><option value="open">{L('Open')}</option><option value="occurred">{L('Occurred')}</option><option value="closed">{L('Closed')}</option></select></Field>}
      </fieldset>
      {risk && ['coordinator', 'manager', 'admin'].includes(auth.profile?.role ?? '') && <Card title={L('Client-safe publication')} sub={L('Only this wording is shown externally; internal descriptions, owners and cost exposure remain private.')}>
        <div className="form-grid">
          <Field label={L('Client summary')} required wide><textarea rows={2} value={f.client_summary} onChange={set('client_summary')} placeholder={L('Plain-language risk or issue summary')} /></Field>
          <Field label={L('Mitigation / next action')} wide><textarea rows={2} value={f.client_mitigation} onChange={set('client_mitigation')} placeholder={L('What is being done and when')} /></Field>
        </div>
        <div className="row mt-2">
          <Badge tone={risk.client_visible ? 'success' : 'neutral'} label={risk.client_visible ? L('Published to client') : L('Not published')} icon={null} />
          <button disabled={busy || (!risk.client_visible && !f.client_summary.trim())} onClick={() => publish(!risk.client_visible)}>{risk.client_visible ? L('Remove from client portal') : L('Approve and publish')}</button>
        </div>
      </Card>}
      <p className="muted small-text">{L('Current score:')}{' '}<strong>{Number(f.likelihood || 0) * Number(f.impact || 0)}</strong>. Scores prioritise management attention; they do not establish contractual entitlement.</p>
      {editable && <div className="row mt-2"><button className="primary" disabled={busy || !f.title.trim()} onClick={save}>{busy && <span className="spinner" />}{L('Save')}</button></div>}
      {risk && <><h3 className="mt-4">{L('Evidence & documents')}</h3><Attachments entityType="risk" entityId={risk.id} /></>}
    </Drawer>
  );
}

const EOT_TONE: Record<EotStatus, Tone> = {
  draft: 'neutral', notice_sent: 'warning', submitted: 'info', granted: 'success', partly_granted: 'success', rejected: 'danger', withdrawn: 'neutral',
};

function Claims({ projectId }: { projectId: string }) {
  const auth = useAuth();
  const q = useAsync(() => loadClaims(projectId), [projectId], { key: 'eot-claims' });
  const [open, setOpen] = useState<EotClaim | 'new' | null>(null);
  const rows = q.data?.claims ?? [];
  const dates = q.data?.dates;
  const active = rows.filter((r) => ['draft', 'notice_sent', 'submitted'].includes(r.status));
  return (
    <div className="stack">
      <div className="kpis">
        <Kpi label={L('Open claims')} value={active.length} />
        <Kpi label={L('Days claimed, awaiting decision')} value={num(dates?.days_pending ?? 0, 1)} unit="days" />
        <Kpi label={L('Days granted')} value={num(dates?.days_granted ?? 0, 1)} unit="days" />
        <Kpi label={L('Original completion')} value={date(dates?.original_completion) || '—'} />
        <Kpi label={L('Revised completion')} value={date(dates?.revised_completion) || '—'} hint={L('Original completion plus granted EOT days')} />
      </div>
      <Banner tone="info">{L('Record the event and contemporaneous diary evidence promptly. Notice and particulars periods are project settings; confirm the signed GCC/SCC and applicable law. A late flag is not a legal determination.')}</Banner>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush title={L('Extension-of-time & delay claims')} actions={canOffice(auth.profile?.role, 'createClaim') ? <button className="primary small" onClick={() => setOpen('new')}><Plus size={14} aria-hidden />{L('Record delay event')}</button> : undefined}>
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!q.data} onRowClick={(r) => setOpen(r)} exportName="eot-claims"
          empty={{ title: L('No delay events'), body: L('Record an event when it occurs, then send notice and substantiated particulars using the contract procedure.') }}
          columns={[
            { key: 'number', label: L('No.'), id: true },
            { key: 'title', label: L('Event / claim') },
            { key: 'cause', label: L('Cause'), value: (r) => L(EOT_CAUSE_LABELS[r.cause]), render: (r) => L(EOT_CAUSE_LABELS[r.cause]) },
            { key: 'event_from', label: L('Event'), value: (r) => r.event_from, render: (r) => `${date(r.event_from)} → ${r.event_to ? date(r.event_to) : L('continuing')}` },
            { key: 'notice_date', label: L('Notice'), value: (r) => r.notice_date ?? '', render: (r) => (r.notice_date ? <span title={r.notice_ref ?? undefined}>{date(r.notice_date)}</span> : '—') },
            { key: 'days_claimed', label: L('Days claimed'), align: 'right', render: (r) => num(r.days_claimed, 1) },
            { key: 'cost_claimed', label: L('Cost claimed'), align: 'right', value: (r) => Number(r.cost_claimed), render: (r) => (Number(r.cost_claimed) ? money(r.cost_claimed) : '—') },
            { key: 'days_granted', label: L('Days granted'), align: 'right', value: (r) => r.days_granted ?? -1, render: (r) => (r.days_granted == null ? '—' : num(r.days_granted, 1)) },
            { key: 'status', label: L('Status'), render: (r) => <Badge tone={EOT_TONE[r.status]} label={L(EOT_STATUS_LABELS[r.status])} icon={null} /> },
          ]} />
      </Card>
      {open && <ClaimDrawer key={open === 'new' ? 'new' : open.id} projectId={projectId} claim={open === 'new' ? null : open} onClose={() => { setOpen(null); q.reload(); }} />}
    </div>
  );
}

function ClaimDrawer({ projectId, claim, onClose }: { projectId: string; claim: EotClaim | null; onClose: () => void }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const sq = useAsync(() => loadSettings(projectId), [projectId], { key: 'ca-settings' });
  const eq = useAsync(() => (claim ? loadEvidence(projectId, claim.event_from, claim.event_to) : Promise.resolve([])), [claim?.id, claim?.event_from, claim?.event_to], { key: 'eot-evidence' });
  const editable = !claim || (['draft', 'notice_sent'].includes(claim.status) && canOffice(role, 'createClaim'));
  const decide = canOffice(role, 'decideClaim');
  const [f, setF] = useState({
    title: claim?.title ?? '', cause: claim?.cause ?? 'other' as EotCause, description: claim?.description ?? '', event_from: claim?.event_from ?? todayEat(),
    event_to: claim?.event_to ?? '', days_claimed: String(claim?.days_claimed ?? 0), cost_claimed: String(claim?.cost_claimed ?? 0),
  });
  const [notice, setNotice] = useState({ notice_date: todayEat(), notice_ref: '' });
  const [particulars, setParticulars] = useState({ particulars_date: todayEat(), days_claimed: String(claim?.days_claimed ?? 0), cost_claimed: String(claim?.cost_claimed ?? 0) });
  const [decision, setDecision] = useState({ days_granted: String(claim?.days_claimed ?? 0), cost_granted: String(claim?.cost_claimed ?? 0), decided_on: todayEat(), consultant_ref: '', comment: '' });
  const [withdrawing, setWithdrawing] = useState(false);
  const { busy, error, run } = useBusy();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const noticeDue = sq.data && f.event_from ? addDays(f.event_from, sq.data.claim_notice_days) : null;
  const particularsDue = claim?.notice_date && sq.data ? addDays(claim.notice_date, sq.data.claim_particulars_days) : null;
  const save = () => void run(async () => {
    const r = await officeRpc('save_eot_claim', {
      id: claim?.id ?? crypto.randomUUID(), project_id: projectId, ...f, event_to: f.event_to || null,
      days_claimed: Number(f.days_claimed || 0), cost_claimed: Number(f.cost_claimed || 0),
    });
    toast.success(`${String(r.number)} ${L('saved')}`);
    onClose();
  });
  const act = (action: 'send_notice' | 'submit' | 'decide') => void run(async () => {
    const payload = action === 'send_notice' ? notice : action === 'submit' ? {
      particulars_date: particulars.particulars_date, days_claimed: Number(particulars.days_claimed || 0), cost_claimed: Number(particulars.cost_claimed || 0),
    } : { ...decision, days_granted: Number(decision.days_granted || 0), cost_granted: Number(decision.cost_granted || 0) };
    const r = await officeRpc('decide_eot_claim', { claim_id: claim!.id, action, ...payload });
    toast.success(action === 'send_notice' ? (r.notice_late ? L('Notice recorded — after the configured deadline') : L('Notice recorded')) : action === 'submit' ? L('Detailed claim submitted') : L('Decision recorded'));
    onClose();
  });
  return (
    <Drawer size="lg" onClose={onClose} title={claim ? `${claim.number} · ${claim.title}` : L('Record a delay event')}
      subtitle={claim ? <Badge tone={EOT_TONE[claim.status]} label={L(EOT_STATUS_LABELS[claim.status])} icon={null} /> : L('Event first; notice, particulars and decision follow')}>
      <ErrorBanner error={error ?? sq.error} />
      <fieldset disabled={!editable} className="form-grid" style={{ border: 0, padding: 0, margin: 0 }}>
        <Field label={L('Event / claim title')} required wide><input value={f.title} onChange={set('title')} placeholder={L('e.g. Late lift-pit drawings')} /></Field>
        <Field label={L('Cause')}><select value={f.cause} onChange={set('cause')}>{(Object.keys(EOT_CAUSE_LABELS) as EotCause[]).map((c) => <option key={c} value={c}>{L(EOT_CAUSE_LABELS[c])}</option>)}</select></Field>
        <Field label={L('Description / effect on the works')} wide><textarea rows={3} value={f.description} onChange={set('description')} /></Field>
        <Field label={L('Event started')} required hint={noticeDue ? `${L('Configured notice deadline')}: ${date(noticeDue)}` : undefined}><input type="date" value={f.event_from} onChange={set('event_from')} /></Field>
        <Field label={L('Event ended')} hint="Empty = continuing"><input type="date" min={f.event_from} value={f.event_to} onChange={set('event_to')} /></Field>
        <Field label={L('Days claimed')}><input type="number" min={0} step="0.5" value={f.days_claimed} onChange={set('days_claimed')} /></Field>
        <Field label={L('Cost claimed (ETB)')}><input type="number" min={0} step="0.01" value={f.cost_claimed} onChange={set('cost_claimed')} /></Field>
      </fieldset>
      {editable && <div className="row mt-2"><button className="primary" disabled={busy || !f.title.trim() || !f.event_from} onClick={save}>{busy && <span className="spinner" />}{L('Save event')}</button></div>}

      {claim && (
        <>
          <h3 className="mt-4">{L('Diary evidence in the event window')}</h3>
          <ErrorBanner error={eq.error} onRetry={eq.reload} />
          <DataTable rows={eq.data ?? []} rowKey={(r) => r.cause} loading={!eq.data} maxHeight="none"
            empty={{ title: L('No submitted diary delays in this window'), body: L('Diary evidence supports the claim; it does not by itself prove critical-path delay or entitlement.') }}
            columns={[
              { key: 'cause', label: L('Diary cause'), render: (r) => humanize(r.cause) }, { key: 'diaries', label: L('Diaries'), align: 'right' },
              { key: 'hours_lost', label: L('Hours lost'), align: 'right', render: (r) => num(r.hours_lost, 1) }, { key: 'days_lost', label: L('Days (8 h/day)'), align: 'right', render: (r) => num(r.days_lost, 1) },
              { key: 'first_date', label: L('First'), render: (r) => date(r.first_date) }, { key: 'last_date', label: L('Last'), render: (r) => date(r.last_date) },
            ]} />
          {claim.status === 'draft' && decide && (
            <>
              <h3 className="mt-4">{L('Send notice')}</h3>
              {noticeDue && notice.notice_date > noticeDue && <Banner tone="warn">{L('This notice is after the project’s configured deadline (')}{date(noticeDue)}{L('). Review the contract and obtain advice; the system does not decide whether the claim is time-barred.')}</Banner>}
              <div className="form-grid">
                <Field label={L('Notice date')}><input type="date" value={notice.notice_date} onChange={(e) => setNotice({ ...notice, notice_date: e.target.value })} /></Field>
                <Field label={L('Letter / notice reference')}><input value={notice.notice_ref} onChange={(e) => setNotice({ ...notice, notice_ref: e.target.value })} /></Field>
              </div>
              <div className="row mt-2"><button className="primary" disabled={busy || !notice.notice_date} onClick={() => act('send_notice')}>{L('Record notice sent')}</button></div>
            </>
          )}
          {claim.status === 'notice_sent' && decide && (
            <>
              <h3 className="mt-4">{L('Submit detailed particulars')}</h3>
              <p className="muted small-text">{L('Notice recorded')}{' '}{date(claim.notice_date)}{claim.notice_ref ? ` · ${claim.notice_ref}` : ''}{particularsDue ? ` · ${L('configured particulars deadline')} ${date(particularsDue)}` : ''}.</p>
              <div className="form-grid">
                <Field label={L('Submission date')}><input type="date" value={particulars.particulars_date} onChange={(e) => setParticulars({ ...particulars, particulars_date: e.target.value })} /></Field>
                <Field label={L('Days claimed')} required><input type="number" min={0} step="0.5" value={particulars.days_claimed} onChange={(e) => setParticulars({ ...particulars, days_claimed: e.target.value })} /></Field>
                <Field label={L('Cost claimed (ETB)')}><input type="number" min={0} step="0.01" value={particulars.cost_claimed} onChange={(e) => setParticulars({ ...particulars, cost_claimed: e.target.value })} /></Field>
              </div>
              <div className="row mt-2"><button className="primary" disabled={busy || Number(particulars.days_claimed || 0) <= 0 && Number(particulars.cost_claimed || 0) <= 0} onClick={() => act('submit')}>{L('Record claim submission')}</button></div>
            </>
          )}
          {claim.status === 'submitted' && decide && (
            <>
              <h3 className="mt-4">{L('Consultant\'s decision')}</h3>
              <div className="form-grid">
                <Field label={L('Days granted')} required><input type="number" min={0} step="0.5" value={decision.days_granted} onChange={(e) => setDecision({ ...decision, days_granted: e.target.value })} /></Field>
                <Field label={L('Cost granted (ETB)')}><input type="number" min={0} step="0.01" value={decision.cost_granted} onChange={(e) => setDecision({ ...decision, cost_granted: e.target.value })} /></Field>
                <Field label={L('Decided on')}><input type="date" value={decision.decided_on} onChange={(e) => setDecision({ ...decision, decided_on: e.target.value })} /></Field>
                <Field label={L('Consultant reference')}><input value={decision.consultant_ref} onChange={(e) => setDecision({ ...decision, consultant_ref: e.target.value })} /></Field>
                <Field label={L('Decision comment')} wide><textarea rows={2} value={decision.comment} onChange={(e) => setDecision({ ...decision, comment: e.target.value })} /></Field>
              </div>
              <div className="row mt-2"><button className="primary" disabled={busy || decision.days_granted === ''} onClick={() => act('decide')}>{L('Record decision')}</button></div>
            </>
          )}
          {claim.decision_comment && <Banner tone="info">{L('Decision comment:')}{' '}{claim.decision_comment}</Banner>}
          {decide && !['granted', 'partly_granted', 'rejected', 'withdrawn'].includes(claim.status) && <div className="row mt-3"><button disabled={busy} onClick={() => setWithdrawing(true)}>{L('Withdraw claim…')}</button></div>}
          <h3 className="mt-4">{L('Claim documents')}</h3>
          <Attachments entityType="eot_claim" entityId={claim.id} />
        </>
      )}
      {withdrawing && claim && <ReasonModal title={`${L('Withdraw')} ${claim.number}`} label={L('Reason')} danger onClose={() => setWithdrawing(false)} onSubmit={async (comment) => {
        await officeRpc('decide_eot_claim', { claim_id: claim.id, action: 'withdraw', comment });
        toast.success(L('Claim withdrawn'));
        onClose();
      }} />}
    </Drawer>
  );
}

function AdminSettings({ projectId }: { projectId: string }) {
  const q = useAsync(() => loadSettings(projectId), [projectId], { key: 'ca-settings' });
  return (
    <>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      {!q.data ? <Loading lines={6} /> : <SettingsForm key={`${projectId}-${JSON.stringify(q.data)}`} projectId={projectId} settings={q.data} onSaved={q.reload} />}
    </>
  );
}

function SettingsForm({ projectId, settings, onSaved }: { projectId: string; settings: ContractAdminSettings; onSaved: () => void }) {
  const auth = useAuth();
  const edit = canOffice(auth.profile?.role, 'settings');
  const [f, setF] = useState({
    rfi_response_days: String(settings.rfi_response_days), si_response_days: String(settings.si_response_days), submittal_response_days: String(settings.submittal_response_days),
    claim_notice_days: String(settings.claim_notice_days), claim_particulars_days: String(settings.claim_particulars_days), reminder_days: String(settings.reminder_days),
  });
  const { busy, error, run } = useBusy();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = () => void run(async () => {
    await officeRpc('save_contract_admin_settings', {
      project_id: projectId, rfi_response_days: Number(f.rfi_response_days), si_response_days: Number(f.si_response_days),
      submittal_response_days: Number(f.submittal_response_days), claim_notice_days: Number(f.claim_notice_days),
      claim_particulars_days: Number(f.claim_particulars_days), reminder_days: Number(f.reminder_days),
    });
    toast.success(L('Contract administration deadlines saved'));
    onSaved();
  });
  return (
    <Card title={L('Response, claim & reminder deadlines')} sub={L('Project defaults used when a register entry does not have an explicit due date.')}>
      <Banner tone="info">{L('These are configurable administration settings, not assertions of Ethiopian law or of any particular contract. Copy the signed GCC/SCC and any agreed amendments; contract editions and project terms differ.')}</Banner>
      <ErrorBanner error={error} />
      <fieldset disabled={!edit} className="form-grid" style={{ border: 0, padding: 0, margin: 0 }}>
        <Field label={L('RFI response (calendar days)')}><input type="number" min={1} max={90} value={f.rfi_response_days} onChange={set('rfi_response_days')} /></Field>
        <Field label={L('Site instruction compliance (calendar days)')}><input type="number" min={1} max={90} value={f.si_response_days} onChange={set('si_response_days')} /></Field>
        <Field label={L('Submittal review (calendar days)')}><input type="number" min={1} max={90} value={f.submittal_response_days} onChange={set('submittal_response_days')} /></Field>
        <Field label={L('Delay notice (calendar days)')} hint={L('Measured in this register from the recorded event start')}><input type="number" min={1} max={180} value={f.claim_notice_days} onChange={set('claim_notice_days')} /></Field>
        <Field label={L('Detailed particulars (calendar days)')} hint={L('Measured in this register from the recorded notice date')}><input type="number" min={1} max={365} value={f.claim_particulars_days} onChange={set('claim_particulars_days')} /></Field>
        <Field label={L('Action reminder lead time (days)')}><input type="number" min={0} max={30} value={f.reminder_days} onChange={set('reminder_days')} /></Field>
      </fieldset>
      {edit ? <div className="row mt-2"><button className="primary" disabled={busy} onClick={save}>{busy && <span className="spinner" />}{L('Save deadlines')}</button></div>
        : <p className="muted small-text mb-0">{L('Coordinators and managers maintain these settings.')}</p>}
    </Card>
  );
}
