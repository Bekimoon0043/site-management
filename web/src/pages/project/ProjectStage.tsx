import { L as tx } from '../../lib/i18n';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CircleCheck, CircleX } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { check, supabase } from '../../lib/supabase';
import { useAsync, useLookups } from '../../lib/hooks';
import { date } from '../../lib/format';
import {
  STAGE_HELP, STAGE_LABEL, STAGE_NEXT, STAGE_ORDER, STAGE_TONE, stageOf,
  type ClosureChecklist, type ClosureItem, type ProjectStage, type StageEvent,
} from '../../lib/contract-stages';
import {
  Badge, Banner, Card, DataTable, Empty, ErrorBanner, Field, Modal, Page, Stepper, Tabs, toast, useBusy, useHashTab, type Column,
} from '../../components/ui';
import { BlockStages } from './BlockStages';
import './stage.css';

const TABS = ['stage', 'closeout'] as const;
type Tab = typeof TABS[number];

async function loadHistory(projectId: string): Promise<StageEvent[]> {
  return check(await supabase.from('project_stage_events').select('*').eq('project_id', projectId).order('decided_at', { ascending: false })) as StageEvent[];
}
async function loadChecklist(projectId: string): Promise<ClosureChecklist> {
  return check(await supabase.rpc('project_closure_checklist', { p_project: projectId })) as ClosureChecklist;
}

/** Project stage (planning → … → closed) with its history, and the close-out checklist. */
export function ProjectStage() {
  const auth = useAuth();
  const projectId = useProjectId();
  const project = auth.project;
  const stage = stageOf(project);
  const canChange = auth.profile?.role === 'manager' || auth.profile?.role === 'admin';
  const [tab, setTab] = useHashTab<Tab>(TABS, 'stage');
  const history = useAsync(() => loadHistory(projectId), [projectId, project?.stage]);
  const list = useAsync(() => loadChecklist(projectId), [projectId, project?.stage]);
  const L = useLookups(projectId);
  const [changing, setChanging] = useState<ProjectStage | 'pick' | null>(null);

  const blocking = list.data?.blocking ?? 0;
  const stepIndex = Math.max(0, STAGE_ORDER.indexOf(stage === 'suspended' ? (project?.resume_stage as ProjectStage) ?? 'execution' : stage));

  const columns: Column<StageEvent>[] = [
    { key: 'effective_date', label: 'Date', render: (e) => date(e.effective_date), value: (e) => e.effective_date },
    { key: 'change', label: 'Change', render: (e) => (
      <span className="row" style={{ gap: 6, alignItems: 'center' }}>
        {e.from_stage && <><Badge label={STAGE_LABEL[e.from_stage]} tone={STAGE_TONE[e.from_stage]} outline /> →</>}
        <Badge label={STAGE_LABEL[e.to_stage]} tone={STAGE_TONE[e.to_stage]} />
      </span>), value: (e) => `${e.from_stage ?? ''} → ${e.to_stage}` },
    { key: 'reason', label: 'Reason', render: (e) => (
      <div>
        <div>{e.reason}</div>
        {e.readiness_note && <div className="muted small">Ready to restart: {e.readiness_note}</div>}
        {e.override_reason && <div className="muted small">Closed with open items: {e.override_reason}</div>}
        {e.restart_by && <div className="muted small">Restart by {L.data?.person(e.restart_by) ?? '—'}</div>}
      </div>), value: (e) => e.reason },
    { key: 'decided_by', label: 'Decided by', render: (e) => L.data?.person(e.decided_by) ?? '—', value: (e) => L.data?.person(e.decided_by) ?? '' },
  ];

  return (
    <Page title="Project stage" subtitle="Where the project is in its life, and what still has to be cleared before it can close"
      titleExtra={<Badge label={STAGE_LABEL[stage]} tone={STAGE_TONE[stage]} />}
      actions={canChange && STAGE_NEXT[stage].length > 0 ? <button className="primary" onClick={() => setChanging('pick')}>{tx('Change stage…')}</button> : undefined}>
      <Tabs<Tab> value={tab} onChange={setTab}
        tabs={[{ key: 'stage', label: 'Stage' }, { key: 'closeout', label: 'Close-out', count: blocking || undefined, hot: blocking > 0 && stage === 'defects' }]} />

      {tab === 'stage' && (
        <>
          {stage === 'suspended' && (
            <Banner tone="error">
              On hold since {date(project?.stage_since)}{project?.stage_reason ? ` — ${project.stage_reason}` : ''}. {STAGE_HELP.suspended}
            </Banner>
          )}
          <Card title={STAGE_LABEL[stage]} sub={STAGE_HELP[stage]}>
            {stage === 'cancelled' ? <p className="muted">The project was cancelled on {date(project?.stage_since)}.</p>
              : <Stepper steps={STAGE_ORDER.map((s) => STAGE_LABEL[s])} current={stepIndex} />}
            <dl className="ps-meta">
              <dt>{tx('Since')}</dt><dd>{date(project?.stage_since) || '—'}</dd>
              {project?.stage_reason && <><dt>{tx('Reason')}</dt><dd>{project.stage_reason}</dd></>}
              {project?.defects_ends_on && <><dt>{tx('Defects period ends')}</dt><dd>{date(project.defects_ends_on)}</dd></>}
            </dl>
            {!canChange && <p className="muted mt-4">{tx('Only a manager or an admin can change the stage.')}</p>}
          </Card>
          <Card title="History" flush>
            <DataTable rows={history.data ?? []} columns={columns} rowKey={(e) => e.id} loading={history.loading} error={history.error}
              onRetry={history.reload} exportName="project-stage-history"
              empty={{ title: 'No stage changes yet', body: 'The project has been in execution since it was set up. Changes you make appear here.' }} />
          </Card>
          <BlockStages projectId={projectId} projectStage={stage} canChange={canChange} person={(id) => L.data?.person(id)}
            people={(L.data?.profiles ?? []).filter((p) => p.role === 'manager' || p.role === 'admin' || p.role === 'coordinator')} />
        </>
      )}

      {tab === 'closeout' && (
        <CloseOut list={list.data} loading={list.loading} error={list.error} onRetry={list.reload}
          canClose={canChange && stage === 'defects'} stage={stage} onClose={() => setChanging('closed')} />
      )}

      {changing && project && (
        <ChangeStage stage={stage} initial={changing === 'pick' ? null : changing} projectId={projectId} checklist={list.data}
          people={(L.data?.profiles ?? []).filter((p) => p.role === 'manager' || p.role === 'admin' || p.role === 'coordinator')}
          onClose={() => setChanging(null)}
          onDone={async () => { setChanging(null); await auth.reload(); history.reload(); list.reload(); }} />
      )}
    </Page>
  );
}

function CloseOut({ list, loading, error, onRetry, canClose, stage, onClose }: {
  list: ClosureChecklist | undefined; loading: boolean; error: string | null; onRetry: () => void;
  canClose: boolean; stage: ProjectStage; onClose: () => void;
}) {
  const groups = useMemo(() => {
    const m = new Map<string, ClosureItem[]>();
    for (const i of list?.items ?? []) m.set(i.group, [...(m.get(i.group) ?? []), i]);
    return [...m.entries()];
  }, [list]);
  if (error) return <ErrorBanner error={error} onRetry={onRetry} />;
  if (loading && !list) return <Card><p className="muted">Checking what is still open…</p></Card>;
  if (!list) return <Empty title="Nothing to show" />;
  const total = list.items.length;
  return (
    <>
      <Banner tone={list.clear ? 'ok' : 'warn'}
        action={canClose ? <button className={list.clear ? 'primary' : ''} onClick={onClose}>{tx('Close the project…')}</button> : undefined}>
        {list.clear
          ? tx('Everything is clear. The project can be closed.')
          : `${tx('{n} of {total} checks are clear. Sort out the {open} marked ✗ before closing.').replace('{n}', String(total - list.blocking)).replace('{total}', String(total)).replace('{open}', String(list.blocking))}${stage === 'defects' ? '' : ` ${tx('Closing is done from the defects period.')}`}`}
      </Banner>
      {groups.map(([g, items]) => (
        <Card key={g} title={tx(g)} flush>
          <ul className="ps-checklist">
            {items.map((i) => (
              <li key={i.key} className={i.blocking ? 'open' : 'clear'}>
                {i.blocking ? <CircleX size={18} className="ps-open" aria-label={tx('Open')} /> : <CircleCheck size={18} className="ps-ok" aria-label={tx('Clear')} />}
                <span className="grow">
                  <strong>{tx(i.label)}</strong>{i.key !== 'defects_period' && <> · {i.count}</>}
                  {(i.blocking || i.key === 'defects_period') && <div className="muted small">{tx(i.todo)}</div>}
                </span>
                {i.blocking && i.link && <Link to={i.link} className="small">{tx('Open')}</Link>}
              </li>
            ))}
          </ul>
        </Card>
      ))}
    </>
  );
}

function ChangeStage({ stage, initial, projectId, checklist, people, onClose, onDone }: {
  stage: ProjectStage; initial: ProjectStage | null; projectId: string; checklist: ClosureChecklist | undefined;
  people: { id: string; full_name: string | null }[]; onClose: () => void; onDone: () => Promise<void>;
}) {
  const options = STAGE_NEXT[stage];
  const [to, setTo] = useState<ProjectStage | ''>(initial && options.includes(initial) ? initial : '');
  const [reason, setReason] = useState('');
  const [effective, setEffective] = useState(new Date().toISOString().slice(0, 10));
  const [ready, setReady] = useState('');
  const [restartBy, setRestartBy] = useState('');
  const [dlp, setDlp] = useState('');
  const [override, setOverride] = useState('');
  const { busy, error, run } = useBusy();
  const restarting = stage === 'suspended' && to !== '' && to !== 'cancelled';
  const closingWithItems = to === 'closed' && checklist && !checklist.clear;

  const problem = !to ? 'Choose the new stage'
    : reason.trim().length < 5 ? 'Give the reason for the change'
    : restarting && ready.trim().length < 10 ? 'Describe why the site is ready to restart'
    : closingWithItems && override.trim().length < 10 ? `${checklist.blocking} item(s) are still open — explain why you close anyway`
    : null;

  const submit = () => run(async () => {
    check(await supabase.rpc('set_project_stage', { p: {
      op_id: crypto.randomUUID(), project_id: projectId, stage: to, reason: reason.trim(), effective_date: effective,
      readiness_note: restarting ? ready.trim() : undefined, restart_by: to === 'suspended' && restartBy ? restartBy : undefined,
      defects_ends_on: to === 'defects' && dlp ? dlp : undefined, override_reason: closingWithItems ? override.trim() : undefined,
    } }));
    toast.success(`Project is now ${STAGE_LABEL[to as ProjectStage].toLowerCase()}`);
    await onDone();
  });

  return (
    <Modal title="Change project stage" subtitle={`Now: ${STAGE_LABEL[stage]}`} onClose={onClose}
      footer={<>
        <span className="grow muted small">{problem ?? ''}</span>
        <button onClick={onClose}>{tx('Cancel')}</button>
        <button className={to === 'suspended' || to === 'cancelled' ? 'danger' : 'primary'} disabled={busy || !!problem} onClick={() => void submit()}>
          {busy && <span className="spinner" />}{to ? `Move to ${STAGE_LABEL[to].toLowerCase()}` : 'Change stage'}
        </button>
      </>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label="New stage" required wide>
          <div className="ps-choices">
            {options.map((s) => (
              <label key={s} className={`ps-choice${to === s ? ' selected' : ''}`}>
                <input type="radio" name="stage" checked={to === s} onChange={() => setTo(s)} />
                <span><strong>{STAGE_LABEL[s]}</strong><span className="muted small"> — {STAGE_HELP[s]}</span></span>
              </label>
            ))}
          </div>
        </Field>
        <Field label="Reason" required wide hint="Everyone on the project is told about the change.">
          <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)}
            placeholder={to === 'suspended' ? 'e.g. Client payment delayed; site on hold' : 'e.g. Practical completion of Tower A'} />
        </Field>
        <Field label="Effective date"><input type="date" value={effective} onChange={(e) => setEffective(e.target.value)} /></Field>
        {to === 'suspended' && (
          <Field label="Who may restart it" hint="Optional. Leave empty and any manager can restart.">
            <select value={restartBy} onChange={(e) => setRestartBy(e.target.value)}>
              <option value="">{tx('Any manager')}</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.full_name ?? p.id}</option>)}
            </select>
          </Field>
        )}
        {to === 'defects' && (
          <Field label="Defects period ends" hint="Leave empty to use the contract's liability period (or 12 months).">
            <input type="date" value={dlp} onChange={(e) => setDlp(e.target.value)} />
          </Field>
        )}
        {restarting && (
          <Field label="Ready to restart" required wide hint="People, safety briefing, materials and funding in place.">
            <textarea rows={2} value={ready} onChange={(e) => setReady(e.target.value)} />
          </Field>
        )}
        {closingWithItems && (
          <Field label="Close with open items" required wide hint={`${checklist.blocking} check(s) on the Close-out tab are still open. Say how they are handled.`}>
            <textarea rows={2} value={override} onChange={(e) => setOverride(e.target.value)} />
          </Field>
        )}
      </div>
      {to === 'suspended' && <Banner tone="warn">{tx('While on hold, new material requests, RFQs, purchase orders and store issues are refused. Deliveries against existing orders, returns, counts and payments already approved still go ahead.')}</Banner>}
    </Modal>
  );
}
