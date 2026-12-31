// My day additions (migration 20261231000060): work released to me for this / next week by the weekly release
// gate, and reissued drawings I still have to acknowledge before working from them.
import { Link } from 'react-router-dom';
import { ArrowRight, FileWarning } from 'lucide-react';
import { useAsync } from '../lib/hooks';
import { supabase } from '../lib/supabase';
import { date, num } from '../lib/format';
import { L } from '../lib/i18n';
import type { DrawingToAck, ReleasedWork } from '../lib/contract-drawings';
import { Card, Loading } from './ui';

async function load(projectId: string) {
  const [rel, ack] = await Promise.all([
    supabase.rpc('my_released_work', { p_project: projectId }),
    supabase.rpc('my_drawings_to_acknowledge', { p_project: projectId }),
  ]);
  // Older databases without the migration: show nothing rather than an error.
  return { released: (rel.error ? [] : rel.data ?? []) as ReleasedWork[], toAck: (ack.error ? [] : ack.data ?? []) as DrawingToAck[] };
}

export function MyDayRelease({ projectId, compact = false }: { projectId: string; compact?: boolean }) {
  const q = useAsync(() => load(projectId), [projectId], { key: 'my-day-release', staleTime: 30_000 });
  const d = q.data;
  if (compact && d && !d.released.length && !d.toAck.length) return null;
  return (
    <>
      {!!d?.toAck.length && (
        <Card title={L('Drawings to acknowledge')} actions={<Link to="/drawings">{L('Open')} <ArrowRight size={12} aria-hidden /></Link>}>
          <ul className="myday-list">{d.toAck.slice(0, 6).map((x) => (
            <li key={x.revision_id}><FileWarning size={14} aria-hidden /> <Link to={`/drawings/${x.revision_id}`}>{x.doc_no} rev {x.rev}</Link>
              <span className="small-text muted"> · {x.title}{x.impacts ? ` · ${x.impacts} affected` : ''}</span></li>
          ))}</ul>
        </Card>
      )}
      <Card title={L('Released to me this week')} sub={L('Only released work is ready to start')}
        actions={<Link to="/lookahead">{L('Open')} <ArrowRight size={12} aria-hidden /></Link>}>
        {!d ? <Loading lines={2} /> : d.released.length
          ? <ul className="myday-list">{d.released.slice(0, compact ? 3 : 10).map((r) => (
              <li key={r.commitment_id}><span className="grow">{r.wbs ? <span className="muted">{r.wbs} </span> : null}{r.task}{r.description !== r.task ? <span className="muted"> · {r.description}</span> : null}</span>
                <span className="small-text muted tnum">W{r.week_no}{r.target_pct != null ? ` → ${num(r.target_pct, 0)} %` : ''} · {date(r.week_end)}</span></li>
            ))}</ul>
          : <p className="muted mb-0">{L("Nothing released to you yet.")}</p>}
      </Card>
    </>
  );
}
