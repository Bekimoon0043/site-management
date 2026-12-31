// Small read-only currency notes shown on purchase orders and supplier invoices
// (data: v_po_currency, po_fx_check, supplier_invoice_fx — price roles only).
import { useAsync } from '../../lib/hooks';
import { useAuth } from '../../lib/auth';
import { money } from '../../lib/format';
import { Banner } from '../ui';
import { loadInvoiceFx, loadPoCurrency, poFxCheck, rateText } from './data';
import { L } from '../../lib/i18n';

/** "Ordered in USD 2,000.00 at 1 USD = 120 ETB (bank, 2026-12-20)", plus the old-rate warning before approval. */
export function PoCurrencyNote({ poId, status }: { poId: string; status: string }) {
  const auth = useAuth();
  const on = auth.canSeePrices;
  const cur = useAsync(() => loadPoCurrency(poId), [poId, status], { key: 'po-currency', enabled: on });
  const fx = useAsync(() => poFxCheck(poId), [poId, status], { key: 'po-fx-check', enabled: on && status === 'submitted' });
  const c = cur.data;
  if (!on || !c || c.currency === c.base_currency || c.fx_rate == null) return null;
  return (
    <>
      <Banner tone="info">
        Ordered in {c.currency}: {money(c.orig_subtotal ?? 0, c.currency)} ex-VAT at {rateText(c.currency, c.fx_rate, c.base_currency)}
        {' '}({[c.fx_source, c.fx_rate_date].filter(Boolean).join(', ')}) = {money(c.base_subtotal, c.base_currency)}. Later rate changes do not change this order.
      </Banner>
      {fx.data?.warning && <Banner tone="warn">{fx.data.warning}</Banner>}
    </>
  );
}

/** Original currency of a supplier invoice and, once paid, the exchange difference. */
export function InvoiceCurrencyNote({ invoiceId, base = 'ETB' }: { invoiceId: string; base?: string }) {
  const auth = useAuth();
  const q = useAsync(() => loadInvoiceFx(invoiceId), [invoiceId], { key: 'invoice-fx', enabled: auth.canSeePrices });
  const f = q.data;
  if (!auth.canSeePrices || !f) return null;
  return (
    <Banner tone="info">
      Invoiced in {f.currency}: {money(f.orig_total, f.currency)} (net {money(f.orig_net_payable, f.currency)}) at {rateText(f.currency, f.fx_rate, base)} of {f.fx_rate_date}.
      {f.payment_fx_rate != null && <> {L('Paid at')} {rateText(f.currency, f.payment_fx_rate, base)} ({f.payment_fx_rate_date}) — exchange difference {money(f.fx_difference ?? 0, base)}.</>}
    </Banner>
  );
}
