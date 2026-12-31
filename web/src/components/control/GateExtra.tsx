// Gate page extras (M21): today's expected deliveries + check-in, the visitor log, and security reports.
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { LogIn, LogOut, Truck, UserPlus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date, dateTime, today } from '../../lib/format';
import { uuid } from '../../lib/fieldx';
import {
  ARRIVAL_KIND_LABEL, ARRIVAL_STATUS_LABEL, GATE_CHECKIN_ROLES, GATE_REPORT_ROLES, VISITOR_ROLES,
  type ArrivalKind, type ExpectedDelivery, type GateArrival, type SiteVisitor,
} from '../../lib/contract-handover';
import { hoRpc, loadArrivals, loadExpected, loadGateReport, loadVisitors, waited } from '../handover/data';
import { Badge, Banner, Card, DataTable, Drawer, ErrorBanner, Field, FilterBar, FilterDate, Kpi, SearchInput, toast, useBusy } from '../ui';
import { L } from '../../lib/i18n';

const can = (role: string | undefined, roles: string[]) => !!role && roles.includes(role);

function ArrivalBadge({ a }: { a: { status: GateArrival['status'] | null; kind?: ArrivalKind } }) {
  if (!a.status) return <Badge tone="neutral" label={L('Not arrived')} icon={null} />;
  if (a.kind === 'unexpected' && a.status === 'waiting') return <Badge tone="danger" label={L('Not expected — waiting')} icon={null} />;
  return <Badge tone={a.status === 'received' ? 'success' : a.status === 'waiting' ? 'warning' : 'neutral'} label={ARRIVAL_STATUS_LABEL[a.status]} icon={null} />;
}

// ---------------------------------------------------------------- Today's deliveries
export function TodayTab() {
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const exp = useAsync(() => loadExpected(projectId), [projectId], { key: 'gate-expected' });
  const arr = useAsync(() => loadArrivals(projectId), [projectId], { key: 'gate-arrivals' });
  const [checkIn, setCheckIn] = useState<{ row?: ExpectedDelivery; unexpected?: boolean } | null>(null);
  const [turnAway, setTurnAway] = useState<GateArrival | null>(null);
  const t = today();
  const rows = exp.data ?? [];
  const todays = (arr.data ?? []).filter((a) => a.arrived_at.slice(0, 10) === t || a.status === 'waiting');
  const waiting = todays.filter((a) => a.status === 'waiting');
  const unexpected = todays.filter((a) => a.kind === 'unexpected');
  const mayCheckIn = can(role, GATE_CHECKIN_ROLES);
  return (
    <>
      <ErrorBanner error={exp.error ?? arr.error} onRetry={() => { exp.reload(); arr.reload(); }} />
      <div className="kpis">
        <Kpi label={L('Expected today')} value={rows.filter((r) => !r.overdue).length} hint={`${rows.filter((r) => r.overdue).length} overdue from earlier`} loading={!exp.data} />
        <Kpi label={L('Waiting at the gate')} value={waiting.length} status={waiting.some((a) => Date.now() - new Date(a.arrived_at).getTime() > 3600e3) ? 'warning' : undefined}
          hint={L('for the store to receive')} loading={!arr.data} />
        <Kpi label={L('Not expected')} value={unexpected.length} status={unexpected.length ? 'danger' : undefined} hint={L('arrivals with no order')} loading={!arr.data} />
      </div>
      <FilterBar active={0} onClear={() => undefined}
        right={mayCheckIn && <button onClick={() => setCheckIn({ unexpected: true })}><Truck size={14} aria-hidden />{L('Vehicle not on the list')}</button>}>
        <span className="muted small-text">{L('Open orders due today or late, and transfers on the way. Quantities only — no prices.')}</span>
      </FilterBar>
      <DataTable rows={rows} rowKey={(r) => `${r.source}:${r.ref_id}`} loading={!exp.data} error={exp.error} onRetry={exp.reload} exportName="expected-deliveries" urlKey="t_"
        empty={{ title: L('Nothing expected today'), body: L('Open purchase orders due today or overdue, and transfers on their way, show here for the guard.') }}
        columns={[
          { key: 'number', label: L('Order'), id: true, render: (r) => <><b>{r.number}</b><div className="muted small-text">{r.source === 'po' ? L('Purchase order') : L('Transfer')}</div></> },
          { key: 'supplier', label: L('From'), render: (r) => <>{r.supplier}<div className="muted small-text">{L('to')} {r.store}</div></> },
          { key: 'lines', label: L('Bringing'), sortable: false, value: (r) => r.lines.map((l) => `${l.material} ${l.qty} ${l.uom}`).join('; '),
            render: (r) => <span className="small-text">{r.lines.slice(0, 2).map((l) => `${l.material} — ${Number(l.qty).toLocaleString()} ${l.uom}`).join('; ')}{r.lines.length > 2 ? ` +${r.lines.length - 2} more` : ''}</span> },
          { key: 'expected_date', label: L('Due'), value: (r) => r.expected_date, render: (r) => <span className={r.overdue ? 'danger-text' : undefined}>{r.expected_date ? date(r.expected_date) : '—'}{r.overdue ? ' · late' : ''}</span> },
          { key: 'arrival', label: L('At the gate'), value: (r) => r.arrival_status ?? '', render: (r) => <><ArrivalBadge a={{ status: r.arrival_status }} />{r.arrived_at && <div className="muted small-text">{r.vehicle_plate ?? ''} · {dateTime(r.arrived_at)}</div>}</> },
          { key: 'act', label: '', sortable: false, render: (r) => (mayCheckIn && r.arrival_status !== 'waiting'
            ? <button className="small primary" onClick={(e) => { e.stopPropagation(); setCheckIn({ row: r }); }}><LogIn size={13} aria-hidden />{L('Arrived')}</button> : null) },
        ]} />
      {todays.length > 0 && (
        <Card title={L('Arrivals today')}>
          <DataTable rows={todays} loading={!arr.data} urlKey="ta_" exportName="arrivals" virtual={false} maxHeight="none"
            columns={[
              { key: 'arrived_at', label: L('Time'), value: (r) => r.arrived_at, render: (r) => <>{dateTime(r.arrived_at)}{r.after_hours && <div className="warn-text small-text">{L('after hours')}</div>}</> },
              { key: 'number', label: L('Arrival'), id: true, render: (r) => <><b>{r.number}</b><div className="muted small-text">{ARRIVAL_KIND_LABEL[r.kind]}</div></> },
              { key: 'supplier_name', label: L('From'), render: (r) => <>{r.supplier_name}<div className="muted small-text">{r.vehicle_plate ?? ''}{r.driver_name ? ` · ${r.driver_name}` : ''}</div></> },
              { key: 'status', label: L('Status'), render: (r) => <><ArrivalBadge a={r} />{r.status === 'waiting' && <div className="muted small-text">{L('waiting')} {waited(r.arrived_at)}</div>}{r.turned_away_reason && <div className="muted small-text">{r.turned_away_reason}</div>}</> },
              { key: 'act', label: '', sortable: false, render: (r) => (r.status === 'waiting' && mayCheckIn ? <button className="small" onClick={() => setTurnAway(r)}>{L('Turn away')}</button> : null) },
            ]} />
        </Card>
      )}
      {checkIn && <CheckInDrawer row={checkIn.row} unexpected={checkIn.unexpected} onClose={() => setCheckIn(null)} onDone={() => { exp.reload(); arr.reload(); }} />}
      {turnAway && <TurnAwayDrawer a={turnAway} onClose={() => setTurnAway(null)} onDone={() => arr.reload()} />}
    </>
  );
}

function CheckInDrawer({ row, unexpected, onClose, onDone }: { row?: ExpectedDelivery; unexpected?: boolean; onClose: () => void; onDone: () => void }) {
  const projectId = useProjectId();
  const [f, setF] = useState({ plate: '', driver: '', phone: '', dn: '', from: '', note: '' });
  const { busy, error, run } = useBusy();
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  const save = () => run(async () => {
    const kind: ArrivalKind = unexpected ? 'unexpected' : row!.source;
    const r = await hoRpc('gate_check_in', {
      id: uuid(), project_id: projectId, kind, po_id: kind === 'po' ? row!.ref_id : null, transfer_id: kind === 'transfer' ? row!.ref_id : null,
      supplier_name: unexpected ? f.from.trim() : null, vehicle_plate: f.plate.trim() || null, driver_name: f.driver.trim() || null,
      driver_phone: f.phone.trim() || null, delivery_note_no: f.dn.trim() || null, note: f.note.trim() || null,
    });
    if (unexpected) toast.error(`${r.number} logged — no order matches it; the store and procurement were told`);
    else toast.success(`${r.number}: vehicle in — the store was told`);
    onDone(); onClose();
  });
  return (
    <Drawer title={unexpected ? L('Vehicle not on the list') : `Arrived: ${row?.number}`} subtitle={row ? `${row.supplier} → ${row.store}` : L('Record it and call the store before unloading')}
      onClose={onClose} footer={<><button onClick={onClose}>{L('Cancel')}</button><span className="spacer" /><button className="primary" disabled={busy} onClick={() => void save()}>{busy && <span className="spinner" />}{L('Check in')}</button></>}>
      <ErrorBanner error={error} />
      {row && <p className="small-text">{row.lines.map((l) => `${l.material} — ${Number(l.qty).toLocaleString()} ${l.uom}`).join('; ')}</p>}
      <div className="form-grid one">
        {unexpected && <Field label={L('From (supplier or company)')} required><input data-autofocus value={f.from} onChange={(e) => set('from', e.target.value)} /></Field>}
        <Field label={L('Vehicle plate')} required={row?.source !== 'transfer'}><input data-autofocus={!unexpected} value={f.plate} onChange={(e) => set('plate', e.target.value.toUpperCase())} placeholder={L('3-A12345 AA')} /></Field>
        <Field label={L('Driver')}><input value={f.driver} onChange={(e) => set('driver', e.target.value)} /></Field>
        <Field label={L('Driver phone')}><input type="tel" value={f.phone} onChange={(e) => set('phone', e.target.value)} /></Field>
        <Field label={L('Delivery note no.')}><input value={f.dn} onChange={(e) => set('dn', e.target.value)} /></Field>
        <Field label={unexpected ? L('What is it bringing?') : L('Note')} required={unexpected}><input value={f.note} onChange={(e) => set('note', e.target.value)} /></Field>
      </div>
    </Drawer>
  );
}

function TurnAwayDrawer({ a, onClose, onDone }: { a: GateArrival; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const { busy, error, run } = useBusy();
  const save = () => run(async () => {
    await hoRpc('gate_arrival_action', { arrival_id: a.id, action: 'turn_away', reason: reason.trim() });
    toast.success(`${a.number} turned away`); onDone(); onClose();
  });
  return (
    <Drawer title={`Turn away ${a.vehicle_plate ?? a.number}`} subtitle={a.supplier_name ?? undefined} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><span className="spacer" /><button className="danger" disabled={busy || !reason.trim()} onClick={() => void save()}>{L('Turn away')}</button></>}>
      <ErrorBanner error={error} />
      <Field label={L('Why?')} required><input data-autofocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder={L('Wrong material, no order, store closed…')} /></Field>
    </Drawer>
  );
}

// ---------------------------------------------------------------- Visitors
export function VisitorsTab() {
  const projectId = useProjectId();
  const auth = useAuth();
  const lk = useLookups(projectId);
  const q = useAsync(() => loadVisitors(projectId), [projectId], { key: 'site-visitors' });
  const [term, setTerm] = useState('');
  const [adding, setAdding] = useState(false);
  const { run } = useBusy();
  const mayLog = can(auth.profile?.role, VISITOR_ROLES);
  const all = q.data ?? [];
  const onSite = all.filter((v) => v.status === 'on_site');
  const tl = term.toLowerCase();
  const rows = all.filter((v) => !tl || `${v.name} ${v.company ?? ''} ${v.host_name ?? ''} ${v.purpose}`.toLowerCase().includes(tl));
  const signOut = (v: SiteVisitor) => run(async () => { await hoRpc('visitor_out', { visitor_id: v.id }); toast.success(`${v.name} signed out`); q.reload(); });
  return (
    <>
      <ErrorBanner error={q.error ?? lk.error} onRetry={q.reload} />
      {onSite.length > 0 && <Banner tone="info">{onSite.length} {L('visitor')}{onSite.length === 1 ? ' is' : 's are'} {L('on site now:')} {onSite.slice(0, 5).map((v) => v.name).join(', ')}{onSite.length > 5 ? '…' : ''}</Banner>}
      <FilterBar active={term ? 1 : 0} onClear={() => setTerm('')} right={mayLog && <button className="primary" onClick={() => setAdding(true)}><UserPlus size={14} aria-hidden />{L('Sign visitor in')}</button>}>
        <SearchInput value={term} onChange={setTerm} placeholder={L('Name, company, host')} />
      </FilterBar>
      <DataTable rows={rows} loading={!q.data || !lk.data} error={q.error} onRetry={q.reload} urlKey="vi_" exportName="visitors"
        empty={{ title: L('No visitors yet'), body: mayLog ? L('Sign each visitor in at the gate: who they visit, the safety briefing and PPE given. Their host is told.') : L('Visitors you host appear here.') }}
        columns={[
          { key: 'name', label: L('Visitor'), id: true, render: (v) => <><b>{v.name}</b><div className="muted small-text">{v.company ?? ''}{v.phone ? ` · ${v.phone}` : ''}</div></> },
          { key: 'host_name', label: L('Visiting'), render: (v) => <>{v.host_name ?? lk.data?.person(v.host_id)}<div className="muted small-text">{v.purpose}</div></> },
          { key: 'time_in', label: L('In / out'), value: (v) => v.time_in, render: (v) => <>{dateTime(v.time_in)}<div className="muted small-text">{v.time_out ? `out ${dateTime(v.time_out)}` : 'still on site'}{v.after_hours ? ' · after hours' : ''}</div></> },
          { key: 'safety', label: L('Safety'), value: (v) => (v.induction_done ? L('Inducted') : v.briefing_ack ? L('Briefed') : ''), render: (v) => <>{v.induction_done ? L('Inducted') : L('Briefed')}{v.ppe_issued && <div className="muted small-text">{v.ppe_issued}</div>}</> },
          { key: 'status', label: '', render: (v) => (v.status === 'on_site'
            ? (mayLog ? <button className="small" onClick={() => void signOut(v)}><LogOut size={13} aria-hidden />{L('Sign out')}</button> : <Badge tone="info" label={L('On site')} icon={null} />)
            : <Badge tone="neutral" label={L('Left')} icon={null} />) },
          { key: 'id_number', label: L('ID no.'), hidden: true },
          { key: 'badge_no', label: L('Badge'), hidden: true },
        ]} />
      {adding && <VisitorDrawer onClose={() => setAdding(false)} onDone={q.reload} />}
    </>
  );
}

function VisitorDrawer({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const [f, setF] = useState({ name: '', company: '', host_id: '', host_name: '', purpose: '', id_number: '', phone: '', plate: '', badge: '', ppe: 'Helmet, vest', induction: false, briefing: false });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF({ ...f, [k]: v });
  const { busy, error, run } = useBusy();
  const save = () => run(async () => {
    if (!f.briefing && !f.induction) throw new Error('Give the safety briefing (or check their induction) first.');
    await hoRpc('visitor_in', { id: uuid(), project_id: projectId, name: f.name.trim(), company: f.company.trim() || null, host_id: f.host_id || null,
      host_name: f.host_id ? null : f.host_name.trim() || null, purpose: f.purpose.trim(), id_number: f.id_number.trim() || null, phone: f.phone.trim() || null,
      vehicle_plate: f.plate.trim() || null, badge_no: f.badge.trim() || null, induction_done: f.induction, briefing_ack: f.briefing, ppe_issued: f.ppe.trim() || null });
    toast.success(`${f.name.trim()} signed in — host told`); onDone(); onClose();
  });
  const people = (lk.data?.profiles ?? []).filter((p) => p.is_active && !['client', 'architect', 'consultant', 'supervisor'].includes(p.role)).sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? ''));
  return (
    <Drawer title={L('Sign visitor in')} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><span className="spacer" /><button className="primary" disabled={busy} onClick={() => void save()}>{busy && <span className="spinner" />}{L('Sign in')}</button></>}>
      <ErrorBanner error={error ?? lk.error} />
      <div className="form-grid">
        <Field label={L('Name')} required><input data-autofocus value={f.name} onChange={(e) => set('name', e.target.value)} /></Field>
        <Field label={L('Company')}><input value={f.company} onChange={(e) => set('company', e.target.value)} /></Field>
        <Field label={L('Visiting')} required>
          <select value={f.host_id} onChange={(e) => set('host_id', e.target.value)}>
            <option value="">{L('— someone else (type below) —')}</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.full_name || p.email}</option>)}
          </select>
        </Field>
        {!f.host_id && <Field label={L('Host name')}><input value={f.host_name} onChange={(e) => set('host_name', e.target.value)} /></Field>}
        <Field label={L('Purpose')} required wide><input value={f.purpose} onChange={(e) => set('purpose', e.target.value)} placeholder={L('Inspection, meeting, delivery of documents…')} /></Field>
        <Field label={L('ID number')}><input value={f.id_number} onChange={(e) => set('id_number', e.target.value)} /></Field>
        <Field label={L('Phone')}><input type="tel" value={f.phone} onChange={(e) => set('phone', e.target.value)} /></Field>
        <Field label={L('Vehicle plate')}><input value={f.plate} onChange={(e) => set('plate', e.target.value.toUpperCase())} /></Field>
        <Field label={L('Badge no.')}><input value={f.badge} onChange={(e) => set('badge', e.target.value)} /></Field>
        <Field label={L('PPE given')} wide><input value={f.ppe} onChange={(e) => set('ppe', e.target.value)} /></Field>
        <Field label={L('Safety briefing given')} check><input type="checkbox" checked={f.briefing} onChange={(e) => set('briefing', e.target.checked)} /></Field>
        <Field label={L('Already inducted on this site')} check><input type="checkbox" checked={f.induction} onChange={(e) => set('induction', e.target.checked)} /></Field>
      </div>
    </Drawer>
  );
}

// ---------------------------------------------------------------- Reports
export function GateReportsTab() {
  const projectId = useProjectId();
  const auth = useAuth();
  const nav = useNavigate();
  const t = today();
  const weekAgo = new Date(Date.now() - 6 * 86400e3).toISOString().slice(0, 10);
  const [from, setFrom] = useState(weekAgo);
  const [to, setTo] = useState(t);
  const ok = can(auth.profile?.role, GATE_REPORT_ROLES);
  const q = useAsync(() => (ok ? loadGateReport(projectId, from || weekAgo, to || t) : Promise.resolve(null)), [projectId, from, to, ok], { key: 'gate-report' });
  if (!ok) return <Banner tone="info">{L('Gate reports are for security, the store and management.')}</Banner>;
  const r = q.data;
  return (
    <>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <FilterBar active={from !== weekAgo || to !== t ? 1 : 0} onClear={() => { setFrom(weekAgo); setTo(t); }}>
        <FilterDate label={L('From')} value={from} onChange={setFrom} />
        <FilterDate label={L('to')} value={to} onChange={setTo} />
      </FilterBar>
      <div className="kpis">
        <Kpi label={L('Deliveries not paired')} value={r?.unpaired.length ?? '—'} status={r?.unpaired.length ? 'warning' : undefined} loading={!r && !q.error} />
        <Kpi label={L('Exits refused')} value={r?.refused.length ?? '—'} status={r?.refused.length ? 'danger' : undefined} loading={!r && !q.error} />
        <Kpi label={L('After-hours movements')} value={r?.after_hours.length ?? '—'} loading={!r && !q.error} />
        <Kpi label={L('Returnables overdue')} value={r?.overdue_returnables.length ?? '—'} status={r?.overdue_returnables.length ? 'warning' : undefined} hint={r ? `${r.visitors_on_site} visitor(s) on site now` : undefined} loading={!r && !q.error} />
      </div>
      <Card title={L('Deliveries not paired to a receipt')}>
        <DataTable rows={r?.unpaired ?? []} loading={!r && !q.error} urlKey="ru_" exportName="unpaired-deliveries" virtual={false} maxHeight="none"
          empty={{ title: L('All deliveries were received'), body: L('Arrivals with no order, still waiting over 2 hours, or turned away show here.') }}
          columns={[
            { key: 'arrived_at', label: L('Arrived'), value: (x) => x.arrived_at, render: (x) => dateTime(x.arrived_at) },
            { key: 'number', label: L('Arrival'), id: true },
            { key: 'supplier', label: L('From'), render: (x) => <>{x.supplier}<div className="muted small-text">{x.plate ?? ''}</div></> },
            { key: 'reason', label: L('Why it is listed') },
          ]} />
      </Card>
      <Card title={L('Exits refused or mismatched')}>
        <DataTable rows={r?.refused ?? []} loading={!r && !q.error} urlKey="rr_" exportName="refused-exits" virtual={false} maxHeight="none"
          empty={{ title: L('No refused exits'), body: L('A pass used twice, out of its time window, or a load that did not match shows here.') }}
          columns={[
            { key: 'at', label: L('Time'), value: (x) => x.at, render: (x) => dateTime(x.at) },
            { key: 'pass', label: L('Gate pass'), id: true },
            { key: 'event', label: L('What'), render: (x) => <Badge tone="danger" label={x.event === 'exit_refused' ? L('Refused') : L('Mismatch')} icon={null} /> },
            { key: 'note', label: L('Detail'), render: (x) => <span className="small-text">{x.note}{x.plate ? ` · plate ${x.plate}` : ''}</span> },
          ]} />
      </Card>
      <Card title={L('After-hours movements')}>
        <DataTable rows={r?.after_hours ?? []} rowKey={(x) => `${x.type}${x.at}${x.who}`} loading={!r && !q.error} urlKey="ra_" exportName="after-hours" virtual={false} maxHeight="none"
          empty={{ title: L('Nothing after hours'), body: L('Vehicles, deliveries, visitors and exits outside the gate hours (default 06:00–19:00) show here.') }}
          columns={[
            { key: 'at', label: L('Time'), value: (x) => x.at, render: (x) => dateTime(x.at) },
            { key: 'what', label: L('What') },
            { key: 'who', label: L('Who / plate') },
            { key: 'detail', label: L('Detail') },
          ]} />
      </Card>
      <Card title={L('Returnables overdue')}>
        <DataTable rows={r?.overdue_returnables ?? []} loading={!r && !q.error} urlKey="ro_" exportName="overdue-returnables" virtual={false} maxHeight="none"
          onRowClick={(x) => nav(`/gate/${x.id}`)}
          empty={{ title: L('Nothing overdue'), body: L('Returnable passes past their return date show here until everything is back.') }}
          columns={[
            { key: 'number', label: L('Gate pass'), id: true },
            { key: 'destination', label: L('Went to') },
            { key: 'expected_return', label: L('Due back'), value: (x) => x.expected_return, render: (x) => <span className="danger-text">{date(x.expected_return)} · {x.days_late} {L('day')}{x.days_late === 1 ? '' : 's'} {L('late')}</span> },
            { key: 'items_out', label: L('Items still out'), align: 'right', value: (x) => Number(x.items_out) },
          ]} />
      </Card>
    </>
  );
}
