// /estimating — cost estimates of the project: each estimate has versions (working → checked → submitted → frozen
// baseline) and optional scenario copies. Rate build-up per BoQ item on /estimating/:id. Spec M10,
// migration 20261230000020_estimating.sql. Cost data: price roles only.
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { dateTime, money } from '../../lib/format';
import type { EstimateRow } from '../../lib/contract-estimating';
import { Badge, Card, DataTable, Empty, ErrorBanner, Field, Kpi, Modal, Page, toast, useBusy } from '../../components/ui';
import { STATUS_TONE, canEstimate, estRpc, loadEstimates, statusLabel } from '../../components/estimating/data';
import '../../components/estimating/estimating.css';

import { L } from '../../lib/i18n';
export function Estimating() {
  const projectId = useProjectId();
  const auth = useAuth();
  const lk = useLookups(projectId);
  const nav = useNavigate();
  const q = useAsync(() => loadEstimates(projectId), [projectId], { key: 'estimates' });
  const [adding, setAdding] = useState(false);
  const role = auth.profile?.role;

  if (!auth.canSeePrices || ['client', 'architect', 'consultant', 'supervisor'].includes(role ?? '')) {
    return <Page title={L('Estimating')}><Empty title={L('No access')}>{L('Estimates hold internal costs and rates. They are kept by the roles that can see prices.')}</Empty></Page>;
  }
  const rows = q.data ?? [];
  const baseline = rows.find((r) => r.status === 'frozen' && !r.is_scenario);
  const waiting = rows.filter((r) => r.status === 'submitted').length;

  return (
    <Page title={L('Estimating')} subtitle={L('Price each BoQ item from materials, labour and plant, add overheads and profit, then freeze the approved version as the cost baseline')}
      actions={canEstimate(role, auth.canSeePrices) ? <button className="primary" onClick={() => setAdding(true)}><Plus size={16} aria-hidden />{L('New estimate')}</button> : undefined}>
      <div className="kpis">
        <Kpi label={L('Cost baseline')} value={baseline ? `${baseline.name} v${baseline.version}` : L('None yet')} hint={baseline?.approved_at ? `${L('Frozen')} ${dateTime(baseline.approved_at)}` : L('The approved, frozen estimate')} />
        <Kpi label={L('Baseline internal cost')} value={baseline?.totals ? money(baseline.totals.internal_cost, baseline.currency) : '—'} />
        <Kpi label={L('Baseline tender (excl. VAT)')} value={baseline?.totals ? money(baseline.totals.tender, baseline.currency) : '—'} />
        <Kpi label={L('Waiting for approval')} value={String(waiting)} status={waiting ? 'warning' : undefined} />
      </div>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush>
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!q.data} onRowClick={(r) => nav(`/estimating/${r.id}`)} exportName="estimates"
          empty={{ title: L('No estimates yet'), body: L('Start one from the project BoQ, then build up the rate of each item.') }}
          columns={[
            { key: 'name', label: L('Estimate'), id: true, render: (r) => <span>{r.name} <span className="muted">v{r.version}</span></span> },
            { key: 'status', label: L('Status'), value: (r) => r.status, render: (r) => <Badge tone={STATUS_TONE[r.status]} label={statusLabel(r)} icon={null} /> },
            { key: 'internal', label: L('Internal cost'), align: 'right', value: (r) => Number(r.totals?.internal_cost ?? 0),
              render: (r) => (r.totals ? money(r.totals.internal_cost, r.currency) : <span className="muted">—</span>) },
            { key: 'tender', label: L('Tender (excl. VAT)'), align: 'right', value: (r) => Number(r.totals?.tender ?? 0),
              render: (r) => (r.totals ? money(r.totals.tender, r.currency) : <span className="muted">—</span>) },
            { key: 'by', label: L('Prepared by'), value: (r) => lk.data?.person(r.created_by) },
            { key: 'updated_at', label: L('Last change'), value: (r) => r.updated_at, render: (r) => dateTime(r.updated_at) },
          ]} />
      </Card>
      {adding && <NewEstimate projectId={projectId} rows={rows} onClose={() => setAdding(false)} onSaved={(id) => nav(`/estimating/${id}`)} />}
    </Page>
  );
}

function NewEstimate({ projectId, rows, onClose, onSaved }: { projectId: string; rows: EstimateRow[]; onClose: () => void; onSaved: (id: string) => void }) {
  const [name, setName] = useState('');
  const [from, setFrom] = useState<'project_boq' | 'blank' | 'estimate'>('project_boq');
  const [src, setSrc] = useState('');
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    const id = crypto.randomUUID();
    const r = await estRpc('save_estimate', { id, project_id: projectId, name: name.trim(), from, ...(from === 'estimate' ? { source_estimate_id: src } : {}) });
    toast.success(from === 'project_boq' ? `${L('Estimate created with')} ${String(r.items ?? 0)} ${L('BoQ items')}` : L('Estimate created'));
    onSaved(id);
  });
  return (
    <Modal title={L('New estimate')} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !name.trim() || (from === 'estimate' && !src)} onClick={save}>{busy && <span className="spinner" />}{L('Create')}</button></>}>
      <ErrorBanner error={error} />
      <div className="stack">
        <Field label={L('Name')} required><input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={L('e.g. Tender estimate, Block B budget')} /></Field>
        <Field label={L('Start from')}>
          <select value={from} onChange={(e) => setFrom(e.target.value as typeof from)}>
            <option value="project_boq">{L('The project BoQ (items and quantities)')}</option>
            <option value="blank">{L('An empty estimate')}</option>
            {rows.length > 0 && <option value="estimate">{L('A copy of another estimate')}</option>}
          </select>
        </Field>
        {from === 'estimate' && (
          <Field label={L('Copy from')} required>
            <select value={src} onChange={(e) => setSrc(e.target.value)}>
              <option value="">{L('Choose…')}</option>
              {rows.map((r) => <option key={r.id} value={r.id}>{r.name} v{r.version} · {statusLabel(r)}</option>)}
            </select>
          </Field>
        )}
      </div>
    </Modal>
  );
}
