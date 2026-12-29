// Optimistic local apply for the design outbox RPCs (contract-design.ts): a comment written offline shows at once
// (marked "waiting to sync"); a review outcome given offline marks my step done. The server re-checks the folder
// access level, the review state and the mandatory comment for B / C / D when the op is pushed.
import type { DesignComment, DesignReviewStep, DesignRevision, RpcMapDesign } from './contract-design';
import { get, list, putPending, type Row } from './db';
import { myId } from './me';

export type RpcMapDesignApp = Pick<RpcMapDesign, 'save_design_comment' | 'decide_design_review'>;
type Name = keyof RpcMapDesignApp;
const NAMES: Record<Name, true> = { save_design_comment: true, decide_design_review: true };
export const DESIGN_RPCS = new Set<string>(Object.keys(NAMES));

const clean = <T extends object>(r: T): T => { const { _pending: _, ...rest } = r as T & { _pending?: string }; return rest as T; };

export function applyOptimisticDesign<N extends Name>(rpc: N, payload: RpcMapDesignApp[N], op: string): void {
  const t = new Date().toISOString();
  if (rpc === 'save_design_comment') {
    const x = payload as RpcMapDesignApp['save_design_comment'];
    const parent = x.parent_id ? get<DesignComment>('design_comments', x.parent_id) : null;
    const revId = x.revision_id ?? parent?.revision_id ?? '';
    const rev = get<DesignRevision>('design_revisions', revId);
    const row: DesignComment = {
      id: x.id, project_id: rev?.project_id ?? parent?.project_id ?? '', document_id: rev?.document_id ?? parent?.document_id ?? '', revision_id: revId,
      parent_id: x.parent_id ?? null, review_id: x.review_id ?? null, body: x.body, page: x.page ?? null, x: x.x ?? null, y: x.y ?? null,
      status: 'open', mentions: x.mentions ?? [], created_by: myId(), created_at: t, updated_at: t, edited_at: null, deleted_at: null,
      closed_by: null, closed_at: null,
    };
    putPending('design_comments', row as unknown as Row, op);
    if (parent && parent.status === 'open' && parent.created_by !== myId()) putPending('design_comments', { ...clean(parent), status: 'answered' } as unknown as Row, op);
  } else if (rpc === 'decide_design_review') {
    const x = payload as RpcMapDesignApp['decide_design_review'];
    const step = list<DesignReviewStep>('design_review_steps').find((s) => s.review_id === x.review_id && s.reviewer_id === myId() && s.status === 'pending');
    if (step) putPending('design_review_steps', { ...clean(step), status: 'done', outcome: x.outcome, comment: x.comment ?? null, decided_at: t, updated_at: t } as unknown as Row, op);
  }
}
