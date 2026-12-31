// Price adjustment (escalation) UI: monthly indices (Billing › Price indices), the contract formula (Billing › Contract
// terms), the calculation on a draft IPC and the printable working. Server: 20261223000031_price_adjustment.sql.
import { useMemo, useState } from 'react';
import { Calculator, Plus, Trash2 } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { money, num } from '../../lib/format';
import type { IndexCategory, PaDetail, PriceIndexSeries } from '../../lib/contract-reports';
import { Banner, Card, DataTable, ErrorBanner, Field, Loading, Modal, toast, useBusy } from '../ui';
import { canReport, loadFormula, loadIndexSeries, loadIndexValues, monthLabel, reportRpc, thisMonth } from './data';
import './reports.css';

import { L } from '../../lib/i18n';
import { defaultPrintLang, printT, type PrintLang } from '../../lib/print-i18n';
const CATEGORIES: IndexCategory[] = ['labour', 'cement', 'reinforcement', 'aggregate', 'fuel', 'bitumen', 'timber', 'equipment', 'general', 'other'];
const ym = (m: string) => m.slice(0, 7);

/** Billing › Price indices: enter a month's indices for all series, history matrix, new series. */
export function PriceIndices() {
  const auth = useAuth();
  const edit = canReport(auth.profile?.role, 'indices');
  const sq = useAsync(loadIndexSeries, [], { key: 'price-index-series' });
  const vq = useAsync(loadIndexValues, [], { key: 'price-index-values' });
  const [month, setMonth] = useState(ym(thisMonth()));
  const [vals, setVals] = useState<Record<string, string>>({});
  const [ref, setRef] = useState('');
  const [newS, setNewS] = useState<{ code: string; name: string; category: IndexCategory; source: string } | null>(null);
  const { busy, error, run } = useBusy();
  const series = (sq.data ?? []).filter((s) => s.is_active);
  const values = vq.data ?? [];
  const valueOf = (sid: string, m: string) => values.find((v) => v.series_id === sid && ym(v.month) === ym(m));
  const months = useMemo(() => [...new Set(values.map((v) => ym(v.month)))].sort().reverse().slice(0, 18), [values]);
  const saveMonth = () => void run(async () => {
    const changed = series.filter((s) => vals[s.id] !== undefined && vals[s.id] !== '');
    for (const s of changed) {
      await reportRpc('save_price_index_values', { series_id: s.id, values: [{ month: `${month}-01`, value: Number(vals[s.id]), source_ref: ref || undefined }] });
    }
    setVals({});
    toast.success(`${changed.length} ${L('index value(s) saved for')} ${monthLabel(`${month}-01`)}`);
    vq.reload();
  });
  const addSeries = () => void run(async () => {
    if (!newS) return;
    await reportRpc('save_price_index_series', newS);
    setNewS(null);
    toast.success(L('Index series added'));
    sq.reload();
  });
  if (!sq.data || !vq.data) return sq.error || vq.error ? <ErrorBanner error={sq.error ?? vq.error} /> : <Loading lines={6} />;
  return (
    <div className="stack">
      <ErrorBanner error={error} />
      {edit && (
        <Card title={L('Enter a month\'s indices')} sub={L('Copy the values from the published bulletin (CSA construction input price indices, fuel price notices …) and note where they come from.')}>
          <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <Field label={L('Month')}><input type="month" value={month} max={ym(thisMonth())} onChange={(e) => { setMonth(e.target.value); setVals({}); }} /></Field>
            <Field label={L('Source reference')}><input value={ref} onChange={(e) => setRef(e.target.value)} placeholder={L('e.g. CSA bulletin no. 12/2026')} /></Field>
          </div>
          <div className="form-grid mt-2">
            {series.map((s) => {
              const cur = valueOf(s.id, `${month}-01`);
              return (
                <Field key={s.id} label={`${s.code} · ${s.name}`} hint={cur ? `${L('Saved')}: ${num(cur.value, 2)}${cur.source_ref ? ` (${cur.source_ref})` : ''}` : L('Not entered')}>
                  <input type="number" min={0} step="any" value={vals[s.id] ?? ''} placeholder={cur ? String(Number(cur.value)) : ''}
                    onChange={(e) => setVals({ ...vals, [s.id]: e.target.value })} />
                </Field>
              );
            })}
          </div>
          <div className="row mt-2"><button className="primary" disabled={busy || !Object.values(vals).some((v) => v !== '')} onClick={saveMonth}>{busy && <span className="spinner" />}{L('Save values')}</button></div>
        </Card>
      )}
      <Card title={L('Index history')} flush sub={!months.length ? L('No values entered yet.') : undefined}>
        <DataTable rows={series} rowKey={(s) => s.id} exportName="price-indices" stickyFirst
          columns={[
            { key: 'code', label: L('Series'), id: true, render: (s: PriceIndexSeries) => <span title={`${s.name} · ${s.source}`}>{s.code}</span> },
            { key: 'name', label: L('Name') },
            ...months.map((m) => ({ key: m, label: monthLabel(`${m}-01`).replace(/ (\d{4})$/, ' ’$1').replace('’20', '’'), align: 'right' as const,
              value: (s: PriceIndexSeries) => Number(valueOf(s.id, `${m}-01`)?.value ?? 0),
              render: (s: PriceIndexSeries) => { const v = valueOf(s.id, `${m}-01`); return v ? <span title={v.source_ref ?? ''}>{num(v.value, 2)}</span> : '—'; } })),
          ]} />
      </Card>
      {edit && (
        <Card title={L('Index series')} sub={L('Add the indices your contracts refer to (each contract picks its own series and weights).')}>
          {newS ? (
            <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <Field label={L('Code')}><input value={newS.code} onChange={(e) => setNewS({ ...newS, code: e.target.value.toUpperCase() })} placeholder={"ET-GLASS"} style={{ width: 120 }} /></Field>
              <Field label={L('Name')}><input value={newS.name} onChange={(e) => setNewS({ ...newS, name: e.target.value })} /></Field>
              <Field label={L('Category')}><select value={newS.category} onChange={(e) => setNewS({ ...newS, category: e.target.value as IndexCategory })}>
                {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select></Field>
              <Field label={L('Source')}><input value={newS.source} onChange={(e) => setNewS({ ...newS, source: e.target.value })} style={{ width: 120 }} /></Field>
              <button className="primary" disabled={busy || !newS.code || !newS.name} onClick={addSeries}>{L('Add series')}</button>
              <button onClick={() => setNewS(null)}>{L('Cancel')}</button>
            </div>
          ) : <button onClick={() => setNewS({ code: '', name: '', category: 'other', source: 'CSA' })}><Plus size={14} aria-hidden />{L('New series')}</button>}
        </Card>
      )}
    </div>
  );
}

/** Billing › Contract terms: the contract's price adjustment formula. */
export function PaFormulaCard({ projectId }: { projectId: string }) {
  const auth = useAuth();
  const edit = canReport(auth.profile?.role, 'formula');
  const fq = useAsync(() => loadFormula(projectId), [projectId], { key: 'pa-formula' });
  const sq = useAsync(loadIndexSeries, [], { key: 'price-index-series' });
  const [f, setF] = useState<{ fixed: string; base: string; lag: string; th: string; mode: 'excess' | 'full'; notes: string;
    terms: { series_id: string; weight: string; base_value: string }[] } | null>(null);
  const { busy, error, run } = useBusy();
  if (!fq.data || !sq.data) return fq.error ? <ErrorBanner error={fq.error} /> : <Loading lines={3} />;
  const cur = fq.data;
  const v = f ?? {
    fixed: cur.f ? String(Number(cur.f.fixed_part)) : '0.15', base: cur.f ? ym(cur.f.base_month) : '', lag: String(cur.f?.lag_months ?? 0),
    th: String(cur.f ? Number(cur.f.threshold_pct) : 0), mode: cur.f?.threshold_mode ?? 'excess', notes: cur.f?.notes ?? '',
    terms: cur.terms.map((t) => ({ series_id: t.series_id, weight: String(Number(t.weight)), base_value: t.base_value == null ? '' : String(Number(t.base_value)) })),
  };
  const total = Number(v.fixed || 0) + v.terms.reduce((s, t) => s + Number(t.weight || 0), 0);
  const setT = (i: number, patch: Partial<(typeof v.terms)[number]>) => setF({ ...v, terms: v.terms.map((t, k) => (k === i ? { ...t, ...patch } : t)) });
  const save = () => void run(async () => {
    await reportRpc('save_pa_formula', { project_id: projectId, fixed_part: Number(v.fixed), base_month: `${v.base}-01`, lag_months: Number(v.lag || 0),
      threshold_pct: Number(v.th || 0), threshold_mode: v.mode, notes: v.notes || undefined,
      terms: v.terms.filter((t) => t.series_id).map((t) => ({ series_id: t.series_id, weight: Number(t.weight), base_value: t.base_value ? Number(t.base_value) : null })) });
    setF(null);
    toast.success(L('Price adjustment formula saved'));
    fq.reload();
  });
  return (
    <Card title={L('Price adjustment formula')} sub={L('Pn = a + Σ w × (current index ÷ base index); the adjustment of a certificate = value of work in the period × (Pn − 1). Take a and the weights from the Special Conditions of Contract.')}>
      <ErrorBanner error={error} />
      <fieldset disabled={!edit} className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="form-grid">
          <Field label={L('Fixed part a')} hint={L('Non-adjustable share, e.g. 0.15')}><input type="number" min={0} max={1} step="0.01" value={v.fixed} onChange={(e) => setF({ ...v, fixed: e.target.value })} /></Field>
          <Field label={L('Base month')} hint={L('Usually 28 days before the bid deadline')}><input type="month" value={v.base} onChange={(e) => setF({ ...v, base: e.target.value })} /></Field>
          <Field label={L('Index lag (months)')} hint={L('0 = index of the valuation month')}><input type="number" min={0} max={6} value={v.lag} onChange={(e) => setF({ ...v, lag: e.target.value })} /></Field>
          <Field label={L('Threshold %')} hint={L('0 = every change is paid')}><input type="number" min={0} max={100} step="0.1" value={v.th} onChange={(e) => setF({ ...v, th: e.target.value })} /></Field>
          <Field label={L('Beyond the threshold pay')}><select value={v.mode} onChange={(e) => setF({ ...v, mode: e.target.value as 'excess' | 'full' })}>
            <option value="excess">{L('only the excess')}</option><option value="full">{L('the whole change')}</option></select></Field>
          <Field label={L('Clause / notes')}><input value={v.notes} onChange={(e) => setF({ ...v, notes: e.target.value })} placeholder={"SCC 47.1"} /></Field>
        </div>
        {v.terms.map((t, i) => (
          <div key={i} className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <Field label={L('Index')}><select value={t.series_id} onChange={(e) => setT(i, { series_id: e.target.value })}>
              <option value="">{L('Choose…')}</option>{sq.data!.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}</select></Field>
            <Field label={L('Weight')}><input type="number" min={0} max={1} step="0.01" value={t.weight} onChange={(e) => setT(i, { weight: e.target.value })} style={{ width: 90 }} /></Field>
            <Field label={L('Base value (optional)')} hint={L('Empty = index of the base month')}><input type="number" min={0} step="any" value={t.base_value} onChange={(e) => setT(i, { base_value: e.target.value })} style={{ width: 130 }} /></Field>
            {edit && <button type="button" className="icon-btn" aria-label={L('Remove index')} onClick={() => setF({ ...v, terms: v.terms.filter((_, k) => k !== i) })}><Trash2 size={14} /></button>}
          </div>
        ))}
      </fieldset>
      <p className={Math.abs(total - 1) > 0.0001 ? 'warn-text small-text' : 'muted small-text'}>a + weights = {num(total, 4)}{Math.abs(total - 1) > 0.0001 ? L(' — must be 1') : ''}</p>
      {edit && (
        <div className="row">
          <button type="button" onClick={() => setF({ ...v, terms: [...v.terms, { series_id: '', weight: '', base_value: '' }] })}><Plus size={14} aria-hidden />{L('Add index')}</button>
          <button className="primary" disabled={busy || !v.base || Math.abs(total - 1) > 0.0001 || !v.terms.some((t) => t.series_id)} onClick={save}>{busy && <span className="spinner" />}{L('Save formula')}</button>
        </div>
      )}
      {!edit && !cur.f && <p className="muted small-text mb-0">{L('No formula set. Coordinators and managers set it.')}</p>}
    </Card>
  );
}

/** Button on a draft IPC: calculate the adjustment, show the working, apply it. */
export function PaCalc({ ipcId, disabled, onApplied }: { ipcId: string; disabled?: boolean; onApplied: () => void }) {
  const [d, setD] = useState<PaDetail | null>(null);
  const { busy, error, run } = useBusy();
  const calc = () => void run(async () => setD(await reportRpc('calc_price_adjustment', { ipc_id: ipcId }) as unknown as PaDetail));
  const apply = () => void run(async () => {
    await reportRpc('calc_price_adjustment', { ipc_id: ipcId, apply: true });
    toast.success(L('Price adjustment applied to the certificate'));
    setD(null);
    onApplied();
  });
  return (
    <>
      <button type="button" disabled={busy || disabled} title={disabled ? L('Save your changes first') : undefined} onClick={calc}>
        {busy && !d ? <span className="spinner" /> : <Calculator size={14} aria-hidden />}{L('Calculate from the formula')}</button>
      {error && !d && <ErrorBanner error={error} />}
      {d && (
        <Modal title={`${L('Price adjustment — IPC')} ${d.ipc_no}`} size="lg" onClose={() => setD(null)}
          footer={<><button onClick={() => setD(null)}>{L('Close')}</button><button className="primary" disabled={busy} onClick={apply}>{busy && <span className="spinner" />}{L('Apply')}{' '}{money(d.cumulative)} {L('to the certificate')}</button></>}>
          <ErrorBanner error={error} />
          <PaWorkingTable d={d} />
        </Modal>
      )}
    </>
  );
}

/** Printable working stored on the IPC (pa_detail), in the print language chosen on the IPC screen. */
export function PaWorking({ d, current, lang }: { d: PaDetail; current: number; lang?: PrintLang }) {
  const p = printT(lang ?? defaultPrintLang());
  return (
    <Card title={<span lang={p.htmlLang}>{p.tf('Price adjustment working — IPC {no}', { no: d.ipc_no })}</span>} className="mt-4 pa-print">
      {Math.abs(current - Number(d.cumulative)) > 0.005 && (
        <Banner tone="warn">{p.tf('The amount on the certificate ({current}) was changed by hand after this calculation ({calculated}).', { current: money(current), calculated: money(d.cumulative) })}</Banner>
      )}
      <PaWorkingTable d={d} lang={lang} />
    </Card>
  );
}

export function PaWorkingTable({ d, lang }: { d: PaDetail; lang?: PrintLang }) {
  const p = printT(lang ?? defaultPrintLang());
  const { tx, tf } = p;
  const pctOf = (v: number | string) => `${num(Number(v) * 100, 3)} %`;
  return (
    <div className="pa-sheet stack" lang={p.htmlLang}>
      {d.provisional && <Banner tone="info">{tf('Provisional: an index for {month} is not published yet, so the latest earlier index is used. Correct it in a later certificate.', { month: p.month(d.valuation_month) })}</Banner>}
      <div className="formula">Pn = {num(d.fixed_part, 4)}{d.terms.map((t) => ` + ${num(t.weight, 4)} × ${t.code}ₙ/${t.code}₀`).join('')}</div>
      <table>
        <thead><tr><th>{tx('Index')}</th><th className="n">{tx('Weight')}</th><th>{tf('Base ({month})', { month: p.month(d.base_month) })}</th><th>{tx('Current')}</th><th className="n">{tx('Ratio')}</th><th className="n">{tx('Weight × ratio')}</th></tr></thead>
        <tbody>
          <tr><td colSpan={5}>{tx('Fixed part a')}</td><td className="n">{num(d.fixed_part, 4)}</td></tr>
          {d.terms.map((t) => (
            <tr key={t.code}><td>{t.code} · {t.name}</td><td className="n">{num(t.weight, 4)}</td>
              <td>{num(t.base_value, 2)}{t.base_typed ? <> {tx('(contract)')}</> : ''}</td>
              <td>{num(t.current_value, 2)} · {p.month(t.current_month)}{t.provisional ? ' *' : ''}</td>
              <td className="n">{num(t.ratio, 4)}</td><td className="n">{num(t.contribution, 4)}</td></tr>
          ))}
          <tr><td colSpan={5}><b>Pn</b></td><td className="n"><b>{num(d.pn, 4)}</b></td></tr>
        </tbody>
      </table>
      <table>
        <tbody>
          <tr><td>{d.lag_months
            ? tf('Valuation month (period end {date}, lag {n} month(s))', { date: p.date(d.period_to), n: d.lag_months })
            : tf('Valuation month (period end {date})', { date: p.date(d.period_to) })}</td><td className="n">{p.month(d.valuation_month)}</td></tr>
          <tr><td>{tx('Change Pn − 1')}</td><td className="n">{pctOf(d.factor)}</td></tr>
          {Number(d.threshold_pct) > 0 && <tr><td>{d.threshold_mode === 'excess'
            ? tf('Threshold ±{pct} % (only the excess is paid)', { pct: num(d.threshold_pct, 2) })
            : tf('Threshold ±{pct} % (the whole change is paid beyond it)', { pct: num(d.threshold_pct, 2) })}</td><td className="n">{pctOf(d.factor_applied)}</td></tr>}
          <tr><td>{tx('Value of work executed in the period (W)')}</td><td className="n">{money(d.work_value)}</td></tr>
          <tr><td><b>{tf('Price adjustment this certificate = W × {pct}', { pct: pctOf(d.factor_applied) })}</b></td><td className="n"><b>{money(d.adjustment_this)}</b></td></tr>
          <tr><td>{tx('Price adjustment of previous certificates')}</td><td className="n">{money(d.previous_cumulative)}</td></tr>
          <tr><td><b>{tx('Price adjustment to date')}</b></td><td className="n"><b>{money(d.cumulative)}</b></td></tr>
        </tbody>
      </table>
    </div>
  );
}
