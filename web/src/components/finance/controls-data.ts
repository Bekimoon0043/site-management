// Finance controls data layer (migration 20261231000040_finance_controls.sql): payment batches, bank reconciliation,
// month close, advances and payee bank-detail changes. The server re-checks every role, MFA step and rule.
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type { AppRole } from '../../lib/contract';
import { withStepUp } from '../Mfa';

export type FcRpc =
  | 'save_bank_account' | 'save_payment_batch' | 'payment_batch_action'
  | 'import_bank_statement' | 'bank_auto_match' | 'bank_match' | 'bank_reconciliation_action'
  | 'finance_period_action' | 'save_advance' | 'advance_action' | 'request_payee_change' | 'payee_change_action'
  | 'set_advance_recovery' | 'cancel_payroll_approval';

/** Calls a finance-controls RPC; approving / sending / confirming may ask for the authenticator code first. */
export async function fcRpc(name: FcRpc, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const data = await withStepUp(async () => {
    const { data: d, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
    if (error) throw new Error(error.message);
    return d;
  });
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

const rpcRows = async <T,>(fn: string, args: Record<string, unknown>) => {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(error.message);
  return (data ?? null) as T;
};

export const FC_ROLES = {
  prepareBatch: ['finance', 'admin'],
  approveBatch: ['manager', 'admin'],
  bankAccounts: ['finance', 'admin'],
  reconcile: ['finance', 'manager', 'admin'],
  closeMonth: ['finance', 'manager', 'admin'],
  advanceRequestOthers: ['finance', 'coordinator', 'manager', 'admin'],
  advanceApprove: ['manager', 'admin'],
  advanceMoney: ['finance', 'admin'],
  advanceWorker: ['finance', 'office_engineer', 'coordinator', 'manager', 'admin'],
  advancePlan: ['finance', 'manager', 'admin'],
  payrollCancel: ['manager', 'admin'],
  payeeReview: ['finance', 'manager', 'admin'],
} as const satisfies Record<string, readonly AppRole[]>;
export const canFc = (role: AppRole | null | undefined, a: keyof typeof FC_ROLES) => !!role && (FC_ROLES[a] as readonly string[]).includes(role);

export const DOC_LABELS: Record<string, string> = {
  sc_certificate: 'Subcontract certificate', payroll: 'Payroll', supplier_invoice: 'Supplier invoice', petty_cash: 'Petty cash claim',
  payroll_correction: 'Payroll correction', advance: 'Advance', batch_line: 'Payment batch', advance_entry: 'Advance',
};
export const METHOD_LABELS: Record<string, string> = { bank_transfer: 'Bank transfer', cheque: 'Cheque', cash: 'Cash' };

export interface BankAccount { id: string; name: string; bank_name: string; account_no: string; currency: string; project_id: string | null; is_active: boolean }
export interface PaymentBatch {
  id: string; project_id: string; number: string; bank_account_id: string; method: 'bank_transfer' | 'cheque'; value_date: string;
  status: 'draft' | 'submitted' | 'approved' | 'sent' | 'cancelled'; total: number; line_count: number; note: string | null; return_comment: string | null;
  prepared_by: string | null; approved_by: string | null; approved_at: string | null; sent_by: string | null; sent_at: string | null; created_at: string;
}
export interface BatchLine { id: string; batch_id: string; line_no: number; doc_type: string; doc_id: string; doc_number: string; payee_name: string; payee_account: string | null; amount: number; reference: string | null; status: string }
export interface PayableDoc { doc_type: string; doc_id: string; doc_number: string; payee_name: string; payee_account: string | null; amount: number; approved_at: string | null; blocked: string | null }
export interface StatementLine { id: string; bank_account_id: string; txn_date: string; description: string | null; reference: string | null; amount: number; balance: number | null; status: 'unmatched' | 'matched' | 'ignored'; match_kind: string | null; match_id: string | null; note: string | null }
export interface BookItem { kind: string; id: string; project_id: string; pay_date: string; amount: number; reference: string | null; payee_name: string; doc_number: string; batch_number: string | null }
export interface Reconciliation { month: string; statement: StatementLine[]; book_open: BookItem[]; book_matched: BookItem[]; record: { status: string; closing_balance: number | null; confirmed_at: string | null; reopen_reason: string | null } | null }
export interface Advance {
  id: string; project_id: string; number: string; holder_kind: 'staff' | 'supplier' | 'subcontractor' | 'worker'; holder_user_id: string | null; holder_name: string; purpose: string;
  amount: number; ceiling: number; due_date: string; status: 'requested' | 'approved' | 'issued' | 'settled' | 'rejected' | 'cancelled';
  requested_by: string | null; requested_at: string; approved_by: string | null; decision_note: string | null;
  issued: number; supported: number; refunded: number; recovered: number; written_off: number; balance: number; overdue: boolean; last_entry: string | null;
  // recovery plan (20261231000092_advance_recovery.sql)
  labour_worker_id: string | null; recovery_method: RecoveryMethod; recovery_installment: number | null; recovery_pct: number | null;
  recovery_cap_pct: number; recovery_start: string | null;
}
export type RecoveryMethod = 'none' | 'installment' | 'percent';
/** One advance deducted on one payroll: planned while the payroll is open, posted on approval, reversed if it is cancelled. */
export interface PayrollAdvanceRecovery {
  id: string; payroll_id: string; worker_id: string; advance_id: string; planned_amount: number; amount: number;
  status: 'pending' | 'posted' | 'reversed' | 'cancelled'; fin_advances?: { number: string } | null; labour_payrolls?: { number: string; status: string } | null;
}
export interface AdvanceEntry { id: string; advance_id: string; kind: string; entry_date: string; amount: number; method: string | null; reference: string | null; recovery_doc: string | null; note: string | null; recorded_by: string | null }
export interface FinancePeriod { id: string; month: string; status: 'closed' | 'reopened'; closed_by: string | null; closed_at: string | null; reopened_by: string | null; reopened_at: string | null; reopen_reason: string | null }
export interface PeriodChecks { invoices_not_approved: number; approved_unpaid: number; batches_not_sent: number; petty_unclaimed: number; advances_overdue: number; payee_changes_pending: number; plant_unposted: number; cost_total: number }
export interface PayeeChange {
  id: string; number: string; payee_kind: string; payee_id: string; project_id: string | null; payee_name: string;
  old_bank_name: string | null; old_bank_account: string | null; old_tin: string | null; new_bank_name: string | null; new_bank_account: string | null; new_tin: string | null;
  reason: string | null; status: string; requested_by: string | null; requested_at: string; decided_by: string | null; decision_note: string | null;
}

export const loadBankAccounts = async () => check(await supabase.from('company_bank_accounts').select('*').order('name')) as BankAccount[];
export const loadBatches = (projectId: string) => fetchAll<PaymentBatch>((a, b) => supabase.from('payment_batches').select('*')
  .eq('project_id', projectId).order('created_at', { ascending: false }).range(a, b));
export const loadBatchLines = async (batchId: string) => check(await supabase.from('payment_batch_lines').select('*').eq('batch_id', batchId).order('line_no')) as BatchLine[];
export const loadPayable = (projectId: string) => rpcRows<PayableDoc[]>('payable_documents', { p_project: projectId }).then((r) => r ?? []);
export const loadReconciliation = (accountId: string, month: string) => rpcRows<Reconciliation>('bank_reconciliation', { p_account: accountId, p_month: `${month}-01` });
export const loadAdvances = (projectId: string) => fetchAll<Advance>((a, b) => supabase.from('v_fin_advances').select('*')
  .eq('project_id', projectId).order('requested_at', { ascending: false }).range(a, b));
export const loadAdvanceEntries = async (id: string) => check(await supabase.from('fin_advance_entries').select('*').eq('advance_id', id).order('entry_date').order('created_at')) as AdvanceEntry[];
export const loadAdvanceRecoveries = async (advanceId: string) => check(await supabase.from('payroll_advance_recoveries')
  .select('*, labour_payrolls(number, status)').eq('advance_id', advanceId).order('created_at')) as PayrollAdvanceRecovery[];
export const loadPayrollRecoveries = async (payrollId: string) => check(await supabase.from('payroll_advance_recoveries')
  .select('*, fin_advances(number)').eq('payroll_id', payrollId).in('status', ['pending', 'posted', 'reversed'])) as PayrollAdvanceRecovery[];
export const loadPeriods = async (projectId: string) => check(await supabase.from('finance_periods').select('*').eq('project_id', projectId).order('month', { ascending: false })) as FinancePeriod[];
export const loadPeriodChecks = (projectId: string, month: string) => rpcRows<PeriodChecks>('finance_period_checks', { p_project: projectId, p_month: `${month}-01` });
export const loadPayeeChange = async (id: string) => check(await supabase.from('payee_bank_changes').select('*').eq('id', id).maybeSingle()) as PayeeChange | null;
export const loadPayeeChanges = async () => check(await supabase.from('payee_bank_changes').select('*').order('requested_at', { ascending: false }).limit(200)) as PayeeChange[];

/** "2026-11" for the month before today (East Africa time). */
export const lastMonth = () => { const n = new Date(Date.now() + 3 * 3600_000); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, 1)).toISOString().slice(0, 7); };
export const thisMonth = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7);
export const today = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
export const monthLabel = (m: string) => new Date(`${m.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Minimal CSV parser (quoted fields, commas, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); f = ''; if (row.some((x) => x.trim())) rows.push(row); row = []; }
    else f += c;
  }
  row.push(f); if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}
