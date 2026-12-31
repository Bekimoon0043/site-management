import { L } from '../../lib/i18n';
// /setup/cost-codes — the cost-code tree (spec M05, migration 20261231000080_setup_data.sql).
// Company list (managers, admins) plus each project's own codes (office engineers, coordinators, managers, admins).
// Codes are assigned to BoQ items; budget lines, PO lines and cost entries then take the code of their BoQ item.
// "Cost by code" sums budget, committed and actual for each code including its sub-codes (price roles only).
import { useMemo, useState } from 'react';
import { CornerDownRight, Copy, Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { money } from '../../lib/format';
import {
  COST_CODE_KIND_LABELS, COST_CODE_MAX_LEVEL, COST_CODE_PATTERN, COST_CODE_TEMPLATES, costCodeTree, type CostCode, type CostCodeKind,
} from '../../lib/contract-setup-data';
import { Badge, Card, DataTable, Empty, ErrorBanner, Field, Modal, Page, Tabs, confirm, toast, useBusy, useHashTab } from '../../components/ui';
import { type BoqLite, canEditCodes, loadBoqItems, loadCostCodes, loadRollup, sdRpc } from '../../components/setupdata/data';
import '../../components/setupdata/setupdata.css';

type TabKey = 'codes' | 'assign' | 'cost';
type Scope = 'company' | 'project';

const indent = (depth: number) => ({ paddingLeft: depth * 18 });

export function CostCodes() {
  const auth = useAuth();
  const projectId = useProjectId();
  const role = auth.profile?.role;
  const project = auth.projects.find((p) => p.id === projectId);
  const [tab, setTab] = useHashTab<TabKey>(['codes', 'assign', 'cost'], 'codes');
  const [scope, setScope] = useState<Scope>(projectId ? 'project' : 'company');
  const q = useAsync(() => loadCostCodes(projectId || null), [projectId], { key: 'cost-codes' });
  const codes = q.data ?? [];
  const tabs = [
    { key: 'codes' as const, label: 'Code list' },
    ...(projectId ? [{ key: 'assign' as const, label: 'Assign to BoQ' }] : []),
    ...(projectId && auth.canSeePrices ? [{ key: 'cost' as const, label: 'Cost by code' }] : []),
  ];
  const current = tabs.some((t) => t.key === tab) ? tab : 'codes';

  return (
    <Page title="Cost codes" subtitle="One code list for budgets, orders and actual cost, so every birr can be traced to the same heading">
      <Tabs tabs={tabs} value={current} onChange={setTab} />
      <ErrorBanner error={q.error} onRetry={q.reload} />
      {current === 'codes' && (
        <CodeList codes={codes} scope={projectId ? scope : 'company'} onScope={projectId ? setScope : undefined} projectId={projectId}
          projectCode={project?.code} canEdit={canEditCodes(role, projectId && scope === 'project' ? 'project' : 'company')}
          loading={!q.data} reload={q.reload} />
      )}
      {current === 'assign' && projectId && <AssignBoq codes={codes} projectId={projectId} canEdit={canEditCodes(role, 'project')} />}
      {current === 'cost' && projectId && <CostByCode projectId={projectId} />}
    </Page>
  );
}

function CodeList({ codes, scope, onScope, projectId, projectCode, canEdit, loading, reload }: {
  codes: CostCode[]; scope: Scope; onScope?: (s: Scope) => void; projectId: string; projectCode?: string; canEdit: boolean;
  loading: boolean; reload: () => void;
}) {
  const list = useMemo(() => costCodeTree(codes.filter((c) => (scope === 'company' ? c.project_id === null : c.project_id === projectId))), [codes, scope, projectId]);
  const [editing, setEditing] = useState<Partial<CostCode> | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const { busy, error, run } = useBusy();
  const rows = showInactive ? list : list.filter((c) => c.is_active);
  const inactive = list.length - list.filter((c) => c.is_active).length;
  const target = scope === 'company' ? null : projectId;

  const copyTemplate = (template: 'ethiopian_building' | 'company') => void run(async () => {
    const r = await sdRpc('copy_cost_code_template', { project_id: target, template });
    toast.success(`${String(r.added ?? 0)} codes added${r.skipped ? `, ${String(r.skipped)} already there` : ''}`);
    reload();
  });
  const remove = (c: CostCode) => void run(async () => {
    if (!(await confirm({ title: `Remove ${c.code}?`, body: 'A code that is already used, or has sub-codes, is made inactive instead so past records keep it.', confirm: 'Remove', danger: true }))) return;
    const r = await sdRpc('remove_cost_code', { id: c.id });
    toast.success(r.deactivated ? `${c.code} is in use — made inactive` : `${c.code} removed`);
    reload();
  });
  const reactivate = (c: CostCode) => void run(async () => {
    await sdRpc('set_cost_code_active', { id: c.id, active: true });
    toast.success(`${c.code} is active again`);
    reload();
  });

  return (
    <Card flush title={scope === 'company' ? 'Company codes' : `${projectCode ?? 'Project'} codes`}
      sub={scope === 'company' ? 'Used by every project. Projects can add their own codes too.' : 'Codes only this project uses. Company codes are available as well.'}
      actions={
        <span className="row" style={{ gap: 8, alignItems: 'center' }}>
          {onScope && (
            <Tabs variant="segmented" label="Which list" value={scope} onChange={onScope}
              tabs={[{ key: 'project', label: projectCode ?? 'Project' }, { key: 'company', label: 'Company' }]} />
          )}
          {canEdit && list.length > 0 && <button onClick={() => copyTemplate('ethiopian_building')} disabled={busy}><Copy size={15} aria-hidden />{L('Add template codes')}</button>}
          {canEdit && <button className="primary" onClick={() => setEditing({ project_id: target, kind: 'mixed' })}><Plus size={16} aria-hidden />{L('Add code')}</button>}
        </span>
      }>
      <ErrorBanner error={error} />
      {list.length === 0 && !loading ? (
        <Empty title={scope === 'company' ? 'No company codes yet' : 'This project has no codes of its own'}>
          {canEdit ? (
            <span className="stack" style={{ alignItems: 'center' }}>
              <span>{L('Start from the standard list for building works, then rename or add codes as you need.')}</span>
              <span className="row" style={{ gap: 8 }}>
                <button className="primary" disabled={busy} onClick={() => copyTemplate('ethiopian_building')}>Use the template ({COST_CODE_TEMPLATES.ethiopian_building})</button>
                {scope === 'project' && codes.some((c) => c.project_id === null) && <button disabled={busy} onClick={() => copyTemplate('company')}>{L('Copy the company list')}</button>}
              </span>
            </span>
          ) : scope === 'project' ? 'The company codes can be used on this project.' : 'Ask a manager to set up the company code list.'}
        </Empty>
      ) : (
        <DataTable rows={rows} rowKey={(r) => r.id} loading={loading} pageSize={500} exportName="cost-codes"
          toolbar={inactive > 0 ? <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />Show {inactive} inactive</label> : undefined}
          columns={[
            { key: 'code', label: 'Code', id: true, sortable: false, value: (r) => r.code,
              render: (r) => <span style={indent(r.depth)} className={r.depth ? 'cc-child' : 'cc-root'}>{r.depth > 0 && <CornerDownRight size={13} aria-hidden className="muted" />} {r.code}</span> },
            { key: 'name', label: 'Name', sortable: false, value: (r) => r.name },
            { key: 'kind', label: 'Type', sortable: false, value: (r) => COST_CODE_KIND_LABELS[r.kind] },
            { key: 'active', label: 'Status', sortable: false, value: (r) => (r.is_active ? 'Active' : 'Inactive'),
              render: (r) => (r.is_active ? <span className="muted small">{L('Active')}</span> : <Badge tone="neutral" label="Inactive" icon={null} />) },
            ...(canEdit ? [{ key: 'act', label: '', align: 'right' as const, sortable: false, noExport: true, render: (r: CostCode & { depth: number }) => (
              <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                {r.is_active ? <>
                  {r.level < COST_CODE_MAX_LEVEL && <button className="small" onClick={() => setEditing({ project_id: target, parent_id: r.id, kind: r.kind, code: `${r.code}.` })}>{L('Add sub-code')}</button>}
                  <button className="small" onClick={() => setEditing(r)}>{L('Edit')}</button>
                  <button className="small" disabled={busy} onClick={() => remove(r)}>{L('Remove')}</button>
                </> : <button className="small" disabled={busy} onClick={() => reactivate(r)}>{L('Reactivate')}</button>}
              </span>
            ) }] : []),
          ]} />
      )}
      {editing && <EditCode code={editing} all={list} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(); }} />}
    </Card>
  );
}

function EditCode({ code, all, onClose, onSaved }: { code: Partial<CostCode>; all: (CostCode & { depth: number })[]; onClose: () => void; onSaved: () => void }) {
  const [c, setC] = useState(code.code ?? '');
  const [name, setName] = useState(code.name ?? '');
  const [parent, setParent] = useState(code.parent_id ?? '');
  const [kind, setKind] = useState<CostCodeKind>(code.kind ?? 'mixed');
  const { busy, error, run } = useBusy();
  // A code cannot move under itself or its own sub-codes.
  const blocked = useMemo(() => {
    const s = new Set<string>();
    if (!code.id) return s;
    s.add(code.id);
    let grew = true;
    while (grew) { grew = false; for (const x of all) if (x.parent_id && s.has(x.parent_id) && !s.has(x.id)) { s.add(x.id); grew = true; } }
    return s;
  }, [all, code.id]);
  const parents = all.filter((x) => x.is_active && !blocked.has(x.id) && x.level < COST_CODE_MAX_LEVEL);
  const codeErr = c && !COST_CODE_PATTERN.test(c.trim()) ? 'Letters, digits, dots or dashes, up to 20 characters' : null;
  const dup = all.some((x) => x.code === c.trim() && x.id !== code.id) ? `Code ${c.trim()} already exists` : null;
  const save = () => void run(async () => {
    await sdRpc('save_cost_code', { id: code.id, project_id: code.project_id ?? null, code: c.trim(), name: name.trim(), parent_id: parent || null, kind });
    toast.success(code.id ? 'Cost code saved' : `Cost code ${c.trim()} added`);
    onSaved();
  });
  return (
    <Modal title={code.id ? `Edit ${code.code}` : 'Add cost code'} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !c.trim() || !name.trim() || !!codeErr || !!dup} onClick={save}>{busy && <span className="spinner" />}Save</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label="Code" required error={codeErr ?? dup} hint="e.g. 03.20"><input autoFocus value={c} onChange={(e) => setC(e.target.value)} /></Field>
        <Field label="Type">
          <select value={kind} onChange={(e) => setKind(e.target.value as CostCodeKind)}>
            {Object.entries(COST_CODE_KIND_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        <Field label="Name" required wide><input value={name} onChange={(e) => setName(e.target.value)} placeholder={L('e.g. Structural concrete')} /></Field>
        <Field label="Under" wide hint="Leave empty for a main heading">
          <select value={parent} onChange={(e) => setParent(e.target.value)}>
            <option value="">{L('— Main heading —')}</option>
            {parents.map((x) => <option key={x.id} value={x.id}>{'\u00a0\u00a0'.repeat(x.depth)}{x.code} {x.name}</option>)}
          </select>
        </Field>
      </div>
    </Modal>
  );
}

function AssignBoq({ codes, projectId, canEdit }: { codes: CostCode[]; projectId: string; canEdit: boolean }) {
  const boq = useAsync(() => loadBoqItems(projectId), [projectId], { key: 'boq-cost-codes' });
  const tree = useMemo(() => costCodeTree(codes.filter((c) => c.is_active)), [codes]);
  const byId = useMemo(() => new Map(codes.map((c) => [c.id, c])), [codes]);
  const [code, setCode] = useState('');
  const [prefix, setPrefix] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const [onlyMissing, setOnlyMissing] = useState(false);
  const { busy, error, run } = useBusy();
  const items = boq.data ?? [];
  const missing = items.filter((b) => !b.cost_code_id).length;
  const rows = onlyMissing ? items.filter((b) => !b.cost_code_id) : items;
  const sections = useMemo(() => [...new Set(items.map((b) => b.item_no.split(/[.\s-]/)[0]).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })), [items]);

  const assign = (ids: string[] | null, clear?: () => void) => void run(async () => {
    const r = await sdRpc('assign_cost_code', { project_id: projectId, cost_code_id: code || null, ...(ids ? { boq_item_ids: ids } : { item_no_prefix: prefix }), overwrite: overwrite || !code });
    toast.success(`${String(r.items ?? 0)} BoQ items updated`);
    clear?.();
    boq.reload();
  });
  const label = (id: string | null) => { const c = id ? byId.get(id) : null; return c ? `${c.code} ${c.name}` : ''; };

  if (!canEdit) return <Card><p className="muted">Office engineers, coordinators and managers assign cost codes to the BoQ.</p></Card>;
  return (
    <>
      <Card title="Assign a cost code" sub={`${missing} of ${items.length} BoQ items have no cost code yet. New budget lines, order lines and costs take the code of their BoQ item.`}>
        <ErrorBanner error={error ?? boq.error} />
        <div className="form-grid">
          <Field label="Cost code" wide>
            <select value={code} onChange={(e) => setCode(e.target.value)}>
              <option value="">{L('— Remove the code —')}</option>
              {tree.map((x) => <option key={x.id} value={x.id}>{'\u00a0\u00a0'.repeat(x.depth)}{x.code} {x.name}</option>)}
            </select>
          </Field>
          <Field label="Whole BoQ section" hint="All items whose number starts with this">
            <span className="row" style={{ gap: 6 }}>
              <input list="boq-sections" value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder={L('e.g. 3.')} style={{ width: 120 }} />
              <datalist id="boq-sections">{sections.map((s) => <option key={s} value={`${s}.`} />)}</datalist>
              <button disabled={busy || !prefix.trim()} onClick={() => assign(null)}>{L('Apply to section')}</button>
            </span>
          </Field>
          <Field label="Items that already have a code" check>
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /> {L('Replace their code too')}
          </Field>
        </div>
      </Card>
      <Card flush>
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!boq.data} selectable pageSize={200} exportName="boq-cost-codes"
          toolbar={<label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={onlyMissing} onChange={(e) => setOnlyMissing(e.target.checked)} />Only items without a code ({missing})</label>}
          bulkActions={(sel, clear) => <button className="primary small" disabled={busy} onClick={() => assign(sel.map((s) => s.id), clear)}>{code ? 'Assign the code' : 'Remove the code'} to {sel.length}</button>}
          empty={{ title: 'No BoQ items', body: 'Import the BoQ first (Planning → Import BoQ).' }}
          columns={[
            { key: 'item_no', label: 'Item', id: true, value: (r: BoqLite) => r.item_no },
            { key: 'description', label: 'Description', value: (r: BoqLite) => r.description },
            { key: 'unit', label: 'Unit', value: (r: BoqLite) => r.unit },
            { key: 'code', label: 'Cost code', value: (r: BoqLite) => label(r.cost_code_id),
              render: (r: BoqLite) => (r.cost_code_id ? label(r.cost_code_id) : <span className="muted">{L('None')}</span>) },
          ]} />
      </Card>
    </>
  );
}

function CostByCode({ projectId }: { projectId: string }) {
  const auth = useAuth();
  const currency = auth.projects.find((p) => p.id === projectId)?.currency ?? 'ETB';
  const q = useAsync(() => loadRollup(projectId), [projectId], { key: 'cost-code-rollup' });
  const [level, setLevel] = useState(1);
  const all = q.data ?? [];
  const coded = useMemo(() => costCodeTree(all.filter((r) => r.cost_code_id).map((r) => ({ ...r, id: r.cost_code_id as string, code: r.code ?? '', sort_order: 0 }))), [all]);
  // Hide codes with nothing recorded, and those below the chosen depth.
  const rows = coded.filter((r) => r.depth < level && (r.budget || r.committed || r.actual));
  const none = all.find((r) => !r.cost_code_id);
  const total = coded.filter((r) => r.depth === 0).reduce((s, r) => ({ b: s.b + r.budget, c: s.c + r.committed, a: s.a + r.actual }), { b: 0, c: 0, a: 0 });
  const m = (v: number) => money(v, currency);
  return (
    <Card flush title="Budget, committed and actual by cost code" sub="Each heading includes its sub-codes. Committed = approved purchase orders (excl. VAT)."
      actions={<Tabs variant="segmented" label="Depth" value={String(level) as '1' | '2' | '3'} onChange={(v) => setLevel(Number(v))}
        tabs={[{ key: '1', label: 'Headings' }, { key: '2', label: '2 levels' }, { key: '3', label: '3 levels' }]} />}>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <DataTable rows={rows} rowKey={(r) => r.id} loading={!q.data} pageSize={500} exportName="cost-by-code"
        empty={{ title: 'Nothing recorded by cost code yet', body: 'Assign cost codes to the BoQ; budgets, orders and costs then appear here.' }}
        footer={none && (none.budget || none.committed || none.actual) ? (
          <div className="muted small cc-none">Without a cost code: budget {m(none.budget)} · committed {m(none.committed)} · actual {m(none.actual)} — assign codes on the “Assign to BoQ” tab.</div>
        ) : undefined}
        columns={[
          { key: 'code', label: 'Code', id: true, sortable: false, value: (r) => r.code,
            render: (r) => <span style={indent(r.depth)} className={r.depth ? 'cc-child' : 'cc-root'}>{r.code} <span className="muted">{r.name}</span></span> },
          { key: 'budget', label: `Budget (${currency})`, align: 'right', sortable: false, value: (r) => r.budget, render: (r) => money(r.budget, '').trim() },
          { key: 'committed', label: 'Committed', align: 'right', sortable: false, value: (r) => r.committed, render: (r) => money(r.committed, '').trim() },
          { key: 'actual', label: 'Actual', align: 'right', sortable: false, value: (r) => r.actual, render: (r) => money(r.actual, '').trim() },
          { key: 'remaining', label: 'Budget left', align: 'right', sortable: false, value: (r) => r.remaining,
            render: (r) => <span className={r.remaining < 0 ? 'cc-over' : undefined}>{money(r.remaining, '').trim()}</span> },
        ]} />
      {rows.length > 0 && <div className="cc-total small"><b>All codes:</b> budget {m(total.b)} · committed {m(total.c)} · actual {m(total.a)}</div>}
    </Card>
  );
}
