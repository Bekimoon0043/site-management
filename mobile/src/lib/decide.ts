// Phone decisions inbox: the approvals of the newer modules (site custody, quality, safety, leave & site requests,
// plant hire, subcontract amendments, estimates, finance controls), read from v_my_approvals and decided ONLINE through the same RPCs
// as the web inbox. Decisions are never queued in the outbox: money, safety and quality decisions must reach the
// server while the person is looking at the current state, so offline the screen says "needs a connection".
// Money approvals that need a verified (aal2) session raise mfa_required on the server; the detail screen then asks for
// the authenticator code (lib/mfa.ts, supabase.auth.mfa) and sends the decision again.
import * as Crypto from 'expo-crypto';
import { kvGet, kvSet } from './db';
import { supabase } from './supabase';
import { dct, type DcKey } from './decide-i18n';
import { fmtDate, fmtDateTime, fmtMoney, fmtQty } from './format';
import { personName, specLabel, specUom } from './queries';

export const DECIDE_KINDS = ['custody', 'quality', 'site_ops', 'workforce', 'plant', 'payment', 'office', 'finance'] as const;
export type DecideKind = (typeof DECIDE_KINDS)[number];

export type DecideType =
  | 'custody_use' | 'custody_return' | 'custody_transfer' | 'custody_loss' | 'custody_case'
  | 'quality_acceptance' | 'quality_ncr'
  | 'stop_work' | 'hse_action' | 'safety_observation'
  | 'worker_leave' | 'payroll_correction' | 'site_admin_request'
  | 'plant_hire_invoice' | 'sc_amendment' | 'estimate'
  | 'payment_batch' | 'payee_bank_change' | 'fin_advance';

const TYPES = new Set<string>([
  'custody_use', 'custody_return', 'custody_transfer', 'custody_loss', 'custody_case', 'quality_acceptance', 'quality_ncr',
  'stop_work', 'hse_action', 'safety_observation', 'worker_leave', 'payroll_correction', 'site_admin_request',
  'plant_hire_invoice', 'sc_amendment', 'estimate', 'payment_batch', 'payee_bank_change', 'fin_advance',
]);

/** One row of v_my_approvals (the server decides per user what is waiting). */
export interface DecideRow {
  kind: DecideKind; entity_type: DecideType; entity_id: string; project_id: string; number: string; title: string; status: string;
  requested_by: string | null; requested_at: string | null; is_urgent: boolean; actions: string[]; age_hours: number;
}

/** What the person can do here: an action the server offers and the phone knows how to send. */
export interface DecideAction {
  key: string;
  label: DcKey;
  done: DcKey;
  positive: boolean;
  /** 'required' → a reason sheet must be filled; 'optional' → comment sheet; 'none' → sent at once. */
  reason: 'required' | 'optional' | 'none';
  /** Extra input shown on the detail screen before sending (return quantities, case resolution). */
  input?: 'return_qty' | 'resolution';
  /** Ask "are you sure?" before sending (money leaves / bank details change). */
  ask?: 'send' | 'bank';
  rpc: string;
  payload: (row: DecideRow, note: string, extra: DecideExtra) => Record<string, unknown>;
}
export interface DecideExtra { damagedQty?: number; moveQty?: number; resolution?: 'found' | 'write_off' | 'accepted' | 'explained' }

const NEG_REASONS: DcKey[] = ['dc.why.wrongQty', 'dc.why.notDone', 'dc.why.noEvidence', 'dc.why.notJustified', 'dc.why.moreInfo'];
export const reasonsFor = (type: DecideType): string[] => (type === 'stop_work' ? ['dc.why.notSafe', 'dc.why.moreInfo'] as DcKey[]
  : type === 'plant_hire_invoice' || type === 'sc_amendment' || type === 'estimate' || type === 'payroll_correction'
      || type === 'payment_batch' || type === 'fin_advance'
    ? ['dc.why.wrongRate', 'dc.why.wrongQty', 'dc.why.moreInfo', 'dc.why.notJustified'] as DcKey[] : NEG_REASONS).map((k) => dct(k));

const A = (key: string, label: DcKey, done: DcKey, positive: boolean, reason: DecideAction['reason'], rpc: string,
  payload: DecideAction['payload'], input?: DecideAction['input'], ask?: DecideAction['ask']): DecideAction => ({ key, label, done, positive, reason, rpc, payload, input, ask });

/** Every action the phone can send, per record type. The server's `actions` list decides which are shown. */
const CATALOG: Record<DecideType, DecideAction[]> = {
  custody_use: [
    A('verify', 'dc.a.verify', 'dc.r.verified', true, 'none', 'custody_action', (r) => ({ action: 'verify', move_id: r.entity_id })),
    A('reject', 'dc.a.reject', 'dc.r.rejected', false, 'required', 'custody_action', (r, n) => ({ action: 'reject', move_id: r.entity_id, reason: n })),
  ],
  custody_return: [
    A('confirm_return', 'dc.a.confirmReturn', 'dc.r.confirmed', true, 'none', 'custody_action', (r, n, x) => {
      const dmg = Math.max(0, Math.min(x.damagedQty ?? 0, x.moveQty ?? 0));
      return { action: 'confirm_return', move_id: r.entity_id, good_qty: Math.max(0, (x.moveQty ?? 0) - dmg), damaged_qty: dmg || undefined, note: n || undefined };
    }, 'return_qty'),
    A('reject_return', 'dc.a.reject', 'dc.r.rejected', false, 'required', 'custody_action', (r, n) => ({ action: 'reject_return', move_id: r.entity_id, reason: n })),
  ],
  custody_transfer: [
    A('accept_transfer', 'dc.a.acceptTransfer', 'dc.r.accepted', true, 'none', 'custody_action', (r) => ({ action: 'accept_transfer', move_id: r.entity_id })),
    A('reject_transfer', 'dc.a.reject', 'dc.r.rejected', false, 'required', 'custody_action', (r, n) => ({ action: 'reject_transfer', move_id: r.entity_id, note: n })),
  ],
  custody_loss: [
    A('approve', 'dc.a.approve', 'dc.r.approved', true, 'optional', 'custody_action', (r, n) => ({ action: 'approve', move_id: r.entity_id, note: n || undefined })),
    A('reject_loss', 'dc.a.reject', 'dc.r.rejected', false, 'required', 'custody_action', (r, n) => ({ action: 'reject_loss', move_id: r.entity_id, reason: n })),
  ],
  custody_case: [
    A('resolve_case', 'dc.a.resolve', 'dc.r.resolved', true, 'required', 'custody_action',
      (r, n, x) => ({ action: 'resolve_case', case_id: r.entity_id, resolution: x.resolution ?? 'explained', note: n }), 'resolution'),
  ],
  quality_acceptance: [
    A('approve', 'dc.a.approve', 'dc.r.approved', true, 'optional', 'decide_quality_acceptance', (r, n) => ({ id: r.entity_id, approve: true, comment: n || undefined })),
    A('decline', 'dc.a.decline', 'dc.r.declined', false, 'required', 'decide_quality_acceptance', (r, n) => ({ id: r.entity_id, approve: false, comment: n })),
  ],
  quality_ncr: [
    A('approve_disposition', 'dc.a.approve', 'dc.r.approved', true, 'optional', 'quality_ncr_action', (r, n) => ({ id: r.entity_id, action: 'approve_disposition', comment: n || undefined })),
    A('decline_disposition', 'dc.a.decline', 'dc.r.declined', false, 'required', 'quality_ncr_action', (r, n) => ({ id: r.entity_id, action: 'decline_disposition', comment: n })),
    A('verify', 'dc.a.verifyFix', 'dc.r.verified', true, 'optional', 'quality_ncr_action', (r, n) => ({ id: r.entity_id, action: 'verify', comment: n || undefined })),
    A('fail', 'dc.a.failFix', 'dc.r.reopened', false, 'required', 'quality_ncr_action', (r, n) => ({ id: r.entity_id, action: 'fail', comment: n })),
  ],
  stop_work: [
    A('lift', 'dc.a.lift', 'dc.r.lifted', true, 'required', 'stop_work_action', (r, n) => ({ stop_id: r.entity_id, action: 'lift', note: n })),
    A('decline', 'dc.a.keep', 'dc.r.kept', false, 'required', 'stop_work_action', (r, n) => ({ stop_id: r.entity_id, action: 'decline', note: n })),
  ],
  hse_action: [
    A('verify', 'dc.a.verifyDone', 'dc.r.verified', true, 'optional', 'hse_action_update', (r, n) => ({ action_id: r.entity_id, action: 'verify', note: n || undefined })),
    A('reopen', 'dc.a.reopen', 'dc.r.reopened', false, 'required', 'hse_action_update', (r, n) => ({ action_id: r.entity_id, action: 'reopen', note: n })),
  ],
  safety_observation: [
    A('review', 'dc.a.close', 'dc.r.closed', true, 'required', 'observation_action', (r, n) => ({ observation_id: r.entity_id, action: 'close', note: n })),
  ],
  worker_leave: [
    A('approve', 'dc.a.approve', 'dc.r.approved', true, 'optional', 'leave_action', (r, n) => ({ leave_id: r.entity_id, action: 'approve', comment: n || undefined })),
    A('reject', 'dc.a.reject', 'dc.r.rejected', false, 'required', 'leave_action', (r, n) => ({ leave_id: r.entity_id, action: 'reject', comment: n })),
  ],
  payroll_correction: [
    A('approve', 'dc.a.approve', 'dc.r.approved', true, 'optional', 'payroll_correction_action', (r, n) => ({ correction_id: r.entity_id, action: 'approve', comment: n || undefined })),
    A('reject', 'dc.a.reject', 'dc.r.rejected', false, 'required', 'payroll_correction_action', (r, n) => ({ correction_id: r.entity_id, action: 'reject', comment: n })),
  ],
  site_admin_request: [
    A('approve', 'dc.a.approve', 'dc.r.approved', true, 'optional', 'site_request_action', (r, n) => ({ request_id: r.entity_id, action: 'approve', comment: n || undefined })),
    A('reject', 'dc.a.reject', 'dc.r.rejected', false, 'required', 'site_request_action', (r, n) => ({ request_id: r.entity_id, action: 'reject', comment: n })),
    A('start', 'dc.a.start', 'dc.r.started', true, 'none', 'site_request_action', (r) => ({ request_id: r.entity_id, action: 'start' })),
    A('done', 'dc.a.done', 'dc.r.done', true, 'optional', 'site_request_action', (r, n) => ({ request_id: r.entity_id, action: 'done', comment: n || undefined })),
  ],
  plant_hire_invoice: [
    A('accept', 'dc.a.accept', 'dc.r.accepted', true, 'required', 'review_hire_invoice', (r, n) => ({ invoice_id: r.entity_id, action: 'accept', note: n })),
    A('dispute', 'dc.a.dispute', 'dc.r.disputed', false, 'required', 'review_hire_invoice', (r, n) => ({ invoice_id: r.entity_id, action: 'dispute', note: n })),
  ],
  sc_amendment: [
    A('approve', 'dc.a.approve', 'dc.r.approved', true, 'optional', 'sc_amendment_action', (r, n) => ({ id: r.entity_id, action: 'approve', comment: n || undefined })),
    A('reject', 'dc.a.return', 'dc.r.returned', false, 'required', 'sc_amendment_action', (r, n) => ({ id: r.entity_id, action: 'reject', comment: n })),
  ],
  estimate: [
    A('approve', 'dc.a.approve', 'dc.r.approved', true, 'optional', 'estimate_action', (r, n) => ({ id: r.entity_id, action: 'approve', note: n || undefined })),
    A('return', 'dc.a.return', 'dc.r.returned', false, 'required', 'estimate_action', (r, n) => ({ id: r.entity_id, action: 'return', note: n })),
  ],
  // Finance controls (M22): approve / send need the authenticator code (app.require_mfa / mfa_step_up trigger).
  payment_batch: [
    A('approve', 'dc.a.approve', 'dc.r.approved', true, 'none', 'payment_batch_action', (r) => ({ batch_id: r.entity_id, action: 'approve' })),
    A('return', 'dc.a.return', 'dc.r.returned', false, 'required', 'payment_batch_action', (r, n) => ({ batch_id: r.entity_id, action: 'return', comment: n })),
    // references default to <batch no>/<line no> on the server (as the web does when none are typed)
    A('send', 'dc.a.send', 'dc.r.sent', true, 'none', 'payment_batch_action', (r) => ({ batch_id: r.entity_id, action: 'send' }), undefined, 'send'),
  ],
  payee_bank_change: [
    A('confirm', 'dc.a.confirmBank', 'dc.r.bankConfirmed', true, 'none', 'payee_change_action', (r) => ({ change_id: r.entity_id, action: 'confirm' }), undefined, 'bank'),
    A('reject', 'dc.a.reject', 'dc.r.rejected', false, 'required', 'payee_change_action', (r, n) => ({ change_id: r.entity_id, action: 'reject', note: n })),
  ],
  fin_advance: [
    A('approve', 'dc.a.approve', 'dc.r.approved', true, 'optional', 'advance_action', (r, n) => ({ advance_id: r.entity_id, action: 'approve', note: n || undefined })),
    A('reject', 'dc.a.reject', 'dc.r.rejected', false, 'required', 'advance_action', (r, n) => ({ advance_id: r.entity_id, action: 'reject', note: n })),
  ],
};

/** Server-offered actions that pair with a negative the server does not list (it lists only the positive one). */
const PAIRED: Partial<Record<DecideType, Record<string, string>>> = { sc_amendment: { approve: 'reject' }, estimate: { approve: 'return' } };

/** Actions shown for a row: what the server offers, in catalog order. Empty → decided on the web. */
export function actionsFor(row: DecideRow): DecideAction[] {
  const offered = new Set(row.actions);
  for (const [a, b] of Object.entries(PAIRED[row.entity_type] ?? {})) if (offered.has(a)) offered.add(b);
  return (CATALOG[row.entity_type] ?? []).filter((a) => offered.has(a.key));
}

// ---------------------------------------------------------------------------
// Inbox (online, with the last copy kept on the phone for offline viewing)
// ---------------------------------------------------------------------------
const cacheKey = (projectId: string) => `decide:inbox:${projectId}`;

export interface DecideInbox { rows: DecideRow[]; at: string | null }

export function cachedInbox(projectId: string): DecideInbox {
  try {
    const raw = kvGet(cacheKey(projectId));
    if (raw) return JSON.parse(raw) as DecideInbox;
  } catch { /* corrupt cache → empty */ }
  return { rows: [], at: null };
}

export async function loadInbox(projectId: string): Promise<DecideInbox> {
  const { data, error } = await supabase.from('v_my_approvals').select('*').eq('project_id', projectId).in('kind', DECIDE_KINDS as unknown as string[]);
  if (error) throw new Error(error.message);
  const rows = ((data ?? []) as DecideRow[])
    .filter((r) => TYPES.has(r.entity_type))
    .sort((a, b) => Number(b.is_urgent) - Number(a.is_urgent) || Number(b.age_hours) - Number(a.age_hours));
  const out = { rows, at: new Date().toISOString() };
  kvSet(cacheKey(projectId), JSON.stringify(out));
  return out;
}

export function dropFromCache(projectId: string, entityId: string) {
  const c = cachedInbox(projectId);
  kvSet(cacheKey(projectId), JSON.stringify({ ...c, rows: c.rows.filter((r) => r.entity_id !== entityId) }));
}

// ---------------------------------------------------------------------------
// Sending a decision
// ---------------------------------------------------------------------------
export class MfaNeeded extends Error {}

export async function sendDecision(action: DecideAction, row: DecideRow, note: string, extra: DecideExtra): Promise<void> {
  const { error } = await supabase.rpc(action.rpc, { p: { op_id: Crypto.randomUUID(), ...action.payload(row, note.trim(), extra) } });
  if (!error) return;
  if (/Two-factor verification required/i.test(error.message) || (error as { hint?: string }).hint === 'mfa_required') throw new MfaNeeded(error.message);
  throw new Error(error.message);
}

// ---------------------------------------------------------------------------
// Details: the key facts of the record, read online (falls back to the inbox row only)
// ---------------------------------------------------------------------------
export interface DecideFact { label: string; value: string; tone?: 'danger' | 'warning' | 'success' }
export interface DecideDetail {
  facts: DecideFact[];
  /** photos attached to the record (PhotoStrip entity type), when the module takes photos */
  photoEntity?: string;
  /** quantity of a custody move (return confirmation needs it) */
  moveQty?: number;
  moveUom?: string;
  /** phone screen with the full record, when there is one */
  href?: string;
}

const TABLE: Record<DecideType, string> = {
  custody_use: 'custody_moves', custody_return: 'custody_moves', custody_transfer: 'custody_moves', custody_loss: 'custody_moves',
  custody_case: 'custody_cases', quality_acceptance: 'quality_acceptances', quality_ncr: 'quality_ncrs',
  stop_work: 'stop_work_orders', hse_action: 'hse_actions', safety_observation: 'safety_observations',
  worker_leave: 'worker_leave', payroll_correction: 'payroll_corrections', site_admin_request: 'site_admin_requests',
  plant_hire_invoice: 'plant_hire_invoices', sc_amendment: 'subcontract_amendments', estimate: 'estimates',
  payment_batch: 'payment_batches', payee_bank_change: 'payee_bank_changes', fin_advance: 'v_fin_advances',
};

type Rec = Record<string, unknown>;
const s = (v: unknown) => (v == null || v === '' ? null : String(v));
const n = (v: unknown) => (v == null || v === '' ? null : Number(v));
const sentence = (v: unknown) => { const x = s(v); return x ? x.charAt(0).toUpperCase() + x.slice(1).replace(/_/g, ' ') : null; };

async function workerName(id: unknown): Promise<string | null> {
  if (!id) return null;
  const { data } = await supabase.from('v_worker_roster').select('full_name').eq('id', String(id)).maybeSingle();
  return (data as { full_name?: string } | null)?.full_name ?? null;
}

export async function loadDetail(row: DecideRow): Promise<DecideDetail> {
  const { data, error } = await supabase.from(TABLE[row.entity_type]).select('*').eq('id', row.entity_id).maybeSingle();
  if (error) throw new Error(error.message);
  const r = (data ?? {}) as Rec;
  const facts: DecideFact[] = [];
  const add = (label: DcKey, value: string | null | undefined, tone?: DecideFact['tone']) => { if (value) facts.push({ label: dct(label), value, tone }); };
  const qty = (q: unknown, spec: unknown) => { const v = n(q); return v == null ? null : `${fmtQty(Math.abs(v))} ${spec ? specUom(String(spec)) : ''}`.trim(); };
  const money = (v: unknown, cur?: unknown) => { const x = n(v); return x == null ? null : fmtMoney(x, s(cur) ?? 'ETB'); };

  switch (row.entity_type) {
    case 'custody_use': case 'custody_return': case 'custody_transfer': case 'custody_loss': {
      add('dc.f.material', r.material_spec_id ? specLabel(String(r.material_spec_id)) : null);
      add('dc.f.qty', qty(r.qty, r.material_spec_id));
      add('dc.f.holder', r.holder_id ? personName(String(r.holder_id)) : null);
      add('dc.f.cause', sentence(r.cause));
      add('dc.f.note', s(r.note));
      add('dc.f.when', fmtDateTime(s(r.event_at)));
      const q = n(r.qty);
      return { facts, photoEntity: 'custody_move', moveQty: q == null ? undefined : Math.abs(q), moveUom: r.material_spec_id ? specUom(String(r.material_spec_id)) : '', href: '/custody' };
    }
    case 'custody_case': {
      add('dc.f.kind', sentence(r.kind));
      add('dc.f.material', r.material_spec_id ? specLabel(String(r.material_spec_id)) : null);
      add('dc.f.holder', r.holder_id ? personName(String(r.holder_id)) : null);
      add('dc.f.expected', qty(r.expected, r.material_spec_id));
      add('dc.f.counted', qty(r.actual, r.material_spec_id));
      add('dc.f.difference', qty(r.qty, r.material_spec_id), 'danger');
      add('dc.f.due', fmtDate(s(r.due_at)));
      return { facts, href: '/custody' };
    }
    case 'quality_acceptance': {
      add('dc.f.inspected', fmtQty(n(r.inspected_qty)));
      add('dc.f.accepted', fmtQty(n(r.accepted_qty)), 'success');
      if (Number(r.rejected_qty) > 0) add('dc.f.rejectedQty', fmtQty(n(r.rejected_qty)), 'danger');
      add('dc.f.witness', s(r.witness_name));
      add('dc.f.remarks', s(r.remarks));
      return { facts, href: r.measurement_id ? `/quality/${String(r.measurement_id)}` : '/quality' };
    }
    case 'quality_ncr': {
      add('dc.f.title', s(r.title));
      add('dc.f.class', sentence(r.classification), r.classification === 'critical' ? 'danger' : undefined);
      add('dc.f.where', s(r.location_text));
      add('dc.f.decision', [sentence(r.disposition), s(r.disposition_note)].filter(Boolean).join(' — ') || null);
      add('dc.f.fix', s(r.corrective_action));
      add('dc.f.owner', r.owner_user_id ? personName(String(r.owner_user_id)) : s(r.responsible_party));
      add('dc.f.due', fmtDate(s(r.due_date)));
      return { facts, photoEntity: 'quality_ncr', href: `/quality/ncr/${row.entity_id}` };
    }
    case 'stop_work': {
      add('dc.f.where', s(r.location_text) ?? sentence(r.scope));
      add('dc.f.reasonStop', s(r.reason), 'danger');
      add('dc.f.restart', s(r.restart_conditions));
      add('dc.f.liftAsk', [s(r.lift_request_note), r.lift_requested_by ? personName(String(r.lift_requested_by)) : null].filter(Boolean).join(' · ') || null);
      return { facts, photoEntity: 'stop_work', href: `/site/stop?id=${row.entity_id}` };
    }
    case 'hse_action': {
      add('dc.f.title', s(r.title));
      add('dc.f.owner', r.owner ? personName(String(r.owner)) : null);
      add('dc.f.due', fmtDate(s(r.due_date)));
      add('dc.f.doneNote', s(r.done_note));
      return { facts, photoEntity: 'hse_action', href: `/site/action?id=${row.entity_id}` };
    }
    case 'safety_observation': {
      add('dc.f.kind', sentence(r.kind));
      add('dc.f.risk', sentence(r.risk), r.risk === 'high' ? 'danger' : undefined);
      add('dc.f.title', s(r.description));
      add('dc.f.where', s(r.location_text));
      add('dc.f.fix', s(r.immediate_action));
      return { facts, photoEntity: 'safety_observation' };
    }
    case 'worker_leave': {
      add('dc.f.worker', await workerName(r.worker_id));
      add('dc.f.leaveType', sentence(r.leave_type));
      add('dc.f.dates', [fmtDate(s(r.from_date)), fmtDate(s(r.to_date))].join(' – '));
      add('dc.f.days', s(r.days));
      add('dc.f.reasonStop', s(r.reason));
      return { facts };
    }
    case 'payroll_correction': {
      add('dc.f.worker', await workerName(r.worker_id));
      add('dc.f.kind', sentence(r.kind));
      add('dc.f.when', fmtDate(s(r.work_date)));
      add('dc.f.amount', money(r.amount));
      add('dc.f.net', money(r.net));
      add('dc.f.reasonStop', s(r.reason));
      return { facts };
    }
    case 'site_admin_request': {
      add('dc.f.category', sentence(r.category));
      add('dc.f.title', s(r.title));
      add('dc.f.qty', s(r.qty));
      add('dc.f.neededBy', fmtDate(s(r.needed_by)));
      add('dc.f.priority', sentence(r.priority), r.priority === 'urgent' ? 'danger' : undefined);
      add('dc.f.note', s(r.details));
      return { facts, href: '/site-requests' };
    }
    case 'plant_hire_invoice': {
      add('dc.f.invoice', [s(r.invoice_no), fmtDate(s(r.invoice_date))].filter(Boolean).join(' · ') || null);
      add('dc.f.period', [fmtDate(s(r.period_from)), fmtDate(s(r.period_to))].join(' – '));
      add('dc.f.billed', money(r.billed_amount));
      add('dc.f.supported', money(r.expected_amount));
      add('dc.f.difference', money(r.difference), Math.abs(Number(r.difference ?? 0)) > 0 ? 'warning' : undefined);
      return { facts };
    }
    case 'sc_amendment': {
      add('dc.f.title', s(r.title));
      add('dc.f.reasonStop', s(r.reason));
      add('dc.f.instruction', s(r.instruction_ref));
      add('dc.f.change', money(r.value_change), Number(r.value_change ?? 0) > 0 ? 'warning' : undefined);
      add('dc.f.due', fmtDate(s(r.new_end_date)));
      return { facts };
    }
    case 'estimate': {
      add('dc.f.title', s(r.name));
      add('dc.f.version', s(r.version));
      const t = (r.totals ?? {}) as Rec;
      add('dc.f.total', money(t.tender_incl_tax ?? t.tender, r.currency));
      add('dc.f.note', s(r.notes));
      return { facts };
    }
    case 'payment_batch': {
      add('dc.f.batchTotal', money(r.total));
      add('dc.f.payments', s(r.line_count));
      add('dc.f.method', r.method ? dct(`dc.m.${String(r.method)}` as DcKey) : null);
      add('dc.f.valueDate', fmtDate(s(r.value_date)));
      if (r.bank_account_id) {
        const { data: acc } = await supabase.from('company_bank_accounts').select('name, bank_name, account_no').eq('id', String(r.bank_account_id)).maybeSingle();
        const a = acc as { name?: string; bank_name?: string; account_no?: string } | null;
        add('dc.f.account', a ? [a.name, a.bank_name, a.account_no].filter(Boolean).join(' · ') : null);
      }
      add('dc.f.note', s(r.note));
      add('dc.f.returnedWhy', s(r.return_comment), 'warning');
      const { data: lines } = await supabase.from('payment_batch_lines').select('line_no, payee_name, doc_number, amount, status')
        .eq('batch_id', row.entity_id).neq('status', 'removed').order('line_no');
      const ls = (lines ?? []) as { line_no: number; payee_name: string; doc_number: string; amount: number }[];
      for (const l of ls.slice(0, 8)) facts.push({ label: `${l.line_no}. ${l.payee_name}`, value: `${fmtMoney(Number(l.amount))} · ${l.doc_number}` });
      if (ls.length > 8) facts.push({ label: dct('dc.f.payments'), value: dct('dc.f.more', { n: ls.length - 8 }) });
      return { facts, href: `/finance/batch/${row.entity_id}` };
    }
    case 'payee_bank_change': {
      add('dc.f.payee', s(r.payee_name));
      add('dc.f.payeeKind', r.payee_kind ? dct(`dc.pk.${String(r.payee_kind)}` as DcKey) : null);
      const ch = (label: DcKey, o: unknown, nw: unknown) => {
        const a = s(o) ?? '—'; const b = s(nw) ?? '—';
        add(label, a === b ? b : dct('dc.change', { a, b }), a === b ? undefined : 'warning');
      };
      ch('dc.f.bank', r.old_bank_name, r.new_bank_name);
      ch('dc.f.bankAccount', r.old_bank_account, r.new_bank_account);
      ch('dc.f.tin', r.old_tin, r.new_tin);
      add('dc.f.reasonStop', s(r.reason));
      add('dc.f.when', fmtDateTime(s(r.requested_at)));
      return { facts };
    }
    case 'fin_advance': {
      add('dc.f.holder', [s(r.holder_name), r.holder_kind ? dct(`dc.pk.${String(r.holder_kind)}` as DcKey) : null].filter(Boolean).join(' · ') || null);
      add('dc.f.purpose', s(r.purpose));
      add('dc.f.amount', money(r.amount));
      if (Number(r.ceiling) !== Number(r.amount)) add('dc.f.ceiling', money(r.ceiling));
      add('dc.f.settleBy', fmtDate(s(r.due_date)), r.overdue ? 'danger' : undefined);
      if (Number(r.issued) > 0) add('dc.f.issued', money(r.issued));
      if (r.status === 'issued') add('dc.f.balance', money(r.balance), r.overdue ? 'danger' : undefined);
      add('dc.f.note', s(r.decision_note));
      return { facts, href: `/finance/advance/${row.entity_id}` };
    }
  }
  return { facts };
}
