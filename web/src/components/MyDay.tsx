// "My day": the work waiting for the signed-in person on this project — inbox, own requests to fix, today's
// diary, schedule tasks running today, inspections due — plus 3–4 big quick actions for the role.
// Full page for site engineers (/my-day), compact strip on top of the dashboard for office roles.
import { Link } from 'react-router-dom';
import { ArrowRight, OctagonX, BookOpen, Camera, CheckCheck, ClipboardList, ClipboardPen, CalendarRange, FileClock, Boxes } from 'lucide-react';
import type { ComponentType } from 'react';
import { useAuth, useProjectId } from '../lib/auth';
import { useAsync } from '../lib/hooks';
import { check, supabase } from '../lib/supabase';
import { useNavCounts } from '../lib/approvals';
import { date, humanize, num, today } from '../lib/format';
import { navFor } from '../nav';
import { L } from '../lib/i18n';
import { Badge, Card, Empty, ErrorBanner, Loading, Page } from './ui';
import { MyDayRelease } from './MyDayRelease';

interface Mr { id: string; number: string; status: string; updated_at: string }
interface Diary { id: string; number: string; status: string; created_by: string }
interface Task { id: string; name: string; wbs: string | null; planned_finish: string | null; pct_complete: number }
interface Insp { id: string; number: string; requested_for: string | null }
interface Stop { id: string; number: string; reason: string; location_text: string | null }

async function loadMyDay(projectId: string, me: string) {
  const t = today();
  const end = `${t}T23:59:59`;
  const [mrs, diaries, schedules, insp, stops] = await Promise.all([
    supabase.from('material_requests').select('id, number, status, updated_at').eq('project_id', projectId).eq('requested_by', me)
      .in('status', ['draft', 'returned', 'submitted', 'reviewed', 'approved', 'sourced', 'ordered', 'partially_issued'])
      .order('updated_at', { ascending: false }).limit(50).then(check) as Promise<Mr[]>,
    supabase.from('site_diaries').select('id, number, status, created_by').eq('project_id', projectId).eq('diary_date', t).then(check) as Promise<Diary[]>,
    supabase.from('schedules').select('id').eq('project_id', projectId).eq('status', 'active').then(check) as Promise<{ id: string }[]>,
    supabase.from('inspections').select('id, number, requested_for').eq('project_id', projectId).eq('status', 'requested')
      .or(`requested_for.is.null,requested_for.lte.${end}`).order('requested_for').limit(20).then(check) as Promise<Insp[]>,
    // Stop-work orders in force (20261230000040_safety.sql): shown first, so nobody works in a stopped area.
    supabase.from('stop_work_orders').select('id, number, reason, location_text').eq('project_id', projectId).in('status', ['active', 'lift_requested'])
      .order('raised_at', { ascending: false }).limit(5).then((r) => (r.error ? [] : r.data ?? [])) as Promise<Stop[]>,
  ]);
  const tasks = schedules.length
    ? (check(await supabase.from('schedule_tasks').select('id, name, wbs, planned_finish, pct_complete')
        .in('schedule_id', schedules.map((s) => s.id)).is('deleted_at', null).eq('is_summary', false).lt('pct_complete', 100)
        .lte('planned_start', t).gte('planned_finish', t).order('planned_finish').limit(12)) as Task[])
    : [];
  return { mrs, diaries, tasks, insp, stops, hasSchedule: schedules.length > 0 };
}

interface Action { to: string; label: string; icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }> }

function actionsFor(role: string | undefined, diaryId: string | undefined): Action[] {
  const diary = { to: diaryId ? `/diary/${diaryId}` : '/daily-progress', label: L(diaryId ? "Today's site diary" : 'Start today’s diary'), icon: BookOpen };
  switch (role) {
    case 'site_engineer':
      return [{ to: '/daily-progress', label: L("Report today's output"), icon: ClipboardPen }, { to: '/requests?new=mr', label: L('Request material'), icon: ClipboardList },
        diary, { to: '/photos', label: L('Add site photos'), icon: Camera }];
    case 'office_engineer':
      return [{ to: '/approvals', label: L('Verify & approve'), icon: CheckCheck }, { to: '/daily-progress', label: L('Daily progress'), icon: ClipboardPen },
        { to: '/office', label: L('RFIs & documents'), icon: FileClock }];
    case 'store_keeper':
      return [{ to: '/store#incoming', label: L('Receive delivery'), icon: Boxes }, { to: '/approvals', label: L('Orders to issue'), icon: CheckCheck }, { to: '/photos', label: L('Add photos'), icon: Camera }];
    default:
      return [{ to: '/approvals', label: L('Approvals'), icon: CheckCheck }, { to: '/requests', label: L('Requests'), icon: ClipboardList },
        { to: '/lookahead', label: L('Monthly tasks'), icon: CalendarRange }];
  }
}

/** Shared body. `compact` = one row of cards (dashboard top). */
export function MyDayBody({ compact = false }: { compact?: boolean }) {
  const projectId = useProjectId();
  const auth = useAuth();
  const me = auth.profile?.id ?? '';
  const role = auth.profile?.role;
  const routes = new Set(navFor(role, auth.can).map((n) => n.to));
  const ok = (to: string) => routes.has(to.split(/[?#]/)[0]) || /^\/diary\/./.test(to);
  const q = useAsync(() => loadMyDay(projectId, me), [projectId, me], { key: 'my-day', staleTime: 30_000 });
  const nc = useNavCounts(auth.projectId, auth.can, role);
  const d = q.data;
  const fix = d?.mrs.filter((m) => m.status === 'draft' || m.status === 'returned') ?? [];
  const waiting = d ? d.mrs.length - fix.length : 0;
  const myDiary = d?.diaries.find((x) => x.created_by === me) ?? d?.diaries[0];
  const inbox = nc.data?.approvals ?? 0;
  const acts = actionsFor(role, myDiary?.id).filter((a) => ok(a.to));

  return (
    <div className={compact ? 'myday compact' : 'myday'}>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      {!!d?.stops.length && (
        <Link to="/safety#stops" className="myday-stop" role="alert">
          <OctagonX size={18} aria-hidden />
          <span><strong>{L('Work stopped')}:</strong> {d.stops.map((x) => `${x.location_text ?? x.number} — ${x.reason}`).join(' · ')}</span>
          <ArrowRight size={14} aria-hidden />
        </Link>
      )}
      <div className="myday-actions">
        {acts.map((a) => {
          const I = a.icon;
          return <Link key={a.to + a.label} to={a.to} className="myday-action"><I size={22} aria-hidden /><span>{a.label}</span></Link>;
        })}
      </div>
      <div className="myday-grid">
        {(role === 'site_engineer' || !compact) && <MyDayRelease projectId={projectId} compact={compact} />}
        {ok('/approvals') && (
          <Card title={L('Waiting for you')} actions={<Link to="/approvals">{L('Inbox')} <ArrowRight size={12} aria-hidden /></Link>}>
            {!nc.data ? <Loading lines={2} /> : inbox
              ? <p className="mb-0"><strong className="myday-big">{inbox}</strong> item{inbox === 1 ? '' : 's'} to decide or act on.</p>
              : <p className="muted mb-0">Nothing waiting for you.</p>}
          </Card>
        )}
        {ok('/requests') && (
          <Card title={L('My requests')} actions={<Link to="/requests?view=action">{L('Open')} <ArrowRight size={12} aria-hidden /></Link>}>
            {!d ? <Loading lines={2} /> : (
              <>
                {fix.length > 0
                  ? <ul className="myday-list">{fix.slice(0, compact ? 3 : 6).map((m) => (
                      <li key={m.id}><Link to={`/requests/${m.id}`}>{m.number}</Link> <Badge tone={m.status === 'returned' ? 'warning' : 'neutral'} label={L(m.status === 'returned' ? 'Returned — fix and resend' : 'Draft — not sent')} icon={null} /></li>
                    ))}</ul>
                  : <p className="muted mb-0">{L('Nothing to fix.')}</p>}
                {waiting > 0 && <p className="small-text muted mb-0 mt-1">{waiting} in progress with others.</p>}
              </>
            )}
          </Card>
        )}
        {(ok('/diary') || ok('/daily-progress')) && (
          <Card title={L("Today's site diary")}>
            {!d ? <Loading lines={2} /> : myDiary
              ? <p className="mb-0"><Link to={`/diary/${myDiary.id}`}>{myDiary.number}</Link> <Badge tone={myDiary.status === 'draft' ? 'warning' : 'success'} label={humanize(myDiary.status)} icon={null} />
                  {myDiary.status === 'draft' && <span className="small-text muted"> · complete and submit before you leave site</span>}</p>
              : <p className="muted mb-0">{L("Not started. Reporting today's output opens it.")}</p>}
          </Card>
        )}
        {!compact && ok('/daily-progress') && (
          <Card title={L('Tasks running today')} sub={d?.hasSchedule === false ? undefined : L('Planned for today and not finished')}
            actions={<Link to="/daily-progress">{L('Report output')} <ArrowRight size={12} aria-hidden /></Link>}>
            {!d ? <Loading lines={4} /> : !d.hasSchedule
              ? <p className="muted mb-0">No schedule yet. The office engineer imports it; you can still keep the site diary.</p>
              : d.tasks.length
                ? <ul className="myday-list">{d.tasks.map((t) => (
                    <li key={t.id}><span className="grow">{t.wbs ? <span className="muted">{t.wbs} </span> : null}{t.name}</span>
                      <span className="small-text muted tnum">{num(t.pct_complete, 0)} % · due {date(t.planned_finish)}</span></li>
                  ))}</ul>
                : <p className="muted mb-0">No task is planned for today.</p>}
          </Card>
        )}
        {!compact && ok('/quality') && (
          <Card title={L('Inspections due')} actions={<Link to="/quality#inspections">{L('Open')} <ArrowRight size={12} aria-hidden /></Link>}>
            {!d ? <Loading lines={2} /> : d.insp.length
              ? <ul className="myday-list">{d.insp.slice(0, 6).map((i) => (
                  <li key={i.id}><Link to={`/quality/inspections/${i.id}`}>{i.number}</Link>{i.requested_for && <span className="small-text muted"> · {date(i.requested_for)}</span>}</li>
                ))}</ul>
              : <p className="muted mb-0">No inspection requested for today.</p>}
          </Card>
        )}
      </div>
    </div>
  );
}

export function MyDay() {
  const auth = useAuth();
  const first = (auth.profile?.full_name ?? '').split(/\s+/)[0];
  return (
    <Page title={first ? `${L('Good day')}, ${first}` : L('My day')} subtitle={`${auth.project ? `${auth.project.code} · ${auth.project.name} · ` : ''}${date(today())}`}>
      {auth.project ? <MyDayBody /> : <Empty title="No project selected">{L('Ask a coordinator to add you to a project.')}</Empty>}
    </Page>
  );
}
