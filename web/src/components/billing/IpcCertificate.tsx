// Payment certificate sheet in the company's layout (template "CCECC 2nd payment"): header, contract summary,
// previous payments, deductions 1–12, amount in words and the three signatures. Used for the client IPC
// (figures from app.ipc_totals) and for subcontractor certificates (app.sc_recalc).
import type { ClientContract, ClientIpc, IpcTotals } from '../../lib/contract-billing';
import type { ReactNode } from 'react';
import { defaultPrintLang, printT, type PrintLang } from '../../lib/print-i18n';
import './billing.css';

const fmt = (v: number | null | undefined) => {
  const x = Number(v ?? 0);
  if (Math.abs(x) < 0.005) return '-';
  const s = Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return x < 0 ? `(${s})` : s;
};
const ded = (v: number | null | undefined) => fmt(-Number(v ?? 0));
const pct = (v: number | null | undefined) => `${Number(v ?? 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;

export { amountInWords } from '../../lib/print-i18n';

/** Header lines of the certificate (English keys, translated in the print language). */
export type InfoKey = 'Project' | 'Client' | 'Consultant' | 'Contractor' | 'Subcontractor' | 'TIN' | 'Contract No.' | 'Subcontract No.'
  | 'Date of Contract Signing' | 'Date of certificate' | 'Period';

export interface CertificateSheetProps {
  no: string | number; isFinal: boolean; companyName: string; companyLogo: string | null;
  /** Dates are passed raw (ISO) so the print language can format them; a [from, to] pair is a period. */
  info: [InfoKey, string | { date: unknown } | { from: unknown; to: unknown }][];
  summary: { main: number; supp: number; vo: number; voCount: number; rebatePct: number; vatPct: number };
  previous: { date: string | null; net: number; vat: number }[];
  t: {
    value_cum: number; previous_value: number; rebate: number; rebate_pct: number; retention: number; retention_pct: number;
    penalty: number; material: number; other?: { note?: string | null; amount: number }; total_deduction: number; net_before_advance: number;
    advance: number; net_after_advance: number; wht: number; wht_pct: number; vat: number; vat_pct: number; payable: number;
  };
  payee: 'Contractor' | 'Subcontractor'; names: { requested?: string; checked?: string; approved?: string };
  /** Print language (default: the console language). */
  lang?: PrintLang;
}

export function CertificateSheet({ no, isFinal, companyName, companyLogo, info, summary: s, previous, t, payee, names, lang }: CertificateSheetProps) {
  const p = printT(lang ?? defaultPrintLang());
  const { tx, tf } = p;
  const gross = s.main + s.supp + s.vo;
  const rebate = Math.round(gross * s.rebatePct) / 100;
  const afterRebate = gross - rebate;
  const vatSum = Math.round(afterRebate * s.vatPct) / 100;
  const rows = Math.max(previous.length, 12);
  const hasOther = !!t.other && Math.abs(t.other.amount) >= 0.005;
  const blankRows = 6 + (hasOther ? 1 : 0) + 1;
  const sub = payee === 'Subcontractor';
  const label: Record<InfoKey, ReactNode> = {
    Project: tx('Project'), Client: tx('Client'), Consultant: tx('Consultant'), Contractor: tx('Contractor'), Subcontractor: tx('Subcontractor'),
    TIN: tx('TIN'), 'Contract No.': tx('Contract No.'), 'Subcontract No.': tx('Subcontract No.'),
    'Date of Contract Signing': tx('Date of Contract Signing'), 'Date of certificate': tx('Date of certificate'), Period: tx('Period'),
  };
  const value = (v: CertificateSheetProps['info'][number][1]) => (typeof v === 'string' ? v : 'date' in v ? p.date(v.date, true)
    : `${v.from ? `${p.date(v.from, true)} – ` : `${p.ts('to')} `}${p.date(v.to, true)}`);
  const words = { words: p.words(t.payable, 'en'), amount: fmt(t.payable) };
  const amWords = { words: p.words(t.payable, 'am') };

  return (
    <section className="ipc-cert" lang={p.htmlLang} aria-label={p.tfs('Payment certificate {no}', { no })}>
      <header className="ipc-cert-top">
        <div className="ipc-cert-logo">{companyLogo ? <img src={companyLogo} alt={companyName} /> : <span>{companyName}</span>}</div>
        <h2>{tx('PAYMENT CERTIFICATE')}</h2>
        <div className="ipc-cert-no">{isFinal ? tf('No. {no} (Final)', { no }) : tf('No. {no}', { no })}</div>
      </header>

      <div className="ipc-cert-head">
        <dl className="ipc-cert-info">
          {info.map(([k, v]) => <div key={k}><dt>{label[k]}:</dt><dd>{value(v)}</dd></div>)}
        </dl>
        <table className="ipc-cert-sum">
          <thead><tr><th /><th className="box">{tx('Amount in Birr')}</th></tr></thead>
          <tbody>
            <tr><td>{tx('Main Contract')}</td><td className="box dotted">{fmt(s.main)}</td></tr>
            <tr><td>{tx('Supplementary Contract')}</td><td className="box dotted">{fmt(s.supp)}</td></tr>
            <tr><td>{s.voCount ? tf('Variation Orders ({n})', { n: s.voCount }) : tx('Variation Orders')}</td><td className="box dotted">{fmt(s.vo)}</td></tr>
            <tr><td>{tf('Amount of Rebate ({pct})', { pct: pct(s.rebatePct) })}</td><td className="box dotted">{fmt(-rebate)}</td></tr>
            <tr className="gap"><td>{tx('SUM After Rebate')}</td><td className="box ruled">{fmt(afterRebate)}</td></tr>
            <tr><td>{tf('{pct} VAT', { pct: pct(s.vatPct) })}</td><td className="box">{fmt(vatSum)}</td></tr>
            <tr className="strong"><td>{tx('Total Sum')}</td><td className="box ruled">{fmt(afterRebate + vatSum)}</td></tr>
          </tbody>
        </table>
      </div>

      <div className="ipc-cert-body">
        <div>
          <div className="ipc-cert-caption">{tx('PREVIOUS PAYMENTS')}</div>
          <table className="ipc-cert-grid ipc-cert-prev">
            <thead><tr><th>{tx('No.')}</th><th>{tx('Date')}</th><th>{tx('Net sum')}</th><th>{tf('VAT ({pct})', { pct: pct(s.vatPct) })}</th></tr></thead>
            <tbody>
              {Array.from({ length: rows }, (_, k) => {
                const pr = previous[k];
                return (
                  <tr key={k}><td className="c">{k + 1}</td><td className="c">{pr?.date ? p.date(pr.date) : ''}</td>
                    <td className="n">{pr ? fmt(pr.net) : ''}</td><td className="n">{pr ? fmt(pr.vat) : ''}</td></tr>
                );
              })}
            </tbody>
            <tfoot><tr><td colSpan={2} className="r strong">{tx('Total Sum')}</td>
              <td className="n">{fmt(previous.reduce((a, x) => a + x.net, 0))}</td><td className="n">{fmt(previous.reduce((a, x) => a + x.vat, 0))}</td></tr></tfoot>
          </table>
        </div>

        <table className="ipc-cert-grid ipc-cert-calc">
          <colgroup><col /><col className="mid" /><col className="amt" /></colgroup>
          <tbody>
            <tr><td colSpan={2}>{sub
              ? tx('1-As per the attached statement the value of work executed and/or materials supplied by the subcontractor to date is……………….')
              : tx('1-As per the attached statement the value of work executed and/or materials supplied by the contractor to date is……………….')}</td>
              <td className="n strong">{fmt(t.value_cum)}</td></tr>
            <tr className="head"><td className="c">{tx('DEDUCTION')}</td><td className="c">{tx('AMOUNT (BIRR)')}</td><td className="blank" rowSpan={blankRows} /></tr>
            <tr><td>{tx('2. Total Previous Payment')}</td><td className="n">{ded(t.previous_value)}</td></tr>
            <tr><td>{tf('3. Rebate ({pct} × (1 − 2))', { pct: pct(t.rebate_pct) })}</td><td className="n">{ded(t.rebate)}</td></tr>
            <tr><td>{t.retention < 0 ? tx('4. Retention released') : tf('4. Retention ({pct} × (1 − 2))', { pct: pct(t.retention_pct) })}</td><td className="n">{ded(t.retention)}</td></tr>
            <tr><td>{tx('5. Penalty')}</td><td className="n">{ded(t.penalty)}</td></tr>
            <tr><td>{tx('6. Material Delivered')}</td><td className="n">{ded(t.material)}</td></tr>
            {hasOther && <tr><td>{t.other!.note ? tf('Other deduction ({note})', { note: t.other!.note }) : tx('Other deduction')}</td><td className="n">{ded(t.other!.amount)}</td></tr>}
            <tr><td>{tx('7. Total Deduction')}</td><td className="n">{ded(t.total_deduction)}</td></tr>
            <tr><td colSpan={2}>{tx('8. Net Sum Before Advance Repayment & VAT')}</td><td className="n">{fmt(t.net_before_advance)}</td></tr>
            <tr><td colSpan={2}>{tx('9. Advance Repayment')}</td><td className="n">{ded(t.advance)}</td></tr>
            <tr><td colSpan={2}>{tx('10. Net Sum After Advance Repayment')}</td><td className="n">{fmt(t.net_after_advance)}</td></tr>
            <tr><td colSpan={2}>{tf('11. Withhold ({pct} × (1 − 2))', { pct: pct(t.wht_pct) })}</td><td className="n">{ded(t.wht)}</td></tr>
            <tr><td colSpan={2}>{tf('12. VAT for net sum ({pct} × (1 − 2))', { pct: pct(t.vat_pct) })}</td><td className="n">{fmt(t.vat)}</td></tr>
            <tr className="total"><td colSpan={2}>{sub ? tx('Total sum to the Subcontractor') : tx('Total sum to the Contractor')}</td><td className="n">{fmt(t.payable)}</td></tr>
          </tbody>
        </table>
      </div>

      <p className="ipc-cert-words">
        {sub ? tf('We certify that the Subcontractor is now entitled to the sum of Birr {words} ({amount})', words, amWords)
          : tf('We certify that the Contractor is now entitled to the sum of Birr {words} ({amount})', words, amWords)}
      </p>

      <div className="ipc-cert-signs">
        {([[tx('Requested by'), names.requested], [tx('Checked by'), names.checked], [tx('Approved by'), names.approved]] as const).map(([lbl, who], i) => (
          <div key={i}><span>{lbl}</span><span className="line">{who ?? ''}</span></div>
        ))}
      </div>
    </section>
  );
}

export interface IpcCertificateProps {
  ipc: ClientIpc; t: Partial<IpcTotals>; contract: ClientContract | null; previous: ClientIpc[];
  projectName: string; clientFallback?: string | null; companyName: string; companyLogo: string | null;
  voTotal: number; voCount: number; names: { requested?: string; checked?: string; approved?: string };
  lang?: PrintLang;
}

/** Client interim payment certificate (contractor = our company). */
export function IpcCertificate({ ipc, t, contract: c, previous, projectName, clientFallback, companyName, companyLogo, voTotal, voCount, names, lang }: IpcCertificateProps) {
  const n = (v: number | null | undefined) => Number(v ?? 0);
  const prevOf = (p: ClientIpc) => (p.certified ?? p.claimed ?? {}) as Partial<IpcTotals>;
  return (
    <CertificateSheet no={ipc.ipc_no} isFinal={ipc.is_final} companyName={companyName} companyLogo={companyLogo} payee="Contractor" names={names} lang={lang}
      info={[
        ['Project', projectName], ['Client', c?.client_name ?? clientFallback ?? ''], ['Consultant', c?.consultant_name ?? ''],
        ['Contractor', companyName], ['Contract No.', c?.contract_no ?? ''], ['Date of Contract Signing', c?.signed_on ? { date: c.signed_on } : ''],
        ['Date of certificate', { date: ipc.certified_on ?? ipc.submitted_at ?? ipc.period_to }],
        ['Period', { from: ipc.period_from, to: ipc.period_to }],
      ]}
      summary={{ main: n(c?.contract_sum) - voTotal, supp: n(c?.supplementary_sum), vo: voTotal, voCount, rebatePct: n(c?.rebate_pct), vatPct: n(c?.vat_pct ?? 15) }}
      previous={previous.map((p) => ({ date: p.paid_on ?? p.certified_on ?? p.period_to, net: n(prevOf(p).this_value ?? prevOf(p).this_net), vat: n(prevOf(p).vat) }))}
      t={{
        value_cum: n(t.value_cum), previous_value: n(t.previous_value), rebate: n(t.rebate), rebate_pct: n(t.rebate_pct),
        retention: n(t.retention_this), retention_pct: n(t.retention_pct), penalty: n(t.penalty), material: n(t.material_delivered),
        total_deduction: n(t.total_deduction), net_before_advance: n(t.net_before_advance), advance: n(t.advance_this),
        net_after_advance: n(t.net_after_advance), wht: n(t.wht), wht_pct: n(t.wht_pct), vat: n(t.vat), vat_pct: n(t.vat_pct ?? 15), payable: n(t.payable),
      }} />
  );
}
