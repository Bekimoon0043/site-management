import { L } from '../../lib/i18n';
// /setup/exchange-rates — exchange rates for foreign-currency purchases (spec M05, migration 20261231000080_setup_data.sql).
// One person enters a rate, someone else approves it; only approved rates are used, and a newer rate never changes an
// approved document. Base currency = the project currency (ETB).
// Scope (migration 20261231000090_project_rates.sql): a rate is company-wide, or for one project only (e.g. a rate fixed
// in its contract). A project's approved rate overrides the company rate for that project's POs and quotations.
import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import type { Project } from '../../lib/contract';
import { useAsync, useLookups } from '../../lib/hooks';
import { check, supabase } from '../../lib/supabase';
import { date, dateTime } from '../../lib/format';
import { COMMON_CURRENCIES, FX_SOURCE_LABELS, FX_STATUS_LABELS, type FxRate, type FxSource } from '../../lib/contract-setup-data';
import { Badge, Card, DataTable, ErrorBanner, Field, FilterBar, FilterSelect, Modal, Page, ReasonModal, toast, useBusy } from '../../components/ui';
import { FX_TONE, canApproveRates, canEnterRates, loadRates, rateText, sdRpc } from '../../components/setupdata/data';
import '../../components/setupdata/setupdata.css';

const today = () => new Date().toISOString().slice(0, 10);

export function ExchangeRates() {
  const auth = useAuth();
  const role = auth.profile?.role;
  const me = auth.profile?.id;
  const lk = useLookups(useProjectId());
  const q = useAsync(loadRates, [], { key: 'fx-rates' });
  const [adding, setAdding] = useState(false);
  const [rejecting, setRejecting] = useState<FxRate | null>(null);
  const [cur, setCur] = useState('');
  // '' = all rates, 'company' = company-wide only, else a project id (its own rates plus the company rates it falls back to).
  const [scope, setScope] = useState('');
  const { busy, error, run } = useBusy();
  const all = q.data ?? [];
  const projects = auth.projects;
  const projectOf = (id: string | null) => (id ? projects.find((p) => p.id === id) : undefined);
  const scopeText = (r: FxRate) => (r.project_id ? (projectOf(r.project_id)?.code ?? L('Project')) : L('Company-wide'));
  const rows = all.filter((r) => !scope || (scope === 'company' ? !r.project_id : !r.project_id || r.project_id === scope));

  // Rates in use: per currency the latest approved rate; for a project its own rate wins over the company rate.
  const latest = useMemo(() => {
    const newer = (r: FxRate, o?: FxRate) => !o || r.effective_date > o.effective_date || (r.effective_date === o.effective_date && (r.approved_at ?? '') > (o.approved_at ?? ''));
    const company = new Map<string, FxRate>(), own = new Map<string, FxRate>();
    for (const r of rows) if (r.status === 'approved') {
      const k = r.project_id ? `${r.project_id}/${r.quote_currency}/${r.base_currency}` : `${r.quote_currency}/${r.base_currency}`;
      const m = r.project_id ? own : company;
      if (newer(r, m.get(k))) m.set(k, r);
    }
    let out: FxRate[];
    if (scope && scope !== 'company') {
      const byCur = new Map<string, FxRate>();
      for (const r of company.values()) byCur.set(r.quote_currency, r);
      for (const r of own.values()) byCur.set(r.quote_currency, r);
      out = [...byCur.values()];
    } else out = [...company.values(), ...own.values()];
    return out.sort((a, b) => a.quote_currency.localeCompare(b.quote_currency) || (a.project_id ? 1 : 0) - (b.project_id ? 1 : 0));
  }, [rows, scope]);
  const waiting = rows.filter((r) => r.status === 'pending');
  const currencies = [...new Set(rows.map((r) => r.quote_currency))].sort();
  const history = rows.filter((r) => r.status !== 'pending' && (!cur || r.quote_currency === cur));
  const scopeOptions = [{ value: 'company', label: L('Company-wide') }, ...projects.map((p) => ({ value: p.id, label: `${p.code} · ${p.name}` }))];
  const scopeCol = { key: 'scope', label: 'Scope', value: (r: FxRate) => scopeText(r),
    render: (r: FxRate) => (r.project_id ? <Badge tone="info" label={scopeText(r)} icon={null} /> : <span className="muted">{L('Company-wide')}</span>) };

  const approve = (r: FxRate) => void run(async () => {
    await sdRpc('fx_rate_action', { id: r.id, action: 'approve' });
    toast.success(`${r.quote_currency} rate approved`);
    await q.reload();
  });
  const withdraw = (r: FxRate) => void run(async () => {
    await sdRpc('fx_rate_action', { id: r.id, action: 'withdraw' });
    toast.success(L('Rate withdrawn'));
    await q.reload();
  });

  return (
    <Page title="Exchange rates" subtitle="Rates used for purchases and quotations in a foreign currency. A rate is used once someone other than the person who entered it approves it."
      actions={canEnterRates(role) ? <button className="primary" onClick={() => setAdding(true)}><Plus size={16} aria-hidden />{L('Add rate')}</button> : undefined}>
      <ErrorBanner error={q.error ?? error} onRetry={q.reload} />

      {projects.length > 0 && (
        <FilterBar>
          <FilterSelect label="Scope" value={scope} onChange={setScope} options={scopeOptions} allLabel={L('Company and project rates')} />
        </FilterBar>
      )}
      <p className="muted small">{L('A project rate (for example a rate fixed in the contract) overrides the company rate for that project only.')}</p>

      <Card title="Rates in use" sub="The latest approved rate of each currency. Documents keep the rate they were made with.">
        {latest.length === 0
          ? <p className="muted">{L('No approved rates yet. Add today’s rate from the National Bank or your bank, then ask finance or a manager to approve it.')}</p>
          : (
            <div className="fx-tiles">
              {latest.map((r) => (
                <div key={r.id} className="fx-tile">
                  <div className="fx-pair">{r.quote_currency}</div>
                  <div className="fx-rate">{rateText(r.quote_currency, r.rate, r.base_currency)}</div>
                  <div className="muted small">{date(r.effective_date)} · {FX_SOURCE_LABELS[r.source]}</div>
                  <div className="small">{r.project_id ? <Badge tone="info" label={`${L('Project rate')} · ${scopeText(r)}`} icon={null} /> : <span className="muted">{L('Company-wide')}</span>}</div>
                </div>
              ))}
            </div>
          )}
      </Card>

      {waiting.length > 0 && (
        <Card title={`Waiting for approval (${waiting.length})`} flush>
          <DataTable rows={waiting} rowKey={(r) => r.id}
            columns={[
              { key: 'pair', label: 'Rate', id: true, render: (r) => rateText(r.quote_currency, r.rate, r.base_currency) },
              scopeCol,
              { key: 'effective_date', label: 'Date', render: (r) => date(r.effective_date) },
              { key: 'source', label: 'Source', render: (r) => <span>{FX_SOURCE_LABELS[r.source]}{r.source_ref && <span className="muted"> · {r.source_ref}</span>}</span> },
              { key: 'by', label: 'Entered by', value: (r) => lk.data?.person(r.entered_by) },
              { key: 'act', label: '', align: 'right', render: (r) => (
                <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                  {r.entered_by === me
                    ? <><span className="muted small">{L('Needs another person')}</span><button className="small" disabled={busy} onClick={() => withdraw(r)}>{L('Withdraw')}</button></>
                    : canApproveRates(role) && <>
                      <button className="small" disabled={busy} onClick={() => setRejecting(r)}>{L('Reject')}</button>
                      <button className="small primary" disabled={busy} onClick={() => approve(r)}>{L('Approve')}</button>
                    </>}
                </span>
              ) },
            ]} />
        </Card>
      )}

      <Card title="History" flush actions={currencies.length > 1 ? (
        <FilterBar>
          <FilterSelect label="Currency" value={cur} onChange={setCur} options={currencies.map((c) => ({ value: c, label: c }))} />
        </FilterBar>
      ) : undefined}>
        <DataTable rows={history} rowKey={(r) => r.id} loading={!q.data} exportName="exchange-rates"
          empty={{ title: 'No rates yet', body: 'Approved and rejected rates are kept here.' }}
          columns={[
            { key: 'pair', label: 'Rate', id: true, value: (r) => `${r.quote_currency} ${r.rate}`, render: (r) => rateText(r.quote_currency, r.rate, r.base_currency) },
            scopeCol,
            { key: 'effective_date', label: 'Date', value: (r) => r.effective_date, render: (r) => date(r.effective_date) },
            { key: 'source', label: 'Source', value: (r) => FX_SOURCE_LABELS[r.source] },
            { key: 'status', label: 'Status', value: (r) => r.status,
              render: (r) => <span><Badge tone={FX_TONE[r.status]} label={FX_STATUS_LABELS[r.status]} icon={null} />{r.decision_note && <span className="muted small"> {r.decision_note}</span>}</span> },
            { key: 'approved', label: 'Decided by', value: (r) => lk.data?.person(r.approved_by),
              render: (r) => <span>{lk.data?.person(r.approved_by)}<div className="muted small">{dateTime(r.approved_at)}</div></span> },
          ]} />
      </Card>

      <MaxAge canEdit={role === 'admin' || role === 'manager'} />

      {adding && <AddRate projects={projects} initialScope={scope && scope !== 'company' ? scope : ''} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); void q.reload(); }} />}
      {rejecting && (
        <ReasonModal title={`Reject the ${rejecting.quote_currency} rate`} confirm="Reject" danger onClose={() => setRejecting(null)}
          onSubmit={async (note) => { await sdRpc('fx_rate_action', { id: rejecting.id, action: 'reject', note }); toast.success(L('Rate rejected')); await q.reload(); }} />
      )}
    </Page>
  );
}

function AddRate({ projects, initialScope, onClose, onSaved }: { projects: Project[]; initialScope: string; onClose: () => void; onSaved: () => void }) {
  const [projectId, setProjectId] = useState(initialScope);
  const base = (projects.find((p) => p.id === projectId)?.currency ?? 'ETB').toUpperCase();
  const [quote, setQuote] = useState('USD');
  const [rate, setRate] = useState('');
  const [day, setDay] = useState(today());
  const [source, setSource] = useState<FxSource>('nbe');
  const [ref, setRef] = useState('');
  const { busy, error, run } = useBusy();
  const code = quote.trim().toUpperCase();
  const valid = /^[A-Z]{3}$/.test(code) && code !== base && Number(rate) > 0 && day <= today();
  const save = () => void run(async () => {
    await sdRpc('save_fx_rate', { project_id: projectId || null, ...(projectId ? {} : { base_currency: base }), quote_currency: code, rate: Number(rate),
      effective_date: day, source, source_ref: ref.trim() || undefined });
    toast.success(L('Rate saved — waiting for approval'));
    onSaved();
  });
  return (
    <Modal title="Add exchange rate" onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !valid} onClick={save}>{busy && <span className="spinner" />}Save</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        {projects.length > 0 && (
          <Field label="Scope" wide hint={projectId ? L('Used only for this project, instead of the company rate') : L('Used for every project without its own rate')}>
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">{L('Company-wide')}</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
            </select>
          </Field>
        )}
        <Field label="Currency" required hint="3-letter code">
          <input list="fx-currencies" value={quote} maxLength={3} onChange={(e) => setQuote(e.target.value.toUpperCase())} />
          <datalist id="fx-currencies">{COMMON_CURRENCIES.map((c) => <option key={c} value={c} />)}</datalist>
        </Field>
        <Field label={base === 'ETB' ? 'ETB for 1 unit' : `${base} ${L('for 1 unit')}`} required hint={valid ? rateText(code, Number(rate), base) : 'e.g. 120.50'}>
          <input type="number" min="0" step="0.0001" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} />
        </Field>
        <Field label="Rate date" required error={day > today() ? 'The date cannot be in the future' : null}>
          <input type="date" value={day} max={today()} onChange={(e) => setDay(e.target.value)} />
        </Field>
        <Field label="Source">
          <select value={source} onChange={(e) => setSource(e.target.value as FxSource)}>
            {Object.entries(FX_SOURCE_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        <Field label="Reference" wide hint="Bank name, notice number or contract clause"><input value={ref} onChange={(e) => setRef(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

/** app_settings.fx_max_age_days — older rates get a warning when a PO is approved. */
function MaxAge({ canEdit }: { canEdit: boolean }) {
  const q = useAsync(async () => (check(await supabase.from('app_settings').select('fx_max_age_days').eq('id', 1).maybeSingle()) as { fx_max_age_days: number } | null)?.fx_max_age_days ?? 7,
    [], { key: 'fx-max-age' });
  const [val, setVal] = useState<string | null>(null);
  const { busy, error, run } = useBusy();
  const shown = val ?? String(q.data ?? 7);
  const save = () => void run(async () => {
    check(await supabase.from('app_settings').update({ fx_max_age_days: Number(shown) }).eq('id', 1));
    toast.success(L('Saved'));
    setVal(null);
    await q.reload();
  });
  return (
    <Card title="Rate age warning" sub="When a purchase order is approved with a rate older than this, the approver is warned and the PO history notes it.">
      <ErrorBanner error={error} />
      <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
        <Field label="Warn after (days)"><input type="number" min="0" max="365" style={{ width: 110 }} value={shown} disabled={!canEdit} onChange={(e) => setVal(e.target.value)} /></Field>
        {canEdit && <button disabled={busy || val === null || !(Number(shown) >= 0 && Number(shown) <= 365)} onClick={save}>{L('Save')}</button>}
      </div>
    </Card>
  );
}
