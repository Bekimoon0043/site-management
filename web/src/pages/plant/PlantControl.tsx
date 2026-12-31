// Plant & equipment control tabs (spec M18, migration 20261230000050_plant_equipment.sql): bookings with conflict checks,
// fuel issues and consumption review, services / repairs / service hold, hire agreements and invoice matching, and the
// period cost posting to cost control. Used by pages/site/Plant.tsx.
import { Fragment, useMemo, useState } from 'react';
import { AlertTriangle, CalendarPlus, Fuel, Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date, money, num } from '../../lib/format';
import { PLANT_STATUS_LABELS, type PlantItem, type PlantStatus } from '../../lib/contract-site';
import {
  FUEL_FLAG_LABELS, HIRE_INVOICE_STATUS_LABELS, RATE_BASIS_LABELS, SERVICE_STATE_LABELS, canPlant,
  type HireAgreement, type HireInvoice, type HireInvoiceStatus, type MaintenanceKind, type PlantBooking, type PlantMaintenance, type RateBasis, type ServiceState,
} from '../../lib/contract-plant';
import { Badge, Banner, Card, DataTable, Drawer, ErrorBanner, Field, Kpi, ReasonModal, toast, useBusy, type Tone } from '../../components/ui';
import { addDays, etToday } from '../../components/site/data';
import {
  loadAgreements, loadBookings, loadCostChecks, loadCostPreview, loadFuelIssues, loadFuelPrices, loadFuelReview, loadHireInvoices,
  loadMaintenance, loadPostings, loadRates, loadServiceStatus, loadTaskOptions, plantRpc, taskLabel, type TaskOption,
} from '../../components/plant/data';

import { L, L as tx } from '../../lib/i18n';
const STATE_TONE: Record<ServiceState, Tone> = { no_plan: 'neutral', ok: 'success', due_soon: 'warning', overdue: 'danger' };
const INV_TONE: Record<HireInvoiceStatus, Tone> = { matched: 'success', query: 'warning', accepted: 'success', disputed: 'danger' };
const STATUS_TONE: Record<PlantStatus, Tone> = { active: 'success', under_repair: 'danger', service_hold: 'danger', off_hire: 'neutral' };
const plantName = (plant: PlantItem[] | undefined, id: string) => { const p = plant?.find((x) => x.id === id); return p ? `${p.code} · ${p.name}` : '—'; };
const n = (v: string) => (v === '' ? undefined : Number(v));

function useTasks() {
  const projectId = useProjectId();
  return useAsync(() => loadTaskOptions(projectId), [projectId], { key: 'plant-task-options' });
}

export function TaskSelect({ value, onChange, tasks }: { value: string; onChange: (v: string) => void; tasks?: TaskOption[] }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{L('— not linked to an activity —')}</option>
      {(tasks ?? []).map((t) => <option key={t.id} value={t.id}>{t.wbs ? `${t.wbs} ` : ''}{t.name}</option>)}
    </select>
  );
}

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------
export function Bookings({ plant }: { plant?: PlantItem[] }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const tq = useTasks();
  const bq = useAsync(() => loadBookings(projectId, addDays(etToday(), -1)), [projectId], { key: 'plant-bookings' });
  const sq = useAsync(() => loadServiceStatus(projectId), [projectId], { key: 'plant-service' });
  const [open, setOpen] = useState(false);
  const [cancel, setCancel] = useState<PlantBooking | null>(null);
  const can = canPlant(auth.profile?.role, 'plant.book');
  const rows = (bq.data ?? []).filter((b) => b.status === 'booked');
  const today = etToday();
  return (
    <div className="stack">
      <Card flush title={L('Bookings — today and ahead')} sub={L('A machine can be booked only when it is free, not under repair or on service hold, and not overdue for service')}
        actions={can ? <button className="primary small" onClick={() => setOpen(true)}><CalendarPlus size={14} aria-hidden />{L('Book a machine')}</button> : undefined}>
        <ErrorBanner error={bq.error} onRetry={bq.reload} />
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!bq.data} exportName="plant-bookings"
          empty={{ title: L('No machines booked'), body: tx('Use "Book a machine" to reserve it for the days and activity it will work on, so two crews do not plan on the same machine.') }}
          columns={[
            { key: 'plant', label: L('Machine'), value: (r) => plantName(plant, r.plant_id),
              render: (r) => <div>{plantName(plant, r.plant_id)}{r.operator_name && <div className="muted small-text">{L('Operator:')}{' '}{r.operator_name}</div>}</div> },
            { key: 'date_from', label: L('Dates'), value: (r) => r.date_from,
              render: (r) => <span className="nowrap">{r.date_from === r.date_to ? date(r.date_from) : `${date(r.date_from)} → ${date(r.date_to)}`}</span> },
            { key: 'now', label: L('Now'), value: (r) => (r.date_from <= today && r.date_to >= today ? 'today' : ''),
              render: (r) => (r.date_from <= today && r.date_to >= today ? <Badge tone="info" label={L('In use today')} icon={null} /> : <span className="muted">{L('Coming')}</span>) },
            { key: 'task', label: L('For'), value: (r) => `${taskLabel(tq.data, r.task_id)} ${r.purpose ?? ''}`,
              render: (r) => <div>{taskLabel(tq.data, r.task_id) || r.purpose || '—'}{taskLabel(tq.data, r.task_id) && r.purpose && <div className="muted small-text">{r.purpose}</div>}
                <div className="muted small-text">{L('Booked by')}{' '}{lk.data?.person(r.booked_by) ?? ''}</div></div> },
            { key: 'x', label: '', noExport: true, sortable: false,
              render: (r) => (can ? <button className="small" onClick={(e) => { e.stopPropagation(); setCancel(r); }}>{L('Cancel')}</button> : null) },
          ]} />
      </Card>
      {open && <BookingDrawer plant={plant ?? []} service={sq.data ?? []} tasks={tq.data} onClose={() => setOpen(false)} onSaved={() => { setOpen(false); bq.reload(); }} />}
      {cancel && <ReasonModal title={`${tx('Cancel booking of')} ${plantName(plant, cancel.plant_id)}`} required={false} confirm={tx('Cancel booking')} danger
        onClose={() => setCancel(null)} onSubmit={async (reason) => {
          await plantRpc('cancel_plant_booking', { booking_id: cancel.id, reason: reason || undefined });
          toast.success(L('Booking cancelled')); bq.reload();
        }} />}
    </div>
  );
}

function BookingDrawer({ plant, service, tasks, onClose, onSaved }: {
  plant: PlantItem[]; service: { plant_id: string; state: ServiceState }[]; tasks?: TaskOption[]; onClose: () => void; onSaved: () => void;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [f, setF] = useState({ plant_id: '', date_from: etToday(), date_to: etToday(), task_id: '', operator_name: '', purpose: '' });
  const { busy, error, run } = useBusy();
  const why = (p: PlantItem) => p.status !== 'active' ? tx(PLANT_STATUS_LABELS[p.status])
    : service.find((s) => s.plant_id === p.id)?.state === 'overdue' ? 'service overdue' : '';
  const save = () => void run(async () => {
    await plantRpc('book_plant', { id, plant_id: f.plant_id, date_from: f.date_from, date_to: f.date_to, task_id: f.task_id || undefined,
      operator_name: f.operator_name || undefined, purpose: f.purpose || undefined });
    toast.success(L('Machine booked'));
    onSaved();
  });
  return (
    <Drawer onClose={onClose} title={L('Book a machine')} subtitle={L('The booking is checked against other bookings, repairs and the service plan')}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={L('Machine')} required wide>
          <select value={f.plant_id} onChange={(e) => setF({ ...f, plant_id: e.target.value })}>
            <option value="">{L('Choose…')}</option>
            {plant.filter((p) => p.status !== 'off_hire').map((p) => { const w = why(p); return <option key={p.id} value={p.id} disabled={!!w}>{p.code} · {p.name}{w ? ` — ${w}` : ''}</option>; })}
          </select>
        </Field>
        <Field label={L('From')} required><input type="date" value={f.date_from} min={etToday()} onChange={(e) => setF({ ...f, date_from: e.target.value, date_to: f.date_to < e.target.value ? e.target.value : f.date_to })} /></Field>
        <Field label={L('To')} required><input type="date" value={f.date_to} min={f.date_from} onChange={(e) => setF({ ...f, date_to: e.target.value })} /></Field>
        <Field label={L('Activity')} wide><TaskSelect value={f.task_id} onChange={(v) => setF({ ...f, task_id: v })} tasks={tasks} /></Field>
        <Field label={L('Operator')}><input value={f.operator_name} onChange={(e) => setF({ ...f, operator_name: e.target.value })} /></Field>
        <Field label={L('Purpose')}><input value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} placeholder={L('e.g. Footing excavation grid C')} /></Field>
      </div>
      <div className="row mt-2"><button className="primary" disabled={busy || !f.plant_id} onClick={save}>{busy && <span className="spinner" />}{L('Book')}</button></div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Fuel
// ---------------------------------------------------------------------------
export function FuelTab({ plant }: { plant?: PlantItem[] }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const [from, setFrom] = useState(addDays(etToday(), -13));
  const [to, setTo] = useState(etToday());
  const rq = useAsync(() => loadFuelReview(projectId, from, to), [projectId, from, to], { key: 'plant-fuel-review' });
  const iq = useAsync(() => loadFuelIssues(projectId, from, to), [projectId, from, to], { key: 'plant-fuel-issues' });
  const [open, setOpen] = useState(false);
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const rows = (rq.data ?? []).filter((r) => !onlyFlagged || r.flag);
  const litres = (rq.data ?? []).reduce((s, r) => s + Number(r.litres), 0);
  const hours = (rq.data ?? []).reduce((s, r) => s + Number(r.hours_worked), 0);
  const flagged = (rq.data ?? []).filter((r) => r.flag).length;
  const reload = () => { rq.reload(); iq.reload(); };
  return (
    <div className="stack">
      <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <Field label={L('From')}><input type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Field>
        <Field label={L('To')}><input type="date" value={to} max={etToday()} onChange={(e) => e.target.value && setTo(e.target.value)} /></Field>
        <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={onlyFlagged} onChange={(e) => setOnlyFlagged(e.target.checked)} />{L('Only days to check')}</label>
        <span style={{ flex: 1 }} />
        {canPlant(auth.profile?.role, 'plant.fuel') && <button className="primary" onClick={() => setOpen(true)}><Fuel size={14} aria-hidden />{L('Issue fuel')}</button>}
      </div>
      <div className="kpis">
        <Kpi label={L('Fuel given')} value={`${num(litres, 0)} l`} />
        <Kpi label={L('Hours worked')} value={num(hours, 1)} />
        <Kpi label={L('Litres per hour')} value={hours > 0 ? num(litres / hours, 2) : '—'} />
        <Kpi label={L('Days to check')} value={num(flagged, 0)} hint={L('Fuel with no working hours, or above the machine\'s norm by more than 25 %')} />
      </div>
      <ErrorBanner error={rq.error} onRetry={rq.reload} />
      <Card flush title={L('Consumption by machine and day')} sub={L('Fuel issues of the day count; if none were recorded, the litres typed in the daily log count')}>
        <DataTable rows={rows} rowKey={(r) => `${r.plant_id}:${r.d}`} loading={!rq.data} exportName={`plant-fuel-${from}-${to}`}
          empty={{ title: onlyFlagged ? L('Nothing to check') : L('No fuel recorded'), body: tx('Record fuel given to each machine — litres and the meter reading.') }}
          columns={[
            { key: 'd', label: L('Day'), render: (r) => date(r.d) },
            { key: 'code', label: L('Machine'), render: (r) => `${r.code} · ${r.name}` },
            { key: 'litres', label: L('Litres'), align: 'right', value: (r) => Number(r.litres), render: (r) => num(r.litres, 0) },
            { key: 'hours_worked', label: L('Worked h'), align: 'right', value: (r) => Number(r.hours_worked), render: (r) => num(r.hours_worked, 1) },
            { key: 'litres_per_hour', label: L('l / h'), align: 'right', value: (r) => Number(r.litres_per_hour ?? 0), render: (r) => (r.litres_per_hour == null ? '—' : num(r.litres_per_hour, 2)) },
            { key: 'norm_lph', label: L('Norm l / h'), align: 'right', value: (r) => Number(r.norm_lph ?? 0), render: (r) => (r.norm_lph == null ? <span className="muted">{L('not set')}</span> : num(r.norm_lph, 2)) },
            { key: 'flag', label: L('Check'), value: (r) => r.flag ?? '', render: (r) => (r.flag ? <Badge tone="warning" label={tx(FUEL_FLAG_LABELS[r.flag])} icon={null} /> : '') },
          ]} />
      </Card>
      <Card flush title={L('Fuel issues')}>
        <ErrorBanner error={iq.error} onRetry={iq.reload} />
        <DataTable rows={iq.data ?? []} rowKey={(r) => r.id} loading={!iq.data} exportName={`plant-fuel-issues-${from}-${to}`}
          empty={{ title: L('No fuel issues in this period') }}
          columns={[
            { key: 'issue_date', label: L('Day'), render: (r) => date(r.issue_date) },
            { key: 'plant', label: L('Machine'), value: (r) => plantName(plant, r.plant_id) },
            { key: 'litres', label: L('Litres'), align: 'right', value: (r) => Number(r.litres), render: (r) => num(r.litres, 0) },
            { key: 'meter_reading', label: L('Meter'), align: 'right', value: (r) => Number(r.meter_reading ?? 0), render: (r) => (r.meter_reading == null ? '—' : num(r.meter_reading, 1)) },
            { key: 'issued_by', label: L('Given by'), value: (r) => lk.data?.person(r.issued_by) ?? '' },
            { key: 'note', label: L('Note'), value: (r) => r.note ?? '' },
          ]} />
      </Card>
      {open && <FuelDrawer plant={plant ?? []} onClose={() => setOpen(false)} onSaved={() => { setOpen(false); reload(); }} />}
    </div>
  );
}

function FuelDrawer({ plant, onClose, onSaved }: { plant: PlantItem[]; onClose: () => void; onSaved: () => void }) {
  const [id] = useState(() => crypto.randomUUID());
  const [f, setF] = useState({ plant_id: '', issue_date: etToday(), litres: '', meter_reading: '', note: '' });
  const p = plant.find((x) => x.id === f.plant_id);
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await plantRpc('issue_plant_fuel', { id, plant_id: f.plant_id, issue_date: f.issue_date, litres: Number(f.litres), meter_reading: n(f.meter_reading), note: f.note || undefined });
    toast.success(`${num(Number(f.litres), 0)} ${tx('l recorded for')} ${p?.code ?? 'the machine'}`);
    onSaved();
  });
  return (
    <Drawer onClose={onClose} title={L('Issue fuel')}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={L('Machine')} required wide>
          <select value={f.plant_id} onChange={(e) => setF({ ...f, plant_id: e.target.value })}>
            <option value="">{L('Choose…')}</option>
            {plant.filter((x) => x.status !== 'off_hire').map((x) => <option key={x.id} value={x.id}>{x.code} · {x.name}</option>)}
          </select>
        </Field>
        <Field label={L('Day')} required><input type="date" value={f.issue_date} max={etToday()} onChange={(e) => setF({ ...f, issue_date: e.target.value })} /></Field>
        <Field label={L('Litres')} required><input type="number" min={1} step="1" value={f.litres} onChange={(e) => setF({ ...f, litres: e.target.value })} /></Field>
        {p?.meter_unit !== 'none' && <Field label={`${tx('Meter reading')}${p ? ` (${p.meter_unit})` : ''}`} hint={p?.last_meter != null ? `${tx('Last')}: ${num(p.last_meter, 1)}` : undefined}>
          <input type="number" step="0.1" value={f.meter_reading} onChange={(e) => setF({ ...f, meter_reading: e.target.value })} /></Field>}
        <Field label={L('Note')} wide><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder={L('e.g. From bowser, jerrycans')} /></Field>
      </div>
      <div className="row mt-2"><button className="primary" disabled={busy || !f.plant_id || !(Number(f.litres) > 0)} onClick={save}>{busy && <span className="spinner" />}{L('Save')}</button></div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------
export function Maintenance({ plant, reloadPlant }: { plant?: PlantItem[]; reloadPlant: () => void }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const sq = useAsync(() => loadServiceStatus(projectId), [projectId], { key: 'plant-service' });
  const mq = useAsync(() => loadMaintenance(projectId), [projectId], { key: 'plant-maintenance' });
  const [open, setOpen] = useState<{ plant: PlantItem; kind: MaintenanceKind; rec: PlantMaintenance | null } | null>(null);
  const [hold, setHold] = useState<PlantItem | null>(null);
  const can = canPlant(auth.profile?.role, 'plant.maintain');
  const st = sq.data ?? [];
  const byId = (id: string) => plant?.find((p) => p.id === id);
  const reload = () => { sq.reload(); mq.reload(); reloadPlant(); };
  const openRecs = (mq.data ?? []).filter((m) => m.status === 'open');
  return (
    <div className="stack">
      <div className="kpis">
        <Kpi label={L('Service overdue')} value={num(st.filter((s) => s.state === 'overdue').length, 0)} />
        <Kpi label={L('Due soon')} value={num(st.filter((s) => s.state === 'due_soon').length, 0)} hint={L('Within 10 % of the interval or 7 days')} />
        <Kpi label={L('On service hold')} value={num((plant ?? []).filter((p) => p.status === 'service_hold').length, 0)} />
        <Kpi label={L('Open repairs')} value={num(openRecs.filter((m) => m.kind === 'repair').length, 0)} />
      </div>
      <ErrorBanner error={sq.error} onRetry={sq.reload} />
      <Card flush title={L('Service plan')} sub={L('Set the service interval (hours or days) on each machine under Machines. An overdue machine cannot be booked.')}>
        <DataTable rows={st} rowKey={(r) => r.plant_id} loading={!sq.data} exportName="plant-service-plan"
          empty={{ title: L('No plant registered') }}
          columns={[
            { key: 'code', label: L('Machine'), id: true, render: (r) => `${r.code} · ${r.name}` },
            { key: 'status', label: L('Status'), render: (r) => <Badge tone={STATUS_TONE[r.status as PlantStatus] ?? 'neutral'} label={tx(PLANT_STATUS_LABELS[r.status as PlantStatus] ?? r.status)} icon={null} /> },
            { key: 'last_meter', label: L('Meter now'), align: 'right', value: (r) => Number(r.last_meter ?? 0), render: (r) => (r.last_meter == null ? '—' : num(r.last_meter, 1)) },
            { key: 'next', label: L('Next service'), value: (r) => Number(r.next_due_meter ?? 0),
              render: (r) => {
                const next = [r.next_due_meter != null ? `at ${num(r.next_due_meter, 0)}${r.hours_to_due != null ? ` (${num(r.hours_to_due, 0)} h left)` : ''}` : '', r.next_due_date ? `by ${date(r.next_due_date)}` : ''].filter(Boolean).join(' · ');
                const last = r.last_service_date || r.last_service_meter != null ? `Last: ${r.last_service_date ? date(r.last_service_date) : ''}${r.last_service_meter != null ? ` at ${num(r.last_service_meter, 0)}` : ''}` : '';
                return <div><Badge tone={STATE_TONE[r.state]} label={tx(SERVICE_STATE_LABELS[r.state])} icon={null} />{next && <div className="small-text">{next}</div>}{last && <div className="muted small-text">{last}</div>}</div>;
              } },
            { key: 'x', label: '', noExport: true, sortable: false, render: (r) => {
              const p = byId(r.plant_id);
              if (!can || !p || p.status === 'off_hire') return null;
              return (
                <span className="row nowrap" style={{ gap: 4, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
                  <button className="small" onClick={() => setOpen({ plant: p, kind: 'service', rec: null })}>{p.status === 'service_hold' ? L('Service & release') : L('Log service')}</button>
                  <button className="small" onClick={() => setOpen({ plant: p, kind: 'repair', rec: null })}>{L('Fault')}</button>
                  {p.status !== 'service_hold' && <button className="small ghost" title={L('Stop the machine until it is serviced')} onClick={() => setHold(p)}>{L('Hold')}</button>}
                </span>
              );
            } },
          ]} />
      </Card>
      <Card flush title={L('Services and repairs')} sub={can ? L('Click an open record to close it with the work done') : undefined}>
        <ErrorBanner error={mq.error} onRetry={mq.reload} />
        <DataTable rows={mq.data ?? []} rowKey={(r) => r.id} loading={!mq.data} exportName="plant-maintenance"
          onRowClick={can ? (r) => { const p = byId(r.plant_id); if (p && r.status === 'open') setOpen({ plant: p, kind: r.kind, rec: r }); } : undefined}
          empty={{ title: L('No services or repairs recorded') }}
          columns={[
            { key: 'number', label: L('No.'), id: true },
            { key: 'plant', label: L('Machine'), value: (r) => plantName(plant, r.plant_id) },
            { key: 'kind', label: L('Type'), render: (r) => (r.kind === 'service' ? 'Service' : 'Repair') },
            { key: 'description', label: L('Fault / service'), value: (r) => `${r.description} ${r.work_done ?? ''}`,
              render: (r) => <div>{r.description}{r.work_done && <div className="muted small-text">{L('Done:')}{' '}{r.work_done}{r.released_hold ? L(' · hold released') : ''}</div>}</div> },
            { key: 'reported_on', label: L('Reported'), render: (r) => date(r.reported_on) },
            { key: 'status', label: L('Status'), value: (r) => r.status,
              render: (r) => <Badge tone={r.status === 'open' ? 'warning' : 'success'} label={r.status === 'open' ? tx('Open') : `Done ${r.done_on ? date(r.done_on) : ''}`.trim()} icon={null} /> },
          ]} />
      </Card>
      {open && <MaintenanceDrawer {...open} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); reload(); }} />}
      {hold && <ReasonModal title={`${tx('Put')} ${hold.code} ${tx('on service hold')}`} label={L('Why (what was found)')} confirm={tx('Put on hold')} danger
        onClose={() => setHold(null)} onSubmit={async (reason) => {
          const r = await plantRpc('hold_plant', { plant_id: hold.id, reason });
          toast.success(`${hold.code} ${tx('on service hold')}${Number(r.bookings_cancelled) ? ` — ${r.bookings_cancelled} booking(s) cancelled` : ''}`); reload();
        }}>
        <p className="muted">{L('The machine cannot be booked or log working hours until a service is recorded with a release note.')}</p>
      </ReasonModal>}
    </div>
  );
}

function MaintenanceDrawer({ plant, kind, rec, onClose, onSaved }: { plant: PlantItem; kind: MaintenanceKind; rec: PlantMaintenance | null; onClose: () => void; onSaved: () => void }) {
  const [id] = useState(() => rec?.id ?? crypto.randomUUID());
  const onHold = plant.status === 'service_hold';
  const [f, setF] = useState({
    done: rec ? true : kind === 'service', description: rec?.description ?? (kind === 'service' ? (plant.service_interval_hours ? `${num(plant.service_interval_hours, 0)} ${tx('h service')}` : L('Routine service')) : ''),
    meter_reading: plant.last_meter == null ? '' : String(plant.last_meter), work_done: rec?.work_done ?? '', release_note: '', done_on: etToday(),
  });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    const r = await plantRpc('save_plant_maintenance', { id, plant_id: plant.id, kind, status: f.done ? 'done' : 'open', description: f.description,
      meter_reading: n(f.meter_reading), work_done: f.work_done || undefined, release_note: f.release_note || undefined, done_on: f.done ? f.done_on : undefined });
    toast.success(`${r.number} ${tx('saved')}${r.released ? ` — ${plant.code} released for work` : ''}`);
    onSaved();
  });
  return (
    <Drawer onClose={onClose} title={`${kind === 'service' ? 'Service' : 'Repair'} · ${plant.code} ${plant.name}`} subtitle={rec ? rec.number : undefined}>
      <ErrorBanner error={error} />
      {onHold && <Banner tone="warn">{plant.code}{' '}{L('is on service hold')}{plant.hold_reason ? `: ${plant.hold_reason}` : ''}. Record the work and a release note to put it back to work.</Banner>}
      <div className="form-grid">
        <Field label={kind === 'service' ? tx('Service') : tx('Fault')} required wide><input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} disabled={!!rec} /></Field>
        {!rec && kind === 'repair' && (
          <Field label={L('Status')}>
            <select value={f.done ? 'done' : 'open'} onChange={(e) => setF({ ...f, done: e.target.value === 'done' })}>
              <option value="open">{L('Open — machine under repair')}</option><option value="done">{L('Already fixed')}</option>
            </select>
          </Field>
        )}
        {plant.meter_unit !== 'none' && <Field label={`${tx('Meter reading')} (${plant.meter_unit})`}><input type="number" step="0.1" value={f.meter_reading} onChange={(e) => setF({ ...f, meter_reading: e.target.value })} /></Field>}
        {f.done && <>
          <Field label={L('Done on')}><input type="date" value={f.done_on} max={etToday()} onChange={(e) => setF({ ...f, done_on: e.target.value })} /></Field>
          <Field label={L('Work done')} required wide><textarea rows={2} value={f.work_done} onChange={(e) => setF({ ...f, work_done: e.target.value })} placeholder={L('e.g. Engine oil, oil and fuel filters, greased')} /></Field>
          {onHold && <Field label={L('Release note')} required wide hint={L('Who checked it and that it is safe to work')}><textarea rows={2} value={f.release_note} onChange={(e) => setF({ ...f, release_note: e.target.value })} /></Field>}
        </>}
      </div>
      <div className="row mt-2">
        <button className="primary" disabled={busy || !f.description.trim() || (f.done && !f.work_done.trim()) || (f.done && onHold && f.release_note.trim().length < 5)} onClick={save}>
          {busy && <span className="spinner" />}{f.done ? (onHold ? L('Save and release') : tx('Save')) : L('Report fault')}
        </button>
      </div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Hire: agreements and invoices
// ---------------------------------------------------------------------------
export function Hire({ plant }: { plant?: PlantItem[] }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const aq = useAsync(() => loadAgreements(projectId), [projectId], { key: 'plant-hire-agreements' });
  const iq = useAsync(() => loadHireInvoices(projectId), [projectId], { key: 'plant-hire-invoices' });
  const [agr, setAgr] = useState<HireAgreement | 'new' | null>(null);
  const [inv, setInv] = useState<{ agreement: HireAgreement; invoice: HireInvoice | null } | null>(null);
  const [review, setReview] = useState<{ invoice: HireInvoice; action: 'accept' | 'dispute' } | null>(null);
  const edit = canPlant(auth.profile?.role, 'plant.prices');
  const canReview = canPlant(auth.profile?.role, 'plant.review');
  const me = auth.profile?.id;
  const hired = (plant ?? []).filter((p) => p.ownership === 'hired');
  const agOf = (id: string) => aq.data?.find((a) => a.id === id);
  const reload = () => { aq.reload(); iq.reload(); };
  return (
    <div className="stack">
      {hired.length > 0 && hired.some((p) => !(aq.data ?? []).some((a) => a.plant_id === p.id && a.status === 'active')) &&
        <Banner tone="attention">{L('Hired machines without an active agreement:')}{' '}{hired.filter((p) => !(aq.data ?? []).some((a) => a.plant_id === p.id && a.status === 'active')).map((p) => p.code).join(', ')}. Their invoices cannot be checked.</Banner>}
      <Card flush title={L('Hire agreements')} sub={L('The terms each invoice is checked against')}
        actions={edit ? <button className="primary small" onClick={() => setAgr('new')} disabled={!hired.length}><Plus size={14} aria-hidden />{L('Add agreement')}</button> : undefined}>
        <ErrorBanner error={aq.error} onRetry={aq.reload} />
        <DataTable rows={aq.data ?? []} rowKey={(r) => r.id} loading={!aq.data} exportName="plant-hire-agreements" onRowClick={edit ? (r) => setAgr(r) : undefined}
          empty={{ title: L('No hire agreements'), body: hired.length ? L('Add the rate and terms for each hired machine.') : L('Add the hired machines first (Machines tab, "Hired").') }}
          columns={[
            { key: 'plant', label: L('Machine'), value: (r) => plantName(plant, r.plant_id) },
            { key: 'supplier_name', label: L('Hired from'), value: (r) => r.supplier_name ?? '',
              render: (r) => <div>{r.supplier_name ?? '—'}{r.reference && <div className="muted small-text">{L('Ref.')}{' '}{r.reference}</div>}</div> },
            { key: 'rate', label: L('Rate'), align: 'right', value: (r) => Number(r.rate),
              render: (r) => <div className="nowrap">{money(r.rate)} {tx(RATE_BASIS_LABELS[r.rate_basis])}<div className="muted small-text" style={{ whiteSpace: 'normal' }}>{terms(r)}</div></div> },
            { key: 'period', label: L('Period'), value: (r) => r.start_date, render: (r) => `${date(r.start_date)} → ${r.end_date ? date(r.end_date) : 'open'}` },
            { key: 'status', label: L('Status'), render: (r) => <Badge tone={r.status === 'active' ? 'success' : 'neutral'} label={r.status === 'active' ? tx('Active') : tx('Ended')} icon={null} /> },
            { key: 'x', label: '', noExport: true, sortable: false, render: (r) => (edit && r.status === 'active'
              ? <button className="small" onClick={(e) => { e.stopPropagation(); setInv({ agreement: r, invoice: null }); }}>{L('Enter invoice')}</button> : null) },
          ]} />
      </Card>
      <Card flush title={L('Hire invoices')} sub={L('Each invoice is compared with the hours in the daily logs under the agreement. A difference goes to the coordinator or manager to accept or dispute.')}>
        <ErrorBanner error={iq.error} onRetry={iq.reload} />
        <DataTable rows={iq.data ?? []} rowKey={(r) => r.id} loading={!iq.data} exportName="plant-hire-invoices"
          onRowClick={edit ? (r) => { const a = agOf(r.agreement_id); if (a && !r.posting_id && r.status !== 'accepted') setInv({ agreement: a, invoice: r }); } : undefined}
          empty={{ title: L('No hire invoices entered') }}
          columns={[
            { key: 'invoice_no', label: L('Invoice'), id: true },
            { key: 'plant', label: L('Machine'), value: (r) => plantName(plant, r.plant_id),
              render: (r) => <div>{plantName(plant, r.plant_id)}<div className="muted small-text">{date(r.period_from)} → {date(r.period_to)}</div></div> },
            { key: 'billed_amount', label: L('Invoiced'), align: 'right', value: (r) => Number(r.billed_amount), render: (r) => money(r.billed_amount) },
            { key: 'expected_amount', label: L('From logs'), align: 'right', value: (r) => Number(r.expected_amount),
              render: (r) => <span title={calcText(r)}>{money(r.expected_amount)}</span> },
            { key: 'difference', label: L('Difference'), align: 'right', value: (r) => Number(r.difference),
              render: (r) => <span className={Math.abs(Number(r.difference)) > 1 ? 'danger-text' : 'muted'}>{money(r.difference)}</span> },
            { key: 'status', label: L('Status'), value: (r) => r.status,
              render: (r) => <div><Badge tone={INV_TONE[r.status]} label={tx(HIRE_INVOICE_STATUS_LABELS[r.status])} icon={null} />
                {(r.posting_id || r.review_note) && <div className="muted small-text">{r.posting_id ? L('Cost posted') : ''}{r.posting_id && r.review_note ? ' · ' : ''}{r.review_note ? `${lk.data?.person(r.reviewed_by) ?? ''}: ${r.review_note}` : ''}</div>}</div> },
            { key: 'x', label: '', noExport: true, sortable: false, render: (r) => (canReview && r.status === 'query' && r.entered_by !== me
              ? <span className="row" style={{ gap: 4 }} onClick={(e) => e.stopPropagation()}>
                  <button className="small" onClick={() => setReview({ invoice: r, action: 'accept' })}>{L('Accept')}</button>
                  <button className="small" onClick={() => setReview({ invoice: r, action: 'dispute' })}>{L('Dispute')}</button>
                </span> : null) },
          ]} />
      </Card>
      {agr && <AgreementDrawer item={agr === 'new' ? null : agr} plant={hired} onClose={() => setAgr(null)} onSaved={() => { setAgr(null); reload(); }} />}
      {inv && <InvoiceDrawer {...inv} plant={plant ?? []} onClose={() => setInv(null)} onSaved={() => { setInv(null); reload(); }} />}
      {review && <ReasonModal title={`${tx(review.action === 'accept' ? 'Accept invoice' : 'Dispute invoice')} ${review.invoice.invoice_no}`} label={L('Reason')} confirm={review.action === 'accept' ? tx('Accept') : tx('Dispute')}
        danger={review.action === 'dispute'} onClose={() => setReview(null)} onSubmit={async (note) => {
          await plantRpc('review_hire_invoice', { invoice_id: review.invoice.id, action: review.action, note });
          toast.success(`${tx('Invoice')} ${review.invoice.invoice_no} ${review.action === 'accept' ? 'accepted' : 'disputed'}`); reload();
        }}>
        <p className="muted">{calcText(review.invoice)}{' '}{L('· invoiced')}{' '}{money(review.invoice.billed_amount)}</p>
      </ReasonModal>}
    </div>
  );
}

const terms = (a: HireAgreement) => [
  a.min_hours_per_day > 0 ? `min ${num(a.min_hours_per_day, 0)} h/day` : '',
  a.idle_chargeable ? 'idle charged' : 'idle not charged',
  a.breakdown_chargeable ? 'breakdown charged' : 'breakdown not charged',
  a.mob_charge > 0 ? `mob ${money(a.mob_charge)}` : '', a.demob_charge > 0 ? `demob ${money(a.demob_charge)}` : '',
].filter(Boolean).join(' · ');

const calcText = (r: HireInvoice) => {
  const c = r.calc;
  if (!c || c.qty == null) return '';
  const basis = c.basis === 'hour' ? `${num(c.chargeable_hours, 1)} chargeable h` : c.basis === 'day' ? `${c.days_charged} days` : `${num(c.qty, 2)} ${c.basis}s`;
  return `${basis} × ${money(c.rate)}${c.mob ? ` + mob ${money(c.mob)}` : ''}${c.demob ? ` + demob ${money(c.demob)}` : ''}${c.breakdown_days_excluded ? ` · ${c.breakdown_days_excluded} breakdown day(s) not charged` : ''}`;
};

function AgreementDrawer({ item, plant, onClose, onSaved }: { item: HireAgreement | null; plant: PlantItem[]; onClose: () => void; onSaved: () => void }) {
  const [id] = useState(() => item?.id ?? crypto.randomUUID());
  const [f, setF] = useState({
    plant_id: item?.plant_id ?? '', supplier_name: item?.supplier_name ?? '', reference: item?.reference ?? '', rate_basis: (item?.rate_basis ?? 'hour') as RateBasis,
    rate: item ? String(item.rate) : '', min_hours_per_day: String(item?.min_hours_per_day ?? 0), idle_chargeable: item?.idle_chargeable ?? true,
    breakdown_chargeable: item?.breakdown_chargeable ?? false, mob_charge: String(item?.mob_charge ?? 0), demob_charge: String(item?.demob_charge ?? 0),
    start_date: item?.start_date ?? etToday(), end_date: item?.end_date ?? '', terms: item?.terms ?? '', status: item?.status ?? 'active',
  });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await plantRpc('save_hire_agreement', { id, plant_id: f.plant_id, supplier_name: f.supplier_name || undefined, reference: f.reference || undefined,
      rate_basis: f.rate_basis, rate: Number(f.rate), min_hours_per_day: Number(f.min_hours_per_day || 0), idle_chargeable: f.idle_chargeable,
      breakdown_chargeable: f.breakdown_chargeable, mob_charge: Number(f.mob_charge || 0), demob_charge: Number(f.demob_charge || 0),
      start_date: f.start_date, end_date: f.end_date || undefined, terms: f.terms || undefined, status: f.status as 'active' | 'ended' });
    toast.success(L('Hire agreement saved'));
    onSaved();
  });
  return (
    <Drawer onClose={onClose} title={item ? L('Hire agreement') : L('Add hire agreement')} subtitle={L('Rates are before VAT')}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={L('Machine')} required wide>
          <select value={f.plant_id} disabled={!!item} onChange={(e) => { const p = plant.find((x) => x.id === e.target.value); setF({ ...f, plant_id: e.target.value, supplier_name: f.supplier_name || p?.supplier || '' }); }}>
            <option value="">{L('Choose…')}</option>
            {plant.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
          </select>
        </Field>
        <Field label={L('Hired from')}><input value={f.supplier_name} onChange={(e) => setF({ ...f, supplier_name: e.target.value })} /></Field>
        <Field label={L('Agreement ref.')}><input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} /></Field>
        <Field label={L('Charged')} required>
          <select value={f.rate_basis} onChange={(e) => setF({ ...f, rate_basis: e.target.value as RateBasis })}>
            {(Object.keys(RATE_BASIS_LABELS) as RateBasis[]).map((k) => <option key={k} value={k}>{tx(RATE_BASIS_LABELS[k])}</option>)}
          </select>
        </Field>
        <Field label={L('Rate (ETB)')} required><input type="number" min={0} step="0.01" value={f.rate} onChange={(e) => setF({ ...f, rate: e.target.value })} /></Field>
        {f.rate_basis === 'hour' && <Field label={L('Minimum hours per day')} hint={L('Charged even when the machine works less')}><input type="number" min={0} max={24} step="0.5" value={f.min_hours_per_day} onChange={(e) => setF({ ...f, min_hours_per_day: e.target.value })} /></Field>}
        <Field label={L('Idle time')}><select value={f.idle_chargeable ? 'y' : 'n'} onChange={(e) => setF({ ...f, idle_chargeable: e.target.value === 'y' })}><option value="y">{L('Charged (standby)')}</option><option value="n">{L('Not charged')}</option></select></Field>
        <Field label={L('Breakdown time')}><select value={f.breakdown_chargeable ? 'y' : 'n'} onChange={(e) => setF({ ...f, breakdown_chargeable: e.target.value === 'y' })}><option value="n">{L('Not charged')}</option><option value="y">{L('Charged')}</option></select></Field>
        <Field label={L('Mobilisation (ETB)')}><input type="number" min={0} value={f.mob_charge} onChange={(e) => setF({ ...f, mob_charge: e.target.value })} /></Field>
        <Field label={L('Demobilisation (ETB)')}><input type="number" min={0} value={f.demob_charge} onChange={(e) => setF({ ...f, demob_charge: e.target.value })} /></Field>
        <Field label={L('Start')} required><input type="date" value={f.start_date} onChange={(e) => setF({ ...f, start_date: e.target.value })} /></Field>
        <Field label={L('End')}><input type="date" value={f.end_date} min={f.start_date} onChange={(e) => setF({ ...f, end_date: e.target.value })} /></Field>
        {item && <Field label={L('Status')}><select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as 'active' | 'ended' })}><option value="active">{L('Active')}</option><option value="ended">{L('Ended')}</option></select></Field>}
        <Field label={L('Other terms')} wide><input value={f.terms} onChange={(e) => setF({ ...f, terms: e.target.value })} placeholder={L('e.g. Operator and fuel by hirer')} /></Field>
      </div>
      <div className="row mt-2"><button className="primary" disabled={busy || !f.plant_id || f.rate === ''} onClick={save}>{busy && <span className="spinner" />}{L('Save')}</button></div>
    </Drawer>
  );
}

function InvoiceDrawer({ agreement, invoice, plant, onClose, onSaved }: { agreement: HireAgreement; invoice: HireInvoice | null; plant: PlantItem[]; onClose: () => void; onSaved: () => void }) {
  const [id] = useState(() => invoice?.id ?? crypto.randomUUID());
  const [f, setF] = useState({
    invoice_no: invoice?.invoice_no ?? '', invoice_date: invoice?.invoice_date ?? etToday(), period_from: invoice?.period_from ?? addDays(etToday(), -29),
    period_to: invoice?.period_to ?? etToday(), billed_qty: invoice?.billed_qty == null ? '' : String(invoice.billed_qty), billed_amount: invoice ? String(invoice.billed_amount) : '',
    includes_mob: invoice?.includes_mob ?? false, includes_demob: invoice?.includes_demob ?? false,
  });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    const r = await plantRpc('save_hire_invoice', { id, agreement_id: agreement.id, invoice_no: f.invoice_no, invoice_date: f.invoice_date || undefined,
      period_from: f.period_from, period_to: f.period_to, billed_qty: n(f.billed_qty), billed_amount: Number(f.billed_amount),
      includes_mob: f.includes_mob, includes_demob: f.includes_demob });
    if (r.status === 'matched') toast.success(`${tx('Invoice')} ${f.invoice_no} ${tx('matches the logs')}`);
    else toast.info(`${tx('Invoice')} ${f.invoice_no}: ${money(r.difference)} ${tx('more than the logs show')} (${money(r.expected_amount)}) — ${tx('sent for review')}`);
    onSaved();
  });
  return (
    <Drawer onClose={onClose} title={`${tx('Hire invoice')} · ${plantName(plant, agreement.plant_id)}`} subtitle={`${money(agreement.rate)} ${tx(RATE_BASIS_LABELS[agreement.rate_basis])} · ${terms(agreement)}`}>
      <ErrorBanner error={error} />
      {invoice?.status === 'disputed' && <Banner tone="warn">{L('Disputed:')}{' '}{invoice.review_note}. Enter the corrected invoice from the hirer.</Banner>}
      <div className="form-grid">
        <Field label={L('Invoice no.')} required><input value={f.invoice_no} onChange={(e) => setF({ ...f, invoice_no: e.target.value })} /></Field>
        <Field label={L('Invoice date')}><input type="date" value={f.invoice_date} onChange={(e) => setF({ ...f, invoice_date: e.target.value })} /></Field>
        <Field label={L('Period from')} required><input type="date" value={f.period_from} onChange={(e) => setF({ ...f, period_from: e.target.value })} /></Field>
        <Field label={L('Period to')} required><input type="date" value={f.period_to} min={f.period_from} onChange={(e) => setF({ ...f, period_to: e.target.value })} /></Field>
        <Field label={`${tx('Quantity billed')} (${agreement.rate_basis}s)`}><input type="number" min={0} step="0.5" value={f.billed_qty} onChange={(e) => setF({ ...f, billed_qty: e.target.value })} /></Field>
        <Field label={L('Amount before VAT (ETB)')} required><input type="number" min={0} step="0.01" value={f.billed_amount} onChange={(e) => setF({ ...f, billed_amount: e.target.value })} /></Field>
        {agreement.mob_charge > 0 && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.includes_mob} onChange={(e) => setF({ ...f, includes_mob: e.target.checked })} />{L('Includes mobilisation (')}{money(agreement.mob_charge)})</label>}
        {agreement.demob_charge > 0 && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.includes_demob} onChange={(e) => setF({ ...f, includes_demob: e.target.checked })} />{L('Includes demobilisation (')}{money(agreement.demob_charge)})</label>}
      </div>
      <p className="muted small-text mt-2">{L('The system works out what the logs support for these days under the agreement and compares it with the invoice.')}</p>
      <div className="row mt-2"><button className="primary" disabled={busy || !f.invoice_no.trim() || f.billed_amount === ''} onClick={save}>{busy && <span className="spinner" />}{L('Check and save')}</button></div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Costs: rates, fuel price, period posting
// ---------------------------------------------------------------------------
export function Costs({ plant }: { plant?: PlantItem[] }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const tq = useTasks();
  const monthStart = etToday().slice(0, 8) + '01';
  const [from, setFrom] = useState(addDays(monthStart, -1).slice(0, 8) + '01');
  const [to, setTo] = useState(addDays(monthStart, -1));
  const pq = useAsync(() => loadCostPreview(projectId, from, to), [projectId, from, to], { key: 'plant-cost-preview' });
  const cq = useAsync(() => loadCostChecks(projectId, from, to), [projectId, from, to], { key: 'plant-cost-checks' });
  const postq = useAsync(() => loadPostings(projectId), [projectId], { key: 'plant-postings' });
  const rq = useAsync(() => loadRates(projectId), [projectId], { key: 'plant-rates' });
  const fq = useAsync(() => loadFuelPrices(projectId), [projectId], { key: 'plant-fuel-prices' });
  const [reverse, setReverse] = useState<string | null>(null);
  const [rateFor, setRateFor] = useState<PlantItem | null>(null);
  const [fuelOpen, setFuelOpen] = useState(false);
  const { busy, error, run } = useBusy();
  const canPost = canPlant(auth.profile?.role, 'plant.post');
  const rows = pq.data ?? [];
  const tot = useMemo(() => ({
    owned: rows.filter((r) => r.kind === 'owned').reduce((s, r) => s + Number(r.amount), 0),
    hire: rows.filter((r) => r.kind === 'hire' || r.kind === 'hire_accrual' || r.kind === 'accrual_reversal').reduce((s, r) => s + Number(r.amount), 0),
    fuel: rows.filter((r) => r.kind === 'fuel').reduce((s, r) => s + Number(r.amount), 0),
  }), [rows]);
  const c = cq.data;
  const blocked = !!c?.overlapping_posting || (c?.invoices_in_query ?? 0) > 0 || to > etToday();
  const reload = () => { pq.reload(); cq.reload(); postq.reload(); };
  const post = () => void run(async () => {
    const r = await plantRpc('post_plant_costs', { id: crypto.randomUUID(), project_id: projectId, period_from: from, period_to: to });
    toast.success(`${r.number}: ${money(r.total)} ${tx('posted to cost control')}`);
    reload();
  });
  const own = (plant ?? []).filter((p) => p.ownership === 'owned');
  const rateOf = (pid: string) => (rq.data ?? []).filter((r) => r.plant_id === pid)[0];
  return (
    <div className="stack">
      <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <Field label={L('Period from')}><input type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Field>
        <Field label="to"><input type="date" value={to} max={etToday()} onChange={(e) => e.target.value && setTo(e.target.value)} /></Field>
        <span style={{ flex: 1 }} />
        {canPost && <button className="primary" disabled={busy || blocked || !rows.length} onClick={post}>{busy && <span className="spinner" />}{L('Post')}{' '}{money(tot.owned + tot.hire + tot.fuel)}{' '}{L('to cost control')}</button>}
      </div>
      <ErrorBanner error={error ?? pq.error ?? cq.error} />
      {c && <div className="stack tight">
        {c.overlapping_posting && <Banner tone="error">{c.overlapping_posting}{' '}{L('already covers part of this period. Reverse it first, or choose another period.')}</Banner>}
        {c.invoices_in_query > 0 && <Banner tone="error">{c.invoices_in_query}{' '}{L('hire invoice(s) in this period wait for review (Hire agreements & invoices).')}</Banner>}
        {c.unpriced_own.length > 0 && <Banner tone="warn">{L('No hourly rate for own machine(s)')}{' '}{c.unpriced_own.join(', ')}{' '}{L('— their hours are not costed.')}</Banner>}
        {c.fuel_unpriced && <Banner tone="warn">{L('No fuel price for part of the period — set it below.')}</Banner>}
        {c.hired_without_invoice.length > 0 && <Banner tone="info">{L('Hired machine(s)')}{' '}{c.hired_without_invoice.join(', ')}{' '}{L('have logged days with no invoice yet — hire cost is posted when the invoice is checked.')}</Banner>}
        {Number(c.unassigned_hours) > 0 && <Banner tone="info">{num(c.unassigned_hours, 1)}{' '}{L('machine hours are not linked to an activity — they go to the project as a whole. Link them in the daily log.')}</Banner>}
        {Number(c.manual_equipment_costs) !== 0 && <Banner tone="attention"><AlertTriangle size={14} aria-hidden /> {money(c.manual_equipment_costs)}{' '}{L('of equipment cost was entered by hand in this period (Cost control). Make sure it is not the same plant hire or fuel, or it is counted twice.')}</Banner>}
      </div>}
      <div className="kpis">
        <Kpi label={L('Own machines')} value={money(tot.owned)} hint={L('Worked hours × internal hourly rate')} />
        <Kpi label={L('Hire')} value={money(tot.hire)} hint={L('Checked invoices by worked hours, plus logged days not yet invoiced (accrued, reversed when the invoice is posted)')} />
        <Kpi label={L('Fuel')} value={money(tot.fuel)} hint={L('Litres × fuel price')} />
        <Kpi label={L('Total to post')} value={money(tot.owned + tot.hire + tot.fuel)} />
      </div>
      <Card flush title={L('What will be posted')} sub={L('Each line becomes an equipment cost on its activity in cost control (earned value actual cost)')}>
        <DataTable rows={rows} rowKey={(r) => `${r.kind}:${r.plant_id}:${r.task_id ?? ''}:${r.ref ?? ''}:${r.rate ?? ''}`} loading={!pq.data} exportName={`plant-cost-${from}-${to}`}
          empty={{ title: L('Nothing to post'), body: tx('Set own-machine rates and the fuel price, check hire invoices, and log machines daily.') }}
          columns={[
            { key: 'code', label: L('Machine'), id: true },
            { key: 'kind', label: L('Cost'), render: (r) => (r.kind === 'owned' ? L('Own machine hours') : r.kind === 'hire' ? `Hire · ${r.ref}` : r.kind === 'hire_accrual' ? 'Hire, accrued (no accepted invoice yet)' : r.kind === 'accrual_reversal' ? `Earlier accrual reversed · ${r.ref ?? ''}` : 'Fuel') },
            { key: 'task', label: L('Activity'), value: (r) => taskLabel(tq.data, r.task_id), render: (r) => taskLabel(tq.data, r.task_id) || <span className="muted">{L('whole project')}</span> },
            { key: 'qty', label: L('Qty'), align: 'right', value: (r) => Number(r.qty), render: (r) => `${num(r.qty, 1)} ${r.uom}` },
            { key: 'rate', label: L('Rate'), align: 'right', value: (r) => Number(r.rate ?? 0), render: (r) => (r.rate == null ? '' : money(r.rate)) },
            { key: 'amount', label: L('Amount'), align: 'right', value: (r) => Number(r.amount), render: (r) => money(r.amount) },
            { key: 'note', label: L('Note'), value: (r) => r.note ?? '' },
          ]} />
      </Card>
      <Card flush title={L('Postings')}>
        <DataTable rows={postq.data ?? []} rowKey={(r) => r.id} loading={!postq.data} exportName="plant-cost-postings"
          empty={{ title: L('No plant cost posted yet') }}
          columns={[
            { key: 'number', label: L('No.'), id: true },
            { key: 'period', label: L('Period'), value: (r) => r.period_from, render: (r) => `${date(r.period_from)} → ${date(r.period_to)}` },
            { key: 'total', label: L('Total'), align: 'right', value: (r) => Number(r.total),
              render: (r) => <div><strong>{money(r.total)}</strong><div className="muted small-text">{L('Own')}{' '}{money(r.owned_amount)}{' '}{L('· hire')}{' '}{money(r.hire_amount)}{' '}{L('· fuel')}{' '}{money(r.fuel_amount)}</div></div> },
            { key: 'posted_by', label: L('Posted by'), value: (r) => `${lk.data?.person(r.posted_by) ?? ''} ${date(r.posted_at)}` },
            { key: 'status', label: L('Status'), render: (r) => (r.status === 'posted' ? <Badge tone="success" label={L('Posted')} icon={null} />
              : <span title={r.reverse_reason ?? ''}><Badge tone="neutral" label={L('Reversed')} icon={null} /></span>) },
            { key: 'x', label: '', noExport: true, sortable: false, render: (r) => (canPost && r.status === 'posted'
              ? <button className="small" onClick={(e) => { e.stopPropagation(); setReverse(r.id); }}>{L('Reverse')}</button> : null) },
          ]} />
      </Card>
      <div className="grid-2">
        <Card flush title={L('Own-machine hourly rates')} sub={L('Internal cost per worked hour (depreciation, operator, repairs — without fuel)')}>
          <DataTable rows={own} rowKey={(r) => r.id} loading={!rq.data} onRowClick={canPost ? (r) => setRateFor(r) : undefined}
            empty={{ title: L('No own machines') }}
            columns={[
              { key: 'code', label: L('Machine'), id: true, render: (r) => `${r.code} · ${r.name}` },
              { key: 'rate', label: L('Rate / h'), align: 'right', value: (r) => Number(rateOf(r.id)?.rate_per_hour ?? 0),
                render: (r) => { const x = rateOf(r.id); return x ? `${money(x.rate_per_hour)} from ${date(x.valid_from)}` : <span className="muted">{L('not set')}</span>; } },
            ]} />
        </Card>
        <Card title={L('Fuel price')} actions={canPost ? <button className="small" onClick={() => setFuelOpen(true)}>{L('Set price')}</button> : undefined}>
          {(fq.data ?? []).length ? <dl className="kv">{(fq.data ?? []).slice(0, 6).map((p) => <Fragment key={p.id}><dt>{L('From')}{' '}{date(p.valid_from)}</dt><dd>{money(p.price_per_litre)} / l</dd></Fragment>)}</dl>
            : <p className="muted">{L('No fuel price set — fuel is not costed until one is.')}</p>}
        </Card>
      </div>
      {reverse && <ReasonModal title={L('Reverse plant cost posting')} label={L('Why')} confirm={tx('Reverse')} danger onClose={() => setReverse(null)}
        onSubmit={async (reason) => { await plantRpc('reverse_plant_posting', { posting_id: reverse, reason }); toast.success(L('Posting reversed — logs and invoices of the period can be corrected')); reload(); }}>
        <p className="muted">{L('Negative entries cancel the posted cost in cost control; the original lines stay for the audit trail.')}</p>
      </ReasonModal>}
      {rateFor && <PriceModal title={`${tx('Hourly rate')} · ${rateFor.code}`} label={L('Rate per worked hour (ETB)')} onClose={() => setRateFor(null)}
        onSave={async (v, d) => { await plantRpc('set_plant_rate', { plant_id: rateFor.id, rate_per_hour: v, valid_from: d }); rq.reload(); pq.reload(); cq.reload(); }} />}
      {fuelOpen && <PriceModal title={L('Fuel price')} label={L('Price per litre (ETB)')} onClose={() => setFuelOpen(false)}
        onSave={async (v, d) => { await plantRpc('set_fuel_price', { project_id: projectId, price_per_litre: v, valid_from: d }); fq.reload(); pq.reload(); cq.reload(); }} />}
    </div>
  );
}

function PriceModal({ title, label, onClose, onSave }: { title: string; label: string; onClose: () => void; onSave: (v: number, from: string) => Promise<void> }) {
  const [v, setV] = useState('');
  const [d, setD] = useState(etToday().slice(0, 8) + '01');
  const { busy, error, run } = useBusy();
  return (
    <Drawer onClose={onClose} title={title}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={label} required><input type="number" min={0} step="0.01" value={v} onChange={(e) => setV(e.target.value)} data-autofocus /></Field>
        <Field label={L('Valid from')} required><input type="date" value={d} onChange={(e) => setD(e.target.value)} /></Field>
      </div>
      <div className="row mt-2"><button className="primary" disabled={busy || v === ''} onClick={() => void run(async () => { await onSave(Number(v), d); toast.success(L('Saved')); onClose(); })}>
        {busy && <span className="spinner" />}{L('Save')}</button></div>
    </Drawer>
  );
}

