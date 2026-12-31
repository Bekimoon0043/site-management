// Phone finance controls (M22, migration 20261231000040_finance_controls.sql): payment batches, advances and month close,
// read ONLINE (row-level security decides what each person sees: payment roles see the project's batches and advances,
// anyone else only their own advances). The last copy is kept on the phone so the screens still open offline.
// Decisions (approve a batch, confirm bank details, approve an advance) go through the phone decisions inbox (lib/decide);
// requesting or cancelling your own advance is sent straight to the server (never queued in the outbox).
import * as Crypto from 'expo-crypto';
import { kvGet, kvSet } from './db';
import { supabase } from './supabase';
import type { AppRole } from './contract';

/** Same role gates as the web console (web/src/nav.tsx + components/finance/controls-data FC_ROLES). */
export const FIN_ROLES = {
  /** /finance/payments — payment batches */
  batches: ['coordinator', 'manager', 'finance', 'admin'],
  /** /finance/advances — everyone internal who may ask for an advance */
  advances: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'finance', 'admin'],
  /** /finance/close — month close */
  close: ['manager', 'finance', 'admin'],
  /** see every advance of the project with amounts (app.can_see_payments) */
  allAdvances: ['office_engineer', 'coordinator', 'manager', 'finance', 'admin'],
} as const satisfies Record<string, readonly AppRole[]>;
export type FinArea = keyof typeof FIN_ROLES;
export const canFin = (role: AppRole | null | undefined, a: FinArea): boolean => !!role && (FIN_ROLES[a] as readonly string[]).includes(role);
/** Show the Finance entry at all (any finance page the web shows this role). */
export const showFinance = (role: AppRole | null | undefined) => canFin(role, 'batches') || canFin(role, 'advances') || canFin(role, 'close');

export type BatchStatus = 'draft' | 'submitted' | 'approved' | 'sent' | 'cancelled';
export interface PaymentBatch {
  id: string; project_id: string; number: string; bank_account_id: string; method: 'bank_transfer' | 'cheque'; value_date: string;
  status: BatchStatus; total: number; line_count: number; note: string | null; return_comment: string | null; cancel_reason?: string | null;
  prepared_by: string | null; submitted_at?: string | null; approved_by: string | null; approved_at: string | null; sent_by: string | null; sent_at: string | null;
  created_at: string;
}
export interface BatchLine {
  id: string; batch_id: string; line_no: number; doc_type: string; doc_id: string; doc_number: string; payee_name: string; payee_account: string | null;
  amount: number; reference: string | null; status: 'included' | 'paid' | 'removed';
}
export interface BankAccount { id: string; name: string; bank_name: string; account_no: string; currency: string }
export type AdvanceStatus = 'requested' | 'approved' | 'issued' | 'settled' | 'rejected' | 'cancelled';
export interface Advance {
  id: string; project_id: string; number: string; holder_kind: 'staff' | 'supplier' | 'subcontractor'; holder_user_id: string | null; holder_name: string;
  purpose: string; amount: number; ceiling: number; due_date: string; status: AdvanceStatus; requested_by: string | null; requested_at: string;
  approved_by: string | null; approved_at: string | null; decision_note: string | null;
  issued: number; supported: number; refunded: number; recovered: number; written_off: number; balance: number; overdue: boolean; last_entry: string | null;
}
export interface AdvanceEntry {
  id: string; advance_id: string; kind: 'issue' | 'support' | 'refund' | 'recovery' | 'write_off'; entry_date: string; amount: number;
  method: string | null; reference: string | null; recovery_doc: string | null; note: string | null; recorded_by: string | null;
}
export interface FinancePeriod {
  id: string; month: string; status: 'closed' | 'reopened'; note: string | null; closed_by: string | null; closed_at: string | null;
  reopened_by: string | null; reopened_at: string | null; reopen_reason: string | null;
}
export interface PeriodChecks {
  invoices_not_approved: number; approved_unpaid: number; batches_not_sent: number; petty_unclaimed: number; advances_overdue: number;
  payee_changes_pending: number; plant_unposted: boolean; cost_total: number;
}

// ---------------------------------------------------------------------------
// Online reads with an offline copy
// ---------------------------------------------------------------------------
export interface Cached<T> { data: T; at: string | null }
const key = (what: string, projectId: string) => `fin:${what}:${projectId}`;

export function cached<T>(what: string, projectId: string, empty: T): Cached<T> {
  try { const raw = kvGet(key(what, projectId)); if (raw) return JSON.parse(raw) as Cached<T>; } catch { /* corrupt → empty */ }
  return { data: empty, at: null };
}
function keep<T>(what: string, projectId: string, data: T): Cached<T> {
  const out = { data, at: new Date().toISOString() };
  kvSet(key(what, projectId), JSON.stringify(out));
  return out;
}
const ok = <T,>(r: { data: unknown; error: { message: string } | null }): T => { if (r.error) throw new Error(r.error.message); return (r.data ?? []) as T; };

export async function loadBatches(projectId: string): Promise<Cached<PaymentBatch[]>> {
  const rows = ok<PaymentBatch[]>(await supabase.from('payment_batches').select('*').eq('project_id', projectId)
    .order('created_at', { ascending: false }).limit(300));
  return keep('batches', projectId, rows);
}
export interface BatchDetail { batch: PaymentBatch | null; lines: BatchLine[]; account: BankAccount | null }
export async function loadBatch(projectId: string, id: string): Promise<Cached<BatchDetail>> {
  const batch = ok<PaymentBatch | null>(await supabase.from('payment_batches').select('*').eq('id', id).maybeSingle());
  const lines = ok<BatchLine[]>(await supabase.from('payment_batch_lines').select('*').eq('batch_id', id).order('line_no'));
  const account = batch?.bank_account_id
    ? ok<BankAccount | null>(await supabase.from('company_bank_accounts').select('id, name, bank_name, account_no, currency').eq('id', batch.bank_account_id).maybeSingle())
    : null;
  return keep(`batch:${id}`, projectId, { batch, lines, account });
}
export async function loadAdvances(projectId: string): Promise<Cached<Advance[]>> {
  const rows = ok<Advance[]>(await supabase.from('v_fin_advances').select('*').eq('project_id', projectId)
    .order('requested_at', { ascending: false }).limit(500));
  return keep('advances', projectId, rows);
}
export interface AdvanceDetail { advance: Advance | null; entries: AdvanceEntry[] }
export async function loadAdvance(projectId: string, id: string): Promise<Cached<AdvanceDetail>> {
  const advance = ok<Advance | null>(await supabase.from('v_fin_advances').select('*').eq('id', id).maybeSingle());
  const entries = ok<AdvanceEntry[]>(await supabase.from('fin_advance_entries').select('*').eq('advance_id', id).order('entry_date').order('created_at'));
  return keep(`advance:${id}`, projectId, { advance, entries });
}
export interface CloseData { periods: FinancePeriod[]; month: string; checks: PeriodChecks | null }
export async function loadClose(projectId: string): Promise<Cached<CloseData>> {
  const periods = ok<FinancePeriod[]>(await supabase.from('finance_periods').select('*').eq('project_id', projectId).order('month', { ascending: false }).limit(36));
  const month = lastMonth();
  const { data, error } = await supabase.rpc('finance_period_checks', { p_project: projectId, p_month: `${month}-01` });
  if (error) throw new Error(error.message);
  const checks = data && Object.keys(data as object).length ? (data as PeriodChecks) : null;
  return keep('close', projectId, { periods, month, checks });
}

// ---------------------------------------------------------------------------
// Writes (online only)
// ---------------------------------------------------------------------------
async function rpc(name: 'save_advance' | 'advance_action', payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: Crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  return (data ?? {}) as Record<string, unknown>;
}
/** Ask for an advance for yourself (save_advance, holder_kind staff). Returns the advance number. */
export async function requestAdvance(projectId: string, v: { purpose: string; amount: number; due_date: string }): Promise<{ id: string; number: string }> {
  const id = Crypto.randomUUID();
  const r = await rpc('save_advance', { id, project_id: projectId, holder_kind: 'staff', purpose: v.purpose.trim(), amount: v.amount, due_date: v.due_date });
  return { id, number: String(r.number ?? '') };
}
export const cancelAdvance = (id: string, note: string) => rpc('advance_action', { advance_id: id, action: 'cancel', note: note.trim() || undefined });

// ---------------------------------------------------------------------------
// Dates (East Africa time, as the server's app.eat_date)
// ---------------------------------------------------------------------------
const eatNow = () => new Date(Date.now() + 3 * 3600_000);
export const eatToday = () => eatNow().toISOString().slice(0, 10);
/** "2026-11" for the month before today. */
export const lastMonth = () => { const n = eatNow(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, 1)).toISOString().slice(0, 7); };
