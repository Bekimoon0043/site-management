// M30 — commissioning register, handover packs (printable checklist) and the warranty / defects-liability claims register.
// Contract: lib/contract-handover.ts; migration 20261231000071_handover.sql.
import { useState } from 'react';
import { Check, Plus, Printer } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date, money, today } from '../../lib/format';
import { uuid } from '../../lib/fieldx';
import {
  CLAIM_STATUS_LABEL, HANDOVER_DECIDE_ROLES, HANDOVER_EDIT_ROLES, HANDOVER_PACK_ROLES, SYSTEM_CATEGORY_LABEL, SYSTEM_STATUS_LABEL, TEST_RESULT_LABEL,
  type ClaimStatus, type CommissioningSystem, type CommissioningTest, type HandoverPack, type PackStatus, type SystemCategory, type SystemStatus,
  type TestResult, type WarrantyClaim,
} from '../../lib/contract-handover';
import { hoRpc, loadClaims, loadPackStatus, loadPacks, loadSubcontractors, loadSystems, loadTests } from '../../components/handover/data';
import {
  Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, FilterBar, Kpi, Page, PrintHeader, SearchInput, Tabs, toast, useBusy, useHashTab,
} from '../../components/ui';

import { L as tx } from '../../lib/i18n';
const TABS = ['systems', 'packs', 'claims'] as const;
type Tab = (typeof TABS)[number];
const can = (role: string | undefined, roles: string[]) => !!role && roles.includes(role);
type Tone = 'success' | 'warning' | 'danger' | 'info' | 'neutral' | 'primary' | 'violet';

const SYS_TONE: Record<SystemStatus, Tone> = { installed: 'neutral', testing: 'info', tested: 'primary', commissioned: 'success', handed_over: 'violet' };
const TEST_TONE: Record<TestResult, Tone> = { pending: 'neutral', passed: 'success', passed_with_remarks: 'warning', failed: 'danger' };
const CLAIM_TONE: Record<ClaimStatus, Tone> = {
  reported: 'warning', acknowledged: 'info', in_repair: 'info', repaired: 'primary', verified: 'success', rejected: 'neutral', closed: 'neutral',
};
const OPEN_CLAIM: ClaimStatus[] = ['reported', 'acknowledged', 'in_repair', 'repaired'];

/** Commissioning, handover packs and warranty claims. */
export function Handover() {
  const [tab, setTab] = useHashTab<Tab>(TABS, 'systems');
  return (
    <Page title={tx("Commissioning & handover")} subtitle={tx("Test and commission building systems, hand areas over with a complete checklist, and follow warranty claims")}>
      <Tabs label={tx("Handover sections")} value={tab} onChange={setTab}
        tabs={[{ key: 'systems', label: tx("Systems") }, { key: 'packs', label: tx("Handover packs") }, { key: 'claims', label: tx("Warranty claims") }]} />
      {tab === 'systems' && <SystemsTab />}
      {tab === 'packs' && <PacksTab />}
      {tab === 'claims' && <ClaimsTab />}
    </Page>
  );
}

// ---------------------------------------------------------------- Systems
function SystemsTab() {
  const projectId = useProjectId();
  const auth = useAuth();
  const lk = useLookups(projectId);
  const q = useAsync(() => loadSystems(projectId), [projectId], { key: 'ho-systems' });
  const [term, setTerm] = useState('');
  const [edit, setEdit] = useState<CommissioningSystem | 'new' | null>(null);
  const [open, setOpen] = useState<CommissioningSystem | null>(null);
  const all = q.data ?? [];
  const tl = term.toLowerCase();
  const rows = all.filter((s) => !tl || `${s.number} ${s.name} ${s.location_text ?? ''} ${s.manufacturer ?? ''}`.toLowerCase().includes(tl));
  const soon = all.filter((s) => s.warranty_expires_on && s.warranty_expires_on >= today() && s.warranty_expires_on <= addDays(today(), 30));
  return (
    <>
      <ErrorBanner error={q.error ?? lk.error} onRetry={q.reload} />
      <div className="kpis">
        <Kpi label={tx("Systems")} value={all.length} loading={!q.data} />
        <Kpi label={tx("Waiting for tests")} value={all.filter((s) => s.status === 'installed' || s.status === 'testing').length} loading={!q.data} />
        <Kpi label={tx("Commissioned")} value={all.filter((s) => s.status === 'commissioned' || s.status === 'handed_over').length} loading={!q.data} />
        <Kpi label={tx("Warranty ends in 30 days")} value={soon.length} status={soon.length ? 'warning' : undefined} loading={!q.data} />
      </div>
      <FilterBar active={term ? 1 : 0} onClear={() => setTerm('')}
        right={can(auth.profile?.role, HANDOVER_EDIT_ROLES) && <button className="primary" onClick={() => setEdit('new')}><Plus size={14} aria-hidden />{tx("Add system")}</button>}>
        <SearchInput value={term} onChange={setTerm} placeholder={tx("Search systems")} />
      </FilterBar>
      <DataTable rows={rows} loading={!q.data} exportName="commissioning-systems" urlKey="s_" onRowClick={setOpen}
        empty={{ title: tx("No systems yet"), body: tx("Add each lift, generator, pump, fire system and similar, then plan and record its commissioning tests.") }}
        columns={[
          { key: 'number', label: tx("No."), id: true, render: (s) => <b>{s.number}</b> },
          { key: 'name', label: tx("System"), render: (s) => <>{s.name}<div className="muted small-text">{tx(SYSTEM_CATEGORY_LABEL[s.category])}</div></> },
          { key: 'where', label: tx("Where"), value: (s) => [lk.data?.block(s.block_id), s.location_text].filter(Boolean).join(' · ') },
          { key: 'status', label: tx("Status"), render: (s) => <Badge tone={SYS_TONE[s.status]} label={tx(SYSTEM_STATUS_LABEL[s.status])} icon={null} /> },
          { key: 'warranty_expires_on', label: tx("Warranty until"), render: (s) => (s.warranty_expires_on ? date(s.warranty_expires_on) : s.warranty_months ? `${s.warranty_months} months from handover` : '—') },
        ]} />
      {edit && <SystemDrawer sys={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onDone={q.reload} />}
      {open && <SystemDetail sys={open} onClose={() => setOpen(null)} onEdit={() => { setEdit(open); setOpen(null); }} onDone={q.reload} />}
    </>
  );
}

function addDays(d: string, n: number) {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}

function SystemDrawer({ sys, onClose, onDone }: { sys: CommissioningSystem | null; onClose: () => void; onDone: () => void }) {
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const subs = useAsync(loadSubcontractors, [], { key: 'ho-subs' });
  const [f, setF] = useState({
    name: sys?.name ?? '', category: (sys?.category ?? 'other') as SystemCategory, block_id: sys?.block_id ?? '', level_id: sys?.level_id ?? '',
    location_text: sys?.location_text ?? '', manufacturer: sys?.manufacturer ?? '', model: sys?.model ?? '', serial_no: sys?.serial_no ?? '',
    supplier_id: sys?.supplier_id ?? '', subcontractor_id: sys?.subcontractor_id ?? '', responsible_name: sys?.responsible_name ?? '',
    installed_on: sys?.installed_on ?? '', warranty_months: sys?.warranty_months?.toString() ?? '', notes: sys?.notes ?? '',
  });
  const { busy, error, run } = useBusy();
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  const save = () => run(async () => {
    const r = await hoRpc('save_commissioning_system', {
      ...Object.fromEntries(Object.entries(f).map(([k, v]) => [k, typeof v === 'string' ? v.trim() || null : v])),
      id: sys?.id ?? uuid(), project_id: projectId, warranty_months: f.warranty_months ? Number(f.warranty_months) : null,
    });
    toast.success(`${String(r.number ?? f.name)} ${tx("saved")}`); onDone(); onClose();
  });
  const L = lk.data;
  return (
    <Drawer title={sys ? `${tx("Edit")} ${sys.number}` : tx("Add system")} onClose={onClose}
      footer={<><button onClick={onClose}>{tx("Cancel")}</button><span className="spacer" /><button className="primary" disabled={busy || !f.name.trim()} onClick={() => void save()}>{busy && <span className="spinner" />}{tx("Save")}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={tx("Name")} required wide><input data-autofocus value={f.name} onChange={(e) => set('name', e.target.value)} placeholder={tx("Passenger lift L1")} /></Field>
        <Field label={tx("Type")}><select value={f.category} onChange={(e) => set('category', e.target.value)}>
          {Object.entries(SYSTEM_CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{tx(v)}</option>)}</select></Field>
        <Field label={tx("Installed on")}><input type="date" value={f.installed_on} onChange={(e) => set('installed_on', e.target.value)} /></Field>
        <Field label={tx("Block")}><select value={f.block_id} onChange={(e) => setF({ ...f, block_id: e.target.value, level_id: '' })}>
          <option value="">—</option>{L?.blocks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
        <Field label={tx("Level")}><select value={f.level_id} onChange={(e) => set('level_id', e.target.value)}>
          <option value="">—</option>{L?.levels.filter((l) => !f.block_id || l.block_id === f.block_id).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
        <Field label={tx("Location")} wide><input value={f.location_text} onChange={(e) => set('location_text', e.target.value)} placeholder={tx("Basement plant room")} /></Field>
        <Field label={tx("Manufacturer")}><input value={f.manufacturer} onChange={(e) => set('manufacturer', e.target.value)} /></Field>
        <Field label={tx("Model")}><input value={f.model} onChange={(e) => set('model', e.target.value)} /></Field>
        <Field label={tx("Serial no.")}><input value={f.serial_no} onChange={(e) => set('serial_no', e.target.value)} /></Field>
        <Field label={tx("Warranty (months)")} hint={tx("Starts when the system is handed over")}><input type="number" min={0} value={f.warranty_months} onChange={(e) => set('warranty_months', e.target.value)} /></Field>
        <Field label={tx("Supplier")}><select value={f.supplier_id} onChange={(e) => set('supplier_id', e.target.value)}>
          <option value="">—</option>{L?.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
        <Field label={tx("Installed by (subcontractor)")}><select value={f.subcontractor_id} onChange={(e) => set('subcontractor_id', e.target.value)}>
          <option value="">—</option>{subs.data?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
        <Field label={tx("Contact person")} wide><input value={f.responsible_name} onChange={(e) => set('responsible_name', e.target.value)} /></Field>
        <Field label={tx("Notes")} wide><textarea rows={2} value={f.notes} onChange={(e) => set('notes', e.target.value)} /></Field>
      </div>
    </Drawer>
  );
}

function SystemDetail({ sys, onClose, onEdit, onDone }: { sys: CommissioningSystem; onClose: () => void; onEdit: () => void; onDone: () => void }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const tests = useAsync(() => loadTests(sys.id), [sys.id], { key: 'ho-tests' });
  const [rec, setRec] = useState<{ test?: CommissioningTest; retest?: CommissioningTest } | null>(null);
  const { busy, error, run } = useBusy();
  const list = tests.data ?? [];
  const retested = new Set(list.map((t) => t.retest_of).filter(Boolean));
  const editor = can(role, HANDOVER_EDIT_ROLES) && sys.status !== 'handed_over';
  const allPassed = list.length > 0 && list.every((t) => retested.has(t.id) || t.result === 'passed' || t.result === 'passed_with_remarks');
  const commission = () => run(async () => {
    await hoRpc('commission_system', { system_id: sys.id });
    toast.success(`${sys.number} ${tx("commissioned")}`); onDone(); onClose();
  });
  return (
    <Drawer size="lg" title={`${sys.number} · ${sys.name}`} subtitle={`${tx(SYSTEM_CATEGORY_LABEL[sys.category])} · ${tx(SYSTEM_STATUS_LABEL[sys.status])}`} onClose={onClose}
      footer={<>
        {editor && <button onClick={onEdit}>{tx("Edit details")}</button>}
        <span className="spacer" />
        {editor && <button onClick={() => setRec({})}><Plus size={14} aria-hidden />{tx("Plan a test")}</button>}
        {can(role, HANDOVER_DECIDE_ROLES) && (sys.status === 'tested' || sys.status === 'testing') && (
          <button className="primary" disabled={busy || !allPassed} title={allPassed ? undefined : tx("Every test must pass first")} onClick={() => void commission()}>
            {busy && <span className="spinner" />}<Check size={14} aria-hidden />{tx("Mark commissioned")}</button>
        )}
      </>}>
      <ErrorBanner error={error ?? tests.error} onRetry={tests.reload} />
      {sys.warranty_expires_on && <p className="small-text">{tx("Warranty")}{' '}{date(sys.warranty_starts_on)} → <b>{date(sys.warranty_expires_on)}</b></p>}
      {[sys.manufacturer, sys.model, sys.serial_no && `S/N ${sys.serial_no}`].filter(Boolean).length > 0 && (
        <p className="muted small-text">{[sys.manufacturer, sys.model, sys.serial_no && `S/N ${sys.serial_no}`].filter(Boolean).join(' · ')}</p>
      )}
      <Card title={tx("Commissioning tests")} flush>
        <DataTable rows={list} loading={!tests.data} maxHeight="none" virtual={false}
          empty={{ title: tx("No tests planned"), body: tx("Plan each test (e.g. load test, insulation test, fire alarm cause & effect), then record the result with the witness.") }}
          columns={[
            { key: 'number', label: tx("No."), id: true },
            { key: 'title', label: tx("Test"), render: (t) => <>{t.title}{t.retest_of && <div className="muted small-text">retest</div>}{t.procedure && <div className="muted small-text">{t.procedure}</div>}</> },
            { key: 'result', label: tx("Result"), render: (t) => <><Badge tone={TEST_TONE[t.result]} label={tx(TEST_RESULT_LABEL[t.result])} icon={null} />
              {retested.has(t.id) && <div className="muted small-text">retested</div>}{t.remarks && <div className="muted small-text">{t.remarks}</div>}</> },
            { key: 'witnessed_by', label: tx("Witness"), render: (t) => <>{t.witnessed_by ?? t.required_witnesses ?? '—'}{t.performed_on && <div className="muted small-text">{date(t.performed_on)}</div>}</> },
            { key: 'act', label: '', sortable: false, render: (t) => (!editor ? null : t.result === 'pending'
              ? <button className="small primary" onClick={() => setRec({ test: t })}>{tx("Record result")}</button>
              : t.result === 'failed' && !retested.has(t.id) ? <button className="small" onClick={() => setRec({ retest: t })}>{tx("Retest")}</button> : null) },
          ]} />
      </Card>
      {rec && <TestDrawer sys={sys} test={rec.test} retest={rec.retest} onClose={() => setRec(null)} onDone={() => { tests.reload(); onDone(); }} />}
    </Drawer>
  );
}

function TestDrawer({ sys, test, retest, onClose, onDone }: { sys: CommissioningSystem; test?: CommissioningTest; retest?: CommissioningTest; onClose: () => void; onDone: () => void }) {
  const planning = !test && !retest;
  const [f, setF] = useState({
    title: test?.title ?? retest?.title ?? '', procedure: test?.procedure ?? retest?.procedure ?? '', required_witnesses: test?.required_witnesses ?? retest?.required_witnesses ?? '',
    planned_on: test?.planned_on ?? '', result: (planning ? 'pending' : 'passed') as TestResult, witnessed_by: '', performed_on: today(), readings: '', remarks: '',
  });
  const { busy, error, run } = useBusy();
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  const needRemarks = f.result === 'failed' || f.result === 'passed_with_remarks';
  const save = () => run(async () => {
    await hoRpc('save_commissioning_test', {
      id: test?.id ?? uuid(), system_id: sys.id, retest_of: retest?.id ?? null, title: f.title.trim() || null, procedure: f.procedure.trim() || null,
      required_witnesses: f.required_witnesses.trim() || null, planned_on: f.planned_on || null,
      ...(planning ? {} : { result: f.result, witnessed_by: f.witnessed_by.trim(), performed_on: f.performed_on || null, readings: f.readings.trim() || null, remarks: f.remarks.trim() || null }),
    });
    toast.success(planning ? tx("Test planned") : `${tx("Result recorded")}: ${tx(TEST_RESULT_LABEL[f.result])}`); onDone(); onClose();
  });
  const ok = !!f.title.trim() && (planning || (!!f.witnessed_by.trim() && (!needRemarks || !!f.remarks.trim())));
  return (
    <Drawer title={planning ? tx("Plan a test") : retest ? `${tx("Retest:")} ${retest.title}` : `${tx("Result:")} ${test?.title}`} subtitle={sys.name} onClose={onClose}
      footer={<><button onClick={onClose}>{tx("Cancel")}</button><span className="spacer" /><button className="primary" disabled={busy || !ok} onClick={() => void save()}>{busy && <span className="spinner" />}{tx("Save")}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid one">
        {(planning || retest) && <Field label={tx("Test")} required><input data-autofocus={planning} value={f.title} onChange={(e) => set('title', e.target.value)} placeholder={tx("Load test at 125%")} /></Field>}
        {planning && <>
          <Field label={tx("How it is done")}><textarea rows={2} value={f.procedure} onChange={(e) => set('procedure', e.target.value)} /></Field>
          <Field label={tx("Who must witness")}><input value={f.required_witnesses} onChange={(e) => set('required_witnesses', e.target.value)} placeholder={tx("Consultant, installer")} /></Field>
          <Field label={tx("Planned for")}><input type="date" value={f.planned_on} onChange={(e) => set('planned_on', e.target.value)} /></Field>
        </>}
        {!planning && <>
          <Field label={tx("Result")} required><select data-autofocus value={f.result} onChange={(e) => set('result', e.target.value)}>
            {(['passed', 'passed_with_remarks', 'failed'] as TestResult[]).map((r) => <option key={r} value={r}>{tx(TEST_RESULT_LABEL[r])}</option>)}</select></Field>
          <Field label={tx("Witnessed by")} required hint={f.required_witnesses ? `${tx("Required:")} ${f.required_witnesses}` : undefined}><input value={f.witnessed_by} onChange={(e) => set('witnessed_by', e.target.value)} /></Field>
          <Field label={tx("Done on")}><input type="date" value={f.performed_on} onChange={(e) => set('performed_on', e.target.value)} /></Field>
          <Field label={tx("Readings")}><input value={f.readings} onChange={(e) => set('readings', e.target.value)} placeholder={tx("e.g. 1.2 MΩ, 98 dB")} /></Field>
          <Field label={tx("Remarks")} required={needRemarks}><textarea rows={2} value={f.remarks} onChange={(e) => set('remarks', e.target.value)} /></Field>
        </>}
      </div>
    </Drawer>
  );
}

// ---------------------------------------------------------------- Handover packs
function PacksTab() {
  const projectId = useProjectId();
  const auth = useAuth();
  const lk = useLookups(projectId);
  const q = useAsync(() => loadPacks(projectId), [projectId], { key: 'ho-packs' });
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<HandoverPack | null>(null);
  const all = q.data ?? [];
  return (
    <>
      <ErrorBanner error={q.error ?? lk.error} onRetry={q.reload} />
      <FilterBar active={0} onClear={() => undefined}
        right={can(auth.profile?.role, HANDOVER_PACK_ROLES) && <button className="primary" onClick={() => setAdding(true)}><Plus size={14} aria-hidden />{tx("New handover pack")}</button>}>
        <span className="muted small-text">{tx("One pack per block or area. Its checklist must be complete (or overridden by a manager with a reason) before handing over.")}</span>
      </FilterBar>
      <DataTable rows={all} loading={!q.data} exportName="handover-packs" urlKey="h_" onRowClick={setOpen}
        empty={{ title: tx("No handover packs yet"), body: tx("Create a pack for each block or area you will hand to the client.") }}
        columns={[
          { key: 'number', label: tx("No."), id: true, render: (h) => <b>{h.number}</b> },
          { key: 'title', label: tx("Pack"), render: (h) => <>{h.title}<div className="muted small-text">{[lk.data?.block(h.block_id), lk.data?.level(h.level_id), h.area_text].filter(Boolean).join(' · ')}</div></> },
          { key: 'handover_to', label: tx("To"), value: (h) => h.handover_to ?? '' },
          { key: 'planned_on', label: tx("Planned"), value: (h) => h.planned_on ?? '', render: (h) => (h.planned_on ? date(h.planned_on) : '—') },
          { key: 'status', label: tx("Status"), render: (h) => <><Badge tone={h.status === 'handed_over' ? 'success' : h.status === 'open' ? 'info' : 'neutral'}
            label={h.status === 'handed_over' ? tx("Handed over") : h.status === 'open' ? tx("Open") : tx("Cancelled")} icon={null} />
            {h.dlp_ends_on && <div className="muted small-text">{tx("liability period to")}{' '}{date(h.dlp_ends_on)}</div>}</> },
        ]} />
      {adding && <PackDrawer onClose={() => setAdding(false)} onDone={q.reload} />}
      {open && <PackDetail pack={open} onClose={() => setOpen(null)} onDone={q.reload} />}
    </>
  );
}

function PackDrawer({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const [f, setF] = useState({ title: '', block_id: '', level_id: '', area_text: '', handover_to: '', planned_on: '', dlp_months: '12', notes: '' });
  const { busy, error, run } = useBusy();
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  const save = () => run(async () => {
    const r = await hoRpc('save_handover_pack', {
      id: uuid(), project_id: projectId, title: f.title.trim(), block_id: f.block_id || null, level_id: f.level_id || null, area_text: f.area_text.trim() || null,
      handover_to: f.handover_to.trim() || null, planned_on: f.planned_on || null, dlp_months: Number(f.dlp_months || 12), notes: f.notes.trim() || null,
    });
    toast.success(`${String(r.number ?? 'Pack')} ${tx("created with the standard checklist")}`); onDone(); onClose();
  });
  const L = lk.data;
  return (
    <Drawer title={tx("New handover pack")} onClose={onClose}
      footer={<><button onClick={onClose}>{tx("Cancel")}</button><span className="spacer" /><button className="primary" disabled={busy || !f.title.trim()} onClick={() => void save()}>{busy && <span className="spinner" />}{tx("Create")}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={tx("Title")} required wide><input data-autofocus value={f.title} onChange={(e) => set('title', e.target.value)} placeholder={tx("Block A apartments")} /></Field>
        <Field label={tx("Block")}><select value={f.block_id} onChange={(e) => setF({ ...f, block_id: e.target.value, level_id: '' })}>
          <option value="">{tx("Whole project")}</option>{L?.blocks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
        <Field label={tx("Level")}><select value={f.level_id} onChange={(e) => set('level_id', e.target.value)} disabled={!f.block_id}>
          <option value="">{tx("All levels")}</option>{L?.levels.filter((l) => l.block_id === f.block_id).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
        <Field label={tx("Area")} wide><input value={f.area_text} onChange={(e) => set('area_text', e.target.value)} placeholder={tx("Optional — e.g. Shops on ground floor")} /></Field>
        <Field label={tx("Handing over to")}><input value={f.handover_to} onChange={(e) => set('handover_to', e.target.value)} placeholder={tx("Client / tenant")} /></Field>
        <Field label={tx("Planned date")}><input type="date" value={f.planned_on} onChange={(e) => set('planned_on', e.target.value)} /></Field>
        <Field label={tx("Defects liability (months)")}><input type="number" min={0} max={60} value={f.dlp_months} onChange={(e) => set('dlp_months', e.target.value)} /></Field>
        <Field label={tx("Notes")} wide><textarea rows={2} value={f.notes} onChange={(e) => set('notes', e.target.value)} /></Field>
      </div>
    </Drawer>
  );
}

function PackDetail({ pack, onClose, onDone }: { pack: HandoverPack; onClose: () => void; onDone: () => void }) {
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const lk = useLookups(projectId);
  const st = useAsync(() => loadPackStatus(pack.id), [pack.id], { key: 'ho-pack-status' });
  const [item, setItem] = useState<{ it: PackStatus['items'][number]; status: 'done' | 'not_applicable' | 'pending' } | null>(null);
  const [adding, setAdding] = useState(false);
  const [handing, setHanding] = useState(false);
  const s = st.data;
  const editable = pack.status === 'open' && can(role, HANDOVER_EDIT_ROLES);
  const reload = () => { st.reload(); onDone(); };
  const where = [lk.data?.block(pack.block_id), lk.data?.level(pack.level_id), pack.area_text].filter(Boolean).join(' · ') || 'Whole project';
  return (
    <Drawer size="lg" title={`${pack.number} · ${pack.title}`} subtitle={where} onClose={onClose}
      footer={<>
        <button onClick={() => window.print()}><Printer size={14} aria-hidden />{tx("Print")}</button>
        {editable && <button onClick={() => setAdding(true)}><Plus size={14} aria-hidden />{tx("Add item")}</button>}
        <span className="spacer" />
        {pack.status === 'open' && can(role, HANDOVER_DECIDE_ROLES) && <button className="primary" onClick={() => setHanding(true)}><Check size={14} aria-hidden />{tx("Hand over…")}</button>}
      </>}>
      <div className="print-doc">
        <PrintHeader title={`${tx("Handover")} ${pack.number} — ${pack.title}`} filters={where} />
        <ErrorBanner error={st.error} onRetry={st.reload} />
        {pack.status === 'handed_over' && <Banner tone="ok">{tx("Handed over")}{' '}{date(pack.handed_over_on)}{pack.received_by_name ? ` to ${pack.received_by_name}` : ''}
          {pack.dlp_ends_on ? ` ${tx("· defects liability until")} ${date(pack.dlp_ends_on)}` : ''}{pack.override_reason ? ` ${tx("· override: “")}${pack.override_reason}”` : ''}</Banner>}
        {s && pack.status === 'open' && (s.ready
          ? <Banner tone="ok">{tx("Ready to hand over — every item is done or marked not applicable.")}</Banner>
          : <Banner tone="warn">{s.items_outstanding} item{s.items_outstanding === 1 ? '' : 's'}{' '}{tx("still open")}
            {s.open_snags + s.open_ncrs > 0 ? ` · ${s.open_snags} ${tx("snag(s) and")} ${s.open_ncrs} ${tx("NCR(s) open in this area")}` : ''}
            {s.systems_not_commissioned > 0 ? ` · ${s.systems_not_commissioned} of ${s.systems_total} ${tx("system(s) not commissioned")}` : ''}</Banner>)}
        {!s ? <Empty inline>{tx("Loading checklist…")}</Empty> : (
          <Card title={tx("Checklist")} flush>
            <DataTable rows={s.items} maxHeight="none" virtual={false}
              columns={[
                { key: 'label', label: tx("Item"), render: (i) => <>{i.label}{i.detail && <div className="muted small-text">{i.detail}</div>}</> },
                { key: 'status', label: tx("Status"), render: (i) => <><Badge tone={i.status === 'done' ? 'success' : i.status === 'not_applicable' ? 'neutral' : i.blocked ? 'danger' : 'warning'}
                  label={i.status === 'done' ? tx("Done") : i.status === 'not_applicable' ? tx("Not applicable") : i.blocked ? tx("Blocked") : tx("To do")} icon={null} />
                  {i.done_by && <div className="muted small-text">{lk.data?.person(i.done_by)} · {date(i.done_at)}</div>}</> },
                { key: 'act', label: '', sortable: false, render: (i) => (!editable ? null : i.status === 'pending' ? <span className="no-print">
                  <button className="small primary" disabled={i.blocked} title={i.blocked ? tx("Clear the open items in this area first") : undefined} onClick={() => setItem({ it: i, status: 'done' })}>{tx("Done")}</button>{' '}
                  <button className="small" onClick={() => setItem({ it: i, status: 'not_applicable' })}>N/A</button></span>
                  : <button className="small no-print" onClick={() => setItem({ it: i, status: 'pending' })}>{tx("Undo")}</button>) },
              ]} />
          </Card>
        )}
        <div className="print-only mt-3 small-text">{tx("Handed over by: ____________________ Received by: ____________________ Date: ____________")}</div>
      </div>
      {item && <ItemDrawer pack={pack} item={item.it} status={item.status} onClose={() => setItem(null)} onDone={reload} />}
      {adding && <ItemDrawer pack={pack} onClose={() => setAdding(false)} onDone={reload} />}
      {handing && s && <HandOverDrawer pack={pack} status={s} onClose={() => setHanding(false)} onDone={() => { reload(); onClose(); }} />}
    </Drawer>
  );
}

function ItemDrawer({ pack, item, status, onClose, onDone }: {
  pack: HandoverPack; item?: PackStatus['items'][number]; status?: 'done' | 'not_applicable' | 'pending'; onClose: () => void; onDone: () => void;
}) {
  const [detail, setDetail] = useState(item?.detail ?? '');
  const { busy, error, run } = useBusy();
  const needs = !item ? 'Describe the item' : status === 'not_applicable' ? 'Why does it not apply?'
    : status === 'done' && item.kind === 'keys' ? 'How many keys, for which doors?' : status === 'done' && item.kind === 'meter_readings' ? 'Meter readings (electric, water…)' : null;
  const save = () => run(async () => {
    await hoRpc('handover_item_action', item ? { item_id: item.id, status, detail: detail.trim() || null } : { pack_id: pack.id, label: detail.trim() });
    toast.success(item ? tx("Checklist updated") : tx("Item added")); onDone(); onClose();
  });
  if (item && status === 'pending') {
    return (
      <Drawer title={`${tx("Reopen:")} ${item.label}`} onClose={onClose}
        footer={<><button onClick={onClose}>{tx("Cancel")}</button><span className="spacer" /><button className="primary" disabled={busy} onClick={() => void save()}>{tx("Mark to do")}</button></>}>
        <ErrorBanner error={error} /><p>{tx("This puts the item back on the open list.")}</p>
      </Drawer>
    );
  }
  return (
    <Drawer title={item ? `${status === 'done' ? 'Done' : 'Not applicable'}: ${item.label}` : tx("Add checklist item")} subtitle={pack.title} onClose={onClose}
      footer={<><button onClick={onClose}>{tx("Cancel")}</button><span className="spacer" /><button className="primary" disabled={busy || (!!needs && !detail.trim())} onClick={() => void save()}>{busy && <span className="spinner" />}{tx("Save")}</button></>}>
      <ErrorBanner error={error} />
      <Field label={needs ?? tx("Note (optional)")} required={!!needs}><textarea data-autofocus rows={3} value={detail} onChange={(e) => setDetail(e.target.value)} /></Field>
    </Drawer>
  );
}

function HandOverDrawer({ pack, status, onClose, onDone }: { pack: HandoverPack; status: PackStatus; onClose: () => void; onDone: () => void }) {
  const auth = useAuth();
  const mayOverride = can(auth.profile?.role, ['manager', 'admin']);
  const [f, setF] = useState({ received_by_name: pack.handover_to ?? '', handed_over_on: today(), override_reason: '' });
  const { busy, error, run } = useBusy();
  const overriding = !status.ready;
  const save = () => run(async () => {
    await hoRpc('hand_over_pack', { pack_id: pack.id, received_by_name: f.received_by_name.trim(), handed_over_on: f.handed_over_on, override_reason: overriding ? f.override_reason.trim() : null });
    toast.success(`${pack.number} ${tx("handed over — the defects liability period has started")}`); onDone(); onClose();
  });
  const ok = !!f.received_by_name.trim() && (!overriding || (mayOverride && f.override_reason.trim().length >= 10));
  return (
    <Drawer title={`${tx("Hand over")} ${pack.number}`} subtitle={pack.title} onClose={onClose}
      footer={<><button onClick={onClose}>{tx("Cancel")}</button><span className="spacer" /><button className={overriding ? 'danger' : 'primary'} disabled={busy || !ok} onClick={() => void save()}>{busy && <span className="spinner" />}{overriding ? tx("Override and hand over") : tx("Hand over")}</button></>}>
      <ErrorBanner error={error} />
      {overriding && <Banner tone={mayOverride ? 'warn' : 'error'}>{status.items_outstanding}{' '}{tx("checklist item(s) are not complete.")}{' '}{mayOverride ? tx("You can override with a clear reason; it is printed on the pack.") : tx("Only a manager or admin can hand over an incomplete pack.")}</Banner>}
      <div className="form-grid one">
        <Field label={tx("Received by")} required><input data-autofocus value={f.received_by_name} onChange={(e) => setF({ ...f, received_by_name: e.target.value })} placeholder={tx("Client representative")} /></Field>
        <Field label={tx("Date")}><input type="date" value={f.handed_over_on} onChange={(e) => setF({ ...f, handed_over_on: e.target.value })} /></Field>
        {overriding && mayOverride && <Field label={tx("Override reason")} required hint={tx("At least 10 characters")}><textarea rows={3} value={f.override_reason} onChange={(e) => setF({ ...f, override_reason: e.target.value })} /></Field>}
      </div>
      <p className="muted small-text">{tx("Commissioned systems in this area are marked handed over and their warranties start today.")}</p>
    </Drawer>
  );
}

// ---------------------------------------------------------------- Warranty claims
function ClaimsTab() {
  const projectId = useProjectId();
  const auth = useAuth();
  const lk = useLookups(projectId);
  const q = useAsync(() => loadClaims(projectId), [projectId], { key: 'ho-claims' });
  const [term, setTerm] = useState('');
  const [openOnly, setOpenOnly] = useState(true);
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<WarrantyClaim | null>(null);
  const all = q.data ?? [];
  const tl = term.toLowerCase();
  const rows = all.filter((c) => (!openOnly || OPEN_CLAIM.includes(c.status)) && (!tl || `${c.number} ${c.defect} ${c.location_text ?? ''} ${c.responsible_name ?? ''}`.toLowerCase().includes(tl)));
  const overdue = all.filter((c) => c.is_overdue);
  return (
    <>
      <ErrorBanner error={q.error ?? lk.error} onRetry={q.reload} />
      <div className="kpis">
        <Kpi label={tx("Open claims")} value={all.filter((c) => OPEN_CLAIM.includes(c.status)).length} loading={!q.data} />
        <Kpi label={tx("Overdue")} value={overdue.length} status={overdue.length ? 'danger' : undefined} hint={tx("past the response or repair date")} loading={!q.data} />
        <Kpi label={tx("Repaired — to verify")} value={all.filter((c) => c.status === 'repaired').length} loading={!q.data} />
        {auth.canSeePrices && <Kpi label={tx("Cost to recover")} value={money(all.filter((c) => c.recovery_status === 'to_recover').reduce((a, c) => a + Number(c.repair_cost ?? 0), 0))} loading={!q.data} />}
      </div>
      <FilterBar active={(term ? 1 : 0) + (openOnly ? 0 : 1)} onClear={() => { setTerm(''); setOpenOnly(true); }}
        right={can(auth.profile?.role, HANDOVER_EDIT_ROLES) && <button className="primary" onClick={() => setAdding(true)}><Plus size={14} aria-hidden />{tx("Report a defect")}</button>}>
        <SearchInput value={term} onChange={setTerm} placeholder={tx("Search claims")} />
        <label className="small-text"><input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} />{' '}{tx("Open only")}</label>
      </FilterBar>
      <DataTable rows={rows} loading={!q.data} exportName="warranty-claims" urlKey="w_" onRowClick={setOpen}
        empty={{ title: openOnly ? tx("No open claims") : tx("No claims yet"), body: tx("Defects reported after handover, during the defects liability period, go here.") }}
        columns={[
          { key: 'number', label: tx("No."), id: true, render: (c) => <><b>{c.number}</b>{c.priority === 'urgent' && <div className="danger-text small-text">urgent</div>}</> },
          { key: 'defect', label: tx("Defect"), render: (c) => <>{c.defect}<div className="muted small-text">{[lk.data?.block(c.block_id), c.location_text].filter(Boolean).join(' · ')}</div></> },
          { key: 'responsible', label: tx("Responsible"), value: (c) => c.responsible_type === 'own' ? 'Our team' : c.responsible_name ?? humanResp(c) },
          { key: 'repair_due', label: tx("Repair due"), value: (c) => c.repair_due, render: (c) => <span className={c.is_overdue ? 'danger-text' : undefined}>{date(c.repair_due)}{c.is_overdue ? tx(" · overdue") : ''}</span> },
          { key: 'status', label: tx("Status"), render: (c) => <Badge tone={CLAIM_TONE[c.status]} label={tx(CLAIM_STATUS_LABEL[c.status])} icon={null} /> },
          { key: 'repair_cost', label: tx("Cost"), align: 'right', hidden: !auth.canSeePrices, render: (c) => (c.repair_cost != null ? money(c.repair_cost) : '—') },
        ]} />
      {adding && <ClaimDrawer onClose={() => setAdding(false)} onDone={q.reload} />}
      {open && <ClaimDetail claim={open} onClose={() => setOpen(null)} onDone={q.reload} />}
    </>
  );
}

const humanResp = (c: WarrantyClaim) => (c.responsible_type === 'subcontractor' ? 'Subcontractor' : 'Supplier');

function ClaimDrawer({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const systems = useAsync(() => loadSystems(projectId), [projectId], { key: 'ho-systems' });
  const packs = useAsync(() => loadPacks(projectId), [projectId], { key: 'ho-packs' });
  const subs = useAsync(loadSubcontractors, [], { key: 'ho-subs' });
  const [f, setF] = useState({
    defect: '', system_id: '', pack_id: '', block_id: '', location_text: '', reported_by_name: '', reported_on: today(), priority: 'normal',
    responsible_type: 'own', subcontractor_id: '', supplier_id: '', owner_id: '',
  });
  const { busy, error, run } = useBusy();
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  const save = () => run(async () => {
    const r = await hoRpc('save_warranty_claim', {
      id: uuid(), project_id: projectId, ...Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim() || null])),
    });
    toast.success(`${String(r.number ?? 'Claim')} ${tx("logged")}`); onDone(); onClose();
  });
  const L = lk.data;
  const ok = !!f.defect.trim() && (f.responsible_type !== 'subcontractor' || !!f.subcontractor_id) && (f.responsible_type !== 'supplier' || !!f.supplier_id);
  return (
    <Drawer title={tx("Report a defect")} subtitle={tx("Warranty / defects liability claim")} onClose={onClose}
      footer={<><button onClick={onClose}>{tx("Cancel")}</button><span className="spacer" /><button className="primary" disabled={busy || !ok} onClick={() => void save()}>{busy && <span className="spinner" />}{tx("Save")}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={tx("Defect")} required wide><textarea data-autofocus rows={2} value={f.defect} onChange={(e) => set('defect', e.target.value)} placeholder={tx("Lift door does not close on level 3")} /></Field>
        <Field label={tx("System")}><select value={f.system_id} onChange={(e) => set('system_id', e.target.value)}>
          <option value="">—</option>{systems.data?.map((s) => <option key={s.id} value={s.id}>{s.number} · {s.name}</option>)}</select></Field>
        <Field label={tx("Handover pack")}><select value={f.pack_id} onChange={(e) => set('pack_id', e.target.value)}>
          <option value="">—</option>{packs.data?.filter((h) => h.status === 'handed_over').map((h) => <option key={h.id} value={h.id}>{h.number} · {h.title}</option>)}</select></Field>
        <Field label={tx("Block")}><select value={f.block_id} onChange={(e) => set('block_id', e.target.value)}>
          <option value="">—</option>{L?.blocks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
        <Field label={tx("Location")}><input value={f.location_text} onChange={(e) => set('location_text', e.target.value)} placeholder={tx("Apartment 3B")} /></Field>
        <Field label={tx("Reported by")}><input value={f.reported_by_name} onChange={(e) => set('reported_by_name', e.target.value)} placeholder={tx("Client / tenant name")} /></Field>
        <Field label={tx("Reported on")}><input type="date" value={f.reported_on} onChange={(e) => set('reported_on', e.target.value)} /></Field>
        <Field label={tx("Priority")} hint={f.priority === 'urgent' ? tx("Respond in 1 day, repair in 3") : tx("Respond in 2 days, repair in 14")}>
          <select value={f.priority} onChange={(e) => set('priority', e.target.value)}><option value="normal">{tx("Normal")}</option><option value="urgent">{tx("Urgent")}</option></select></Field>
        <Field label={tx("Who repairs it")}><select value={f.responsible_type} onChange={(e) => set('responsible_type', e.target.value)}>
          <option value="own">{tx("Our team")}</option><option value="subcontractor">{tx("Subcontractor")}</option><option value="supplier">{tx("Supplier")}</option></select></Field>
        {f.responsible_type === 'subcontractor' && <Field label={tx("Subcontractor")} required><select value={f.subcontractor_id} onChange={(e) => set('subcontractor_id', e.target.value)}>
          <option value="">{tx("Choose…")}</option>{subs.data?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>}
        {f.responsible_type === 'supplier' && <Field label={tx("Supplier")} required><select value={f.supplier_id} onChange={(e) => set('supplier_id', e.target.value)}>
          <option value="">{tx("Choose…")}</option>{L?.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>}
        <Field label={tx("Follow-up owner")} hint={tx("Defaults to you")}><select value={f.owner_id} onChange={(e) => set('owner_id', e.target.value)}>
          <option value="">{tx("Me")}</option>{L?.profiles.filter((p) => p.role !== 'client' && p.role !== 'consultant' && p.role !== 'supervisor').map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select></Field>
      </div>
    </Drawer>
  );
}

type ClaimAct = 'acknowledge' | 'start_repair' | 'repaired' | 'verify' | 'reopen' | 'reject' | 'close' | 'cost';
const ACT_LABEL: Record<ClaimAct, string> = {
  acknowledge: 'Acknowledge', start_repair: 'Start repair', repaired: 'Record repair', verify: 'Verify repair', reopen: 'Not fixed — reopen',
  reject: 'Reject claim', close: 'Close', cost: 'Cost & recovery',
};

function ClaimDetail({ claim: c, onClose, onDone }: { claim: WarrantyClaim; onClose: () => void; onDone: () => void }) {
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const lk = useLookups(projectId);
  const [act, setAct] = useState<ClaimAct | null>(null);
  const editor = can(role, HANDOVER_EDIT_ROLES);
  const acts: ClaimAct[] = !editor ? [] : [
    ...(c.status === 'reported' ? ['acknowledge' as const] : []),
    ...(['reported', 'acknowledged'].includes(c.status) ? ['start_repair' as const] : []),
    ...(['reported', 'acknowledged', 'in_repair'].includes(c.status) ? ['repaired' as const] : []),
    ...(c.status === 'repaired' ? ['verify' as const, 'reopen' as const] : []),
    ...(c.status === 'verified' ? ['close' as const] : []),
    ...(['reported', 'acknowledged'].includes(c.status) && can(role, HANDOVER_DECIDE_ROLES) ? ['reject' as const] : []),
  ];
  const Row = ({ k, v }: { k: string; v: React.ReactNode }) => (v ? <div className="kv"><span className="muted">{k}</span><span>{v}</span></div> : null);
  return (
    <Drawer title={`${c.number} · ${tx(CLAIM_STATUS_LABEL[c.status])}`} subtitle={c.defect} onClose={onClose}
      footer={<>
        {auth.canSeePrices && <button onClick={() => setAct('cost')}>{tx("Cost & recovery…")}</button>}
        <span className="spacer" />
        {acts.map((a, i) => <button key={a} className={i === acts.length - 1 && a !== 'reject' && a !== 'reopen' ? 'primary' : a === 'reject' ? 'danger' : ''} onClick={() => setAct(a)}>{tx(ACT_LABEL[a])}</button>)}
      </>}>
      {c.is_overdue && <Banner tone="error">{tx("Overdue —")}{' '}{c.status === 'reported' ? `${tx("response was due")} ${date(c.response_due)}` : `${tx("repair was due")} ${date(c.repair_due)}`}.</Banner>}
      <div className="stack small-text">
        <Row k="Where" v={[lk.data?.block(c.block_id), lk.data?.level(c.level_id), c.location_text].filter(Boolean).join(' · ')} />
        <Row k="Reported" v={`${date(c.reported_on)}${c.reported_by_name ? ` by ${c.reported_by_name}` : ''}`} />
        <Row k="Priority" v={c.priority === 'urgent' ? 'Urgent' : 'Normal'} />
        <Row k="Responsible" v={c.responsible_type === 'own' ? 'Our team' : `${humanResp(c)}${c.responsible_name ? ` — ${c.responsible_name}` : ''}`} />
        <Row k="Follow-up owner" v={lk.data?.person(c.owner_id)} />
        <Row k="Response due" v={date(c.response_due)} />
        <Row k="Repair due" v={date(c.repair_due)} />
        <Row k="Repaired" v={c.repaired_on && `${date(c.repaired_on)} — ${c.repair_note ?? ''}`} />
        <Row k="Verified" v={c.verified_on && `${date(c.verified_on)} by ${lk.data?.person(c.verified_by)}${c.verification_note ? ` — ${c.verification_note}` : ''}`} />
        <Row k="Rejected" v={c.rejected_reason} />
        {auth.canSeePrices && <Row k="Repair cost" v={c.repair_cost != null && `${money(c.repair_cost)} · ${c.recovery_status.replace('_', ' ')}${c.recovered_amount ? ` (${money(c.recovered_amount)} recovered)` : ''}`} />}
      </div>
      {act && <ClaimActDrawer claim={c} act={act} onClose={() => setAct(null)} onDone={() => { onDone(); onClose(); }} />}
    </Drawer>
  );
}

function ClaimActDrawer({ claim: c, act, onClose, onDone }: { claim: WarrantyClaim; act: ClaimAct; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState('');
  const [cost, setCost] = useState({ repair_cost: c.repair_cost?.toString() ?? '', recovery_status: c.recovery_status, recovered_amount: c.recovered_amount?.toString() ?? '' });
  const { busy, error, run } = useBusy();
  const needNote = act === 'repaired' || act === 'reject' || act === 'reopen';
  const noteLabel = act === 'repaired' ? 'What was repaired, by whom?' : act === 'reject' ? 'Why is it rejected? (e.g. damage by the user)' : act === 'reopen' ? 'What is still wrong?' : 'Note (optional)';
  const save = () => run(async () => {
    await hoRpc('warranty_claim_action', act === 'cost'
      ? { claim_id: c.id, action: 'cost', repair_cost: cost.repair_cost || null, recovery_status: cost.recovery_status, recovered_amount: cost.recovered_amount || null }
      : { claim_id: c.id, action: act, note: note.trim() || null });
    toast.success(`${c.number}: ${tx(ACT_LABEL[act]).toLowerCase()} — ${tx("saved")}`); onDone(); onClose();
  });
  return (
    <Drawer title={`${tx(ACT_LABEL[act])} · ${c.number}`} subtitle={c.defect} onClose={onClose}
      footer={<><button onClick={onClose}>{tx("Cancel")}</button><span className="spacer" /><button className={act === 'reject' ? 'danger' : 'primary'} disabled={busy || (needNote && !note.trim())} onClick={() => void save()}>{busy && <span className="spinner" />}{tx("Save")}</button></>}>
      <ErrorBanner error={error} />
      {act === 'verify' && <p className="small-text">{tx("Someone other than the person who recorded the repair must check it on site.")}</p>}
      {act === 'cost' ? (
        <div className="form-grid one">
          <Field label={tx("Repair cost (ETB)")}><input type="number" min={0} data-autofocus value={cost.repair_cost} onChange={(e) => setCost({ ...cost, repair_cost: e.target.value })} /></Field>
          <Field label={tx("Recovery")}><select value={cost.recovery_status} onChange={(e) => setCost({ ...cost, recovery_status: e.target.value as WarrantyClaim['recovery_status'] })}>
            <option value="none">{tx("Our cost")}</option><option value="to_recover">{tx("To recover from the responsible party")}</option><option value="recovered">{tx("Recovered")}</option><option value="waived">{tx("Waived")}</option></select></Field>
          {cost.recovery_status === 'recovered' && <Field label={tx("Amount recovered (ETB)")}><input type="number" min={0} value={cost.recovered_amount} onChange={(e) => setCost({ ...cost, recovered_amount: e.target.value })} /></Field>}
        </div>
      ) : <Field label={noteLabel} required={needNote}><textarea data-autofocus rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></Field>}
    </Drawer>
  );
}
