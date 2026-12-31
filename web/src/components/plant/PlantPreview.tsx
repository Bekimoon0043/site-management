// Approvals inbox: plant (kind 'plant', app.plant_approvals_for in 20261230000050_plant_equipment.sql) —
// hire invoices that do not match the daily logs, to accept or dispute (not by the person who entered them).
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { useAsync, type Lookups } from '../../lib/hooks';
import type { PlanQueueRow } from '../../lib/approvals';
import { date, money, num } from '../../lib/format';
import { HIRE_INVOICE_STATUS_LABELS, RATE_BASIS_LABELS, type HireAgreement, type HireInvoice } from '../../lib/contract-plant';
import { check, supabase } from '../../lib/supabase';
import { Badge, ErrorBanner, Loading, ReasonModal } from '../ui';
import { plantRpc } from './data';

import { L as tx } from '../../lib/i18n';
interface Props { row: PlanQueueRow; L: Lookups; onDone: (msg: string) => void; onActions: (a: { approve?: () => void; reject?: () => void }) => void }

async function load(id: string) {
  const inv = check(await supabase.from('plant_hire_invoices').select('*').eq('id', id).maybeSingle()) as HireInvoice | null;
  if (!inv) return null;
  const ag = check(await supabase.from('plant_hire_agreements').select('*').eq('id', inv.agreement_id).maybeSingle()) as HireAgreement | null;
  const pl = check(await supabase.from('plant_items').select('code, name').eq('id', inv.plant_id).maybeSingle()) as { code: string; name: string } | null;
  return { inv, ag, pl };
}

export function PlantPreview({ row, L, onDone, onActions }: Props) {
  const q = useAsync(() => load(row.entity_id), [row.entity_id, row.status], { key: 'plant-hire-invoice' });
  const [act, setAct] = useState<'accept' | 'dispute' | null>(null);
  const d = q.data;
  const open = !!d && d.inv.status === 'query';
  useEffect(() => { onActions(open ? { approve: () => setAct('accept'), reject: () => setAct('dispute') } : {}); });
  if (!d) return <div className="inbox-preview-body">{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={6} />}</div>;
  const { inv, ag, pl } = d;
  const c = inv.calc;
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2><Link to="/plant#hire">{tx('Hire invoice')}{' '}{inv.invoice_no} · {pl?.code} {pl?.name} <ExternalLink size={14} aria-hidden /></Link></h2>
        <div className="meta"><Badge tone="warning" label={tx(HIRE_INVOICE_STATUS_LABELS[inv.status])} icon={null} />{' '}{tx('· entered by')}{' '}{L.person(inv.entered_by)}</div>
      </div>
      <dl className="kv">
        <dt>{tx('Period')}</dt><dd>{date(inv.period_from)} → {date(inv.period_to)}</dd>
        <dt>{tx('Agreement')}</dt><dd>{ag ? `${money(ag.rate)} ${tx(RATE_BASIS_LABELS[ag.rate_basis])}${ag.min_hours_per_day ? ` · min ${num(ag.min_hours_per_day, 0)} h/day` : ''} · ${tx('idle')} ${ag.idle_chargeable ? 'charged' : 'not charged'} · ${tx('breakdown')} ${ag.breakdown_chargeable ? 'charged' : 'not charged'}` : '—'}</dd>
        <dt>{tx('From the daily logs')}</dt><dd>{c ? `${c.basis === 'hour' ? `${num(c.chargeable_hours, 1)} chargeable h` : c.basis === 'day' ? `${c.days_charged} days` : `${num(c.qty, 2)} ${c.basis}s`} × ${money(c.rate)}${c.mob ? ` + mob ${money(c.mob)}` : ''}${c.demob ? ` + demob ${money(c.demob)}` : ''} = ${money(inv.expected_amount)}` : money(inv.expected_amount)}</dd>
        {c?.breakdown_days_excluded ? <><dt>{tx('Not charged')}</dt><dd>{c.breakdown_days_excluded}{' '}{tx('breakdown day(s)')}</dd></> : null}
        <dt>{tx('Invoiced')}</dt><dd>{money(inv.billed_amount)}{inv.billed_qty != null ? ` ${tx('for')} ${num(inv.billed_qty, 1)} ${ag?.rate_basis ?? ''}s` : ''}</dd>
        <dt>{tx('Difference')}</dt><dd><strong className={Math.abs(Number(inv.difference)) > 1 ? 'danger-text' : ''}>{money(inv.difference)}</strong></dd>
      </dl>
      <p className="muted small-text">{tx('Accept only if the hirer\'s records justify the difference; otherwise dispute it and ask for a corrected invoice.')}</p>
      {act && <ReasonModal title={`${tx(act === 'accept' ? 'Accept invoice' : 'Dispute invoice')} ${inv.invoice_no}`} confirm={act === 'accept' ? tx('Accept') : tx('Dispute')} danger={act === 'dispute'}
        onClose={() => setAct(null)} onSubmit={async (note) => {
          await plantRpc('review_hire_invoice', { invoice_id: inv.id, action: act, note });
          onDone(`Invoice ${inv.invoice_no} ${act === 'accept' ? 'accepted' : 'disputed'}`);
        }} />}
    </div>
  );
}
