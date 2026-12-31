// The monthly progress report as an A4 document (screen + print). Figures come from the stored snapshot
// (monthly_reports.data) and, for price roles, the money part (monthly_report_money).
import type { ReactNode } from 'react';
import { money, num } from '../../lib/format';
import type { AttachmentWithUrl } from '../../lib/photos';
import type { MonthlyReport, MprData, MprMoney, MprTask } from '../../lib/contract-reports';
import { IPC_STATUS_LABELS, type IpcStatus } from '../../lib/contract-billing';
import { defaultPrintLang, printT, type PrintLang, type PrintT } from '../../lib/print-i18n';
import './reports.css';

const pct = (v: number | null | undefined, d = 1) => (v == null ? '—' : `${num(v, d)} %`);
const idx = (v: number | null | undefined) => (v == null ? '—' : num(v, 2));
const humanize = (s: string) => s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export function MonthlyReportSheet({ r, money: m, photos, projectName, projectCode, client, companyName, companyLogo, names, lang }: {
  r: MonthlyReport; money: MprMoney | null; photos: AttachmentWithUrl[]; projectName: string; projectCode?: string | null;
  client?: string | null; companyName: string; companyLogo: string | null; names: { prepared?: string; issued?: string };
  /** Print language (default: the console language). */
  lang?: PrintLang;
}) {
  const pt = printT(lang ?? defaultPrintLang());
  const { tx, tf, ts } = pt;
  const d = r.data as MprData;
  if (!d?.period) return null;
  const p = d.progress;
  const date = (v: unknown) => pt.date(v);
  /** Stored code (e.g. 'near_miss') as a label: the Amharic when the dictionary has it. */
  const code = (k: string) => ts(humanize(k));
  let sec = 0;
  const H = (t: ReactNode) => <h2 className="mpr-h">{++sec}. {t}</h2>;
  const ctx: Ctx = { pt, date };
  const behind = p?.sv_t_days != null && Number(p.sv_t_days) < 0;
  return (
    <article className="mpr" lang={pt.htmlLang} aria-label={pt.tfs('Monthly progress report {no}', { no: r.number })}>
      <header className="mpr-top">
        <div className="mpr-logo">{companyLogo ? <img src={companyLogo} alt={companyName} /> : <span>{companyName}</span>}</div>
        <div className="mpr-title">
          <h1>{tx('MONTHLY PROGRESS REPORT')}</h1>
          <div>{pt.month(r.month)}</div>
        </div>
        <div className="mpr-no">{r.number}{r.revision ? <> {tf('Rev. {n}', { n: r.revision })}</> : ''}<br />
          <span>{r.status === 'issued' ? tf('Issued {date}', { date: pt.date(r.issued_at, true) }) : tx('DRAFT')}</span></div>
      </header>
      <dl className="mpr-info">
        <div><dt>{tx('Project')}</dt><dd>{projectCode ? `${projectCode} · ` : ''}{projectName}</dd></div>
        {client && <div><dt>{tx('Client')}</dt><dd>{client}</dd></div>}
        <div><dt>{tx('Contractor')}</dt><dd>{companyName}</dd></div>
        <div><dt>{tx('Reporting period')}</dt><dd>{pt.date(d.period.from, true)} – {pt.date(d.period.to, true)}</dd></div>
        <div><dt>{tx('Figures taken')}</dt><dd>{r.generated_at ? date(r.generated_at) : '—'}</dd></div>
      </dl>

      <section>{H(tx('Executive summary'))}<Text v={r.summary} empty={tx('No summary written yet.')} /></section>

      <section>
        {H(tx('Progress'))}
        {!p ? <p className="muted">{tx('No active schedule — import the schedule to report progress.')}</p> : (
          <>
            <div className="mpr-kpis">
              <Kpi label={tx('Planned to date')} v={pct(p.pct_planned)} sub={tf('previous month {pct}', { pct: pct(p.pct_planned_prev) })} />
              <Kpi label={tx('Actual to date')} v={pct(p.pct_earned)} sub={tf('this month +{pct} %', { pct: num(Number(p.pct_earned ?? 0) - Number(p.pct_earned_prev ?? 0), 1) })} />
              <Kpi label={tx('Variance')} v={p.pct_earned != null && p.pct_planned != null ? `${num(Number(p.pct_earned) - Number(p.pct_planned), 1)} %` : '—'}
                sub={p.sv_t_days != null ? (behind ? tf('{n} days behind', { n: num(Math.abs(Number(p.sv_t_days)), 0) }) : tf('{n} days ahead', { n: num(Math.abs(Number(p.sv_t_days)), 0) })) : undefined} />
              <Kpi label={tx('SPI / SPI(t)')} v={`${idx(p.spi)} / ${idx(p.spi_t)}`} sub={p.spi_status ? code(p.spi_status) : undefined} />
              <Kpi label={tx('Completion')} v={date(p.forecast_finish ?? p.es_finish)} sub={tf('baseline {date}', { date: date(p.baseline_finish) })} />
            </div>
            {!p.has_baseline && <p className="muted small-text">{tx('No approved baseline: planned progress is not available.')}</p>}
            {d.s_curve.length > 1 && <SCurve points={d.s_curve} to={d.period.to} lang={pt.lang} />}
          </>
        )}
      </section>

      <section>
        {H(tx('Activities'))}
        <Tasks ctx={ctx} title={tx('Completed this month')} rows={d.activities.done} cols={['finish']} empty={tx('No activity finished this month.')} />
        <Tasks ctx={ctx} title={tx('In progress at the end of the month')} rows={d.activities.in_progress} cols={['start', 'pct', 'finish']} empty={tx('Nothing in progress.')} />
        <Tasks ctx={ctx} title={tf('Planned for {month}', { month: pt.month(d.period.next_from) })} rows={d.activities.next_month} cols={['start', 'finish']} empty={tx('Nothing planned.')} />
      </section>

      <section>
        {H(tx('Manpower and equipment'))}
        <p>{tf('{days} man-days over {diary} diary days · average {avg} · peak {peak} per day.', {
          days: num(d.manpower.man_days, 0), diary: d.manpower.diary_days, avg: num(d.manpower.avg, 0), peak: num(d.manpower.peak, 0) })}</p>
        {d.manpower.by_trade.length > 0 && (
          <table className="mpr-t"><thead><tr><th>{tx('Trade')}</th><th className="n">{tx('Man-days')}</th><th className="n">{tx('Average / day')}</th><th className="n">{tx('Peak')}</th></tr></thead>
            <tbody>{d.manpower.by_trade.map((t) => <tr key={t.trade}><td>{t.trade}</td><td className="n">{num(t.man_days, 0)}</td><td className="n">{num(t.avg, 1)}</td><td className="n">{num(t.peak, 0)}</td></tr>)}</tbody></table>
        )}
        {(d.equipment.plant.length > 0 || d.equipment.diary.length > 0) && (
          <table className="mpr-t"><thead><tr><th>{tx('Equipment')}</th><th className="n">{tx('Days')}</th><th className="n">{tx('Hours worked')}</th><th className="n">{tx('Idle')}</th><th className="n">{tx('Breakdown')}</th><th className="n">{tx('Fuel (L)')}</th></tr></thead>
            <tbody>
              {d.equipment.plant.map((e) => <tr key={e.code}><td>{e.code} · {e.name}{e.ownership === 'hired' ? <> {tx('(hired)')}</> : ''}</td><td className="n">{e.days}</td><td className="n">{num(e.hours_worked, 1)}</td><td className="n">{num(e.hours_idle, 1)}</td><td className="n">{num(e.hours_breakdown, 1)} h</td><td className="n">{num(e.fuel_litres, 0)}</td></tr>)}
              {d.equipment.diary.map((e) => <tr key={e.equipment}><td>{e.equipment}</td><td className="n">{e.days}</td><td className="n">{num(e.hours_worked, 1)}</td><td className="n">{num(e.hours_idle, 1)}</td><td className="n">{e.breakdown_days} d</td><td className="n">—</td></tr>)}
            </tbody></table>
        )}
      </section>

      <section>
        {H(tx('Materials'))}
        {d.materials.length === 0 ? <p className="muted">{tx('No materials received or issued this month.')}</p> : (
          <table className="mpr-t"><thead><tr><th>{tx('Material')}</th><th>{tx('Unit')}</th><th className="n">{tx('Received')}</th><th className="n">{tx('Rejected')}</th><th className="n">{tx('Issued to work')}</th></tr></thead>
            <tbody>{d.materials.map((x) => <tr key={`${x.material}-${x.uom}`}><td>{x.material}</td><td>{x.uom}</td><td className="n">{num(x.received, 2)}</td><td className="n">{num(x.rejected, 2)}</td><td className="n">{num(x.issued, 2)}</td></tr>)}</tbody></table>
        )}
      </section>

      <section className="mpr-two">
        <div>
          {H(tx('Quality'))}
          <dl className="mpr-kv">
            <dt>{tx('Inspections requested')}</dt><dd>{d.quality.inspections_requested}</dd>
            <dt>{tx('Passed / conditional / failed')}</dt><dd>{d.quality.inspections_pass} / {d.quality.inspections_conditional} / {d.quality.inspections_fail}</dd>
            <dt>{tx('Snags raised / closed')}</dt><dd>{d.quality.snags_raised} / {d.quality.snags_closed}</dd>
            <dt>{tx('Snags open at month end')}</dt><dd>{Object.entries(d.quality.snags_open_by_severity).map(([k, v]) => `${v} ${code(k)}`).join(', ') || tx('none')}</dd>
          </dl>
        </div>
        <div>
          {H(tx('Health and safety'))}
          <dl className="mpr-kv">
            <dt>{tx('Incidents')}</dt><dd>{d.safety.incidents}{Object.keys(d.safety.by_kind).length ? ` (${Object.entries(d.safety.by_kind).map(([k, v]) => `${v} ${code(k)}`).join(', ')})` : ''}</dd>
            <dt>{tx('Lost-time incidents / days lost')}</dt><dd>{d.safety.lost_time_incidents} / {d.safety.days_lost}</dd>
            <dt>{tx('Days without lost time')}</dt><dd>{d.safety.days_without_lost_time ?? tx('no lost-time incident recorded')}</dd>
            <dt>{tx('Toolbox talks / attendance')}</dt><dd>{d.safety.toolbox_talks} / {d.safety.toolbox_attendees}</dd>
          </dl>
        </div>
      </section>

      <section>
        {H(tx('Weather and lost time'))}
        <p>{tf('{working} working days of {calendar} on the project calendar · {rain} rain days ({hours} h of rain).', {
          working: d.weather.working_days, calendar: d.weather.calendar_days, rain: d.weather.rain_days, hours: num(d.weather.rain_hours, 1) })}</p>
        {Object.keys(d.weather.hours_lost_by_cause).length > 0 && (
          <p>{tf('Hours lost: {list}.', { list: Object.entries(d.weather.hours_lost_by_cause).map(([k, v]) => `${code(k)} ${num(v, 1)} h`).join(' · ') })}</p>
        )}
      </section>

      <section>
        {H(tx('Contract administration'))}
        <p>{tf('RFIs raised {raised}, answered {answered}, open at month end {open} · site instructions received {si} · submittals waiting for approval {sub}.', {
          raised: d.admin.rfis_raised, answered: d.admin.rfis_answered, open: d.admin.rfis_open, si: d.admin.instructions_received, sub: d.admin.submittals_pending })}</p>
        {d.admin.risks.length > 0 && (
          <table className="mpr-t"><thead><tr><th>{tx('No.')}</th><th>{tx('Risk / issue')}</th><th className="n">{tx('Score')}</th><th>{tx('Response')}</th></tr></thead>
            <tbody>{d.admin.risks.map((x) => <tr key={x.number}><td>{x.number}</td><td>{x.title}{x.kind === 'issue' ? <> {tx('(issue)')}</> : ''}</td><td className="n">{x.score}</td><td>{x.response ?? '—'}</td></tr>)}</tbody></table>
        )}
      </section>

      {m && (
        <section>
          {H(tx('Financial status'))}
          {m.contract && <p>{Number(m.contract.supplementary_sum)
            ? tf('Contract sum {sum} + supplementary {supp} (incl. approved variations {vo}), ex VAT.', { sum: money(m.contract.contract_sum), supp: money(m.contract.supplementary_sum), vo: money(m.contract.approved_variations) })
            : tf('Contract sum {sum} (incl. approved variations {vo}), ex VAT.', { sum: money(m.contract.contract_sum), vo: money(m.contract.approved_variations) })}</p>}
          {m.evm && (
            <dl className="mpr-kv">
              <dt>{tx('Earned value / planned value')}</dt><dd>{money(m.evm.ev_value)} / {money(m.evm.pv_value)}</dd>
              <dt>{tx('Actual cost to date')}</dt><dd>{money(m.evm.ac)}</dd>
              <dt>{tx('CPI · estimate at completion')}</dt><dd>{idx(m.evm.cpi)} · {money(m.evm.eac)}</dd>
            </dl>
          )}
          {m.ipcs.length > 0 && (
            <table className="mpr-t"><thead><tr><th>{tx('IPC')}</th><th>{tx('Period to')}</th><th>{tx('Status')}</th><th className="n">{tx('Value to date')}</th><th className="n">{tx('Payable')}</th><th className="n">{tx('Received')}</th></tr></thead>
              <tbody>{m.ipcs.map((i) => <tr key={i.ipc_no}><td>{i.ipc_no}</td><td>{date(i.period_to)}</td>
                <td>{ts(IPC_STATUS_LABELS[i.status as IpcStatus] ?? humanize(i.status))}{i.basis === 'claimed' ? <> {tx('(claimed)')}</> : ''}</td>
                <td className="n">{money(i.value_cum)}</td><td className="n">{money(i.payable)}</td><td className="n">{Number(i.paid) ? money(i.paid) : '—'}</td></tr>)}</tbody></table>
          )}
          <p>{tf('Certified to date {certified} · received {paid} · certified but unpaid {outstanding}.', {
            certified: money(m.certified_to_date), paid: money(m.paid_to_date), outstanding: money(m.outstanding) })}</p>
        </section>
      )}

      <section>{H(tx('Key issues and concerns'))}<Text v={r.issues} empty={tx('None reported.')} /></section>
      <section>{H(tx('Next steps'))}<Text v={r.next_steps} empty={tx('See the activities planned for next month.')} /></section>

      {photos.length > 0 && (
        <section className="mpr-photos-sec">
          {H(tx('Progress photos'))}
          <div className="mpr-photos">
            {photos.map((ph) => (
              <figure key={ph.id}>
                {ph.url ? <img src={ph.url} alt={ph.caption ?? ts('Site photo')} /> : <div className="mpr-ph-missing">{tx('Photo unavailable')}</div>}
                <figcaption>{ph.caption ?? ph.file_name ?? ''}{ph.captured_at || ph.created_at ? ` · ${date(ph.captured_at ?? ph.created_at)}` : ''}</figcaption>
              </figure>
            ))}
          </div>
        </section>
      )}

      <footer className="mpr-signs">
        <div><span>{tx('Prepared by')}</span><span className="line">{names.prepared ?? ''}</span></div>
        <div><span>{tx('Approved and issued by')}</span><span className="line">{names.issued ?? ''}</span></div>
      </footer>
    </article>
  );
}

interface Ctx { pt: PrintT; date: (v: unknown) => string }

function Text({ v, empty }: { v: string | null; empty: ReactNode }) {
  return v ? <div className="mpr-text">{v}</div> : <p className="muted">{empty}</p>;
}

function Kpi({ label, v, sub }: { label: ReactNode; v: string; sub?: ReactNode }) {
  return <div className="mpr-kpi"><span>{label}</span><strong>{v}</strong>{sub && <small>{sub}</small>}</div>;
}

function Tasks({ ctx: { pt, date }, title, rows, cols, empty }: { ctx: Ctx; title: ReactNode; rows: MprTask[]; cols: ('start' | 'finish' | 'pct')[]; empty: ReactNode }) {
  const { tx } = pt;
  const head = { pct: tx('% done'), start: tx('Start date'), finish: tx('Finish date') };
  return (
    <>
      <h3 className="mpr-h3">{title} ({rows.length})</h3>
      {rows.length === 0 ? <p className="muted">{empty}</p> : (
        <table className="mpr-t">
          <thead><tr><th>{tx('WBS')}</th><th>{tx('Activity')}</th>{cols.map((c) => <th key={c} className={c === 'pct' ? 'n' : undefined}>{head[c]}</th>)}</tr></thead>
          <tbody>{rows.map((t, i) => (
            <tr key={`${t.wbs}-${i}`}><td>{t.wbs ?? ''}</td><td>{t.name}{t.milestone ? ' ◆' : ''}</td>
              {cols.map((c) => <td key={c} className={c === 'pct' ? 'n' : undefined}>{c === 'pct' ? pct(t.pct, 0) : date(t[c] ?? null)}</td>)}</tr>
          ))}</tbody>
        </table>
      )}
    </>
  );
}

/** Planned vs actual cumulative % (S-curve) as inline SVG. */
export function SCurve({ points, to, lang }: { points: { period_end: string; planned: number; earned: number | null }[]; to: string; lang?: PrintLang }) {
  const { tx, ts } = printT(lang ?? defaultPrintLang());
  const W = 640, H = 220, L = 36, R = 10, T = 10, B = 28;
  const n = points.length;
  const x = (i: number) => L + (n === 1 ? 0 : (i * (W - L - R)) / (n - 1));
  const y = (v: number) => T + (H - T - B) * (1 - Math.min(Math.max(v, 0), 100) / 100);
  const path = (vals: (number | null)[]) => vals.map((v, i) => (v == null ? null : `${x(i)},${y(v)}`)).filter(Boolean).join(' ');
  const step = Math.max(1, Math.ceil(n / 8));
  const cur = points.findIndex((p) => p.period_end >= to);
  return (
    <figure className="mpr-curve">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={ts('S-curve: planned and actual cumulative progress')}>
        {[0, 25, 50, 75, 100].map((g) => (
          <g key={g}><line x1={L} x2={W - R} y1={y(g)} y2={y(g)} className="grid" /><text x={L - 6} y={y(g) + 4} textAnchor="end">{g}%</text></g>
        ))}
        {points.map((p, i) => (i % step === 0 || i === n - 1) && (
          <text key={p.period_end} x={x(i)} y={H - 8} textAnchor="middle">{new Date(`${p.period_end}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' })}</text>
        ))}
        {cur >= 0 && <line x1={x(cur)} x2={x(cur)} y1={T} y2={H - B} className="now" />}
        <polyline points={path(points.map((p) => p.planned))} className="planned" />
        <polyline points={path(points.map((p) => p.earned))} className="earned" />
      </svg>
      <figcaption><span className="key planned" /> {tx('Planned')} <span className="key earned" /> {tx('Actual (verified)')}</figcaption>
    </figure>
  );
}
