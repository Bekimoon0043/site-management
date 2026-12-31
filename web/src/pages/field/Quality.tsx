import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { countRows, supabase } from '../../lib/supabase';
import { canField } from '../../lib/contract-field';
import { money } from '../../lib/format';
import { Kpi, Page, Tabs, useHashTab } from '../../components/ui';
import { loadSummary } from '../../components/quality/data';
import { InspectionsTab } from './QualityInspections';
import { SnagsTab } from './QualitySnags';
import { TemplatesTab } from './QualityTemplates';
import { AcceptanceTab } from './QualityAcceptance';
import { NcrsTab } from './QualityNcrs';
import { ItpsTab } from './QualityItps';
import '../../components/quality/quality.css';

import { L } from '../../lib/i18n';
const TABS = ['inspections', 'accepted', 'ncrs', 'snags', 'itps', 'templates'] as const;
type Tab = (typeof TABS)[number];

/** Quality: inspections, accepted quantities, NCRs, snag list, inspection & test plans, checklist templates (P1-7, M19). */
export function Quality() {
  const projectId = useProjectId();
  const auth = useAuth();
  const [tab, setTab] = useHashTab<Tab>(TABS, 'inspections');
  const counts = useAsync(async () => {
    const [requested, open] = await Promise.all([
      countRows(() => supabase.from('inspections').select('id', { count: 'exact', head: true }).eq('project_id', projectId).eq('status', 'requested')),
      countRows(() => supabase.from('snags').select('id', { count: 'exact', head: true }).eq('project_id', projectId).in('status', ['open', 'in_progress', 'ready_for_review', 'reopened'])),
    ]);
    return { requested, open };
  }, [projectId], { key: 'quality-counts' });
  const s = useAsync(() => loadSummary(projectId), [projectId], { key: 'quality-summary' });
  const canTemplates = canField(auth.profile?.role, 'checklist.edit');
  const S = s.data;
  return (
    <Page title={L("Quality")} subtitle={L("Inspect the work, accept what passes, and fix what does not")}>
      {S && (
        <div className="kpis" style={{ marginBottom: "var(--sp-3)" }}>
          <Kpi compact label={L("Inspections requested")} value={S.inspections_requested} status={S.inspections_requested ? 'warning' : undefined} hint={`${S.inspections_done_30d} ${L("done in 30 days ·")} ${S.inspections_failed_30d} failed`} />
          <Kpi compact label={L("Quantities to accept")} value={S.acceptances_pending} status={S.acceptances_pending ? 'warning' : undefined} hint={`${S.measurements_open} ${L("measurements not fully accepted")}`} />
          <Kpi compact label={L("Open NCRs")} value={S.ncrs_open} status={S.ncrs_overdue ? 'danger' : S.ncrs_open ? 'warning' : 'ok'} hint={`${S.ncrs_blocking} ${L("blocking ·")} ${S.ncrs_overdue} ${L("overdue ·")} ${S.ncrs_verification} ${L("to verify")}`} />
          {S.rework_cost !== null && <Kpi compact label={L("Rework cost")} value={money(S.rework_cost)} hint={L("Recorded on NCRs")} />}
        </div>
      )}
      <Tabs label={L("Quality sections")} value={tab === 'templates' ? 'itps' : tab} onChange={setTab} tabs={[
        { key: 'inspections', label: L("Inspections"), count: counts.data?.requested || undefined, hot: !!counts.data?.requested },
        { key: 'accepted', label: L("Quantities"), count: S?.acceptances_pending || undefined, hot: !!S?.acceptances_pending },
        { key: 'ncrs', label: L("NCRs"), count: S?.ncrs_open || undefined, hot: !!S?.ncrs_overdue },
        { key: 'snags', label: L("Snags"), count: counts.data?.open || undefined, hot: !!counts.data?.open },
        { key: 'itps', label: L("Plans & checklists") },
      ]} />
      {(tab === 'itps' || tab === 'templates') && (
        <div className="mb-3"><Tabs variant="segmented" label={L("Plans or checklists")} value={tab} onChange={setTab} tabs={[
          { key: 'itps', label: L("Inspection & test plans") },
          { key: 'templates', label: canTemplates ? 'Checklist templates' : 'Checklists' },
        ]} /></div>
      )}
      {tab === 'inspections' && <InspectionsTab />}
      {tab === 'accepted' && <AcceptanceTab />}
      {tab === 'ncrs' && <NcrsTab />}
      {tab === 'snags' && <SnagsTab />}
      {tab === 'itps' && <ItpsTab />}
      {tab === 'templates' && <TemplatesTab />}
    </Page>
  );
}
