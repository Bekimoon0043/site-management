import { L as tx } from '../../lib/i18n';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { check, supabase } from '../../lib/supabase';
import { useAsync } from '../../lib/hooks';
import { date } from '../../lib/format';
import { STAGE_HELP, STAGE_LABEL, STAGE_TONE, type ProjectStage } from '../../lib/contract-stages';
import { Badge, Banner, Card, DataTable, ErrorBanner, Field, Modal, toast, useBusy, type Column } from '../../components/ui';

// Block stages (migration 20261231000094_block_stages.sql). A block without a stage follows the project.
export type BlockStage = 'planning' | 'execution' | 'suspended' | 'handover' | 'defects' | 'closed';

interface PackRef { id: string; number: string; title: string; status: string; handed_over_on?: string | null; dlp_ends_on?: string | null }
export interface BlockRow {
  id: string; code: string; name: string; stage: BlockStage | null; effective_stage: ProjectStage;
  stage_since: string | null; stage_reason: string | null; resume_stage: BlockStage | null; restart_by: string | null;
  defects_ends_on: string | null; open_for_commitments: boolean; next: BlockStage[];
  handover_pack: PackRef | null; packs: PackRef[];
}
interface BlockStageEvent {
  id: string; block_id: string; from_stage: BlockStage | null; to_stage: BlockStage; reason: string; effective_date: string;
  readiness_note: string | null; restart_by: string | null; handover_pack_id: string | null; project_stage: string | null;
  decided_by: string | null; decided_at: string;
}

const BLOCK_HELP: Record<BlockStage, string> = {
  planning: 'Not started yet. Requests for this block are open for early orders.',
  execution: 'Construction of this block is under way.',
  suspended: 'This block is on hold. New requests, orders and store issues for it are refused.',
  handover: 'Being handed over. New requests, orders and store issues for it are refused.',
  defects: 'Handed over. Defects are repaired until its liability period ends.',
  closed: 'Closed. Nothing new can be started for this block; an admin can reopen it.',
};

async function loadBlocks(projectId: string): Promise<BlockRow[]> {
  return (check(await supabase.rpc('project_block_stages', { p_project: projectId })) as BlockRow[] | null) ?? [];
}
async function loadBlockHistory(projectId: string): Promise<BlockStageEvent[]> {
  return check(await supabase.from('block_stage_events').select('*').eq('project_id', projectId).order('decided_at', { ascending: false })) as BlockStageEvent[];
}

/** "Blocks" section of the Project stage page: each block's stage, a change action and the history. */
export function BlockStages({ projectId, projectStage, canChange, person, people }: {
  projectId: string; projectStage: ProjectStage; canChange: boolean;
  person: (id: string | null | undefined) => string | undefined;
  people: { id: string; full_name: string | null }[];
}) {
  const blocks = useAsync(() => loadBlocks(projectId), [projectId, projectStage]);
  const history = useAsync(() => loadBlockHistory(projectId), [projectId, projectStage]);
  const [changing, setChanging] = useState<BlockRow | null>(null);
  const rows = blocks.data ?? [];
  const byId = new Map(rows.map((b) => [b.id, b]));
  const frozen = projectStage === 'closed' || projectStage === 'cancelled';
  const notClosed = rows.filter((b) => b.stage && b.stage !== 'closed');

  const columns: Column<BlockRow>[] = [
    { key: 'code', label: tx('Block'), id: true, render: (b) => <span><strong>{b.code}</strong> <span className="muted">{b.name}</span></span>, value: (b) => `${b.code} ${b.name}` },
    { key: 'stage', label: tx('Block stage'), render: (b) => (
      <span className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        {b.stage ? <Badge label={tx(STAGE_LABEL[b.stage])} tone={STAGE_TONE[b.stage]} /> : <span className="muted">{tx('Follows the project')}</span>}
        {b.effective_stage !== (b.stage ?? b.effective_stage) && (
          <Badge label={`${tx('Project')}: ${tx(STAGE_LABEL[b.effective_stage])}`} tone={STAGE_TONE[b.effective_stage]} outline />
        )}
      </span>), value: (b) => b.stage ?? '' },
    { key: 'since', label: tx('Since'), render: (b) => (
      <div>
        <div>{date(b.stage_since) || '—'}</div>
        {b.stage_reason && <div className="muted small">{b.stage_reason}</div>}
        {b.defects_ends_on && <div className="muted small">{tx('Defects period ends')} {date(b.defects_ends_on)}</div>}
      </div>), value: (b) => b.stage_since ?? '' },
    { key: 'pack', label: tx('Handover pack'), render: (b) => b.handover_pack
      ? <Link to="/handover">{b.handover_pack.number} · {b.handover_pack.title}{b.handover_pack.status === 'handed_over' ? ` (${tx('handed over')})` : ''}</Link>
      : <span className="muted">—</span>, value: (b) => b.handover_pack?.number ?? '' },
    { key: 'open', label: tx('New requests'), render: (b) => b.open_for_commitments
      ? <Badge label={tx('Open')} tone="success" outline /> : <Badge label={tx('Refused')} tone="danger" outline />,
      value: (b) => (b.open_for_commitments ? 'open' : 'refused') },
    ...(canChange && !frozen ? [{ key: 'act', label: '', noExport: true, sortable: false, render: (b: BlockRow) => b.next.length > 0
      ? <button className="small" onClick={() => setChanging(b)}>{tx('Change stage…')}</button> : null }] : []),
  ];

  const histColumns: Column<BlockStageEvent>[] = [
    { key: 'effective_date', label: tx('Date'), render: (e) => date(e.effective_date), value: (e) => e.effective_date },
    { key: 'block', label: tx('Block'), render: (e) => byId.get(e.block_id)?.code ?? '—', value: (e) => byId.get(e.block_id)?.code ?? '' },
    { key: 'change', label: tx('Change'), render: (e) => (
      <span className="row" style={{ gap: 6, alignItems: 'center' }}>
        {e.from_stage ? <><Badge label={tx(STAGE_LABEL[e.from_stage])} tone={STAGE_TONE[e.from_stage]} outline /> →</> : <><span className="muted small">{tx('No stage')}</span> →</>}
        <Badge label={tx(STAGE_LABEL[e.to_stage])} tone={STAGE_TONE[e.to_stage]} />
      </span>), value: (e) => `${e.from_stage ?? ''} → ${e.to_stage}` },
    { key: 'reason', label: tx('Reason'), render: (e) => (
      <div>
        <div>{e.reason}</div>
        {e.readiness_note && <div className="muted small">{tx('Ready to restart')}: {e.readiness_note}</div>}
        {e.restart_by && <div className="muted small">{tx('Restart by')} {person(e.restart_by) ?? '—'}</div>}
        {e.handover_pack_id && <div className="muted small">{tx('Handover pack')}: {byId.get(e.block_id)?.packs.find((p) => p.id === e.handover_pack_id)?.number ?? '—'}</div>}
      </div>), value: (e) => e.reason },
    { key: 'decided_by', label: tx('Decided by'), render: (e) => person(e.decided_by) ?? '—', value: (e) => person(e.decided_by) ?? '' },
  ];

  return (
    <>
      <Card title={tx('Blocks')} sub={tx('Each block can have its own stage. A block without one follows the project; a project on hold holds every block.')} flush>
        {projectStage === 'defects' && notClosed.length > 0 && (
          <div style={{ padding: 'var(--sp-3) var(--sp-4) 0' }}>
            <Banner tone="warn">{tx('The project can only close when every block with a stage is closed. Still open: {list}.')
              .replace('{list}', notClosed.map((b) => b.code).join(', '))}</Banner>
          </div>
        )}
        <DataTable rows={rows} columns={columns} rowKey={(b) => b.id} loading={blocks.loading} error={blocks.error}
          onRetry={blocks.reload} exportName="block-stages"
          empty={{ title: tx('No blocks yet'), body: tx('Add the project\'s blocks in project setup to give them their own stages.') }} />
      </Card>
      {rows.some((b) => b.stage) && (
        <Card title={tx('Block stage history')} flush>
          <DataTable rows={history.data ?? []} columns={histColumns} rowKey={(e) => e.id} loading={history.loading} error={history.error}
            onRetry={history.reload} exportName="block-stage-history"
            empty={{ title: tx('No block stage changes yet') }} />
        </Card>
      )}
      {changing && (
        <ChangeBlockStage block={changing} people={people} onClose={() => setChanging(null)}
          onDone={() => { setChanging(null); blocks.reload(); history.reload(); }} />
      )}
    </>
  );
}

function ChangeBlockStage({ block, people, onClose, onDone }: {
  block: BlockRow; people: { id: string; full_name: string | null }[]; onClose: () => void; onDone: () => void;
}) {
  const options = block.next;
  const [to, setTo] = useState<BlockStage | ''>('');
  const [reason, setReason] = useState('');
  const [effective, setEffective] = useState(new Date().toISOString().slice(0, 10));
  const [ready, setReady] = useState('');
  const [restartBy, setRestartBy] = useState('');
  const [pack, setPack] = useState('');
  const [dlp, setDlp] = useState('');
  const { busy, error, run } = useBusy();
  const restarting = block.stage === 'suspended';

  const problem = !to ? tx('Choose the new stage')
    : reason.trim().length < 5 ? tx('Give the reason for the change')
    : restarting && ready.trim().length < 10 ? tx('Describe why the block is ready to restart')
    : null;

  const submit = () => run(async () => {
    check(await supabase.rpc('set_block_stage', { p: {
      op_id: crypto.randomUUID(), block_id: block.id, stage: to, reason: reason.trim(), effective_date: effective,
      readiness_note: restarting ? ready.trim() : undefined, restart_by: to === 'suspended' && restartBy ? restartBy : undefined,
      handover_pack_id: to === 'handover' && pack ? pack : undefined, defects_ends_on: to === 'defects' && dlp ? dlp : undefined,
    } }));
    toast.success(tx('Block {code} is now {stage}').replace('{code}', block.code).replace('{stage}', tx(STAGE_LABEL[to as BlockStage]).toLowerCase()));
    onDone();
  });

  const current = block.stage ? tx(STAGE_LABEL[block.stage]) : tx('Follows the project');
  return (
    <Modal title={`${tx('Change block stage')} — ${block.code}`} subtitle={`${block.name} · ${tx('Now')}: ${current}`} onClose={onClose}
      footer={<>
        <span className="grow muted small">{problem ?? ''}</span>
        <button onClick={onClose}>{tx('Cancel')}</button>
        <button className={to === 'suspended' ? 'danger' : 'primary'} disabled={busy || !!problem} onClick={() => void submit()}>
          {busy && <span className="spinner" />}{tx('Change stage')}
        </button>
      </>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={tx('New stage')} required wide>
          <div className="ps-choices">
            {options.map((s) => (
              <label key={s} className={`ps-choice${to === s ? ' selected' : ''}`}>
                <input type="radio" name="block-stage" checked={to === s} onChange={() => setTo(s)} />
                <span><strong>{tx(STAGE_LABEL[s])}</strong><span className="muted small"> — {tx(BLOCK_HELP[s] ?? STAGE_HELP[s])}</span></span>
              </label>
            ))}
          </div>
        </Field>
        <Field label={tx('Reason')} required wide hint={tx('Everyone on the project is told about the change.')}>
          <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <Field label={tx('Effective date')}><input type="date" value={effective} onChange={(e) => setEffective(e.target.value)} /></Field>
        {to === 'suspended' && (
          <Field label={tx('Who may restart it')} hint={tx('Optional. Leave empty and any manager can restart.')}>
            <select value={restartBy} onChange={(e) => setRestartBy(e.target.value)}>
              <option value="">{tx('Any manager')}</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.full_name ?? p.id}</option>)}
            </select>
          </Field>
        )}
        {to === 'handover' && (
          <Field label={tx('Handover pack')} hint={block.packs.length === 0 ? tx('No handover pack for this block yet — create one on the Handover page.') : tx('Leave empty to use the block\'s open pack.')}>
            <select value={pack} onChange={(e) => setPack(e.target.value)}>
              <option value="">{tx('Automatic')}</option>
              {block.packs.map((p) => <option key={p.id} value={p.id}>{p.number} · {p.title}</option>)}
            </select>
          </Field>
        )}
        {to === 'defects' && (
          <Field label={tx('Defects period ends')} hint={tx('Leave empty to use the handover pack\'s liability period.')}>
            <input type="date" value={dlp} onChange={(e) => setDlp(e.target.value)} />
          </Field>
        )}
        {restarting && (
          <Field label={tx('Ready to restart')} required wide hint={tx('People, safety briefing, materials and funding in place.')}>
            <textarea rows={2} value={ready} onChange={(e) => setReady(e.target.value)} />
          </Field>
        )}
      </div>
      {to && ['suspended', 'handover', 'defects', 'closed'].includes(to) && (
        <Banner tone="warn">{tx('New material requests, store issues and orders for this block will be refused. Deliveries, returns and payments still go ahead.')}</Banner>
      )}
    </Modal>
  );
}
