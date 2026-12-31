// Red banner on request / order / issue screens while the current project is on hold, closed or cancelled.
import React from 'react';
import { useSession } from '../lib/app';
import { isOnHold, stageOf } from '../lib/contract-stages';
import { fmtDate } from '../lib/format';
import { st, type StKey } from '../lib/stages-i18n';
import { useLocale } from '../lib/i18n';
import { Banner } from './ui';

export function HoldBanner() {
  useLocale();
  const { project } = useSession();
  if (!project || !isOnHold(project)) return null;
  const s = stageOf(project);
  const since = project.stage_since ? ` ${st('st.since', { date: fmtDate(project.stage_since) })}.` : '';
  const reason = project.stage_reason ? ` ${project.stage_reason}` : '';
  return s === 'suspended'
    ? <Banner tone="danger" icon="hand-back-left-outline" title={st('st.hold.title', { code: project.code })} text={st('st.hold.text') + since + reason} />
    : <Banner tone="danger" icon="lock-outline" title={st('st.closed.title', { code: project.code, stage: st(`st.stage.${s}` as StKey) })} text={st('st.closed.text') + since} />;
}

/** The message for a refused save (offline as well as online), or null when the project is open. */
export function holdRefusal(project: { stage?: string | null } | null | undefined): string | null {
  if (!isOnHold(project)) return null;
  return stageOf(project) === 'suspended' ? st('st.refused') : st('st.refusedClosed');
}
