// Subcontractor statement of account (v_subcontract_statement), line balances, overlapping lets and the project rules.
import { useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { date, num } from '../../lib/format';
import {
  INSPECTION_RULE_LABELS, OVER_QTY_RULE_LABELS, type InspectionRule, type OverQtyRule, type SubcontractItemBalance, type SubcontractStatement,
} from '../../lib/contract-subcontracts';
import { Banner, Card, DataTable, ErrorBanner, Field, Loading, toast, useBusy } from '../ui';
import { etb } from '../payments/data';
import { loadItemBalances, loadOverlaps, loadRules, loadStatement, loadStatements, saveRules } from './data';

import { L } from '../../lib/i18n';
export function StatementList({ projectId, onOpen }: { projectId: string; onOpen: (subcontractId: string) => void }) {
  const q = useAsync(() => loadStatements(projectId), [projectId], { key: 'sc-statements' });
  const rows = q.data ?? [];
  const sum = (k: keyof SubcontractStatement) => rows.reduce((s, r) => s + Number(r[k] ?? 0), 0);
  return (
    <div className="stack">
      <OverlapWarnings projectId={projectId} />
      <ErrorBanner error={q.error} onRetry={q.reload} />
      {rows.length > 0 && (
        <div className="row" style={{ flexWrap: 'wrap', gap: 24 }}>
          <Stat label={L('Subcontract value')} value={etb(sum('current_value'))} />
          <Stat label={L('Certified (gross)')} value={etb(sum('certified_gross'))} />
          <Stat label={L('Retention held')} value={etb(sum('retention_held'))} />
          <Stat label={L('Advance not yet recovered')} value={etb(sum('advance_outstanding'))} />
          <Stat label={L('Approved, not paid')} value={etb(sum('net_due'))} />
        </div>
      )}
      <Card flush>
        <DataTable rows={rows} rowKey={(s: SubcontractStatement) => s.subcontract_id} loading={!q.data} exportName="subcontract-statements" maxHeight="60vh"
          empty={{ title: L('No subcontracts yet') }} onRowClick={(s) => onOpen(s.subcontract_id)}
          columns={[
            { key: 'number', label: L('Subcontract'), id: true },
            { key: 'subcontractor_name', label: L('Subcontractor') },
            { key: 'current_value', label: L('Value'), align: 'right', render: (s) => <>{etb(s.current_value)}{Number(s.amendments_value) !== 0 && <div className="small-text muted">incl. {etb(s.amendments_value)} amendments</div>}</> },
            { key: 'certified_gross', label: L('Certified'), align: 'right', render: (s) => <>{etb(s.certified_gross)}<div className="small-text muted">{num(s.current_value ? (Number(s.certified_gross) / Number(s.current_value)) * 100 : 0, 0)} %</div></> },
            { key: 'net_paid', label: L('Paid (net)'), align: 'right', render: (s) => etb(s.net_paid) },
            { key: 'net_due', label: L('Due'), align: 'right', render: (s) => <b>{etb(s.net_due)}</b> },
            { key: 'flags', label: L('Open items'), value: (s) => Number(s.pending_certificates) + Number(s.open_disputes) + Number(s.pending_amendments),
              render: (s) => [
                Number(s.pending_certificates) ? `${s.pending_certificates} certificate in progress` : '',
                Number(s.pending_amendments) ? `${s.pending_amendments} amendment` : '',
                Number(s.open_disputes) ? `${s.open_disputes} disputed` : '',
              ].filter(Boolean).join(' · ') || '—' },
          ]} />
      </Card>
      <RulesCard projectId={projectId} />
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div><div className="small-text muted">{label}</div><div style={{ fontSize: '1.15rem', fontWeight: 600 }}>{value}</div></div>;
}

function OverlapWarnings({ projectId }: { projectId: string }) {
  const q = useAsync(() => loadOverlaps(projectId), [projectId], { key: 'sc-overlaps' });
  if (!q.data?.length) return null;
  return (
    <Banner tone="warn">
      <b>{L('The same work is let to more than one subcontract.')}</b>{' '}{L('Check that progress is not paid twice.')}
      <ul className="mb-0">
        {q.data.map((o) => (
          <li key={`${o.key_type}:${o.key_id}`}>
            {o.label}: {o.lets.map((l) => `${l.number} ${l.subcontractor} (${num(l.qty, 2)})`).join(', ')}
            {o.reference_qty != null && <>{' '}{L('— total')}{' '}{num(o.total_qty, 2)} {o.unit ?? ''} against {num(o.reference_qty, 2)}{' '}{L('in the BoQ')}{o.over_reference && <b>{' '}{L('(more than the BoQ)')}</b>}</>}
          </li>
        ))}
      </ul>
    </Banner>
  );
}

function RulesCard({ projectId }: { projectId: string }) {
  const auth = useAuth();
  const canEdit = ['manager', 'admin'].includes(auth.profile?.role ?? '');
  const q = useAsync(() => loadRules(projectId), [projectId], { key: 'sc-rules' });
  const { busy, error, run } = useBusy();
  const [saved, setSaved] = useState(0);
  if (!q.data) return null;
  const set = (patch: { sc_over_qty_rule?: OverQtyRule; sc_inspection_rule?: InspectionRule }) => void run(async () => {
    await saveRules(projectId, patch);
    toast.success(L('Rule saved'));
    setSaved(saved + 1); q.reload();
  });
  return (
    <Card title={L('Certificate rules for this project')} sub={canEdit ? L('Set by the manager.') : L('Set by the manager; shown for reference.')}>
      <ErrorBanner error={error} />
      <div className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))' }}>
        <Field label={L('Verified quantity above the subcontract quantity')}>
          <select value={q.data.sc_over_qty_rule} disabled={!canEdit || busy} onChange={(e) => set({ sc_over_qty_rule: e.target.value as OverQtyRule })}>
            {(Object.keys(OVER_QTY_RULE_LABELS) as OverQtyRule[]).map((k) => <option key={k} value={k}>{L(OVER_QTY_RULE_LABELS[k])}</option>)}
          </select>
        </Field>
        <Field label={L('Quantity that has not passed inspection')}>
          <select value={q.data.sc_inspection_rule} disabled={!canEdit || busy} onChange={(e) => set({ sc_inspection_rule: e.target.value as InspectionRule })}>
            {(Object.keys(INSPECTION_RULE_LABELS) as InspectionRule[]).map((k) => <option key={k} value={k}>{L(INSPECTION_RULE_LABELS[k])}</option>)}
          </select>
        </Field>
      </div>
    </Card>
  );
}

/** Statement + line balances for one subcontract (shown in the subcontract drawer). */
export function SubcontractBalance({ subcontractId }: { subcontractId: string }) {
  const st = useAsync(() => loadStatement(subcontractId), [subcontractId], { key: 'sc-statement' });
  const bl = useAsync(() => loadItemBalances(subcontractId), [subcontractId], { key: 'sc-item-balance' });
  if (!st.data || !bl.data) return st.error || bl.error ? <ErrorBanner error={st.error ?? bl.error} /> : <Loading lines={3} />;
  const s = st.data;
  const overlapping = bl.data.filter((i) => i.also_let_to > 0);
  return (
    <div className="stack">
      {overlapping.length > 0 && (
        <Banner tone="warn"><TriangleAlert size={14} aria-hidden /> {overlapping.map((i) => i.description).join(', ')} {overlapping.length === 1 ? 'is' : 'are'}{' '}{L('also let to another subcontract — check progress is paid once.')}</Banner>
      )}
      <dl className="pay-summary">
        <dt>{L('Original value')}</dt><dd>{etb(s.original_value)}</dd>
        {Number(s.amendments_value) !== 0 && <><dt>{L('Approved amendments (')}{s.amendment_no})</dt><dd>{Number(s.amendments_value) > 0 ? '+ ' : ''}{etb(s.amendments_value)}</dd></>}
        <dt className="total">{L('Current value')}</dt><dd className="total">{etb(s.current_value)}</dd>
        <dt>{L('Certified to date (gross)')}</dt><dd>{etb(s.certified_gross)}</dd>
        <dt>{L('Value left')}</dt><dd>{etb(s.value_left)}</dd>
        <dt>{L('Retention held')}</dt><dd>{etb(s.retention_held)}</dd>
        <dt>{L('Advance recovered')}</dt><dd>{etb(s.advance_recovered)} of {etb(s.advance_amount)}</dd>
        <dt>{L('Deductions')}</dt><dd>{etb(s.deductions)}</dd>
        <dt>{L('Net certified')}</dt><dd>{etb(s.net_certified)}</dd>
        <dt>{L('Paid')}{s.last_paid_on ? ` (${L('last')} ${date(s.last_paid_on)})` : ''}</dt><dd>{etb(s.net_paid)}</dd>
        <dt className="total">{L('Approved, not paid')}</dt><dd className="total">{etb(s.net_due)}</dd>
      </dl>
      {(Number(s.open_disputes) > 0 || Number(s.pending_amendments) > 0) && (
        <p className="small-text muted mb-0">{[Number(s.open_disputes) ? `${s.open_disputes} disputed certificate` : '', Number(s.pending_amendments) ? `${s.pending_amendments} amendment waiting (${etb(s.pending_amendments_value)})` : ''].filter(Boolean).join(' · ')}</p>
      )}
      <div className="table-wrap pay-table"><div className="table-scroll">
        <table>
          <thead><tr><th>{L('Line')}</th><th>{L('Unit')}</th><th className="right">{L('Subcontract qty')}</th><th className="right">{L('Certified')}</th><th className="right">{L('Left')}</th><th className="right">{L('Passed inspection')}</th></tr></thead>
          <tbody>
            {bl.data.map((i: SubcontractItemBalance) => (
              <tr key={i.id}>
                <td style={{ whiteSpace: 'normal' }}>{i.line_no}. {i.description}{i.amendment_id && <span className="small-text muted">{' '}{L('· by amendment')}</span>}</td>
                <td>{i.unit}</td>
                <td className="right">{num(i.qty, 2)}</td>
                <td className="right">{num(i.certified_qty, 2)}</td>
                <td className="right">{num(i.qty_left, 2)}</td>
                <td className="right">{i.accepted_qty == null ? <span className="muted">—</span> : num(i.accepted_qty, 2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div></div>
    </div>
  );
}
