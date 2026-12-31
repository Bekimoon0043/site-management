// Quality for external accounts (consultant / supervisor / architect) on projects where the administrator opened the
// 'quality' module: inspections (with witness), accepted quantities and NCRs — never cost. Reads the v_quality_* views
// because the internal inspections / elements tables stay closed to them.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { canQuality, type QualityInspectionRow, type WitnessOutcome } from '../../lib/contract-quality';
import { dateTime } from '../../lib/format';
import { Badge, DataTable, ErrorBanner, Field, Kpi, Modal, Page, Tabs, toast, useBusy, useHashTab } from '../../components/ui';
import { loadExternalElements, loadQualityInspections, loadSummary, loadWitnesses, qualityRpc } from '../../components/quality/data';
import { AcceptanceTab } from './QualityAcceptance';
import { NcrsTab } from './QualityNcrs';
import { NcrDetail } from './NcrDetail';
import '../../components/quality/quality.css';
import '../../components/field/field.css';

import { L } from '../../lib/i18n';
const TABS = ['ncrs', 'accepted', 'inspections'] as const;
type Tab = (typeof TABS)[number];

export function QualityExternal() {
  const projectId = useProjectId();
  const [tab, setTab] = useHashTab<Tab>(TABS, 'ncrs');
  const els = useAsync(() => loadExternalElements(projectId), [projectId], { key: 'quality-ext-elements' });
  const s = useAsync(() => loadSummary(projectId), [projectId], { key: 'quality-summary' });
  const el = (id: string | null) => (id ? els.data?.get(id) ?? '' : '');
  const S = s.data;
  return (
    <Page title={L("Quality")} subtitle={L("Witness inspections, check accepted quantities and verify NCRs on this project")}>
      <ErrorBanner error={els.error ?? s.error} />
      {S && (
        <div className="kpis" style={{ marginBottom: 'var(--sp-3)' }}>
          <Kpi compact label={L("Open NCRs")} value={S.ncrs_open} status={S.ncrs_open ? 'warning' : 'ok'} hint={`${S.ncrs_verification} ${L("waiting for verification")}`} />
          <Kpi compact label={L("Inspections requested")} value={S.inspections_requested} />
          <Kpi compact label={L("Quantities awaiting decision")} value={S.acceptances_pending} />
        </div>
      )}
      <Tabs label={L("Quality")} value={tab} onChange={setTab} tabs={[
        { key: 'ncrs', label: L("NCRs"), count: S?.ncrs_open }, { key: 'accepted', label: L("Quantities") }, { key: 'inspections', label: L("Inspections") },
      ]} />
      {tab === 'ncrs' && <NcrsTab base="/quality-review" elementLabel={el} />}
      {tab === 'accepted' && <AcceptanceTab elementLabel={(id) => el(id)} />}
      {tab === 'inspections' && <ExternalInspections />}
    </Page>
  );
}

export function QualityExternalNcr() {
  return <NcrDetail base="/quality-review" />;
}

function ExternalInspections() {
  const projectId = useProjectId();
  const auth = useAuth();
  const q = useAsync(() => loadQualityInspections(projectId), [projectId], { key: 'quality-ext-inspections' });
  const [open, setOpen] = useState<QualityInspectionRow | null>(null);
  const rows = useMemo(() => q.data ?? [], [q.data]);
  return (
    <>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <DataTable rows={rows} loading={!q.data} error={q.error} onRetry={q.reload} exportName="inspections" onRowClick={(r) => setOpen(r)}
        empty={{ title: L("No inspections yet") }}
        columns={[
          { key: 'number', label: L("Inspection"), id: true },
          { key: 'template', label: L("Checklist"), value: (r) => r.template_name },
          { key: 'element_code', label: L("Work"), render: (r) => <><div>{r.element_code}{r.is_hold_point && <> <Badge tone="warning" label={L("Hold point")} /></>}</div>{r.activity_name && <div className="muted small-text">{r.activity_name}</div>}</> },
          { key: 'result', label: L("Result"), render: (r) => (r.result ? <Badge tone={r.result === 'fail' ? 'danger' : r.result === 'pass' ? 'success' : 'warning'} value={r.result} /> : <Badge value={r.status} />) },
          { key: 'inspected_at', label: L("Inspected"), value: (r) => r.inspected_at, render: (r) => dateTime(r.inspected_at) },
          { key: 'witness_count', label: L("Witnessed"), align: 'right' },
        ]} />
      {open && canQuality(auth.profile?.role, 'witness') && <WitnessModal row={open} onClose={() => setOpen(null)} onDone={() => { setOpen(null); q.reload(); }} />}
    </>
  );
}

export function WitnessModal({ row, onClose, onDone }: { row: Pick<QualityInspectionRow, 'id' | 'number' | 'template_name' | 'element_code' | 'result' | 'status'>; onClose: () => void; onDone: () => void }) {
  const w = useAsync(() => loadWitnesses(row.id), [row.id], { key: 'quality-witnesses' });
  const [outcome, setOutcome] = useState<WitnessOutcome>('agree');
  const [comment, setComment] = useState('');
  const { busy, error, run } = useBusy();
  const save = () => run(async () => {
    await qualityRpc('witness_inspection', { inspection_id: row.id, outcome, comment: comment || undefined });
    toast.success(outcome === 'agree' ? L("Witnessed — agreed") : outcome === 'disagree' ? L("Disagreement recorded — QA notified") : L("Noted"));
    onDone();
  });
  return (
    <Modal title={`${L("Witness")} ${row.number}`} subtitle={`${row.template_name} · ${row.element_code}${row.result ? ` · result ${row.result}` : ''}`} onClose={onClose} footer={<>
      <button onClick={onClose}>{L("Close")}</button>
      <button className="primary" disabled={busy} onClick={() => void save()}>{busy && <span className="spinner" />}{L("Record")}</button>
    </>}>
      <ErrorBanner error={error ?? w.error} />
      {(w.data ?? []).length > 0 && (
        <ul className="summary-list" style={{ marginBottom: 'var(--sp-2)' }}>{(w.data ?? []).map((x) => <li key={x.id}><span className="grow">{x.witness_name}{x.organisation ? ` (${x.organisation})` : ''}{x.comment ? ` — ${x.comment}` : ''}</span><Badge tone={x.outcome === 'agree' ? 'success' : x.outcome === 'disagree' ? 'danger' : 'neutral'} value={x.outcome} /></li>)}</ul>
      )}
      <div className="form-grid one">
        <Field label={L("Outcome")}>
          <select data-autofocus value={outcome} onChange={(e) => setOutcome(e.target.value as WitnessOutcome)}>
            <option value="agree">{L("Agree — witnessed and accepted")}</option>
            <option value="disagree">{L("Disagree — not acceptable")}</option>
            <option value="noted">{L("Noted — attended, no objection")}</option>
          </select>
        </Field>
        <Field label={L("Comment")} required={outcome === 'disagree'}><textarea rows={3} value={comment} onChange={(e) => setComment(e.target.value)} /></Field>
      </div>
      {row.status !== 'completed' && <p className="q-note">{L("This inspection is not completed yet — your witness is recorded and counts once it passes.")}</p>}
      <p className="q-note"><Link to="/messages">{L("Discuss in Messages")}</Link></p>
    </Modal>
  );
}
