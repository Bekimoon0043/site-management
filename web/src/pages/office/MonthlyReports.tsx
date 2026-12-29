// /reports/monthly — monthly progress reports of the project: prepare the report for a month, follow drafts to issue.
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FilePlus2 } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date } from '../../lib/format';
import { MPR_STATUS_LABELS, type MonthlyReportStatus } from '../../lib/contract-reports';
import { Badge, Banner, Card, DataTable, ErrorBanner, Field, Page, useBusy, type Tone } from '../../components/ui';
import { canReport, lastMonth, loadReports, monthLabel, reportRpc, thisMonth } from '../../components/reports/data';

export const MPR_TONE: Record<MonthlyReportStatus, Tone> = { draft: 'neutral', submitted: 'warning', issued: 'success' };

export function MonthlyReports() {
  const projectId = useProjectId();
  const auth = useAuth();
  const nav = useNavigate();
  const lk = useLookups(projectId);
  const q = useAsync(() => loadReports(projectId), [projectId], { key: 'monthly-reports' });
  const [month, setMonth] = useState(lastMonth().slice(0, 7));
  const { busy, error, run } = useBusy();
  const role = auth.profile?.role;
  const rows = q.data ?? [];
  const isClient = role === 'client';
  const exists = rows.find((r) => r.month.slice(0, 7) === month);
  const create = () => void run(async () => {
    const id = crypto.randomUUID();
    await reportRpc('save_monthly_report', { id, project_id: projectId, month: `${month}-01` });
    nav(`/reports/monthly/${id}`);
  });
  return (
    <Page title="Monthly progress reports"
      subtitle={isClient ? 'Reports issued to you by the contractor' : 'Progress, resources, quality, safety and payments of each month, assembled from the system — print or save as PDF'}>
      <div className="stack">
        <ErrorBanner error={error ?? q.error} />
        {canReport(role, 'prepare') && (
          <Card title="Prepare a report" sub="The figures are taken from the schedule, diaries, store, quality and safety records; you write the summary, issues and next steps.">
            <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <Field label="Month"><input type="month" value={month} max={thisMonth().slice(0, 7)} onChange={(e) => setMonth(e.target.value)} /></Field>
              {exists
                ? <button className="primary" onClick={() => nav(`/reports/monthly/${exists.id}`)}>Open {exists.number}</button>
                : <button className="primary" disabled={busy || !month} onClick={create}>{busy ? <span className="spinner" /> : <FilePlus2 size={16} aria-hidden />}Prepare {monthLabel(`${month}-01`)}</button>}
            </div>
          </Card>
        )}
        {rows.some((r) => r.status === 'submitted') && canReport(role, 'issue') && <Banner tone="attention">A report is waiting for you to issue it.</Banner>}
        <Card flush>
          <DataTable rows={rows} rowKey={(r) => r.id} loading={!q.data} onRowClick={(r) => nav(`/reports/monthly/${r.id}`)} exportName="monthly-reports"
            empty={{ title: isClient ? 'No report issued to you yet' : 'No monthly report yet', body: isClient ? undefined : 'Prepare the report of last month above.' }}
            columns={[
              { key: 'number', label: 'No.', id: true },
              { key: 'month', label: 'Month', value: (r) => r.month, render: (r) => monthLabel(r.month) },
              { key: 'status', label: 'Status', value: (r) => r.status, render: (r) => <Badge tone={MPR_TONE[r.status]} label={`${MPR_STATUS_LABELS[r.status]}${r.revision ? ` · rev. ${r.revision}` : ''}`} icon={null} /> },
              ...(isClient ? [] : [
                { key: 'prepared', label: 'Prepared by', value: (r: (typeof rows)[number]) => lk.data?.person(r.prepared_by) ?? '' },
                { key: 'client', label: 'Client', value: (r: (typeof rows)[number]) => (r.publish_to_client ? 'Published' : '—') },
              ]),
              { key: 'issued', label: 'Issued', value: (r) => r.issued_at ?? '', render: (r) => (r.issued_at ? date(r.issued_at) : '—') },
            ]} />
        </Card>
      </div>
    </Page>
  );
}
