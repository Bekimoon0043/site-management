import { Link } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { STAGE_HELP, STAGE_LABEL, STAGE_TONE, stageOf } from '../../lib/contract-stages';
import { Badge } from '../Badge';

/** The current project's stage as a badge, linking to Project stage & close-out. */
export function StageBadge() {
  const { project } = useAuth();
  if (!project) return null;
  const s = stageOf(project);
  return (
    <Link to="/project-stage" style={{ textDecoration: 'none' }} title={STAGE_HELP[s]}>
      <Badge label={STAGE_LABEL[s]} tone={STAGE_TONE[s]} />
    </Link>
  );
}
