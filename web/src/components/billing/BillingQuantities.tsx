// Billing → Quantities: per BoQ item what was reported on site, accepted by quality, claimed, certified and paid
// (spec W04), plus the project's rule for billing on accepted quantities.
import { useState } from 'react';
import { useAuth } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { num } from '../../lib/format';
import { BILLING_ACCEPTANCE_RULES, type BillingAcceptanceRule, type BillingQuantity } from '../../lib/contract-billing';
import { Badge, Banner, Card, DataTable, ErrorBanner, Modal, toast, useBusy } from '../ui';
import { Kpi } from '../Kpi';
import { billRpc, loadAcceptanceRule, loadBillingQuantities } from './data';

import { L } from '../../lib/i18n';
const q = (v: number | null | undefined, unit: string) => (v == null ? '—' : `${num(v, 2)} ${unit}`);

export function BillingQuantities({ projectId }: { projectId: string }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const rows = useAsync(() => loadBillingQuantities(projectId), [projectId], { key: 'billing-quantities' });
  const rule = useAsync(() => loadAcceptanceRule(projectId), [projectId], { key: 'billing-acceptance-rule' });
  const [edit, setEdit] = useState(false);
  const data = rows.data ?? [];
  const tracked = data.filter((r) => r.under_acceptance);
  const over = data.filter((r) => r.under_acceptance && r.claimed_qty != null && Number(r.claimed_qty) > Number(r.accepted_qty ?? 0) + 0.0005);
  const rejected = data.filter((r) => Number(r.rejected_qty ?? 0) > 0);
  const current = BILLING_ACCEPTANCE_RULES.find((r) => r.value === (rule.data ?? 'warn'));
  const canSet = role === 'manager' || role === 'admin';

  return (
    <div className="stack">
      <ErrorBanner error={rows.error ?? rule.error} onRetry={() => { rows.reload(); rule.reload(); }} />
      <Card title={L('Billing on accepted work')} sub={current?.help}
        actions={canSet ? <button className="small" onClick={() => setEdit(true)}>{L('Change rule…')}</button> : undefined}>
        <p className="m-0"><b>{current?.label ?? '…'}</b></p>
      </Card>
      <div className="kpis">
        <Kpi label={L('Items under quality acceptance')} value={tracked.length} hint={`of ${data.length} ${L('items with work')}`} loading={rows.loading} />
        <Kpi label={L('Claimed above accepted')} value={over.length} status={over.length ? 'warning' : undefined} hint={L('on the latest certificate')} loading={rows.loading} />
        <Kpi label={L('Items with rejected work')} value={rejected.length} status={rejected.length ? 'danger' : undefined} hint={L('not billed until re-inspected')} loading={rows.loading} />
      </div>
      {over.length > 0 && <Banner tone="warn">{over.length} item{over.length > 1 ? 's are' : ' is'} {L('claimed above the quantity quality accepted — check them before the certificate goes out.')}</Banner>}
      <Card flush title={L('Quantities per BoQ item')} sub={L('Reported on site → accepted by quality → claimed → certified by the consultant → paid by the client')}>
        <DataTable<BillingQuantity> rows={data} loading={rows.loading} rowKey={(r) => r.boq_item_id} maxHeight="62vh" stickyFirst exportName="billing-quantities"
          columns={[
            { key: 'item_no', label: L('Item'), id: true, render: (r) => <span><b>{r.item_no}</b><div className="muted small-text bill-desc" title={r.description}>{r.description}</div></span> },
            { key: 'reported_qty', label: L('Reported'), align: 'right', value: (r) => Number(r.reported_qty), render: (r) => q(r.reported_qty, r.unit) },
            { key: 'accepted_qty', label: L('Accepted'), align: 'right', value: (r) => Number(r.accepted_qty ?? -1), render: (r) => (r.under_acceptance
              ? <span>{q(r.accepted_qty, r.unit)}{Number(r.rejected_qty ?? 0) > 0 && <div className="small-text bill-bad">{num(r.rejected_qty ?? 0, 2)} {r.unit} rejected</div>}</span>
              : <span className="muted small-text">{L('Not inspected by quality')}</span>) },
            { key: 'claimed_qty', label: L('Claimed'), align: 'right', value: (r) => Number(r.claimed_qty ?? 0), render: (r) => (
              <span>{q(r.claimed_qty, r.unit)}{r.claimed_ipc != null && <div className="muted small-text">IPC {r.claimed_ipc}</div>}
                {r.under_acceptance && r.claimed_qty != null && Number(r.claimed_qty) > Number(r.accepted_qty ?? 0) + 0.0005 && <div><Badge tone="warning" label={L('Above accepted')} icon={null} /></div>}</span>) },
            { key: 'certified_qty', label: L('Certified'), align: 'right', value: (r) => Number(r.certified_qty ?? 0), render: (r) => (
              <span>{q(r.certified_qty, r.unit)}{r.certified_ipc != null && <div className="muted small-text">IPC {r.certified_ipc}</div>}</span>) },
            { key: 'paid_qty', label: L('Paid'), align: 'right', value: (r) => Number(r.paid_qty ?? 0), render: (r) => (
              <span>{q(r.paid_qty, r.unit)}{r.paid_ipc != null && <div className="muted small-text">IPC {r.paid_ipc}</div>}</span>) },
          ]}
          empty={{ title: L('No measured work yet'), body: L('Verified site progress and quality acceptances show here once recorded.') }} />
      </Card>
      {edit && <RuleModal projectId={projectId} value={rule.data ?? 'warn'} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); rule.reload(); rows.reload(); }} />}
    </div>
  );
}

function RuleModal({ projectId, value, onClose, onSaved }: { projectId: string; value: BillingAcceptanceRule; onClose: () => void; onSaved: () => void }) {
  const [v, setV] = useState<BillingAcceptanceRule>(value);
  const { busy, error, run } = useBusy();
  return (
    <Modal title={L('Billing on accepted work')} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || v === value} onClick={() => void run(async () => {
        await billRpc('set_billing_acceptance_rule', { project_id: projectId, rule: v });
        toast.success(L('Rule saved — the certificate in draft was refreshed'));
        onSaved();
      })}>{busy && <span className="spinner" />}{L('Save')}</button></>}>
      <ErrorBanner error={error} />
      <div className="stack">
        {BILLING_ACCEPTANCE_RULES.map((r) => (
          <label key={r.value} className="bill-choice">
            <input type="radio" name="billing-rule" checked={v === r.value} onChange={() => setV(r.value)} />
            <span><b>{r.label}</b><div className="muted small-text">{r.help}</div></span>
          </label>
        ))}
      </div>
    </Modal>
  );
}
