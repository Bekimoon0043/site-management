import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { isExternalRole } from '../../lib/contract';
import { date } from '../../lib/format';
import { STAGE_LABEL, holdMessage, isOnHold, stageOf } from '../../lib/contract-stages';
import { Banner } from '../Page';

/** Red strip on every page while the current project is on hold, closed or cancelled. */
export function HoldStrip() {
  const auth = useAuth();
  const loc = useLocation();
  const p = auth.project;
  if (!p || !isOnHold(p) || (auth.profile && isExternalRole(auth.profile.role))) return null;
  const s = stageOf(p);
  const here = loc.pathname.startsWith('/project-stage');
  return (
    <div style={{ padding: "var(--sp-3) var(--sp-5) 0" }}>
      <Banner tone={s === 'suspended' ? 'error' : 'warn'}
        action={here ? undefined : <Link to="/project-stage" className="small">{STAGE_LABEL[s]} — details</Link>}>
        {holdMessage(p)}{p.stage_since ? ` Since ${date(p.stage_since)}.` : ''}{p.stage_reason ? ` ${p.stage_reason}` : ''}
      </Banner>
    </div>
  );
}
