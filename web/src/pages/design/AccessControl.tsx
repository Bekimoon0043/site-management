// /design/access — administrator only: who sees and does what in Design, per folder (by role and by person),
// which read-only modules external accounts (architect / consultant / supervisor) get, and the audit of every change.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { dateTime, humanize } from '../../lib/format';
import { ROLE_LABELS, isExternalRole, type AppRole } from '../../lib/contract';
import {
  DESIGN_LEVELS, EXTERNAL_MODULE_LABELS, LEVEL_HELP, LEVEL_LABELS,
  type DesignFolderRow, type DesignLevel, type ExternalModule,
} from '../../lib/contract-design';
import { Banner, Card, DataTable, Empty, ErrorBanner, Loading, Page, SearchInput, Tabs, toast, useBusy } from '../../components/ui';
import { designRpc, loadAccess, loadFolders } from '../../components/design/data';
import '../../components/design/design.css';

const GRANT_ROLES = (Object.keys(ROLE_LABELS) as AppRole[]).filter((r) => r !== 'admin' && r !== 'client');
type TabKey = 'people' | 'roles' | 'modules' | 'log' | 'help';

export function DesignAccess() {
  const projectId = useProjectId();
  const auth = useAuth();
  const [tab, setTab] = useState<TabKey>('people');
  const folders = useAsync(() => loadFolders(projectId), [projectId], { key: 'design-folders' });
  const q = useAsync(() => loadAccess(projectId), [projectId], { key: 'design-access' });
  const [filter, setFilter] = useState('');
  const [externalOnly, setExternalOnly] = useState(false);
  const { busy, run } = useBusy();
  const fs = (folders.data ?? []).filter((f) => !f.archived_at);
  const ordered = useMemo(() => {
    const out: (DesignFolderRow & { depth: number })[] = [];
    const walk = (parent: string | null, depth: number) => fs.filter((f) => f.parent_id === parent).forEach((f) => { out.push({ ...f, depth }); walk(f.id, depth + 1); });
    walk(null, 0);
    return out;
  }, [fs]);
  if (auth.profile?.role !== 'admin') return <div className="page"><Empty title="Administrator only">Only the administrator controls design access.</Empty></div>;

  const cells = q.data?.matrix ?? [];
  const people = [...new Map(cells.map((c) => [c.user_id, { id: c.user_id, name: c.full_name, role: c.role }])).values()]
    .filter((p) => (!externalOnly || isExternalRole(p.role)) && (!filter || `${p.name} ${p.role}`.toLowerCase().includes(filter.toLowerCase())))
    .sort((a, b) => Number(isExternalRole(b.role)) - Number(isExternalRole(a.role)) || a.name.localeCompare(b.name));
  const cell = (folder: string, user: string) => cells.find((c) => c.folder_id === folder && c.user_id === user);
  const roleGrant = (folder: string, role: AppRole) => q.data?.grants.find((g) => g.folder_id === folder && g.role === role)?.level ?? '';
  const set = (folderId: string, target: { role?: AppRole; user_id?: string }, level: DesignLevel | '') => void run(async () => {
    await designRpc('set_design_grant', { project_id: projectId, folder_id: folderId, ...target, level: level || null });
    toast.success('Access updated');
    q.reload(); folders.reload();
  });
  const setModule = (user: string, module: ExternalModule, granted: boolean) => void run(async () => {
    await designRpc('set_module_access', { project_id: projectId, user_id: user, module, granted });
    toast.success(granted ? 'Module opened' : 'Module closed');
    q.reload();
  });
  const externals = [...new Map(cells.filter((c) => isExternalRole(c.role)).map((c) => [c.user_id, c])).values()];

  return (
    <Page title="Design access control" subtitle="Who sees and does what in Design — set per folder; a sub-folder inherits its parent until you set it"
      breadcrumbs={[{ label: 'Design', to: '/design' }, { label: 'Access control' }]}>
      <ErrorBanner error={q.error ?? folders.error} onRetry={() => { q.reload(); folders.reload(); }} />
      <Banner tone="info">
        External accounts (architect, consultant, consultant supervisor) see <b>nothing</b> of the contractor's data — stock, prices, payments, payroll, suppliers, procurement, workers — and only the design folders you open here.
        A grant to a person overrides the grant to their role. Changes are logged and the person is notified.
      </Banner>
      <Tabs label="Access" value={tab} onChange={setTab} tabs={[
        { key: 'people', label: 'By person' }, { key: 'roles', label: 'By role' }, { key: 'modules', label: 'External modules', count: externals.length },
        { key: 'log', label: 'Change log', count: q.data?.log.length }, { key: 'help', label: 'Levels' },
      ]} />
      {!q.data || !folders.data ? <Loading lines={8} /> : !ordered.length ? (
        <Empty title="No design folders yet" action={<Link className="button" to="/design">Open Design</Link>}>Create the standard folders in Design first.</Empty>
      ) : (
        <>
          {tab === 'people' && (
            <Card flush title="Access by person" sub="Solid border = set for this person · dashed = from their role · plain = default or inherited"
              actions={<div className="row">
                <SearchInput value={filter} onChange={setFilter} placeholder="Name or role" width={180} />
                <label className="row nowrap small-text"><input type="checkbox" checked={externalOnly} onChange={(e) => setExternalOnly(e.target.checked)} />External only</label>
              </div>}>
              <div className="dz-matrix">
                <table>
                  <thead><tr><th>Person</th>{ordered.map((f) => <th key={f.id} title={f.name}>{'· '.repeat(f.depth)}{f.name}</th>)}</tr></thead>
                  <tbody>
                    {people.map((p) => (
                      <tr key={p.id}>
                        <th>{p.name}<div className="muted small-text">{ROLE_LABELS[p.role] ?? humanize(p.role)}</div></th>
                        {ordered.map((f) => {
                          const c = cell(f.id, p.id);
                          return (
                            <td key={f.id} className={c ? `src-${c.source}` : ''}>
                              {p.role === 'admin' ? <span className="muted small-text">Manage</span> : (
                                <select aria-label={`${p.name} on ${f.name}`} disabled={busy} value={c?.source === 'user' ? c.level : ''}
                                  onChange={(e) => set(f.id, { user_id: p.id }, e.target.value as DesignLevel | '')}>
                                  <option value="">{c && c.source !== 'user' ? `${LEVEL_LABELS[c.level]} (${c.source === 'role' ? 'role' : 'default'})` : 'Default'}</option>
                                  {DESIGN_LEVELS.map((l) => <option key={l} value={l}>{LEVEL_LABELS[l]}</option>)}
                                </select>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!people.length && <Empty inline title="Nobody matches">Assign people to the project under Users first.</Empty>}
              </div>
            </Card>
          )}
          {tab === 'roles' && (
            <Card flush title="Access by role" sub="Applies to everyone with the role on this project unless a person has their own grant. Default: manager, coordinator, office engineer = manage; site engineer = view; others = none">
              <div className="dz-matrix">
                <table>
                  <thead><tr><th>Role</th>{ordered.map((f) => <th key={f.id} title={f.name}>{'· '.repeat(f.depth)}{f.name}</th>)}</tr></thead>
                  <tbody>
                    {GRANT_ROLES.map((r) => (
                      <tr key={r}>
                        <th>{ROLE_LABELS[r]}</th>
                        {ordered.map((f) => {
                          const v = roleGrant(f.id, r);
                          return (
                            <td key={f.id} className={v ? 'src-user' : ''}>
                              <select aria-label={`${ROLE_LABELS[r]} on ${f.name}`} disabled={busy} value={v} onChange={(e) => set(f.id, { role: r }, e.target.value as DesignLevel | '')}>
                                <option value="">Default</option>
                                {DESIGN_LEVELS.map((l) => <option key={l} value={l}>{LEVEL_LABELS[l]}</option>)}
                              </select>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
          {tab === 'modules' && (
            <Card title="Read-only modules for external accounts" sub="By default they get My day, Design, Messages, Approvals and notifications. Open more only where the database can show it safely.">
              {!externals.length ? <Empty inline title="No external accounts on this project">Create architect / consultant / supervisor users under Users and assign them to the project.</Empty> : (
                <table className="table">
                  <thead><tr><th>Person</th><th>Role</th>{(Object.keys(EXTERNAL_MODULE_LABELS) as ExternalModule[]).map((m) => <th key={m}>{EXTERNAL_MODULE_LABELS[m]}</th>)}</tr></thead>
                  <tbody>
                    {externals.map((p) => (
                      <tr key={p.user_id}>
                        <td>{p.full_name}</td><td>{ROLE_LABELS[p.role]}</td>
                        {(Object.keys(EXTERNAL_MODULE_LABELS) as ExternalModule[]).map((m) => {
                          const on = !!q.data?.modules.some((x) => x.user_id === p.user_id && x.module === m);
                          return <td key={m}><input type="checkbox" aria-label={`${EXTERNAL_MODULE_LABELS[m]} for ${p.full_name}`} disabled={busy} checked={on} onChange={(e) => setModule(p.user_id, m, e.target.checked)} /></td>;
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className="muted small-text">Not available to external accounts (they hold commercial or personal data): stock & store, procurement, prices, payments, payroll, workers, schedule cost data. Schedule read access is planned.</p>
            </Card>
          )}
          {tab === 'log' && (
            <Card flush title="Change log" sub="Every access change on this project (latest 300); also in the system audit log">
              <DataTable rows={q.data.log} rowKey={(r) => r.id} exportName="design-access-log" empty={{ title: 'No changes yet' }}
                columns={[
                  { key: 'created_at', label: 'When', render: (r) => dateTime(r.created_at) },
                  { key: 'actor', label: 'By', value: (r) => q.data!.names.get(r.actor)?.full_name ?? '' },
                  { key: 'what', label: 'What', value: (r) => (r.action === 'module' ? `Module ${r.module}` : `Folder ${fs.find((f) => f.id === r.folder_id)?.name ?? '(removed)'}`) },
                  { key: 'target', label: 'For', value: (r) => (r.target_user ? q.data!.names.get(r.target_user)?.full_name ?? 'a person' : r.target_role ? ROLE_LABELS[r.target_role as AppRole] ?? r.target_role : '') },
                  { key: 'change', label: 'Change', value: (r) => `${r.old_value ?? ''} → ${r.new_value ?? ''}` },
                ]} />
            </Card>
          )}
          {tab === 'help' && (
            <Card title="Access levels">
              <table className="table"><tbody>
                {DESIGN_LEVELS.map((l) => <tr key={l}><th>{LEVEL_LABELS[l]}</th><td>{LEVEL_HELP[l]}</td></tr>)}
              </tbody></table>
            </Card>
          )}
        </>
      )}
    </Page>
  );
}
