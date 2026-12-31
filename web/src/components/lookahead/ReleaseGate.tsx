// Weekly release gate: each committed task gets a readiness check (drawing current & acknowledged, permits,
// inspections / hold points, equipment, open constraints, stop-work). Only ready work is released to foremen.
// Server: release_check / release_week / ppc_history (migration 20261231000060_drawing_impact_release.sql).
import { useAuth } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { supabase } from '../../lib/supabase';
import { date } from '../../lib/format';
import type { PpcHistory, ReleaseItem, ReleaseWeek } from '../../lib/contract-drawings';
import { Badge } from '../Badge';
import { DataTable } from '../DataTable';
import { confirm } from '../Dialog';
import { useBusy } from '../Form';
import { Card, ErrorBanner, Loading } from '../Page';
import { toast } from '../toast';
import { drawingRpc } from '../drawings/data';
import { tr } from '../evm/data';

import { L } from '../../lib/i18n';
const RELEASERS = ['coordinator', 'manager', 'admin'];

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}

function StatusBadge({ it }: { it: ReleaseItem }) {
  if (it.release_status === 'released') return <Badge value="approved" label={tr('Released', 'ተለቋል')} />;
  if (it.blockers.length) return <Badge value="rejected" label={tr('Blocked', 'ታግዷል')} />;
  return <Badge value="pending" label={tr('Ready to release', 'ለመልቀቅ ዝግጁ')} />;
}

export function ReleaseGate({ weekId }: { weekId: string }) {
  const role = useAuth().profile?.role;
  const q = useAsync(() => rpc<ReleaseWeek>('release_check', { p_week: weekId }), [weekId], { key: 'la-release' });
  const { busy, error, run } = useBusy();
  const w = q.data;
  const items = w?.items ?? [];
  const ready = items.filter((i) => i.release_status !== 'released' && !i.blockers.length && i.outcome === 'pending');
  const blocked = items.filter((i) => i.release_status !== 'released' && i.blockers.length);
  const released = items.filter((i) => i.release_status === 'released');
  const canRelease = !!role && RELEASERS.includes(role) && w?.status !== 'closed';

  const release = () => run(async () => {
    if (!(await confirm({ title: `${tr('Release ready work for week', 'ዝግጁ ሥራ ልቀቅ — ሳምንት')} ${w!.week_no}?`,
      body: `${ready.length} ${tr('ready', 'ዝግጁ')} · ${blocked.length} ${tr('blocked (blocked tasks stay visible with the reason).', 'ታግዷል (የታገዱ ሥራዎች ከምክንያቱ ጋር ይታያሉ)።')}`, confirm: tr('Release', 'ልቀቅ') }))) return;
    const r = await drawingRpc('release_week', { week_id: weekId });
    toast.success(`${r.released ?? 0} ${tr('released to foremen', 'ለፎርማን ተለቋል')}${Number(r.blocked) ? ` · ${r.blocked} ${tr('blocked', 'ታግዷል')}` : ''}`);
    q.reload();
  });

  return (
    <Card flush title={tr('Release to foremen', 'ለፎርማን መልቀቅ')}
      sub={tr('Only work that passes every check is released; foremen see released work in My day and on the phone.', 'ሁሉንም ፍተሻ ያለፈ ሥራ ብቻ ይለቀቃል።')}
      actions={canRelease ? <button className="primary small" disabled={busy || !ready.length} title={!ready.length ? tr('Nothing ready to release', 'ለመልቀቅ ዝግጁ ሥራ የለም') : undefined} onClick={() => void release()}>
        {busy && <span className="spinner" />}{tr('Release ready work', 'ዝግጁ ሥራ ልቀቅ')} ({ready.length})</button> : undefined}>
      <ErrorBanner error={error ?? q.error} onRetry={q.reload} />
      {!w ? <Loading lines={3} /> : (
        <>
          <p className="muted small-text" style={{ margin: '8px 12px' }}>
            {released.length} {tr('released', 'ተለቋል')} · {ready.length} {tr('ready', 'ዝግጁ')} · {blocked.length} {tr('blocked', 'ታግዷል')}
          </p>
          <DataTable rows={items} rowKey={(r) => r.commitment_id} maxHeight="none" exportName={`release-W${w.week_no}`}
            empty={{ title: tr('Nothing committed yet', 'ገና ቃል አልተገባም'), body: tr('Commit tasks for the week first, then release the ready ones.', 'መጀመሪያ የሳምንቱን ሥራዎች ቃል ይግቡ፣ ከዚያ ዝግጁዎቹን ይልቀቁ።') }}
            columns={[
              { key: 'task', label: tr('Task', 'ሥራ'), render: (r) => <>{r.task}{r.description !== r.task ? <span className="muted"> · {r.description}</span> : null}</>, value: (r) => r.task },
              { key: 'resp', label: tr('Foreman', 'ፎርማን'), render: (r) => r.responsible_name ?? <span className="muted">—</span>, value: (r) => r.responsible_name ?? '' },
              { key: 'status', label: tr('Status', 'ሁኔታ'), render: (r) => <StatusBadge it={r} />, value: (r) => r.release_status },
              { key: 'why', label: tr('Why not ready', 'ምክንያት'), sortable: false, render: (r) => (r.release_status === 'released'
                ? <span className="muted xs-text">{r.released_at ? date(r.released_at) : ''}</span>
                : r.blockers.length ? <ul className="la-blockers">{r.blockers.map((b, i) => <li key={i}>{b.label}</li>)}</ul> : null),
                value: (r) => r.blockers.map((b) => b.label).join('; ') },
            ]} />
        </>
      )}
    </Card>
  );
}

/** Planned vs completed per week (PPC) and the reasons work was missed. */
export function PpcHistoryCard({ projectId }: { projectId: string }) {
  const q = useAsync(() => rpc<PpcHistory>('ppc_history', { p_project: projectId, p_weeks: 12 }), [projectId], { key: 'la-ppc-history' });
  const h = q.data;
  const maxReason = Math.max(1, ...(h?.reasons ?? []).map((r) => r.count));
  return (
    <Card title={tr('Plan complete by week (PPC)', 'የዕቅድ አፈጻጸም በሳምንት (PPC)')} sub={tr('Promised vs finished, and why work was missed', 'የተገባ ቃል እና የተጠናቀቀ፣ ያልተጠናቀቀበት ምክንያት')}>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      {!h ? <Loading lines={3} /> : !h.weeks.length ? <p className="muted">{tr('No closed weeks yet.', 'ገና የተዘጋ ሳምንት የለም።')}</p> : (
        <div className="stack">
          <div className="la-ppc-bars">
            {h.weeks.map((wk) => (
              <div key={wk.week_id} className="la-ppc-bar" title={`W${wk.week_no} · ${wk.completed ?? 0}/${wk.committed ?? 0} · ${wk.released} ${L('released')}`}>
                <div className="la-ppc-fill" style={{ height: `${Math.max(2, Math.round(wk.ppc ?? 0))}%` }} />
                <span className="xs-text">{wk.ppc == null ? '—' : `${Math.round(wk.ppc)}%`}</span>
                <span className="xs-text muted">W{wk.week_no}</span>
              </div>
            ))}
          </div>
          {h.reasons.length > 0 && (
            <div className="stack tight">
              <strong className="small-text">{tr('Reasons for misses', 'ያልተጠናቀቀበት ምክንያት')}</strong>
              {h.reasons.map((r) => (
                <div key={r.code} className="row nowrap small-text">
                  <span style={{ minWidth: 160 }}>{r.label}</span>
                  <span className="la-reason-bar" style={{ width: `${Math.round((60 * r.count) / maxReason)}%` }} />
                  <span className="muted">{r.count}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
