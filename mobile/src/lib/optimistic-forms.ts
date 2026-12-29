// Optimistic local apply for the site-forms outbox RPCs (contract-forms.ts, 20261223000051_site_forms.sql).
// A filled form shows at once as "pending" and gets its number from the server on the next sync.
import type { FormSubmission, FormTemplate, RpcMapForms } from './contract-forms';
import { get, putPending, type Row } from './db';
import { myId } from './me';

export type RpcMapFormsApp = Pick<RpcMapForms, 'submit_form' | 'form_action'>;
type Name = keyof RpcMapFormsApp;
const NAMES: Record<Name, true> = { submit_form: true, form_action: true };
export const FORM_RPCS = new Set<string>(Object.keys(NAMES));

export function applyOptimisticForms<N extends Name>(rpc: N, payload: RpcMapFormsApp[N], op: string): void {
  const t = new Date().toISOString();
  if (rpc === 'submit_form') {
    const x = payload as RpcMapFormsApp['submit_form'];
    const cur = get<FormSubmission>('form_submissions', x.id);
    const tpl = get<FormTemplate>('form_templates', x.template_id);
    const failed = Object.values(x.answers).some((v) => v === 'fail');
    const row: FormSubmission = {
      id: x.id, project_id: x.project_id, template_id: x.template_id, version: x.version, number: cur?.number ?? x.number ?? 'pending',
      answers: x.answers, status: cur ? 'submitted' : tpl?.needs_approval ? 'submitted' : 'recorded', has_failures: failed,
      location_text: x.location_text ?? null, element_id: x.element_id ?? null, submitted_by: cur?.submitted_by ?? myId(), submitted_at: t,
      decided_by: null, decided_at: null, decision_comment: cur?.decision_comment ?? null, created_at: cur?.created_at ?? t, updated_at: t,
    };
    putPending('form_submissions', row as unknown as Row, op);
  } else if (rpc === 'form_action') {
    const x = payload as RpcMapFormsApp['form_action'];
    const cur = get<FormSubmission>('form_submissions', x.submission_id);
    if (!cur) return;
    const { _pending: _, ...rest } = cur as FormSubmission & { _pending?: string };
    putPending('form_submissions', { ...rest, status: x.action === 'approve' ? 'approved' : 'returned', decided_by: myId(), decided_at: t,
      decision_comment: x.comment ?? null, updated_at: t } as unknown as Row, op);
  }
}
