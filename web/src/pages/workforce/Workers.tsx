// /workers — worker register: who may work on site today (active, inducted, certified for their trade), induction
// records, certificates with expiry, gate checks and printable ID cards with a signed QR. Pay data (rates, TIN, bank)
// stays on the payroll screens. Migration 20261223000040_workforce.sql.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { IdCard, Plus, Printer, Trash2 } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { check, supabase } from '../../lib/supabase';
import { date, dateTime } from '../../lib/format';
import {
  CERT_LABELS, CERT_TYPES, INDUCTION_TOPICS, SITE_STATUS_LABELS, WORKER_STATUS_LABELS, canWorkforce, rosterStatus,
  type CertType, type RosterWorker, type SiteStatus, type WorkerStatus,
} from '../../lib/contract-workforce';
import { Attachments } from '../../components/Attachments';
import { QrCode } from '../../components/control/QrCode';
import {
  Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, FilterBar, FilterSelect, Kpi, Page, SearchInput, Tabs, toast, useBusy, useHashTab, type Tone,
} from '../../components/ui';
import {
  addDays, etToday, loadCertificates, loadGateScans, loadInductions, loadRoster, loadTrades, loadWorkerProfile, signWorkerQr, wfRpc,
} from '../../components/workforce/data';
import '../../components/workforce/workforce.css';

export const SITE_TONE: Record<SiteStatus, Tone> = {
  allowed: 'success', inactive: 'neutral', not_inducted: 'warning', cert_missing: 'danger', cert_expired: 'danger', unknown: 'neutral',
};
const TABS = ['register', 'trades'] as const;
const NO_EXPIRY = '9999-12-31';
const dateOrProject = (d: string | null) => (!d ? '—' : d.slice(0, 10) === NO_EXPIRY ? 'Whole project' : date(d));

export function Workers() {
  const auth = useAuth();
  const projectId = useProjectId();
  const role = auth.profile?.role;
  const [tab, setTab] = useHashTab(TABS, 'register');
  const rq = useAsync(() => loadRoster(projectId), [projectId], { key: 'worker-roster' });
  const [print, setPrint] = useState<RosterWorker[] | null>(null);
  if (!canWorkforce(role, 'register.view')) return <Page title="Workers"><Empty title="No access">The worker register is for site and office staff.</Empty></Page>;
  if (print) return <IdCards workers={print} onClose={() => setPrint(null)} />;
  return (
    <Page title="Workers" subtitle="Who may work on site: induction, certificates for the trade, and ID cards the gate can scan"
      actions={canWorkforce(role, 'register.edit') ? <Link className="button" to="/payments/payroll#workers"><Plus size={14} aria-hidden />Add workers (payroll)</Link> : undefined}>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'register', label: 'Register' }, { key: 'trades', label: 'Certificates by trade' }]} />
      <div className="mt-3">
        <ErrorBanner error={rq.error} onRetry={rq.reload} />
        {tab === 'trades' ? <TradeCerts /> : <Register rows={rq.data} onPrint={setPrint} />}
      </div>
    </Page>
  );
}

function Register({ rows, onPrint }: { rows?: RosterWorker[]; onPrint: (w: RosterWorker[]) => void }) {
  const today = etToday();
  const [term, setTerm] = useState('');
  const [filter, setFilter] = useState<'' | SiteStatus | 'expiring'>('');
  const [open, setOpen] = useState<RosterWorker | null>(null);
  const all = rows ?? [];
  const withStatus = useMemo(() => all.map((w) => ({ ...w, site: rosterStatus(w, today) })), [all, today]);
  const active = withStatus.filter((w) => w.status === 'active');
  const expiring = (w: RosterWorker) => !!w.cert_expires_on && w.cert_expires_on >= today && w.cert_expires_on <= addDays(today, 30);
  const tl = term.trim().toLowerCase();
  const shown = withStatus.filter((w) => (!tl || w.full_name.toLowerCase().includes(tl) || (w.badge_no ?? '').toLowerCase().includes(tl) || (w.trade_name ?? '').toLowerCase().includes(tl))
    && (!filter || (filter === 'expiring' ? expiring(w) : w.site === filter)));
  return (
    <div className="stack">
      <div className="kpis">
        <Kpi label="Active workers" value={String(active.length)} />
        <Kpi label="Allowed on site today" value={String(active.filter((w) => w.site === 'allowed').length)} />
        <Kpi label="Not inducted" value={String(active.filter((w) => w.site === 'not_inducted').length)} status={active.some((w) => w.site === 'not_inducted') ? 'warning' : undefined} />
        <Kpi label="Certificate missing / expired" value={String(active.filter((w) => w.site === 'cert_missing' || w.site === 'cert_expired').length)}
          status={active.some((w) => w.site === 'cert_missing' || w.site === 'cert_expired') ? 'danger' : undefined} />
        <Kpi label="Certificates expiring in 30 days" value={String(active.filter(expiring).length)} />
      </div>
      <FilterBar>
        <SearchInput value={term} onChange={setTerm} placeholder="Name, badge or trade" />
        <FilterSelect label="Status" value={filter} onChange={(v) => setFilter(v as typeof filter)}
          options={[...(['allowed', 'not_inducted', 'cert_missing', 'cert_expired', 'inactive'] as SiteStatus[]).map((s) => ({ value: s, label: SITE_STATUS_LABELS[s] })),
            { value: 'expiring', label: 'Certificate expiring' }]} />
      </FilterBar>
      <Card flush>
        <DataTable rows={shown} rowKey={(r) => r.id} loading={!rows} onRowClick={setOpen} exportName="worker-register" filtered={!!tl || !!filter}
          empty={{ title: 'No workers registered', body: 'Workers are added with their day rate on the payroll screen; induction and certificates are recorded here.' }}
          bulkActions={(sel, clear) => <button onClick={() => { onPrint(sel); clear(); }}><IdCard size={14} aria-hidden />Print ID cards ({sel.length})</button>}
          columns={[
            { key: 'badge_no', label: 'Badge', id: true },
            { key: 'full_name', label: 'Name' },
            { key: 'trade_name', label: 'Trade', value: (r) => r.trade_name ?? '' },
            { key: 'site', label: 'Today', value: (r) => SITE_STATUS_LABELS[r.site], render: (r) => <Badge tone={SITE_TONE[r.site]} label={SITE_STATUS_LABELS[r.site]} icon={null} /> },
            { key: 'inducted_until', label: 'Induction valid to', value: (r) => r.inducted_until ?? '', render: (r) => dateOrProject(r.inducted_until) },
            { key: 'cert', label: 'Trade certificate', value: (r) => r.cert_expires_on ?? '', render: (r) => (!r.required_certs.length ? <span className="muted">Not required</span>
              : r.certs_missing.length ? <span className="wf-bad">Missing: {r.certs_missing.map((c) => CERT_LABELS[c as CertType] ?? c).join(', ')}</span>
              : r.cert_expires_on ? <span className={expiring(r) ? 'wf-warn' : r.cert_expires_on < today ? 'wf-bad' : undefined}>Valid to {date(r.cert_expires_on)}</span> : 'No expiry') },
            { key: 'status', label: 'Register', value: (r) => r.status, render: (r) => (r.status === 'active' ? 'Active' : WORKER_STATUS_LABELS[r.status]) },
          ]} />
      </Card>
      {open && <WorkerDrawer key={open.id} w={open} onClose={() => setOpen(null)} onPrint={() => onPrint([open])} />}
    </div>
  );
}

function WorkerDrawer({ w, onClose, onPrint }: { w: RosterWorker & { site?: SiteStatus }; onClose: () => void; onPrint: () => void }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const edit = canWorkforce(auth.profile?.role, 'register.edit');
  const pq = useAsync(() => loadWorkerProfile(w.id), [w.id], { key: 'worker-profile' });
  const iq = useAsync(() => loadInductions(w.id), [w.id], { key: 'worker-inductions' });
  const cq = useAsync(() => loadCertificates(w.id), [w.id], { key: 'worker-certs' });
  const sq = useAsync(() => loadGateScans(projectId, w.id), [projectId, w.id], { key: 'worker-scans' });
  const site = w.site ?? rosterStatus(w, etToday());
  return (
    <Drawer size="lg" onClose={onClose} title={`${w.badge_no ?? ''} · ${w.full_name}`}
      subtitle={<span className="row" style={{ gap: 8 }}>{w.trade_name ?? 'No trade'} <Badge tone={SITE_TONE[site]} label={SITE_STATUS_LABELS[site]} icon={null} /></span>}
      footer={<button onClick={onPrint}><Printer size={14} aria-hidden />Print ID card</button>}>
      <div className="stack">
        <Card title="Photo" sub="Used on the ID card and shown to the guard at the gate">
          <Attachments entityType="labour_worker" entityId={w.id} canAdd={edit} kinds={['photo']} emptyText="No photo yet." addLabel="Add photo" />
        </Card>
        {pq.data && <Profile w={w} p={pq.data} edit={edit} reload={pq.reload} />}
        <Inductions workerId={w.id} rows={iq.data} edit={edit} reload={iq.reload} person={lk.data?.person} />
        <Certificates workerId={w.id} required={w.required_certs} rows={cq.data} edit={edit} reload={cq.reload} />
        <Card title="Gate checks" flush>
          {!sq.data?.length ? <p className="muted" style={{ padding: '0 var(--sp-4)' }}>Not checked at the gate yet.</p> : (
            <table className="wf-table"><tbody>
              {sq.data.map((s) => <tr key={s.id}><td>{dateTime(s.scanned_at)}</td><td>{s.how === 'qr' ? 'ID card' : 'Badge typed'}</td>
                <td><Badge tone={SITE_TONE[s.result] ?? 'neutral'} label={SITE_STATUS_LABELS[s.result] ?? s.result} icon={null} /></td><td>{lk.data?.person(s.scanned_by)}</td></tr>)}
            </tbody></table>)}
        </Card>
      </div>
    </Drawer>
  );
}

type ProfileRow = NonNullable<Awaited<ReturnType<typeof loadWorkerProfile>>>;
function Profile({ w, p, edit, reload }: { w: RosterWorker; p: ProfileRow; edit: boolean; reload: () => void }) {
  const [f, setF] = useState({ badge_no: p.badge_no ?? '', joined_on: p.joined_on ?? '', emergency_name: p.emergency_name ?? '', emergency_phone: p.emergency_phone ?? '',
    status: p.status as WorkerStatus, status_reason: p.status_reason ?? '' });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await wfRpc('save_worker_profile', { worker_id: w.id, badge_no: f.badge_no || undefined, joined_on: f.joined_on || null, emergency_name: f.emergency_name || null,
      emergency_phone: f.emergency_phone || null, status: f.status, status_reason: f.status_reason || null });
    toast.success('Worker saved'); reload();
  });
  return (
    <Card title="Register details">
      <ErrorBanner error={error} />
      <fieldset disabled={!edit} className="form-grid" style={{ border: 0, padding: 0, margin: 0 }}>
        <Field label="Badge no."><input value={f.badge_no} onChange={(e) => setF({ ...f, badge_no: e.target.value })} /></Field>
        <Field label="Joined the project"><input type="date" value={f.joined_on} max={etToday()} onChange={(e) => setF({ ...f, joined_on: e.target.value })} /></Field>
        <Field label="Emergency contact"><input value={f.emergency_name} onChange={(e) => setF({ ...f, emergency_name: e.target.value })} placeholder="Name / relation" /></Field>
        <Field label="Emergency phone"><input type="tel" value={f.emergency_phone} onChange={(e) => setF({ ...f, emergency_phone: e.target.value })} /></Field>
        <Field label="Status">
          <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as WorkerStatus })}>
            {(['active', 'suspended', 'left'] as WorkerStatus[]).map((s) => <option key={s} value={s}>{WORKER_STATUS_LABELS[s]}</option>)}
          </select>
        </Field>
        {f.status !== 'active' && <Field label="Reason" required><input value={f.status_reason} onChange={(e) => setF({ ...f, status_reason: e.target.value })} placeholder="e.g. No PPE after warning" /></Field>}
      </fieldset>
      {(p.phone || p.id_no) && <p className="muted small-text">Phone {p.phone ?? '—'} · ID {p.id_no ?? '—'} (edit on the payroll worker list)</p>}
      {edit && <div className="row mt-2"><button className="primary" disabled={busy} onClick={save}>{busy && <span className="spinner" />}Save</button></div>}
    </Card>
  );
}

function Inductions({ workerId, rows, edit, reload, person }: { workerId: string; rows?: Awaited<ReturnType<typeof loadInductions>>; edit: boolean; reload: () => void; person?: (id: string | null) => string }) {
  const auth = useAuth();
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ inducted_on: etToday(), valid_until: '', presenter_name: auth.profile?.full_name ?? '', topics: [] as string[], notes: '' });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await wfRpc('record_induction', { id: crypto.randomUUID(), worker_id: workerId, inducted_on: f.inducted_on, valid_until: f.valid_until || null,
      presenter_name: f.presenter_name || undefined, topics: f.topics, notes: f.notes || undefined });
    toast.success('Induction recorded'); setAdding(false); reload();
  });
  return (
    <Card title="Site induction" actions={edit && !adding ? <button className="small" onClick={() => setAdding(true)}><Plus size={14} aria-hidden />Record induction</button> : undefined}>
      {!rows?.length && !adding && <Banner tone="warn">Not inducted — the worker cannot be booked on a time card or pass the gate until inducted.</Banner>}
      {rows?.map((i) => (
        <div key={i.id} className="wf-item">
          <strong>{date(i.inducted_on)}</strong> · valid {i.valid_until ? `to ${date(i.valid_until)}` : 'for the project'} · by {i.presenter_name ?? person?.(i.recorded_by) ?? '—'}
          <div className="muted small-text">{i.topics.join(' · ')}</div>
        </div>
      ))}
      {adding && (
        <div className="stack mt-2">
          <ErrorBanner error={error} />
          <div className="form-grid">
            <Field label="Date" required><input type="date" value={f.inducted_on} max={etToday()} onChange={(e) => setF({ ...f, inducted_on: e.target.value })} /></Field>
            <Field label="Valid until" hint="Empty = for the whole project"><input type="date" value={f.valid_until} onChange={(e) => setF({ ...f, valid_until: e.target.value })} /></Field>
            <Field label="Given by"><input value={f.presenter_name} onChange={(e) => setF({ ...f, presenter_name: e.target.value })} /></Field>
          </div>
          <Field label="Topics covered" required>
            <div className="check-list">
              {INDUCTION_TOPICS.map((t) => <label key={t}><input type="checkbox" checked={f.topics.includes(t)}
                onChange={(e) => setF({ ...f, topics: e.target.checked ? [...f.topics, t] : f.topics.filter((x) => x !== t) })} />{t}</label>)}
            </div>
          </Field>
          <div className="row"><button className="primary" disabled={busy || !f.topics.length} onClick={save}>{busy && <span className="spinner" />}Save induction</button>
            <button onClick={() => setAdding(false)}>Cancel</button></div>
        </div>
      )}
    </Card>
  );
}

function Certificates({ workerId, required, rows, edit, reload }: { workerId: string; required: string[]; rows?: Awaited<ReturnType<typeof loadCertificates>>; edit: boolean; reload: () => void }) {
  const today = etToday();
  const [adding, setAdding] = useState<string | null>(null);
  const blank = { cert_type: (required[0] ?? 'welding') as CertType, title: '', cert_no: '', issuer: '', issued_on: '', expires_on: '' };
  const [f, setF] = useState(blank);
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    const id = crypto.randomUUID();
    await wfRpc('save_worker_certificate', { id, worker_id: workerId, cert_type: f.cert_type, title: f.title || undefined, cert_no: f.cert_no || undefined,
      issuer: f.issuer || undefined, issued_on: f.issued_on || null, expires_on: f.expires_on || null });
    toast.success('Certificate saved — attach a photo of it below'); setAdding(id); setF(blank); reload();
  });
  const remove = (id: string) => void run(async () => { await wfRpc('save_worker_certificate', { id, worker_id: workerId, remove: true }); reload(); });
  const held = new Set((rows ?? []).map((c) => c.cert_type));
  return (
    <Card title="Certificates & competencies" sub={required.length ? `This trade needs: ${required.map((c) => CERT_LABELS[c as CertType] ?? c).join(', ')}` : 'No certificate required for this trade'}
      actions={edit && adding !== 'form' ? <button className="small" onClick={() => setAdding('form')}><Plus size={14} aria-hidden />Add certificate</button> : undefined}>
      {required.filter((r) => !held.has(r as CertType)).map((r) => <Banner key={r} tone="error">{CERT_LABELS[r as CertType] ?? r} certificate missing — not allowed to work in this trade.</Banner>)}
      {rows?.map((c) => {
        const expired = !!c.expires_on && c.expires_on < today;
        return (
          <div key={c.id} className="wf-item">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span><strong>{CERT_LABELS[c.cert_type] ?? c.cert_type}</strong>{c.title ? ` — ${c.title}` : ''}{c.cert_no ? ` · No. ${c.cert_no}` : ''}{c.issuer ? ` · ${c.issuer}` : ''}</span>
              {edit && <button className="icon-btn" aria-label="Remove certificate" disabled={busy} onClick={() => remove(c.id)}><Trash2 size={14} /></button>}
            </div>
            <div className={`small-text ${expired ? 'wf-bad' : 'muted'}`}>{c.issued_on ? `Issued ${date(c.issued_on)} · ` : ''}{c.expires_on ? `${expired ? 'Expired' : 'Expires'} ${date(c.expires_on)}` : 'Does not expire'}</div>
            <Attachments entityType="worker_certificate" entityId={c.id} canAdd={edit} kinds={['photo', 'document']} emptyText="No copy attached." addLabel="Attach copy" />
          </div>
        );
      })}
      {adding === 'form' && (
        <div className="stack mt-2">
          <ErrorBanner error={error} />
          <div className="form-grid">
            <Field label="Type" required><select value={f.cert_type} onChange={(e) => setF({ ...f, cert_type: e.target.value as CertType })}>
              {CERT_TYPES.map((c) => <option key={c} value={c}>{CERT_LABELS[c]}</option>)}</select></Field>
            {f.cert_type === 'other' && <Field label="Name" required><input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>}
            <Field label="Certificate no."><input value={f.cert_no} onChange={(e) => setF({ ...f, cert_no: e.target.value })} /></Field>
            <Field label="Issued by"><input value={f.issuer} onChange={(e) => setF({ ...f, issuer: e.target.value })} placeholder="e.g. Federal TVET agency" /></Field>
            <Field label="Issued on"><input type="date" value={f.issued_on} max={today} onChange={(e) => setF({ ...f, issued_on: e.target.value })} /></Field>
            <Field label="Expires on" hint="Empty = does not expire"><input type="date" value={f.expires_on} onChange={(e) => setF({ ...f, expires_on: e.target.value })} /></Field>
          </div>
          <div className="row"><button className="primary" disabled={busy} onClick={save}>{busy && <span className="spinner" />}Save certificate</button>
            <button onClick={() => setAdding(null)}>Cancel</button></div>
        </div>
      )}
    </Card>
  );
}

function TradeCerts() {
  const auth = useAuth();
  const edit = canWorkforce(auth.profile?.role, 'trade.certs');
  const tq = useAsync(() => loadTrades(), [], { key: 'labour-trades' });
  const { busy, error, run } = useBusy();
  const toggle = (id: string, cur: string[], c: CertType) => void run(async () => {
    await wfRpc('set_trade_certs', { trade_id: id, required_certs: (cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c]) as CertType[] });
    tq.reload();
  });
  return (
    <Card title="Certificates each trade needs" sub={edit ? 'Workers of a trade without a valid certificate cannot be booked on a time card or pass the gate.' : 'Set by coordinators and managers.'} flush>
      <ErrorBanner error={error} />
      <div className="table-wrap"><div className="table-scroll"><table>
        <thead><tr><th>Trade</th>{CERT_TYPES.filter((c) => c !== 'other').map((c) => <th key={c} className="center">{CERT_LABELS[c]}</th>)}</tr></thead>
        <tbody>
          {(tq.data ?? []).map((t) => (
            <tr key={t.id}><td>{t.name}{t.name_am ? <span className="muted"> · {t.name_am}</span> : null}</td>
              {CERT_TYPES.filter((c) => c !== 'other').map((c) => <td key={c} className="center">
                <input type="checkbox" aria-label={`${t.name} needs ${CERT_LABELS[c]}`} disabled={!edit || busy} checked={t.required_certs.includes(c)} onChange={() => toggle(t.id, t.required_certs, c)} />
              </td>)}
            </tr>
          ))}
        </tbody>
      </table></div></div>
    </Card>
  );
}

/** CR80 ID cards (85.6 × 54 mm), 8 per A4 page: photo, name, badge, trade, project and the signed QR the gate scans. */
function IdCards({ workers, onClose }: { workers: RosterWorker[]; onClose: () => void }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const q = useAsync(async () => {
    const codes = await Promise.all(workers.map((w) => signWorkerQr(projectId, w.id)));
    const ph = check(await supabase.from('attachments').select('entity_id, storage_path, created_at').eq('entity_type', 'labour_worker').eq('kind', 'photo')
      .in('entity_id', workers.map((w) => w.id)).is('deleted_at', null).order('created_at', { ascending: false })) as { entity_id: string; storage_path: string }[];
    const latest = new Map<string, string>();
    for (const p of ph) if (!latest.has(p.entity_id)) latest.set(p.entity_id, p.storage_path);
    const paths = [...latest.values()];
    const { data } = paths.length ? await supabase.storage.from('attachments').createSignedUrls(paths, 3600) : { data: [] };
    const urls = new Map((data ?? []).map((d) => [d.path, d.signedUrl]));
    return workers.map((w, i) => ({ w, code: codes[i], photo: urls.get(latest.get(w.id) ?? '') ?? null }));
  }, [projectId, workers.map((w) => w.id).join()], { key: 'id-cards' });
  return (
    <Page title="Worker ID cards" subtitle={`${workers.length} card${workers.length === 1 ? '' : 's'} · cut along the lines`}
      breadcrumbs={[{ label: 'Workers', to: '/workers' }, { label: 'ID cards' }]}
      actions={<><button onClick={onClose}>Back</button><button className="primary" disabled={!q.data} onClick={() => window.print()}><Printer size={14} aria-hidden />Print</button></>}>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <div className="id-sheet">
        {(q.data ?? []).map(({ w, code, photo }) => (
          <div key={w.id} className="id-card">
            <div className="id-head">{auth.companyLogo ? <img src={auth.companyLogo} alt="" /> : null}<span>{auth.companyName}</span></div>
            <div className="id-body">
              <div className="id-photo">{photo ? <img src={photo} alt={w.full_name} /> : <span>No photo</span>}</div>
              <div className="id-text">
                <strong>{w.full_name}</strong>
                <span>{w.trade_name ?? ''}</span>
                <span className="id-badge">{w.badge_no}</span>
                <span className="muted">{auth.project?.name}</span>
              </div>
              <QrCode code={code} size={78} label={`ID card QR for ${w.full_name}`} />
            </div>
          </div>
        ))}
      </div>
    </Page>
  );
}
