// /plant — plant & equipment: daily log per machine (meter, hours, fuel, breakdowns, activity), bookings, fuel, services /
// repairs / service hold, hire agreements and invoices, cost posting, register (owned / hired) and utilisation.
// Migrations 20261105000030_site_ops.sql and 20261230000050_plant_equipment.sql (spec M18).
import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups, type Lookups } from '../../lib/hooks';
import { date, num } from '../../lib/format';
import {
  IDLE_REASONS, PLANT_CATEGORY_LABELS, PLANT_STATUS_LABELS, canSite, type PlantCategory, type PlantItem, type PlantLog, type PlantLogStatus, type PlantStatus,
} from '../../lib/contract-site';
import { Attachments } from '../../components/Attachments';
import { Badge, Card, DataTable, Drawer, ErrorBanner, Field, Kpi, Page, Tabs, toast, useBusy, useHashTab, type Tone } from '../../components/ui';
import { addDays, etToday, loadPlant, loadPlantLogs, loadUtilisation, siteRpc } from '../../components/site/data';
import { loadTaskOptions, plantRpc, taskLabel } from '../../components/plant/data';
import { Bookings, Costs, FuelTab, Hire, Maintenance, TaskSelect } from '../plant/PlantControl';

const TABS = ['log', 'bookings', 'fuel', 'maintenance', 'hire', 'costs', 'register', 'utilisation'] as const;
const STATUS_TONE: Record<PlantStatus, Tone> = { active: 'success', under_repair: 'danger', service_hold: 'danger', off_hire: 'neutral' };
const LOG_TONE: Record<PlantLogStatus, Tone> = { working: 'success', idle: 'warning', breakdown: 'danger' };
const LOG_LABEL: Record<PlantLogStatus, string> = { working: 'Working', idle: 'Idle', breakdown: 'Broken down' };
// Six tabs: hire + cost posting share one tab, and the machine list + utilisation share another (old #hash links still work).
const GROUP: Record<(typeof TABS)[number], 'log' | 'bookings' | 'fuel' | 'maintenance' | 'hire' | 'register'> = {
  log: 'log', bookings: 'bookings', fuel: 'fuel', maintenance: 'maintenance', hire: 'hire', costs: 'hire', register: 'register', utilisation: 'register',
};

export function Plant() {
  const projectId = useProjectId();
  const [tab, setTab] = useHashTab(TABS, 'log');
  const auth = useAuth();
  const pq = useAsync(() => loadPlant(projectId), [projectId], { key: 'plant-items' });
  const prices = auth.canSeePrices || auth.profile?.role === 'finance';
  const held = (pq.data ?? []).filter((p) => p.status === 'service_hold' || p.status === 'under_repair').length;
  const tabs = [
    { key: 'log' as const, label: 'Daily log' }, { key: 'bookings' as const, label: 'Bookings' }, { key: 'fuel' as const, label: 'Fuel' },
    { key: 'maintenance' as const, label: 'Service & repairs', count: held || undefined, hot: true },
    ...(prices ? [{ key: 'hire' as const, label: 'Hire & cost' }] : []),
    { key: 'register' as const, label: 'Machines' },
  ];
  const cur = !prices && (tab === 'hire' || tab === 'costs') ? 'log' : tab;
  return (
    <Page title="Plant & equipment" subtitle="Daily hours and fuel per machine, bookings, services and hire">
      <Tabs value={GROUP[cur]} onChange={setTab} tabs={tabs} />
      <div className="mt-3">
        <ErrorBanner error={pq.error} onRetry={pq.reload} />
        {(cur === 'hire' || cur === 'costs') && (
          <div style={{ marginBottom: 'var(--sp-3)' }}><Tabs variant="segmented" label="Hire or cost" value={cur} onChange={setTab}
            tabs={[{ key: 'hire' as const, label: 'Hire agreements & invoices' }, { key: 'costs' as const, label: 'Post plant cost' }]} /></div>)}
        {(cur === 'register' || cur === 'utilisation') && (
          <div style={{ marginBottom: 'var(--sp-3)' }}><Tabs variant="segmented" label="Machine list or utilisation" value={cur} onChange={setTab}
            tabs={[{ key: 'register' as const, label: 'Machine list' }, { key: 'utilisation' as const, label: 'Utilisation' }]} /></div>)}
        {cur === 'register' ? <Register plant={pq.data} reload={pq.reload} />
          : cur === 'utilisation' ? <Utilisation />
          : cur === 'bookings' ? <Bookings plant={pq.data} />
          : cur === 'fuel' ? <FuelTab plant={pq.data} />
          : cur === 'maintenance' ? <Maintenance plant={pq.data} reloadPlant={pq.reload} />
          : cur === 'hire' ? <Hire plant={pq.data} />
          : cur === 'costs' ? <Costs plant={pq.data} />
          : <DailyLog plant={pq.data} />}
      </div>
    </Page>
  );
}

function DailyLog({ plant }: { plant?: PlantItem[] }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const [day, setDay] = useState(etToday());
  const lq = useAsync(() => loadPlantLogs(projectId, addDays(day, -1), day), [projectId, day], { key: 'plant-logs' });
  const tq = useAsync(() => loadTaskOptions(projectId), [projectId], { key: 'plant-task-options' });
  const [open, setOpen] = useState<{ plant: PlantItem; log: PlantLog | null; prev: PlantLog | null } | null>(null);
  const canLog = canSite(auth.profile?.role, 'plant.log');
  const rows = (plant ?? []).filter((p) => p.status !== 'off_hire');
  const logOf = (pid: string, d: string) => (lq.data ?? []).find((l) => l.plant_id === pid && l.log_date === d) ?? null;
  const todays = rows.map((p) => logOf(p.id, day)).filter(Boolean) as PlantLog[];
  return (
    <div className="stack">
      <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <Field label="Day"><input type="date" value={day} max={etToday()} onChange={(e) => e.target.value && setDay(e.target.value)} /></Field>
      </div>
      <div className="kpis">
        <Kpi label="Machines logged" value={`${todays.length} of ${rows.length}`} status={rows.length && todays.length < rows.length ? 'warning' : undefined} />
        <Kpi label="Hours worked" value={`${num(todays.reduce((s, l) => s + Number(l.hours_worked), 0), 1)} h`} />
        <Kpi label="Fuel" value={`${num(todays.reduce((s, l) => s + Number(l.fuel_litres), 0), 0)} l`} />
        <Kpi label="Broken down" value={num(todays.filter((l) => l.status === 'breakdown').length, 0)} status={todays.some((l) => l.status === 'breakdown') ? 'danger' : undefined} />
      </div>
      <ErrorBanner error={lq.error} onRetry={lq.reload} />
      <Card flush title={`Plant log — ${date(day)}`} sub={canLog ? 'Click a machine to enter or correct its log for the day' : undefined}>
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!plant || !lq.data} exportName={`plant-log-${day}`}
          onRowClick={canLog ? (p) => setOpen({ plant: p, log: logOf(p.id, day), prev: logOf(p.id, addDays(day, -1)) }) : undefined}
          empty={{ title: 'No machines yet', body: 'Add the machines on site under the Machines tab, then log their hours here each day.' }}
          columns={[
            { key: 'name', label: 'Machine', value: (p) => `${p.code} ${p.name}`,
              render: (p) => <div><strong>{p.code}</strong> · {p.name}<div className="muted small-text">{p.ownership === 'hired' ? `Hired${p.supplier ? ` from ${p.supplier}` : ''}` : 'Own'}</div></div> },
            { key: 'status', label: 'Today', value: (p) => logOf(p.id, day)?.status ?? '',
              render: (p) => { const l = logOf(p.id, day); return l ? <Badge tone={LOG_TONE[l.status]} label={LOG_LABEL[l.status]} icon={null} /> : <span className="muted">Not logged yet</span>; } },
            { key: 'worked', label: 'Hours', align: 'right', value: (p) => Number(logOf(p.id, day)?.hours_worked ?? 0),
              render: (p) => { const l = logOf(p.id, day); if (!l) return ''; const extra = [Number(l.hours_idle) ? `${num(l.hours_idle, 1)} idle` : '', Number(l.hours_breakdown) ? `${num(l.hours_breakdown, 1)} down` : ''].filter(Boolean).join(' · ');
                return <div>{num(l.hours_worked, 1)} h{extra && <div className="muted small-text">{extra}</div>}</div>; } },
            { key: 'meter', label: 'Meter', align: 'right', value: (p) => Number(logOf(p.id, day)?.meter_end ?? p.last_meter ?? 0),
              render: (p) => { const l = logOf(p.id, day); return <span className="nowrap">{l?.meter_start != null ? `${num(l.meter_start, 0)} → ${num(l.meter_end, 0)}` : p.last_meter != null ? <span className="muted">{num(p.last_meter, 0)}</span> : '—'}</span>; } },
            { key: 'fuel', label: 'Fuel', align: 'right', value: (p) => Number(logOf(p.id, day)?.fuel_litres ?? 0), render: (p) => { const l = logOf(p.id, day); return l && Number(l.fuel_litres) ? `${num(l.fuel_litres, 0)} l` : ''; } },
            { key: 'work', label: 'Work done / note', value: (p) => logOf(p.id, day)?.work_done ?? '',
              render: (p) => { const l = logOf(p.id, day); if (!l) return ''; const t = taskLabel(tq.data, l.task_id);
                return <div>{l.breakdown_note ?? l.work_done ?? ''}{(t || l.operator_name) && <div className="muted small-text">{[t, l.operator_name].filter(Boolean).join(' · ')}</div>}</div>; } },
          ]} />
      </Card>
      {open && lk.data && <LogDrawer key={open.plant.id + day} day={day} {...open} L={lk.data} tasks={tq.data} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); lq.reload(); }} />}
    </div>
  );
}

function LogDrawer({ plant, log, prev, day, tasks, onClose, onSaved }: {
  plant: PlantItem; log: PlantLog | null; prev: PlantLog | null; day: string; L: Lookups; tasks?: { id: string; name: string; wbs: string | null }[]; onClose: () => void; onSaved: () => void;
}) {
  const projectId = useProjectId();
  const [id] = useState(() => log?.id ?? crypto.randomUUID());
  const start0 = log?.meter_start ?? prev?.meter_end ?? plant.last_meter;
  const [f, setF] = useState({
    status: (log?.status ?? 'working') as PlantLogStatus, operator_name: log?.operator_name ?? prev?.operator_name ?? '',
    meter_start: start0 == null ? '' : String(start0), meter_end: log?.meter_end == null ? '' : String(log.meter_end),
    hours_worked: log ? String(log.hours_worked) : '', hours_idle: String(log?.hours_idle ?? 0), idle_reason: log?.idle_reason ?? '',
    hours_breakdown: String(log?.hours_breakdown ?? 0), breakdown_note: log?.breakdown_note ?? '', fuel_litres: String(log?.fuel_litres ?? 0), work_done: log?.work_done ?? '',
    task_id: log?.task_id ?? prev?.task_id ?? '',
  });
  const { busy, error, run } = useBusy();
  const meterHours = plant.meter_unit === 'hours' && f.meter_start !== '' && f.meter_end !== '' ? Number(f.meter_end) - Number(f.meter_start) : null;
  const n = (v: string) => (v === '' ? undefined : Number(v));
  const save = () => void run(async () => {
    await siteRpc('log_plant', { id, plant_id: plant.id, log_date: day, status: f.status, operator_name: f.operator_name || undefined,
      meter_start: n(f.meter_start), meter_end: n(f.meter_end), hours_worked: f.hours_worked === '' ? undefined : Number(f.hours_worked),
      hours_idle: n(f.hours_idle), idle_reason: f.idle_reason || undefined, hours_breakdown: n(f.hours_breakdown), breakdown_note: f.breakdown_note || undefined,
      fuel_litres: n(f.fuel_litres), work_done: f.work_done || undefined });
    if ((f.task_id || null) !== (log?.task_id ?? null)) await plantRpc('set_plant_log_task', { log_id: id, task_id: f.task_id || null });
    toast.success(`${plant.code} logged for ${date(day)}${f.status === 'breakdown' ? ' — the coordinator is told about the breakdown' : ''}`);
    onSaved();
  });
  return (
    <Drawer onClose={onClose} title={`${plant.code} · ${plant.name}`} subtitle={`Daily log ${date(day)}`}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label="Status">
          <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as PlantLogStatus })}>
            <option value="working">Working</option><option value="idle">Idle all day</option><option value="breakdown">Breakdown</option>
          </select>
        </Field>
        <Field label="Operator / driver"><input value={f.operator_name} onChange={(e) => setF({ ...f, operator_name: e.target.value })} /></Field>
        {plant.meter_unit !== 'none' && <>
          <Field label={`Meter at start (${plant.meter_unit})`}><input type="number" step="0.1" value={f.meter_start} onChange={(e) => setF({ ...f, meter_start: e.target.value })} /></Field>
          <Field label={`Meter at end (${plant.meter_unit})`}><input type="number" step="0.1" value={f.meter_end} onChange={(e) => setF({ ...f, meter_end: e.target.value })} /></Field>
        </>}
        <Field label="Hours worked" hint={meterHours != null ? `From the meter: ${num(meterHours, 1)} h (leave empty to use it)` : undefined}>
          <input type="number" min={0} max={24} step="0.5" value={f.hours_worked} placeholder={meterHours != null ? String(meterHours) : ''} onChange={(e) => setF({ ...f, hours_worked: e.target.value })} />
        </Field>
        <Field label="Fuel issued (litres)"><input type="number" min={0} step="1" value={f.fuel_litres} onChange={(e) => setF({ ...f, fuel_litres: e.target.value })} /></Field>
        <Field label="Idle hours"><input type="number" min={0} max={24} step="0.5" value={f.hours_idle} onChange={(e) => setF({ ...f, hours_idle: e.target.value })} /></Field>
        {Number(f.hours_idle) > 0 && (
          <Field label="Idle because">
            <input list="idle-reasons" value={f.idle_reason} onChange={(e) => setF({ ...f, idle_reason: e.target.value })} />
            <datalist id="idle-reasons">{IDLE_REASONS.map((r) => <option key={r} value={r} />)}</datalist>
          </Field>
        )}
        <Field label="Breakdown hours"><input type="number" min={0} max={24} step="0.5" value={f.hours_breakdown} onChange={(e) => setF({ ...f, hours_breakdown: e.target.value })} /></Field>
        {(f.status === 'breakdown' || Number(f.hours_breakdown) > 0) && <Field label="What broke" required={f.status === 'breakdown'} wide><input value={f.breakdown_note} onChange={(e) => setF({ ...f, breakdown_note: e.target.value })} /></Field>}
        <Field label="Activity (schedule)" wide hint="The machine's hours and fuel are costed to this activity"><TaskSelect value={f.task_id} onChange={(v) => setF({ ...f, task_id: v })} tasks={tasks} /></Field>
        <Field label="Work done" wide><input value={f.work_done} onChange={(e) => setF({ ...f, work_done: e.target.value })} placeholder="e.g. Bulk excavation zone A, loading trucks" /></Field>
      </div>
      <div className="row mt-2"><button className="primary" disabled={busy} onClick={save}>{busy && <span className="spinner" />}Save log</button></div>
      {log && <Card title="Photos (meter, damage)"><Attachments entityType="plant_log" entityId={log.id} projectId={projectId} canAdd /></Card>}
    </Drawer>
  );
}

function Register({ plant, reload }: { plant?: PlantItem[]; reload: () => void }) {
  const auth = useAuth();
  const [open, setOpen] = useState<PlantItem | 'new' | null>(null);
  const edit = canSite(auth.profile?.role, 'plant.edit');
  return (
    <Card flush title="Machines on this project" actions={edit ? <button className="primary small" onClick={() => setOpen('new')}><Plus size={14} aria-hidden />Add machine</button> : undefined}>
      <DataTable rows={plant ?? []} rowKey={(r) => r.id} loading={!plant} onRowClick={edit ? (r) => setOpen(r) : undefined} exportName="plant-register"
        empty={{ title: 'No machines yet', body: 'Add own and hired machines (excavators, mixers, vibrators, generators, cranes, trucks) with "Add machine".' }}
        columns={[
          { key: 'code', label: 'Code', id: true },
          { key: 'name', label: 'Machine', render: (r) => <div>{r.name}{(r.plate_no || r.specification) && <div className="muted small-text">{[r.specification, r.plate_no].filter(Boolean).join(' · ')}</div>}</div> },
          { key: 'category', label: 'Type', value: (r) => r.category, render: (r) => PLANT_CATEGORY_LABELS[r.category] },
          { key: 'ownership', label: 'Own / hired', value: (r) => r.ownership, render: (r) => (r.ownership === 'hired' ? <div>Hired{r.supplier && <div className="muted small-text">{r.supplier}</div>}</div> : 'Own') },
          { key: 'last_meter', label: 'Meter now', align: 'right', value: (r) => Number(r.last_meter ?? 0), render: (r) => (r.last_meter == null ? '—' : `${num(r.last_meter, 0)} ${r.meter_unit === 'km' ? 'km' : 'h'}`) },
          { key: 'status', label: 'Status', value: (r) => r.status, render: (r) => <Badge tone={STATUS_TONE[r.status]} label={PLANT_STATUS_LABELS[r.status]} icon={null} /> },
        ]} />
      {open && <PlantDrawer key={open === 'new' ? 'new' : open.id} item={open === 'new' ? null : open} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); reload(); }} />}
    </Card>
  );
}

function PlantDrawer({ item, onClose, onSaved }: { item: PlantItem | null; onClose: () => void; onSaved: () => void }) {
  const projectId = useProjectId();
  const [id] = useState(() => item?.id ?? crypto.randomUUID());
  const [f, setF] = useState({
    code: item?.code ?? '', name: item?.name ?? '', category: (item?.category ?? 'excavator') as PlantCategory, ownership: item?.ownership ?? 'owned',
    supplier: item?.supplier ?? '', plate_no: item?.plate_no ?? '', meter_unit: item?.meter_unit ?? 'hours', last_meter: item?.last_meter == null ? '' : String(item.last_meter),
    status: (item?.status ?? 'active') as PlantStatus, on_site_from: item?.on_site_from ?? etToday(), notes: item?.notes ?? '',
    asset_tag: item?.asset_tag ?? '', specification: item?.specification ?? '',
    service_interval_hours: item?.service_interval_hours == null ? '' : String(item.service_interval_hours),
    service_interval_days: item?.service_interval_days == null ? '' : String(item.service_interval_days),
    last_service_meter: item?.last_service_meter == null ? '' : String(item.last_service_meter), last_service_date: item?.last_service_date ?? '',
    fuel_norm_lph: item?.fuel_norm_lph == null ? '' : String(item.fuel_norm_lph),
  });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await siteRpc('save_plant', { id, project_id: projectId, code: f.code, name: f.name, category: f.category, ownership: f.ownership as 'owned' | 'hired',
      supplier: f.supplier || undefined, plate_no: f.plate_no || undefined, meter_unit: f.meter_unit as 'hours' | 'km' | 'none',
      last_meter: f.last_meter === '' ? undefined : Number(f.last_meter), status: f.status, on_site_from: f.on_site_from || undefined, notes: f.notes || undefined });
    const num0 = (v: string) => (v === '' ? null : Number(v));
    await plantRpc('set_plant_details', { plant_id: id, asset_tag: f.asset_tag || undefined, specification: f.specification || undefined,
      service_interval_hours: num0(f.service_interval_hours), service_interval_days: num0(f.service_interval_days),
      last_service_meter: f.last_service_meter === '' ? undefined : Number(f.last_service_meter), last_service_date: f.last_service_date || undefined,
      fuel_norm_lph: num0(f.fuel_norm_lph) });
    toast.success(`${f.code} saved`);
    onSaved();
  });
  return (
    <Drawer onClose={onClose} title={item ? `${item.code} · ${item.name}` : 'Add machine'}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label="Code" required><input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} placeholder="EX-01" /></Field>
        <Field label="Name / model" required><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="CAT 320 excavator" /></Field>
        <Field label="Type">
          <select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value as PlantCategory })}>
            {(Object.keys(PLANT_CATEGORY_LABELS) as PlantCategory[]).map((k) => <option key={k} value={k}>{PLANT_CATEGORY_LABELS[k]}</option>)}
          </select>
        </Field>
        <Field label="Own or hired">
          <select value={f.ownership} onChange={(e) => setF({ ...f, ownership: e.target.value as 'owned' | 'hired' })}><option value="owned">Own</option><option value="hired">Hired</option></select>
        </Field>
        {f.ownership === 'hired' && <Field label="Hired from"><input value={f.supplier} onChange={(e) => setF({ ...f, supplier: e.target.value })} /></Field>}
        <Field label="Plate / serial no."><input value={f.plate_no} onChange={(e) => setF({ ...f, plate_no: e.target.value })} /></Field>
        <Field label="Meter">
          <select value={f.meter_unit} onChange={(e) => setF({ ...f, meter_unit: e.target.value as 'hours' | 'km' | 'none' })}>
            <option value="hours">Hour meter</option><option value="km">Odometer (km)</option><option value="none">No meter</option>
          </select>
        </Field>
        {f.meter_unit !== 'none' && <Field label="Current reading"><input type="number" step="0.1" value={f.last_meter} onChange={(e) => setF({ ...f, last_meter: e.target.value })} /></Field>}
        <Field label="On site from"><input type="date" value={f.on_site_from} onChange={(e) => setF({ ...f, on_site_from: e.target.value })} /></Field>
        <Field label="Status">
          <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as PlantStatus })}>
            {(Object.keys(PLANT_STATUS_LABELS) as PlantStatus[]).filter((k) => k !== 'service_hold' || item?.status === 'service_hold')
              .map((k) => <option key={k} value={k}>{PLANT_STATUS_LABELS[k]}</option>)}
          </select>
        </Field>
        <Field label="Asset tag"><input value={f.asset_tag} onChange={(e) => setF({ ...f, asset_tag: e.target.value })} /></Field>
        <Field label="Specification"><input value={f.specification} onChange={(e) => setF({ ...f, specification: e.target.value })} placeholder="e.g. 20 t, 1.0 m³ bucket" /></Field>
        <Field label="Service every (hours)"><input type="number" min={1} step="1" value={f.service_interval_hours} onChange={(e) => setF({ ...f, service_interval_hours: e.target.value })} placeholder="e.g. 250" /></Field>
        <Field label="or every (days)"><input type="number" min={1} step="1" value={f.service_interval_days} onChange={(e) => setF({ ...f, service_interval_days: e.target.value })} /></Field>
        <Field label="Last service at (meter)"><input type="number" step="0.1" value={f.last_service_meter} onChange={(e) => setF({ ...f, last_service_meter: e.target.value })} /></Field>
        <Field label="Last service on"><input type="date" value={f.last_service_date} onChange={(e) => setF({ ...f, last_service_date: e.target.value })} /></Field>
        <Field label="Fuel norm (litres per hour)" hint="Days above this by 25 % are flagged"><input type="number" min={0} step="0.1" value={f.fuel_norm_lph} onChange={(e) => setF({ ...f, fuel_norm_lph: e.target.value })} /></Field>
        <Field label="Notes" wide><input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
      </div>
      <div className="row mt-2"><button className="primary" disabled={busy || !f.code.trim() || !f.name.trim()} onClick={save}>{busy && <span className="spinner" />}Save</button></div>
    </Drawer>
  );
}

function Utilisation() {
  const projectId = useProjectId();
  const [from, setFrom] = useState(addDays(etToday(), -29));
  const [to, setTo] = useState(etToday());
  const q = useAsync(() => loadUtilisation(projectId, from, to), [projectId, from, to], { key: 'plant-utilisation' });
  const rows = useMemo(() => q.data ?? [], [q.data]);
  const tot = rows.reduce((s, r) => ({ w: s.w + Number(r.hours_worked), i: s.i + Number(r.hours_idle), b: s.b + Number(r.hours_breakdown), f: s.f + Number(r.fuel_litres) }), { w: 0, i: 0, b: 0, f: 0 });
  const util = tot.w + tot.i + tot.b > 0 ? (100 * tot.w) / (tot.w + tot.i + tot.b) : null;
  return (
    <div className="stack">
      <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <Field label="From"><input type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Field>
        <Field label="To"><input type="date" value={to} max={etToday()} onChange={(e) => e.target.value && setTo(e.target.value)} /></Field>
      </div>
      <div className="kpis">
        <Kpi label="Utilisation" value={util == null ? '—' : `${num(util, 1)} %`} hint="Worked ÷ (worked + idle + breakdown)" />
        <Kpi label="Hours worked" value={num(tot.w, 1)} />
        <Kpi label="Idle hours" value={num(tot.i, 1)} />
        <Kpi label="Breakdown hours" value={num(tot.b, 1)} />
        <Kpi label="Fuel (litres)" value={num(tot.f, 0)} hint={tot.w ? `${num(tot.f / tot.w, 2)} l per working hour` : undefined} />
      </div>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush title="By machine" sub="Low utilisation on a hired machine = pay for idle time; high litres per hour = check for fuel loss or a fault">
        <DataTable rows={rows} rowKey={(r) => r.plant_id} loading={!q.data} exportName={`plant-utilisation-${from}-${to}`}
          empty={{ title: 'No plant', body: 'Register machines and log them daily.' }}
          columns={[
            { key: 'name', label: 'Machine', value: (r) => `${r.code} ${r.name}`, render: (r) => <div><strong>{r.code}</strong> · {r.name}<div className="muted small-text">{r.ownership === 'hired' ? 'Hired' : 'Own'} · {r.days_logged} days logged</div></div> },
            { key: 'hours_worked', label: 'Worked', align: 'right', value: (r) => Number(r.hours_worked), render: (r) => `${num(r.hours_worked, 1)} h` },
            { key: 'hours_idle', label: 'Idle / down', align: 'right', value: (r) => Number(r.hours_idle) + Number(r.hours_breakdown), render: (r) => `${num(r.hours_idle, 1)} / ${num(r.hours_breakdown, 1)} h` },
            { key: 'utilisation_pct', label: 'Utilisation', align: 'right', value: (r) => Number(r.utilisation_pct ?? -1),
              render: (r) => (r.utilisation_pct == null ? '—' : <Badge tone={Number(r.utilisation_pct) >= 70 ? 'success' : Number(r.utilisation_pct) >= 50 ? 'warning' : 'danger'} label={`${num(r.utilisation_pct, 1)} %`} icon={null} />) },
            { key: 'fuel_litres', label: 'Fuel', align: 'right', value: (r) => Number(r.fuel_litres),
              render: (r) => <div>{num(r.fuel_litres, 0)} l{r.litres_per_hour != null && <div className="muted small-text">{num(r.litres_per_hour, 1)} l per hour</div>}</div> },
            { key: 'status', label: 'Status', value: (r) => r.status, render: (r) => <Badge tone={STATUS_TONE[r.status]} label={PLANT_STATUS_LABELS[r.status]} icon={null} /> },
          ]} />
      </Card>
    </div>
  );
}
