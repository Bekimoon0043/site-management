// The monthly progress report as an A4 document (screen + print). Figures come from the stored snapshot
// (monthly_reports.data) and, for price roles, the money part (monthly_report_money).
import { date, money, num } from '../../lib/format';
import type { AttachmentWithUrl } from '../../lib/photos';
import type { MonthlyReport, MprData, MprMoney, MprTask } from '../../lib/contract-reports';
import { monthLabel } from './data';
import './reports.css';

const pct = (v: number | null | undefined, d = 1) => (v == null ? '—' : `${num(v, d)} %`);
const idx = (v: number | null | undefined) => (v == null ? '—' : num(v, 2));
const humanize = (s: string) => s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export function MonthlyReportSheet({ r, money: m, photos, projectName, projectCode, client, companyName, companyLogo, names }: {
  r: MonthlyReport; money: MprMoney | null; photos: AttachmentWithUrl[]; projectName: string; projectCode?: string | null;
  client?: string | null; companyName: string; companyLogo: string | null; names: { prepared?: string; issued?: string };
}) {
  const d = r.data as MprData;
  if (!d?.period) return null;
  const p = d.progress;
  let sec = 0;
  const H = (t: string) => <h2 className="mpr-h">{++sec}. {t}</h2>;
  return (
    <article className="mpr" aria-label={`Monthly progress report ${r.number}`}>
      <header className="mpr-top">
        <div className="mpr-logo">{companyLogo ? <img src={companyLogo} alt={companyName} /> : <span>{companyName}</span>}</div>
        <div className="mpr-title">
          <h1>MONTHLY PROGRESS REPORT</h1>
          <div>{monthLabel(r.month)}</div>
        </div>
        <div className="mpr-no">{r.number}{r.revision ? ` Rev. ${r.revision}` : ''}<br /><span>{r.status === 'issued' ? `Issued ${date(r.issued_at)}` : 'DRAFT'}</span></div>
      </header>
      <dl className="mpr-info">
        <div><dt>Project</dt><dd>{projectCode ? `${projectCode} · ` : ''}{projectName}</dd></div>
        {client && <div><dt>Client</dt><dd>{client}</dd></div>}
        <div><dt>Contractor</dt><dd>{companyName}</dd></div>
        <div><dt>Reporting period</dt><dd>{date(d.period.from)} – {date(d.period.to)}</dd></div>
        <div><dt>Figures taken</dt><dd>{r.generated_at ? date(r.generated_at) : '—'}</dd></div>
      </dl>

      <section>{H("Executive summary")}<Text v={r.summary} empty="No summary written yet." /></section>

      <section>
        {H("Progress")}
        {!p ? <p className="muted">No active schedule — import the schedule to report progress.</p> : (
          <>
            <div className="mpr-kpis">
              <Kpi label="Planned to date" v={pct(p.pct_planned)} sub={`previous month ${pct(p.pct_planned_prev)}`} />
              <Kpi label="Actual to date" v={pct(p.pct_earned)} sub={`this month +${num(Number(p.pct_earned ?? 0) - Number(p.pct_earned_prev ?? 0), 1)} %`} />
              <Kpi label="Variance" v={p.pct_earned != null && p.pct_planned != null ? `${num(Number(p.pct_earned) - Number(p.pct_planned), 1)} %` : '—'}
                sub={p.sv_t_days != null ? `${num(Math.abs(Number(p.sv_t_days)), 0)} days ${Number(p.sv_t_days) < 0 ? 'behind' : 'ahead'}` : undefined} />
              <Kpi label="SPI / SPI(t)" v={`${idx(p.spi)} / ${idx(p.spi_t)}`} sub={p.spi_status ? humanize(p.spi_status) : undefined} />
              <Kpi label="Completion" v={date(p.forecast_finish ?? p.es_finish)} sub={`baseline ${date(p.baseline_finish)}`} />
            </div>
            {!p.has_baseline && <p className="muted small-text">No approved baseline: planned progress is not available.</p>}
            {d.s_curve.length > 1 && <SCurve points={d.s_curve} to={d.period.to} />}
          </>
        )}
      </section>

      <section>
        {H("Activities")}
        <Tasks title="Completed this month" rows={d.activities.done} cols={['finish']} empty="No activity finished this month." />
        <Tasks title="In progress at the end of the month" rows={d.activities.in_progress} cols={['start', 'pct', 'finish']} empty="Nothing in progress." />
        <Tasks title={`Planned for ${monthLabel(d.period.next_from)}`} rows={d.activities.next_month} cols={['start', 'finish']} empty="Nothing planned." />
      </section>

      <section>
        {H("Manpower and equipment")}
        <p>{num(d.manpower.man_days, 0)} man-days over {d.manpower.diary_days} diary days · average {num(d.manpower.avg, 0)} · peak {num(d.manpower.peak, 0)} per day.</p>
        {d.manpower.by_trade.length > 0 && (
          <table className="mpr-t"><thead><tr><th>Trade</th><th className="n">Man-days</th><th className="n">Average / day</th><th className="n">Peak</th></tr></thead>
            <tbody>{d.manpower.by_trade.map((t) => <tr key={t.trade}><td>{t.trade}</td><td className="n">{num(t.man_days, 0)}</td><td className="n">{num(t.avg, 1)}</td><td className="n">{num(t.peak, 0)}</td></tr>)}</tbody></table>
        )}
        {(d.equipment.plant.length > 0 || d.equipment.diary.length > 0) && (
          <table className="mpr-t"><thead><tr><th>Equipment</th><th className="n">Days</th><th className="n">Hours worked</th><th className="n">Idle</th><th className="n">Breakdown</th><th className="n">Fuel (L)</th></tr></thead>
            <tbody>
              {d.equipment.plant.map((e) => <tr key={e.code}><td>{e.code} · {e.name}{e.ownership === 'hired' ? ' (hired)' : ''}</td><td className="n">{e.days}</td><td className="n">{num(e.hours_worked, 1)}</td><td className="n">{num(e.hours_idle, 1)}</td><td className="n">{num(e.hours_breakdown, 1)} h</td><td className="n">{num(e.fuel_litres, 0)}</td></tr>)}
              {d.equipment.diary.map((e) => <tr key={e.equipment}><td>{e.equipment}</td><td className="n">{e.days}</td><td className="n">{num(e.hours_worked, 1)}</td><td className="n">{num(e.hours_idle, 1)}</td><td className="n">{e.breakdown_days} d</td><td className="n">—</td></tr>)}
            </tbody></table>
        )}
      </section>

      <section>
        {H("Materials")}
        {d.materials.length === 0 ? <p className="muted">No materials received or issued this month.</p> : (
          <table className="mpr-t"><thead><tr><th>Material</th><th>Unit</th><th className="n">Received</th><th className="n">Rejected</th><th className="n">Issued to work</th></tr></thead>
            <tbody>{d.materials.map((x) => <tr key={`${x.material}-${x.uom}`}><td>{x.material}</td><td>{x.uom}</td><td className="n">{num(x.received, 2)}</td><td className="n">{num(x.rejected, 2)}</td><td className="n">{num(x.issued, 2)}</td></tr>)}</tbody></table>
        )}
      </section>

      <section className="mpr-two">
        <div>
          {H("Quality")}
          <dl className="mpr-kv">
            <dt>Inspections requested</dt><dd>{d.quality.inspections_requested}</dd>
            <dt>Passed / conditional / failed</dt><dd>{d.quality.inspections_pass} / {d.quality.inspections_conditional} / {d.quality.inspections_fail}</dd>
            <dt>Snags raised / closed</dt><dd>{d.quality.snags_raised} / {d.quality.snags_closed}</dd>
            <dt>Snags open at month end</dt><dd>{Object.entries(d.quality.snags_open_by_severity).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}</dd>
          </dl>
        </div>
        <div>
          {H("Health and safety")}
          <dl className="mpr-kv">
            <dt>Incidents</dt><dd>{d.safety.incidents}{Object.keys(d.safety.by_kind).length ? ` (${Object.entries(d.safety.by_kind).map(([k, v]) => `${v} ${humanize(k).toLowerCase()}`).join(', ')})` : ''}</dd>
            <dt>Lost-time incidents / days lost</dt><dd>{d.safety.lost_time_incidents} / {d.safety.days_lost}</dd>
            <dt>Days without lost time</dt><dd>{d.safety.days_without_lost_time ?? 'no lost-time incident recorded'}</dd>
            <dt>Toolbox talks / attendance</dt><dd>{d.safety.toolbox_talks} / {d.safety.toolbox_attendees}</dd>
          </dl>
        </div>
      </section>

      <section>
        {H("Weather and lost time")}
        <p>{d.weather.working_days} working days of {d.weather.calendar_days} on the project calendar · {d.weather.rain_days} rain days ({num(d.weather.rain_hours, 1)} h of rain).</p>
        {Object.keys(d.weather.hours_lost_by_cause).length > 0 && (
          <p>Hours lost: {Object.entries(d.weather.hours_lost_by_cause).map(([k, v]) => `${humanize(k)} ${num(v, 1)} h`).join(' · ')}.</p>
        )}
      </section>

      <section>
        {H("Contract administration")}
        <p>RFIs raised {d.admin.rfis_raised}, answered {d.admin.rfis_answered}, open at month end {d.admin.rfis_open} · site instructions received {d.admin.instructions_received} · submittals waiting for approval {d.admin.submittals_pending}.</p>
        {d.admin.risks.length > 0 && (
          <table className="mpr-t"><thead><tr><th>No.</th><th>Risk / issue</th><th className="n">Score</th><th>Response</th></tr></thead>
            <tbody>{d.admin.risks.map((x) => <tr key={x.number}><td>{x.number}</td><td>{x.title}{x.kind === 'issue' ? ' (issue)' : ''}</td><td className="n">{x.score}</td><td>{x.response ?? '—'}</td></tr>)}</tbody></table>
        )}
      </section>

      {m && (
        <section>
          {H("Financial status")}
          {m.contract && <p>Contract sum {money(m.contract.contract_sum)}{Number(m.contract.supplementary_sum) ? ` + supplementary ${money(m.contract.supplementary_sum)}` : ''} (incl. approved variations {money(m.contract.approved_variations)}), ex VAT.</p>}
          {m.evm && (
            <dl className="mpr-kv">
              <dt>Earned value / planned value</dt><dd>{money(m.evm.ev_value)} / {money(m.evm.pv_value)}</dd>
              <dt>Actual cost to date</dt><dd>{money(m.evm.ac)}</dd>
              <dt>CPI · estimate at completion</dt><dd>{idx(m.evm.cpi)} · {money(m.evm.eac)}</dd>
            </dl>
          )}
          {m.ipcs.length > 0 && (
            <table className="mpr-t"><thead><tr><th>IPC</th><th>Period to</th><th>Status</th><th className="n">Value to date</th><th className="n">Payable</th><th className="n">Received</th></tr></thead>
              <tbody>{m.ipcs.map((i) => <tr key={i.ipc_no}><td>{i.ipc_no}</td><td>{date(i.period_to)}</td><td>{humanize(i.status)}{i.basis === 'claimed' ? ' (claimed)' : ''}</td>
                <td className="n">{money(i.value_cum)}</td><td className="n">{money(i.payable)}</td><td className="n">{Number(i.paid) ? money(i.paid) : '—'}</td></tr>)}</tbody></table>
          )}
          <p>Certified to date {money(m.certified_to_date)} · received {money(m.paid_to_date)} · certified but unpaid {money(m.outstanding)}.</p>
        </section>
      )}

      <section>{H("Key issues and concerns")}<Text v={r.issues} empty="None reported." /></section>
      <section>{H("Next steps")}<Text v={r.next_steps} empty="See the activities planned for next month." /></section>

      {photos.length > 0 && (
        <section className="mpr-photos-sec">
          {H("Progress photos")}
          <div className="mpr-photos">
            {photos.map((ph) => (
              <figure key={ph.id}>
                {ph.url ? <img src={ph.url} alt={ph.caption ?? 'Site photo'} /> : <div className="mpr-ph-missing">Photo unavailable</div>}
                <figcaption>{ph.caption ?? ph.file_name ?? ''}{ph.captured_at || ph.created_at ? ` · ${date(ph.captured_at ?? ph.created_at)}` : ''}</figcaption>
              </figure>
            ))}
          </div>
        </section>
      )}

      <footer className="mpr-signs">
        <div><span>Prepared by</span><span className="line">{names.prepared ?? ''}</span></div>
        <div><span>Approved and issued by</span><span className="line">{names.issued ?? ''}</span></div>
      </footer>
    </article>
  );
}

function Text({ v, empty }: { v: string | null; empty: string }) {
  return v ? <div className="mpr-text">{v}</div> : <p className="muted">{empty}</p>;
}

function Kpi({ label, v, sub }: { label: string; v: string; sub?: string }) {
  return <div className="mpr-kpi"><span>{label}</span><strong>{v}</strong>{sub && <small>{sub}</small>}</div>;
}

function Tasks({ title, rows, cols, empty }: { title: string; rows: MprTask[]; cols: ('start' | 'finish' | 'pct')[]; empty: string }) {
  return (
    <>
      <h3 className="mpr-h3">{title} ({rows.length})</h3>
      {rows.length === 0 ? <p className="muted">{empty}</p> : (
        <table className="mpr-t">
          <thead><tr><th>WBS</th><th>Activity</th>{cols.map((c) => <th key={c} className={c === 'pct' ? 'n' : undefined}>{c === 'pct' ? '% done' : c === 'start' ? 'Start' : 'Finish'}</th>)}</tr></thead>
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
export function SCurve({ points, to }: { points: { period_end: string; planned: number; earned: number | null }[]; to: string }) {
  const W = 640, H = 220, L = 36, R = 10, T = 10, B = 28;
  const n = points.length;
  const x = (i: number) => L + (n === 1 ? 0 : (i * (W - L - R)) / (n - 1));
  const y = (v: number) => T + (H - T - B) * (1 - Math.min(Math.max(v, 0), 100) / 100);
  const path = (vals: (number | null)[]) => vals.map((v, i) => (v == null ? null : `${x(i)},${y(v)}`)).filter(Boolean).join(' ');
  const step = Math.max(1, Math.ceil(n / 8));
  const cur = points.findIndex((p) => p.period_end >= to);
  return (
    <figure className="mpr-curve">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="S-curve: planned and actual cumulative progress">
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
      <figcaption><span className="key planned" /> Planned <span className="key earned" /> Actual (verified)</figcaption>
    </figure>
  );
}
