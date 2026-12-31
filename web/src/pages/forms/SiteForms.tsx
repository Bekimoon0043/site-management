// /forms — site forms: fill any published form (safety walks, scaffold tags, pre-pour checks, company forms),
// the register of filled entries (approve / return, CSV export) and the form builder. Migration 20261223000051_site_forms.sql.
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ClipboardList, Download, Pencil, Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { dateTime } from '../../lib/format';
import { supabase } from '../../lib/supabase';
import {
  FORM_CATEGORY_LABELS, FORM_ROLES, FORM_STATUS_LABELS, checkAnswers, type FormAnswers, type FormSchema, type FormSubmission,
  type FormSubmissionStatus, type FormTemplate,
} from '../../lib/contract-forms';
import { Badge, Banner, Card, DataTable, Empty, ErrorBanner, Field, Modal, Page, Tabs, toast, useBusy, useHashTab, type Tone } from '../../components/ui';
import { FormBuilder } from '../../components/forms/FormBuilder';
import { FormFill } from '../../components/forms/FormRenderer';
import { downloadText, formsRpc, loadSubmissions, loadTemplates, loadVersion, loadVersions, submissionsCsv } from '../../components/forms/data';

import { L } from '../../lib/i18n';
const TABS = ['fill', 'entries', 'templates'] as const;
export const ENTRY_TONE: Record<FormSubmissionStatus, Tone> = { recorded: 'success', submitted: 'warning', approved: 'success', returned: 'danger' };
const has = (role: string | null | undefined, list: readonly string[]) => !!role && list.includes(role);

export function SiteForms() {
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const canBuild = has(role, FORM_ROLES.buildProject);
  const [tab, setTab] = useHashTab(TABS, 'fill');
  const tq = useAsync(() => loadTemplates(projectId), [projectId], { key: 'form-templates' });
  const sq = useAsync(() => loadSubmissions(projectId), [projectId], { key: 'form-submissions' });
  const [filling, setFilling] = useState<{ tpl: FormTemplate; entry?: FormSubmission } | null>(null);
  const [editing, setEditing] = useState<FormTemplate | 'new' | null>(null);
  const templates = tq.data ?? [];

  if (editing) {
    return (
      <Page title={editing === 'new' ? L("New form") : `${L("Edit")} ${editing.name}`} breadcrumbs={[{ label: L("Site forms"), to: '/forms#templates' }, { label: editing === 'new' ? 'New form' : editing.code }]}>
        <FormBuilder template={editing === 'new' ? null : editing} projectId={projectId} companyWide={has(role, FORM_ROLES.buildCompany)}
          onCancel={() => setEditing(null)} onDone={() => { setEditing(null); tq.reload(); setTab('templates'); }} />
      </Page>
    );
  }
  return (
    <Page title={L("Site forms")} subtitle={L("Checklists and inspections filled on site — offline on the phone, here on the web")}
      actions={canBuild ? <button onClick={() => setEditing('new')}><Plus size={16} aria-hidden />{L("New form")}</button> : undefined}>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'fill', label: L("Fill a form") }, { key: 'entries', label: L("Filled forms") }, ...(canBuild ? [{ key: 'templates' as const, label: L("Form templates") }] : [])]} />
      <div className="mt-3">
        <ErrorBanner error={tq.error ?? sq.error} onRetry={() => { tq.reload(); sq.reload(); }} />
        {tab === 'fill' ? <FillList templates={templates.filter((t) => t.status === 'published')} loading={!tq.data} onPick={(tpl) => setFilling({ tpl })} />
          : tab === 'entries' ? <Entries rows={sq.data} templates={templates} onCorrect={(entry) => { const tpl = templates.find((t) => t.id === entry.template_id); if (tpl) setFilling({ tpl, entry }); }} />
          : <Templates rows={templates} loading={!tq.data} onEdit={setEditing} reload={tq.reload} />}
      </div>
      {filling && <FillModal tpl={filling.tpl} entry={filling.entry} projectId={projectId} onClose={() => setFilling(null)} onSaved={() => { setFilling(null); sq.reload(); setTab('entries'); }} />}
    </Page>
  );
}

function FillList({ templates, loading, onPick }: { templates: FormTemplate[]; loading: boolean; onPick: (t: FormTemplate) => void }) {
  if (!loading && !templates.length) return <Empty title={L("No published forms")}>{L("Ask the coordinator to publish a form under Form templates.")}</Empty>;
  const groups = [...new Set(templates.map((t) => t.category))];
  return (
    <div className="stack">
      {groups.map((g) => (
        <Card key={g} title={L(FORM_CATEGORY_LABELS[g])}>
          <div className="choice-cards">
            {templates.filter((t) => t.category === g).map((t) => (
              <button key={t.id} className="choice-card" onClick={() => onPick(t)}>
                <strong><ClipboardList size={16} aria-hidden />{t.name}</strong>
                <span className="muted">{t.description ?? `${t.code}${t.needs_approval ? ' · needs approval' : ''}`}</span>
              </button>
            ))}
          </div>
        </Card>
      ))}
    </div>
  );
}

function FillModal({ tpl, entry, projectId, onClose, onSaved }: { tpl: FormTemplate; entry?: FormSubmission; projectId: string; onClose: () => void; onSaved: () => void }) {
  const version = entry?.version ?? tpl.current_version;
  const vq = useAsync(() => loadVersion(tpl.id, version), [tpl.id, version], { key: 'form-version' });
  const [id] = useState(() => entry?.id ?? crypto.randomUUID());
  const [answers, setAnswers] = useState<FormAnswers>(entry?.answers ?? {});
  const [location, setLocation] = useState(entry?.location_text ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { busy, error, run } = useBusy();
  const submit = (schema: FormSchema) => void run(async () => {
    const { count } = await supabase.from('attachments').select('id', { count: 'exact', head: true }).eq('entity_id', id).is('deleted_at', null);
    const e = checkAnswers(schema, answers, () => count ?? 0);
    setErrors(e);
    if (Object.keys(e).length) throw new Error(`${Object.keys(e).length} answer${Object.keys(e).length === 1 ? ' needs' : 's need'} attention`);
    const r = await formsRpc('submit_form', { id, project_id: projectId, template_id: tpl.id, version, answers, location_text: location || undefined });
    toast.success(`${String(r.number)} ${r.status === 'submitted' ? L("sent for approval") : L("recorded")}${r.has_failures ? ` — ${L("failed items reported to the coordinator")}` : ''}`);
    onSaved();
  });
  return (
    <Modal size="lg" title={`${tpl.name}${entry ? ` · ${entry.number}` : ''}`} subtitle={tpl.description ?? undefined} onClose={onClose}
      footer={<><button onClick={onClose}>{L("Cancel")}</button><button className="primary" disabled={busy || !vq.data} onClick={() => vq.data && submit(vq.data.schema)}>{busy && <span className="spinner" />}{tpl.needs_approval ? L("Submit for approval") : L("Save")}</button></>}>
      <ErrorBanner error={error ?? vq.error} />
      {entry?.decision_comment && <Banner tone="warn">{L("Returned: “")}{entry.decision_comment}”</Banner>}
      <div className="form-grid mb-2"><Field label={L("Location / area")} wide><input value={location} onChange={(e) => setLocation(e.target.value)} placeholder={L("Block, level, grid…")} /></Field></div>
      {vq.data ? <FormFill schema={vq.data.schema} answers={answers} onChange={(next) => { setAnswers(next); setErrors((e) => { const k = Object.keys(e).filter((key) => next[key] === answers[key] && next[`${key}__note`] === answers[`${key}__note`]); return k.length === Object.keys(e).length ? e : Object.fromEntries(k.map((key) => [key, e[key]])); }); }} errors={errors} entryId={id} projectId={projectId} /> : null}
    </Modal>
  );
}

function Entries({ rows, templates, onCorrect }: { rows?: FormSubmission[]; templates: FormTemplate[]; onCorrect: (e: FormSubmission) => void }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const nav = useNavigate();
  const [tplId, setTplId] = useState('');
  const tname = useMemo(() => new Map(templates.map((t) => [t.id, t.name])), [templates]);
  const shown = (rows ?? []).filter((r) => !tplId || r.template_id === tplId);
  const { busy, error, run } = useBusy();
  const exportCsv = () => void run(async () => {
    if (!tplId) throw new Error('Choose a form to export');
    const versions = await loadVersions([tplId]);
    const csv = submissionsCsv(shown, new Map(versions.map((v) => [v.version, v.schema])), (u) => lk.data?.person(u) ?? '');
    downloadText(`${templates.find((t) => t.id === tplId)?.code ?? 'forms'}-entries.csv`, csv);
  });
  return (
    <Card flush title={L("Filled forms")} actions={<span className="row" style={{ gap: 8 }}>
      <select aria-label={L("Form")} value={tplId} onChange={(e) => setTplId(e.target.value)}>
        <option value="">{L("All forms")}</option>{templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
      <button className="small" disabled={busy || !tplId || !shown.length} title={tplId ? undefined : L("Choose a form first")} onClick={exportCsv}><Download size={14} aria-hidden />CSV</button>
    </span>}>
      <ErrorBanner error={error} />
      <DataTable rows={shown} rowKey={(r) => r.id} loading={!rows} onRowClick={(r) => nav(`/forms/entry/${r.id}`)}
        empty={{ title: L("No forms filled yet"), body: L("Fill a form from the first tab or from the phone — it works without network.") }}
        columns={[
          { key: 'number', label: L("No."), id: true },
          { key: 'form', label: L("Form"), value: (r) => tname.get(r.template_id) ?? '' },
          { key: 'submitted_at', label: L("Filled"), value: (r) => r.submitted_at, render: (r) => dateTime(r.submitted_at) },
          { key: 'by', label: L("By"), value: (r) => lk.data?.person(r.submitted_by) ?? '' },
          { key: 'location_text', label: L("Location"), value: (r) => r.location_text ?? '' },
          { key: 'fail', label: L("Failed items"), value: (r) => (r.has_failures ? 1 : 0), render: (r) => (r.has_failures ? <Badge tone="danger" label={L("Failed items")} icon={null} /> : '—') },
          { key: 'status', label: L("Status"), value: (r) => r.status, render: (r) => (
            <span className="row" style={{ gap: 6 }}><Badge tone={ENTRY_TONE[r.status]} label={L(FORM_STATUS_LABELS[r.status])} icon={null} />
              {r.status === 'returned' && r.submitted_by === auth.profile?.id && <button className="small" onClick={(e) => { e.stopPropagation(); onCorrect(r); }}><Pencil size={12} aria-hidden />{L("Correct")}</button>}</span>) },
        ]} />
    </Card>
  );
}

function Templates({ rows, loading, onEdit, reload }: { rows: FormTemplate[]; loading: boolean; onEdit: (t: FormTemplate) => void; reload: () => void }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const [archive, setArchive] = useState<FormTemplate | null>(null);
  const { busy, error, run } = useBusy();
  const canEdit = (t: FormTemplate) => (t.project_id == null ? has(role, FORM_ROLES.buildCompany) : has(role, FORM_ROLES.buildProject));
  return (
    <Card flush title={L("Form templates")} sub={L("Company forms are used on every project; project forms only here.")}>
      <ErrorBanner error={error} />
      <DataTable rows={rows} rowKey={(r) => r.id} loading={loading} onRowClick={(r) => (canEdit(r) ? onEdit(r) : undefined)}
        columns={[
          { key: 'code', label: L("Code"), id: true },
          { key: 'name', label: L("Name") },
          { key: 'category', label: L("Category"), value: (r) => L(FORM_CATEGORY_LABELS[r.category]) },
          { key: 'scope', label: L("Used on"), value: (r) => (r.project_id ? 'This project' : 'All projects') },
          { key: 'approval', label: L("Approval"), value: (r) => (r.needs_approval ? 'Yes' : 'No') },
          { key: 'version', label: L("Version"), align: 'right', value: (r) => r.current_version, render: (r) => (r.current_version ? `v${r.current_version}` : '—') },
          { key: 'status', label: L("Status"), value: (r) => r.status, render: (r) => <Badge tone={r.status === 'published' ? 'success' : r.status === 'draft' ? 'warning' : 'neutral'} label={r.status} icon={null} /> },
          { key: 'act', label: '', render: (r) => (canEdit(r) && r.status !== 'archived'
            ? <button className="small" onClick={(e) => { e.stopPropagation(); setArchive(r); }}>{L("Archive")}</button> : null) },
        ]} />
      {archive && (
        <Modal title={`${L("Archive")} ${archive.name}?`} onClose={() => setArchive(null)}
          footer={<><button onClick={() => setArchive(null)}>{L("Cancel")}</button><button className="danger" disabled={busy} onClick={() => void run(async () => {
            await formsRpc('save_form_template', { id: archive.id, project_id: archive.project_id, archive: true });
            toast.success(`${archive.name} ${L("archived")}`); setArchive(null); reload();
          })}>{L("Archive")}</button></>}>
          <p>{L("No new entries can be filled. Entries already filled stay in the register. Editing it later brings it back as a draft.")}</p>
        </Modal>
      )}
      <p className="muted small-text" style={{ padding: '0 var(--sp-4) var(--sp-3)' }}>{L("Need an inspection form? Start from")}{' '}<Link to="/forms#fill">{L("the starter forms")}</Link>{' '}{L("or click New form.")}</p>
    </Card>
  );
}
