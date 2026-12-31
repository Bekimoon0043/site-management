import { useMemo, useState } from 'react';
import { Download, Image as ImageIcon, ShieldCheck } from 'lucide-react';
import { useAuth, useProjectId } from '../lib/auth';
import { useAsync } from '../lib/hooks';
import { check, fetchAll, supabase } from '../lib/supabase';
import { date, dateTime, humanize, money, num } from '../lib/format';
import { useUrlFilters } from '../lib/url';
import type { EvmBand, ProgressOverview } from '../lib/contract-schedule';
import { Badge, Banner, Bar, Card, DataTable, Empty, ErrorBanner, Kpi, Loading, Page, Tabs, useHashTab } from '../components/ui';
import { ClientProgressChart, ClientProgressPrintChart, type ClientProgressPoint } from '../components/client/ClientProgressChart';

import { L } from '../lib/i18n';
interface ClientSchedule {
  id: string; project_id: string; code: string; name: string; status: string;
  planned_start: string | null; planned_finish: string | null; status_date: string | null;
  fc_finish: string | null; es_finish: string | null;
}

interface ClientTask {
  task_no: number; id: string; project_id: string; schedule_id: string; wbs: string | null;
  outline_level: number; parent_id: string | null; name: string; is_summary: boolean; is_milestone: boolean;
  planned_start: string | null; planned_finish: string | null; baseline_start: string | null; baseline_finish: string | null;
  forecast_start: string | null; forecast_finish: string | null; actual_start: string | null; actual_finish: string | null;
  duration_days: number | null; pct_complete: number; is_critical: boolean; total_float_days: number | null;
}

interface ClientRollup {
  project_id: string; block_code: string | null; level_code: string | null;
  elements: number; completed: number; avg_progress_pct: number; delayed: number;
}

interface ClientEvm {
  project_id: string; schedule_id: string; status_date: string | null; contract_value: number;
  pct_planned: number | null; pct_earned: number | null; spi: number | null; spi_status: EvmBand | null;
  spi_t: number | null; sv_t_days: number | null; forecast_finish: string | null; baseline_finish: string | null;
  late_tasks: number; critical_tasks: number; planned_value: number; earned_value: number;
  schedule_variance_value: number; schedule_variance_points: number;
}

interface ClientFinance {
  project_id: string; contract_no: string | null; original_contract_value: number; approved_variations: number;
  approved_variation_count: number; current_contract_value: number; certified_to_date: number;
  total_payable: number; total_paid: number; payment_outstanding: number;
  latest_ipc_no: number | null; latest_certificate_date: string | null;
}

interface ClientDailyUpdate {
  id: string; project_id: string; number: string; diary_date: string; block_code: string | null;
  weather_am: string | null; weather_pm: string | null; rain_hours: number | null;
  temp_min: number | null; temp_max: number | null; work_summary: string | null;
  status: 'submitted' | 'signed'; activities: number; delay_events: number; hours_lost: number;
}

interface ClientPhoto {
  id: string; project_id: string; storage_path: string; mime_type: string; caption: string; tag: string | null;
  block_id: string | null; block_code: string | null; level_id: string | null; level_code: string | null;
  captured_at: string | null; client_approved_at: string; approved_by_role: string | null; url?: string | null;
}

interface ClientRisk {
  id: string; project_id: string; number: string; kind: 'risk' | 'issue'; category: string; summary: string;
  mitigation: string | null; rating: 'watch' | 'attention' | 'critical'; status: 'open' | 'occurred' | 'closed';
  review_by: string | null; updated_at: string; client_approved_at: string | null; approved_by_role: string | null;
}

interface ClientVariation {
  id: string; project_id: string; number: string; title: string; instruction_ref: string | null; instruction_date: string | null;
  amount: number; client_ref: string | null; decided_at: string; completion_date_impact_days: number | null; revised_completion_date: string | null;
  approved_by_role: string | null;
}

interface ClientMilestone {
  milestone_no: number; id: string; project_id: string; schedule_id: string; name: string; wbs: string | null;
  baseline_date: string | null; forecast_date: string | null; variance_days: number | null; is_critical: boolean;
  actual_finish: string | null; recovery_action: string | null; client_recovery_updated_at: string | null; recovery_updated_by_role: string | null;
}

interface ClientPublicationStatus {
  project_id: string; schedule_id: string; last_updated: string | null; verified_through: string | null;
}

type Health = 'on_track' | 'attention' | 'critical';
const HEALTH: Record<Health, { label: string; text: string }> = {
  on_track: { get label() { return L('On track'); }, get text() { return L('Progress is broadly following the approved plan.'); } },
  attention: { get label() { return L('Needs attention'); }, get text() { return L('Some delay or milestone pressure needs active follow-up.'); } },
  critical: { get label() { return L('Critical'); }, get text() { return L('The current programme has a significant delay or critical milestone exposure.'); } },
};
const CLIENT_TABS = ['overview', 'progress', 'milestones', 'commercial', 'updates', 'programme'] as const;
type ClientTab = (typeof CLIENT_TABS)[number];

const taskStatus = (t: ClientTask) => Number(t.pct_complete) >= 100 || t.actual_finish
  ? 'completed' : Number(t.pct_complete) > 0 || t.actual_start ? 'in_progress' : 'not_started';

function spiLabel(band: EvmBand | null, spi: number | null) {
  if (spi == null) return L('No baseline');
  if (band === 'critical') return L('Significantly behind');
  if (band === 'warning') return L('Behind plan');
  if (band === 'info') return L('Ahead of plan');
  return L('On track');
}

function healthMessage(evm: ClientEvm | null, project: ProgressOverview | null) {
  if (!evm && !project) return L('The first verified progress update has not been published yet.');
  const done = Number(evm?.pct_earned ?? project?.pct_earned ?? 0);
  const planned = Number(evm?.pct_planned ?? project?.pct_planned ?? 0);
  const gap = done - planned;
  const pace = evm?.spi ?? project?.spi;
  if (pace == null) return `${num(done, 1)}% of the project is verified complete. A baseline comparison is not available yet.`;
  if (gap < -0.5) return `${num(done, 1)}% is complete versus ${num(planned, 1)}% planned. The project is ${num(Math.abs(gap), 1)} ${L('percentage points behind plan.')}`;
  if (gap > 0.5) return `${num(done, 1)}% is complete versus ${num(planned, 1)}% planned. The project is ${num(gap, 1)} ${L('percentage points ahead of plan.')}`;
  return `${num(done, 1)}% is complete versus ${num(planned, 1)}% planned. Progress is broadly on plan.`;
}

const daysBetween = (a: string | null, b: string | null) => a && b ? Math.round((Date.parse(a) - Date.parse(b)) / 86400000) : null;
const approvalLabel = (role: string | null | undefined) => role ? `${L('Approved by')} ${humanize(role)}` : L('Approved for client viewing');

function CompactEmpty({ children }: { children: React.ReactNode }) {
  return <div className="client-compact-empty">{children}</div>;
}

function OptionalError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (!error) return null;
  return <div className="client-optional-error"><span>{L('This optional section is temporarily unavailable.')}</span><button className="small" onClick={onRetry}>{L('Try again')}</button></div>;
}
const signedClientPhotos = async (rows: ClientPhoto[]) => {
  if (!rows.length) return rows;
  const { data, error } = await supabase.storage.from('attachments').createSignedUrls(rows.map((r) => r.storage_path), 3600);
  if (error) throw new Error(error.message);
  const urls = new Map((data ?? []).map((r) => [r.path, r.signedUrl]));
  return rows.map((r) => ({ ...r, url: urls.get(r.storage_path) ?? null }));
};

/**
 * External client view. Every query targets a narrow database view created for
 * client accounts; it never reads operational, procurement, people or cost tables.
 */
export function ClientPortal() {
  const auth = useAuth();
  const projectId = useProjectId();
  const currency = auth.project?.currency ?? 'ETB';
  const [f, setF] = useUrlFilters({ s: '' });
  const [tab, setTab] = useHashTab<ClientTab>(CLIENT_TABS, 'overview');
  const [grain, setGrain] = useState<'day' | 'week'>('week');
  const [reportKind, setReportKind] = useState<'weekly' | 'monthly'>('weekly');
  const [reportGeneratedAt, setReportGeneratedAt] = useState('');
  const schedulesQ = useAsync(async () => check(await supabase.from('v_client_schedules').select('*')
    .eq('project_id', projectId).order('code')) as ClientSchedule[], [projectId], { key: 'client-schedules' });
  const schedule = schedulesQ.data?.find((s) => s.id === f.s) ?? schedulesQ.data?.[0];

  const overviewQ = useAsync(async () => fetchAll<ProgressOverview>((a, b) => supabase.from('v_client_progress_overview').select('*')
    .eq('schedule_id', schedule?.id ?? '').order('wbs', { nullsFirst: true }).range(a, b)),
  [schedule?.id], { key: 'client-progress-overview', enabled: !!schedule });
  const tasksQ = useAsync(async () => fetchAll<ClientTask>((a, b) => supabase.from('v_client_schedule_tasks').select('*')
    .eq('schedule_id', schedule?.id ?? '').order('task_no').range(a, b)),
  [schedule?.id], { key: 'client-schedule-tasks', enabled: !!schedule });
  const rollupQ = useAsync(async () => fetchAll<ClientRollup>((a, b) => supabase.from('v_client_progress_rollup').select('*')
    .eq('project_id', projectId).order('block_code').order('level_code').range(a, b)),
  [projectId], { key: 'client-progress-rollup' });
  const evmQ = useAsync(async () => check(await supabase.from('v_client_dashboard_evm').select('*')
    .eq('schedule_id', schedule?.id ?? '').maybeSingle()) as ClientEvm | null,
  [schedule?.id], { key: 'client-dashboard-evm', enabled: !!schedule });
  const financeQ = useAsync(async () => check(await supabase.from('v_client_financial_summary').select('*')
    .eq('project_id', projectId).maybeSingle()) as ClientFinance | null,
  [projectId], { key: 'client-financial-summary' });
  const dailyQ = useAsync(async () => check(await supabase.from('v_client_daily_updates').select('*')
    .eq('project_id', projectId).order('diary_date', { ascending: false }).limit(14)) as ClientDailyUpdate[],
  [projectId], { key: 'client-daily-updates' });
  const historyQ = useAsync(async () => {
    const value = check(await supabase.rpc('client_progress_history', {
      p_schedule: schedule?.id ?? '', p_grain: grain, p_points: grain === 'day' ? 31 : 27,
    })) as ClientProgressPoint[] | ClientProgressPoint | null;
    return Array.isArray(value) ? value : value ? [value] : [];
  }, [schedule?.id, grain], { key: `client-progress-history-${grain}`, enabled: !!schedule });
  const photosQ = useAsync(async () => {
    const rows = check(await supabase.from('v_client_photos').select('*').eq('project_id', projectId)
      .order('captured_at', { ascending: false, nullsFirst: false }).limit(12)) as ClientPhoto[];
    return signedClientPhotos(rows);
  }, [projectId], { key: 'client-photos' });
  const risksQ = useAsync(async () => check(await supabase.from('v_client_risks').select('*').eq('project_id', projectId)
    .neq('status', 'closed').order('updated_at', { ascending: false })) as ClientRisk[], [projectId], { key: 'client-risks' });
  const variationsQ = useAsync(async () => check(await supabase.from('v_client_variations').select('*').eq('project_id', projectId)
    .order('decided_at', { ascending: false })) as ClientVariation[], [projectId], { key: 'client-variations' });
  const milestonesQ = useAsync(async () => check(await supabase.from('v_client_milestones').select('*')
    .eq('schedule_id', schedule?.id ?? '').is('actual_finish', null).order('forecast_date').limit(12)) as ClientMilestone[],
  [schedule?.id], { key: 'client-milestones', enabled: !!schedule });
  const publicationQ = useAsync(async () => check(await supabase.from('v_client_publication_status').select('*')
    .eq('schedule_id', schedule?.id ?? '').maybeSingle()) as ClientPublicationStatus | null,
  [schedule?.id], { key: 'client-publication-status', enabled: !!schedule });

  const project = overviewQ.data?.find((r) => r.level === 'project') ?? null;
  const evm = evmQ.data ?? null;
  const finance = financeQ.data ?? null;
  const latestDaily = dailyQ.data?.[0] ?? null;
  const wbs = (overviewQ.data ?? []).filter((r) => r.level === 'wbs');
  const milestones = useMemo(() => milestonesQ.data ?? [], [milestonesQ.data]);
  const rollup = useMemo(() => {
    const out = new Map<string, { block: string; elements: number; completed: number; delayed: number; weighted: number }>();
    for (const r of rollupQ.data ?? []) {
      const block = r.block_code ?? 'Unassigned';
      const cur = out.get(block) ?? { block, elements: 0, completed: 0, delayed: 0, weighted: 0 };
      cur.elements += Number(r.elements); cur.completed += Number(r.completed); cur.delayed += Number(r.delayed);
      cur.weighted += Number(r.avg_progress_pct) * Number(r.elements);
      out.set(block, cur);
    }
    return [...out.values()].map((r) => ({ ...r, progress: r.elements ? r.weighted / r.elements : 0 }));
  }, [rollupQ.data]);

  const health = useMemo<Health>(() => {
    const band = evm?.spi_status ?? project?.spi_status;
    const gap = Number(evm?.pct_earned ?? project?.pct_earned ?? 0) - Number(evm?.pct_planned ?? project?.pct_planned ?? 0);
    const milestoneSlip = milestones.some((m) => Number(m.variance_days ?? 0) > 14 && m.is_critical);
    if (band === 'critical' || gap <= -10 || milestoneSlip) return 'critical';
    if (band === 'warning' || gap <= -2 || milestones.some((m) => Number(m.variance_days ?? 0) > 0)) return 'attention';
    return 'on_track';
  }, [evm, project, milestones]);
  const changes = useMemo(() => {
    const rows = historyQ.data ?? [];
    const now = rows.at(-1), before = rows.at(-2);
    const since = before?.period_end ?? '';
    const out: string[] = [];
    if (now && before) {
      const delta = Number(now.pct_verified ?? 0) - Number(before.pct_verified ?? 0);
      out.push(`Verified work ${delta >= 0 ? 'increased' : 'changed'} by ${num(Math.abs(delta), 1)} percentage points to ${num(now.pct_verified, 1)}%.`);
      const finishDelta = daysBetween(now.forecast_finish, before.forecast_finish);
      if (finishDelta) out.push(`The expected completion date moved ${Math.abs(finishDelta)} ${Math.abs(finishDelta) === 1 ? L('day') : L('days')} ${finishDelta > 0 ? 'later' : 'earlier'}.`);
    }
    const newPhotos = (photosQ.data ?? []).filter((p) => !since || p.client_approved_at >= since).length;
    const newVariations = (variationsQ.data ?? []).filter((v) => !since || v.decided_at >= since).length;
    const changedRisks = (risksQ.data ?? []).filter((r) => !since || r.updated_at >= since).length;
    if (newPhotos) out.push(`${newPhotos} ${newPhotos === 1 ? L('new approved progress photo') : L('new approved progress photos')} published.`);
    if (newVariations) out.push(`${newVariations} ${newVariations === 1 ? L('approved variation') : L('approved variations')} added to the client position.`);
    if (changedRisks) out.push(`${changedRisks} ${changedRisks === 1 ? L('client-visible risk') : L('client-visible risks')} updated.`);
    return out.length ? out : ['No material client-facing change has been published since the previous update.'];
  }, [historyQ.data, photosQ.data, variationsQ.data, risksQ.data]);
  const reportHistory = useMemo(() => {
    const rows = historyQ.data ?? [];
    const days = reportKind === 'weekly' ? 7 : 31;
    const cutoff = Date.parse(rows.at(-1)?.period_end ?? '') - days * 86400000;
    return rows.filter((r) => Date.parse(r.period_end) >= cutoff);
  }, [historyQ.data, reportKind]);
  const printReport = (kind: 'weekly' | 'monthly') => {
    setReportKind(kind);
    setReportGeneratedAt(new Date().toISOString());
    window.setTimeout(() => window.print(), 80);
  };

  const coreError = overviewQ.error ?? evmQ.error;
  const optionalErrorCount = [tasksQ.error, rollupQ.error, financeQ.error, dailyQ.error, historyQ.error, photosQ.error,
    risksQ.error, variationsQ.error, milestonesQ.error, publicationQ.error].filter(Boolean).length;
  if (!schedulesQ.data && !schedulesQ.error) return <Page title={L('Client portal')}><Loading lines={8} /></Page>;
  if (schedulesQ.error) return <Page title={L('Client portal')}><ErrorBanner error={schedulesQ.error} onRetry={schedulesQ.reload} /></Page>;
  if (schedulesQ.data && !schedulesQ.data.length) return <Page title={L('Client portal')}><Empty title={L('No published schedule')}>{L('A project schedule has not been made available yet.')}</Empty></Page>;

  return (
    <Page title={L('Client portal')} width="dash"
      subtitle={schedule ? `${schedule.code} · ${schedule.name}${schedule.status_date ? ` · ${L('status date')} ${date(schedule.status_date)}` : ''}` : undefined}
      actions={<div className="row client-report-actions">
        <button onClick={() => printReport('weekly')}><Download size={14} aria-hidden />{L('Weekly PDF')}</button>
        <button onClick={() => printReport('monthly')}><Download size={14} aria-hidden />{L('Monthly PDF')}</button>
        {(schedulesQ.data?.length ?? 0) > 1 && <select aria-label={L('Schedule')} value={schedule?.id ?? ''} onChange={(e) => setF('s', e.target.value)}>
          {schedulesQ.data!.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
        </select>}
      </div>}>
      <div className="client-portal-live">
        <ErrorBanner error={coreError} onRetry={() => { overviewQ.reload(); evmQ.reload(); }} />
        {optionalErrorCount > 0 && <div className="client-supporting-warning">{L('The main progress summary is available.')}{' '}{optionalErrorCount} {L('supporting section')}{optionalErrorCount === 1 ? ' is' : 's are'} {L('temporarily unavailable.')}</div>}

        <section className={`client-health ${health}`} aria-label={`${L('Project status')}: ${HEALTH[health].label}`}>
          <div className="client-health-light" aria-hidden />
          <div><div className="client-health-label">{HEALTH[health].label}</div><div>{HEALTH[health].text}</div></div>
          <div className="client-health-times"><span>{L('Last published')}{' '}<strong>{dateTime(publicationQ.data?.last_updated) || L('Not available')}</strong></span><span><ShieldCheck size={13} aria-hidden /> {L('Progress verified through')}{' '}<strong>{date(publicationQ.data?.verified_through) || date(schedule?.status_date) || L('Not available')}</strong></span></div>
        </section>

        <Tabs label={L('Client dashboard sections')} value={tab} onChange={setTab} tabs={[
          { key: 'overview', label: L('Overview') }, { key: 'progress', label: L('Progress') },
          { key: 'milestones', label: L('Milestones'), count: milestones.length || undefined, hot: milestones.some((m) => Number(m.variance_days ?? 0) > 0) },
          { key: 'commercial', label: L('Commercial') }, { key: 'updates', label: L('Updates & photos'), count: photosQ.data?.length || undefined },
          { key: 'programme', label: L('Detailed programme') },
        ]} />

        {tab === 'overview' && <div className="stack client-tab-panel">
          <Banner tone={health === 'critical' ? 'warn' : 'info'}>
            {healthMessage(evm, project)}{(evm?.forecast_finish ?? project?.forecast_finish) && <> {L('Current expected completion:')}{' '}<strong>{date(evm?.forecast_finish ?? project?.forecast_finish)}</strong>.</>}
          </Banner>
          <div className="kpis client-primary-kpis">
            <Kpi label={L('Verified complete')} value={num(evm?.pct_earned ?? project?.pct_earned ?? 0, 1)} unit="%" hint={L('Work checked and accepted in the progress system')} />
            <Kpi label={L('Planned by now')} value={num(evm?.pct_planned ?? project?.pct_planned ?? 0, 1)} unit="%" hint={project?.status_date ? `${L('Approved plan at')} ${date(project.status_date)}` : L('Approved programme position')} />
            <Kpi label={L('Schedule position')} value={spiLabel(evm?.spi_status ?? project?.spi_status ?? null, evm?.spi ?? project?.spi ?? null)} hint={(evm?.spi ?? project?.spi) == null ? L('Comparison starts after a baseline is published') : `${L('Technical schedule index')}: ${num(evm?.spi ?? project?.spi, 2)}`}
              status={health === 'critical' ? 'danger' : health === 'attention' ? 'warning' : 'ok'} />
            <Kpi label={L('Expected completion')} value={date(evm?.forecast_finish ?? project?.forecast_finish) || 'Not available'} hint={project?.late_tasks ? `${project.late_tasks} ${L('late activities are being monitored')}` : L('No late activities reported')} status={project?.late_tasks ? 'warning' : 'ok'} />
          </div>
          <div className="dash-grid">
            <Card title={L('Progress trend')} sub={L('The solid line is verified work; the dotted line is the approved plan')}
              actions={<div className="row"><button className={grain === 'day' ? 'primary small' : 'small'} onClick={() => setGrain('day')}>{L('Daily')}</button><button className={grain === 'week' ? 'primary small' : 'small'} onClick={() => setGrain('week')}>{L('Weekly')}</button></div>}>
              <OptionalError error={historyQ.error} onRetry={historyQ.reload} />
              {!historyQ.data ? <Loading lines={5} /> : historyQ.data.length < 2 ? <CompactEmpty>{L('A progress trend will appear after at least two verified reporting dates.')}</CompactEmpty> : <ClientProgressChart rows={historyQ.data} />}
            </Card>
            <Card title={L('What changed')} sub={`${L('Compared with the previous')} ${grain === 'day' ? L('daily') : L('weekly')} ${L('reporting point')}`}>
              <ul className="client-change-list">{changes.map((x, i) => <li key={i}>{x}</li>)}</ul>
            </Card>
          </div>
          {(latestDaily || (photosQ.data?.length ?? 0) > 0) ? <div className="dash-grid">
            {latestDaily && <Card title={L('Latest approved site update')} sub={`${date(latestDaily.diary_date)} · ${latestDaily.number}`}>
              <p>{latestDaily.work_summary || L('No public work summary was entered.')}</p>
              <p className="muted small-text">{latestDaily.activities} {L('activities reported')}{latestDaily.delay_events ? ` · ${latestDaily.delay_events} ${L('delay event(s)')} · ${num(latestDaily.hours_lost, 1)} ${L('hours reported lost')}` : L(' · no delay event reported')}.</p>
            </Card>}
            {(photosQ.data?.length ?? 0) > 0 && <Card title={L('Latest approved photos')} sub={L('Reviewed for client viewing')}>
              <div className="client-photo-grid compact">{photosQ.data!.slice(0, 3).map((p) => <a key={p.id} className="client-photo" href={p.url ?? undefined} target="_blank" rel="noreferrer">{p.url ? <img src={p.url} alt={p.caption} /> : <div className="client-photo-empty"><ImageIcon aria-hidden /></div>}<span><strong>{p.caption}</strong><small>{date(p.captured_at)} · {approvalLabel(p.approved_by_role)}</small></span></a>)}</div>
            </Card>}
          </div> : <CompactEmpty>{L('No client-facing site update or progress photos have been published yet. Verified progress figures above remain available.')}</CompactEmpty>}
          <details className="client-method-details"><summary>{L('How are these figures calculated?')}</summary>
            <div className="dash-grid"><p><strong>{L('Planned by now')}</strong> {L('is the share of approved work scheduled by the reporting date.')}{' '}<strong>{L('Verified complete')}</strong> {L('is work checked and accepted in the progress system; it is not cash paid.')}</p><p><strong>{L('Schedule position')}</strong> {L('uses the technical SPI measure. 1.00 means progress matches the plan; below 1.00 is slower and above 1.00 is faster. The detailed index is shown only as supporting information.')}</p></div>
          </details>
        </div>}

        {tab === 'progress' && <div className="stack client-tab-panel">
          <Card title={L('Planned versus verified progress')} sub={L('Switch between the last 31 daily points and 27 weekly points')} actions={<div className="row"><button className={grain === 'day' ? 'primary small' : 'small'} onClick={() => setGrain('day')}>{L('Daily')}</button><button className={grain === 'week' ? 'primary small' : 'small'} onClick={() => setGrain('week')}>{L('Weekly')}</button></div>}>
            <OptionalError error={historyQ.error} onRetry={historyQ.reload} />{historyQ.data && historyQ.data.length >= 2 ? <ClientProgressChart rows={historyQ.data} /> : <CompactEmpty>{L('At least two verified reporting dates are needed for a trend.')}</CompactEmpty>}
          </Card>
          <div className="dash-grid">
            <Card title={L('Progress by work section')} sub={L('Verified physical progress compared with the approved plan')}><DataTable rows={wbs} rowKey={(r) => r.task_id ?? r.wbs ?? r.name} loading={!overviewQ.data} maxHeight="520px" exportName="client-progress-by-wbs" columns={[
              { key: 'name', label: L('Work section'), id: true, value: (r) => `${r.wbs ?? ''} ${r.name}`, render: (r) => <><span className="muted">{r.wbs} </span>{r.name}</> },
              { key: 'planned', label: L('Planned'), align: 'right', value: (r) => r.pct_planned, render: (r) => `${num(r.pct_planned, 1)}%` },
              { key: 'done', label: L('Verified'), value: (r) => r.pct_earned, render: (r) => <Bar pct={Number(r.pct_earned ?? 0)} /> },
              { key: 'late', label: L('Late activities'), align: 'right', value: (r) => r.late_tasks, render: (r) => r.late_tasks ? <span className="danger-text strong">{r.late_tasks}</span> : '0' },
              { key: 'forecast', label: L('Expected finish'), render: (r) => date(r.forecast_finish) },
            ]} empty={L('No work-section progress has been published.')} /></Card>
            <Card title={L('Progress by block')} sub={L('Verified element progress only')}><OptionalError error={rollupQ.error} onRetry={rollupQ.reload} /><DataTable rows={rollup} rowKey={(r) => r.block} loading={!rollupQ.data} maxHeight="520px" exportName="client-progress-by-block" columns={[
              { key: 'block', label: L('Block'), id: true }, { key: 'elements', label: L('Elements'), align: 'right' }, { key: 'completed', label: L('Completed'), align: 'right' },
              { key: 'delayed', label: L('Delayed'), align: 'right', render: (r) => r.delayed ? <span className="danger-text strong">{r.delayed}</span> : '0' }, { key: 'progress', label: L('Verified'), render: (r) => <Bar pct={r.progress} /> },
            ]} empty={L('No block-level progress has been published.')} /></Card>
          </div>
        </div>}

        {tab === 'milestones' && <div className="stack client-tab-panel"><OptionalError error={milestonesQ.error} onRetry={milestonesQ.reload} />
          {!milestonesQ.data ? <Loading lines={5} /> : !milestones.length ? <CompactEmpty>{L('No unfinished milestones are currently published.')}</CompactEmpty> : <Card title={L('Upcoming milestones')} sub={L('Approved dates, current expected dates and published recovery actions')}><DataTable rows={milestones} rowKey={(r) => r.id} columns={[
            { key: 'name', label: L('Milestone'), id: true }, { key: 'planned', label: L('Approved date'), value: (r) => r.baseline_date, render: (r) => date(r.baseline_date) },
            { key: 'forecast', label: L('Expected date'), value: (r) => r.forecast_date, render: (r) => date(r.forecast_date) },
            { key: 'variance', label: L('Position'), value: (r) => Number(r.variance_days ?? 0), render: (r) => r.variance_days == null || r.variance_days === 0 ? L('On date') : <span className={r.variance_days > 0 ? 'danger-text strong' : 'success-text strong'}>{Math.abs(r.variance_days)} days {r.variance_days > 0 ? L('behind') : L('ahead')}</span> },
            { key: 'recovery', label: L('Recovery / protection action'), value: (r) => r.recovery_action ?? '', render: (r) => <div>{r.recovery_action || <span className="muted">{L('No action published')}</span>}{r.recovery_action && <div className="xs-text muted">{approvalLabel(r.recovery_updated_by_role)} · {date(r.client_recovery_updated_at)}</div>}</div> },
          ]} /></Card>}
        </div>}

        {tab === 'commercial' && <div className="stack client-tab-panel"><OptionalError error={financeQ.error} onRetry={financeQ.reload} />
          <Card title={L('Client commercial position')} sub={L('Contract, certified work and recorded payments only; contractor internal costs are excluded')}>
            {!finance ? <CompactEmpty>{L('No client contract figures have been published.')}</CompactEmpty> : <div className="kpis"><Kpi compact label={L('Current contract value')} value={money(finance.current_contract_value, currency)} hint={`${L('Original')} ${money(finance.original_contract_value, currency)} · ${L('approved changes')} ${money(finance.approved_variations, currency)}`} /><Kpi compact label={L('Work certified')} value={money(finance.certified_to_date, currency)} hint={finance.latest_ipc_no ? `${L('Latest IPC')} ${finance.latest_ipc_no} · ${date(finance.latest_certificate_date)}` : L('No certificate published')} /><Kpi compact label={L('Payments recorded')} value={money(finance.total_paid, currency)} hint={`${L('Total certified payable')} ${money(finance.total_payable, currency)}`} /><Kpi compact label={L('Certified but unpaid')} value={money(finance.payment_outstanding, currency)} hint={L('Certified payable less recorded payments')} status={finance.payment_outstanding > 0 ? 'warning' : 'ok'} /></div>}
          </Card>
          <OptionalError error={variationsQ.error} onRetry={variationsQ.reload} />
          {!variationsQ.data ? <Loading lines={3} /> : !variationsQ.data.length ? <CompactEmpty>{L('No approved variations have been published. The current contract value above remains the client reference.')}</CompactEmpty> : <Card title={L('Approved variations')} sub={L('Changes already approved and included in the client position')}><DataTable rows={variationsQ.data} rowKey={(r) => r.id} columns={[
            { key: 'number', label: L('Variation'), id: true }, { key: 'title', label: L('Approved change') }, { key: 'amount', label: L('Contract effect'), align: 'right', value: (r) => Number(r.amount), render: (r) => money(r.amount, currency) },
            { key: 'time', label: L('Completion effect'), value: (r) => r.completion_date_impact_days ?? 0, render: (r) => r.revised_completion_date ? `${date(r.revised_completion_date)}${r.completion_date_impact_days != null ? ` (${r.completion_date_impact_days >= 0 ? '+' : ''}${r.completion_date_impact_days} ${L('days)')}` : ''}` : r.completion_date_impact_days != null ? `${r.completion_date_impact_days >= 0 ? '+' : ''}${r.completion_date_impact_days} ${L('days')}` : L('No date effect recorded') },
            { key: 'approved', label: L('Verification'), render: (r) => approvalLabel(r.approved_by_role) },
          ]} /></Card>}
        </div>}

        {tab === 'updates' && <div className="stack client-tab-panel">
          <div className="dash-grid"><Card title={L('Published site updates')} sub={L('Submitted or signed daily summaries')}><OptionalError error={dailyQ.error} onRetry={dailyQ.reload} />
            {!dailyQ.data ? <Loading lines={4} /> : !dailyQ.data.length ? <CompactEmpty>{L('No client-facing daily update has been published yet. This does not mean no work was performed.')}</CompactEmpty> : <DataTable rows={dailyQ.data} rowKey={(r) => r.id} columns={[
              { key: 'date', label: L('Date'), id: true, value: (r) => r.diary_date, render: (r) => date(r.diary_date) }, { key: 'summary', label: L('Published summary'), value: (r) => r.work_summary ?? '', render: (r) => r.work_summary || L('No summary entered') },
              { key: 'activities', label: L('Activities'), align: 'right' }, { key: 'delays', label: L('Reported delay'), render: (r) => r.delay_events ? `${r.delay_events} ${L('event(s)')} · ${num(r.hours_lost, 1)} ${L('hours')}` : L('None reported') },
            ]} />}</Card>
            <Card title={L('Client-safe risks and issues')} sub={L('Only summaries approved for external viewing')}><OptionalError error={risksQ.error} onRetry={risksQ.reload} />
              {!risksQ.data ? <Loading lines={4} /> : !risksQ.data.length ? <CompactEmpty>{L('No client-visible risks are currently open. This means none are published here; it is not a guarantee that the project has no risk.')}</CompactEmpty> : <DataTable rows={risksQ.data} rowKey={(r) => r.id} columns={[
                { key: 'summary', label: L('Risk / issue'), id: true }, { key: 'rating', label: L('Attention'), render: (r) => <Badge tone={r.rating === 'critical' ? 'danger' : r.rating === 'attention' ? 'warning' : 'neutral'} label={r.rating === 'attention' ? L('Needs attention') : humanize(r.rating)} icon={null} /> },
                { key: 'mitigation', label: L('Action'), render: (r) => <div>{r.mitigation || L('Monitoring')}<div className="xs-text muted">{approvalLabel(r.approved_by_role)}{r.client_approved_at ? ` · ${date(r.client_approved_at)}` : ''}</div></div> },
              ]} />}</Card></div>
          <Card title={L('Approved progress photos')} sub={L('Only reviewed photos approved for client viewing')}><OptionalError error={photosQ.error} onRetry={photosQ.reload} />
            {!photosQ.data ? <Loading lines={4} /> : !photosQ.data.length ? <CompactEmpty>{L('No progress photos have been approved for client viewing yet.')}</CompactEmpty> : <div className="client-photo-grid">{photosQ.data.map((p) => <a key={p.id} className="client-photo" href={p.url ?? undefined} target="_blank" rel="noreferrer">{p.url ? <img src={p.url} alt={p.caption} loading="lazy" /> : <div className="client-photo-empty"><ImageIcon aria-hidden /></div>}<span><strong>{p.caption}</strong><small>{[p.block_code, p.level_code, date(p.captured_at), p.tag && humanize(p.tag)].filter(Boolean).join(' · ')}</small><small>{approvalLabel(p.approved_by_role)} · {date(p.client_approved_at)}</small></span></a>)}</div>}
          </Card>
        </div>}

        {tab === 'programme' && <div className="stack client-tab-panel"><OptionalError error={tasksQ.error} onRetry={tasksQ.reload} />
          <Banner tone="info">{L('This is the detailed programme for readers who need activity-level information. Task ID is a simple 1-N row number; WBS shows where each activity sits in the project structure.')}</Banner>
          <Card title={L('Detailed programme')} sub={`${tasksQ.data?.length ?? 0} ${L('published rows')}`}><DataTable rows={tasksQ.data ?? []} rowKey={(r) => r.id} loading={!tasksQ.data} maxHeight="680px" exportName="client-programme" stickyFirst columns={[
            { key: 'task_no', label: L('Task ID'), id: true, align: 'right' }, { key: 'wbs', label: 'WBS' }, { key: 'name', label: L('Activity'), render: (r) => <span className={r.is_summary ? 'strong' : ''} style={{ paddingLeft: Math.max(0, r.outline_level - 1) * 14 }}>{r.is_milestone ? '◆ ' : ''}{r.name}</span> },
            { key: 'status', label: L('Status'), value: taskStatus, render: (r) => r.is_summary ? null : <Badge value={taskStatus(r)} /> }, { key: 'finish', label: L('Approved finish'), value: (r) => r.baseline_finish ?? r.planned_finish, render: (r) => date(r.baseline_finish ?? r.planned_finish) },
            { key: 'forecast', label: L('Expected finish'), value: (r) => r.forecast_finish, render: (r) => date(r.forecast_finish) }, { key: 'progress', label: L('Verified'), value: (r) => Number(r.pct_complete), render: (r) => <Bar pct={Number(r.pct_complete)} /> },
            { key: 'critical', label: L('Attention'), value: (r) => r.is_critical ? 'Critical' : '', render: (r) => r.is_critical ? <Badge tone="danger" label={L('Critical')} /> : null },
          ]} empty={L('No programme activities have been published.')} /></Card>
        </div>}

        <p className="muted small-text client-privacy-note">{L('Read-only client view. It contains verified progress and approved client-facing information only. Contractor internal costs, supplier rates, payroll, procurement, internal notes, staff details and workflow records are excluded.')}</p>
      </div>

      <section className="client-report print-only print-doc">
        <header className="client-report-head">
          <div><strong>{auth.project?.name ?? L('Project')}</strong><span>{reportKind === 'weekly' ? L('Weekly') : L('Monthly')} {L('client progress report')}</span></div>
          <div className={`client-report-status ${health}`}>{HEALTH[health].label}</div>
        </header>
        <div className="client-report-meta">
          <span>{L('Programme:')}{' '}<strong>{schedule?.code} · {schedule?.name}</strong></span>
          <span>{L('Report generated:')}{' '}<strong>{dateTime(reportGeneratedAt || publicationQ.data?.last_updated) || '—'}</strong></span>
          <span>{L('Progress verified through:')}{' '}<strong>{date(publicationQ.data?.verified_through) || date(schedule?.status_date) || '—'}</strong></span>
          <span>{L('Last published update:')}{' '}<strong>{dateTime(publicationQ.data?.last_updated) || '—'}</strong></span>
        </div>
        <div className="client-report-kpis">
          <div><span>{L('Verified complete')}</span><strong>{num(evm?.pct_earned ?? project?.pct_earned ?? 0, 1)}%</strong></div>
          <div><span>{L('Planned by now')}</span><strong>{num(evm?.pct_planned ?? project?.pct_planned ?? 0, 1)}%</strong></div>
          <div><span>{L('Schedule position')}</span><strong>{spiLabel(evm?.spi_status ?? project?.spi_status ?? null, evm?.spi ?? project?.spi ?? null)}</strong><small>{(evm?.spi ?? project?.spi) == null ? L('Baseline comparison unavailable') : `${L('Technical index')} ${num(evm?.spi ?? project?.spi, 2)}`}</small></div>
          <div><span>{L('Expected finish')}</span><strong>{date(evm?.forecast_finish ?? project?.forecast_finish) || '—'}</strong></div>
        </div>
        <h2>{L('Progress trend')}</h2>
        <ClientProgressPrintChart rows={reportHistory.length >= 2 ? reportHistory : historyQ.data ?? []} />
        <div className="client-report-cols">
          <div><h2>{L('What changed')}</h2><ul>{changes.map((x, i) => <li key={i}>{x}</li>)}</ul></div>
          <div><h2>{L('Latest site update')}</h2><p><strong>{date(latestDaily?.diary_date) || L('No update')}</strong></p><p>{latestDaily?.work_summary || L('No public site update has been published.')}</p></div>
        </div>
        <h2>{L('Upcoming milestones')}</h2>
        <table><thead><tr><th>{L('Milestone')}</th><th>{L('Approved')}</th><th>{L('Expected')}</th><th>{L('Variance')}</th><th>{L('Recovery / protection action')}</th></tr></thead><tbody>
          {!milestones.length && <tr><td colSpan={5}>{L('No unfinished milestones are currently published.')}</td></tr>}
          {milestones.slice(0, 8).map((m) => <tr key={m.id}><td>{m.name}</td><td>{date(m.baseline_date)}</td><td>{date(m.forecast_date)}</td><td>{m.variance_days == null || m.variance_days === 0 ? L('On date') : `${Math.abs(m.variance_days)} ${L('days')} ${m.variance_days > 0 ? L('behind') : L('ahead')}`}</td><td>{m.recovery_action || L('No action published')}{m.recovery_action && <small> · {approvalLabel(m.recovery_updated_by_role)}</small>}</td></tr>)}
        </tbody></table>
        <div className="client-report-cols">
          <div><h2>{L('Approved variations')}</h2>{!(variationsQ.data?.length) ? <p>{L('No approved variations have been published.')}</p> : <ul>{variationsQ.data.slice(0, 6).map((v) => <li key={v.id}><strong>{v.number}</strong> {v.title}: {money(v.amount, currency)}{v.revised_completion_date ? ` · ${L('completion')} ${date(v.revised_completion_date)}` : ''} · {approvalLabel(v.approved_by_role)}</li>)}</ul>}</div>
          <div><h2>{L('Client-visible risks')}</h2>{!(risksQ.data?.length) ? <p>{L('No client-visible risks are currently published; this is not a guarantee that the project has no risk.')}</p> : <ul>{risksQ.data.slice(0, 6).map((r) => <li key={r.id}><strong>{r.rating === 'attention' ? L('Needs attention') : humanize(r.rating)}:</strong> {r.summary}{r.mitigation ? ` — ${r.mitigation}` : ''} · {approvalLabel(r.approved_by_role)}</li>)}</ul>}</div>
        </div>
        {!!photosQ.data?.length && <><h2>{L('Approved progress photos')}</h2><div className="client-report-photos">{photosQ.data.slice(0, 4).map((p) => <figure key={p.id}>{p.url && <img src={p.url} alt={p.caption} />}<figcaption>{p.caption}<br /><span>{date(p.captured_at)}</span></figcaption></figure>)}</div></>}
        <footer>{L('Client-facing report. Contractor internal costs, supplier rates, payroll, procurement and internal notes are excluded.')}</footer>
      </section>
    </Page>
  );
}
