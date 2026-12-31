// Contract notice register on the phone (spec M24): read online from v_contract_notices (last result kept in kv so the
// list still opens offline), write online through the existing RPCs (save_contract_notice, contract_notice_action).
// Notices are office records — no outbox; the server re-checks roles (app.ca_guard) and every rule.
import * as Crypto from 'expo-crypto';
import { kvGet, kvSet } from './db';
import { supabase } from './supabase';
import type { AppRole } from './contract';
import { NOTICE_ROLES, SENIOR_NOTICE_TYPES, type ContractNotice, type RpcMapNotices } from './contract-notices';
import { nt } from './notices-i18n';

/** Who opens the register (web nav /notices). */
export const NOTICE_VIEW_ROLES: AppRole[] = ['office_engineer', 'coordinator', 'manager', 'site_engineer', 'admin'];
export const canSeeNotices = (role: AppRole | null | undefined) => !!role && NOTICE_VIEW_ROLES.includes(role);
export const canWriteNotices = (role: AppRole | null | undefined) => !!role && (NOTICE_ROLES as readonly string[]).includes(role);
const SENIOR: AppRole[] = ['coordinator', 'manager', 'admin'];
export const isSeniorNoticeRole = (role: AppRole | null | undefined) => !!role && SENIOR.includes(role);

export interface NoticeCache { at: string; rows: ContractNotice[] }
const key = (projectId: string) => `cache:notices:${projectId}`;

export function cachedNotices(projectId: string): NoticeCache | null {
  try { const raw = kvGet(key(projectId)); return raw ? JSON.parse(raw) as NoticeCache : null; } catch { return null; }
}

export async function refreshNotices(projectId: string): Promise<NoticeCache> {
  const { data, error } = await supabase.from('v_contract_notices').select('*').eq('project_id', projectId)
    .order('created_at', { ascending: false }).limit(500);
  if (error) throw new Error(error.message);
  const cache = { at: new Date().toISOString(), rows: (data ?? []) as ContractNotice[] };
  kvSet(key(projectId), JSON.stringify(cache));
  return cache;
}

export async function noticeRpc<N extends keyof RpcMapNotices>(name: N, payload: Omit<RpcMapNotices[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: Crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  return (data ?? {}) as Record<string, unknown>;
}

/** Days from today (local) to an ISO date; negative = past. */
export function daysTo(iso: string | null): number | null {
  if (!iso) return null;
  const now = new Date();
  const a = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - a) / 86400000);
}

export type Urgency = 'danger' | 'warning' | 'neutral' | 'success';
/** Countdown text and tone for a notice: the issue deadline while a draft, then the response due date. */
export function countdown(n: ContractNotice): { text: string | null; tone: Urgency; days: number | null } {
  if (n.status === 'draft') {
    const d = daysTo(n.deadline);
    if (d == null) return { text: null, tone: 'neutral', days: null };
    if (d < 0) return { text: nt('nc.daysOver', { n: -d }), tone: 'danger', days: d };
    if (d === 0) return { text: nt('nc.dueToday'), tone: 'danger', days: d };
    return { text: nt('nc.daysLeft', { n: d }), tone: d <= 7 ? 'warning' : 'neutral', days: d };
  }
  if (n.status === 'issued' || n.status === 'acknowledged') {
    const d = daysTo(n.response_due);
    if (d == null) return { text: null, tone: 'neutral', days: null };
    if (d < 0) return { text: nt('nc.respOver', { n: -d }), tone: 'danger', days: d };
    if (d === 0) return { text: nt('nc.respToday'), tone: 'warning', days: d };
    return { text: nt('nc.respIn', { n: d }), tone: d <= 7 ? 'warning' : 'neutral', days: d };
  }
  return { text: null, tone: n.status === 'responded' ? 'success' : 'neutral', days: null };
}

export const isOpenNotice = (n: ContractNotice) => n.status !== 'closed' && n.status !== 'time_barred';

/** noticeNext() from the contract, translated. */
export function noticeNextT(n: ContractNotice): string {
  if (n.status === 'draft') return n.is_overdue ? nt('nc.n.issueNow') : n.deadline ? nt('nc.n.issueBefore') : nt('nc.n.issue');
  if (n.status === 'issued' || n.status === 'acknowledged') {
    if (n.direction === 'incoming') return n.response_overdue ? nt('nc.n.oursOver') : nt('nc.n.ours');
    return n.response_overdue ? nt('nc.n.theirsOver') : nt('nc.n.theirs');
  }
  if (n.status === 'responded') return nt('nc.n.close');
  return '';
}

export type NoticeAction = 'issue' | 'acknowledge' | 'respond' | 'close' | 'time_bar' | 'reopen';
/** Actions the server would accept for this notice and role (it re-checks). */
export function noticeActions(n: ContractNotice, role: AppRole | null | undefined): NoticeAction[] {
  if (!canWriteNotices(role)) return [];
  const senior = isSeniorNoticeRole(role);
  const out: NoticeAction[] = [];
  const viaEot = !!n.eot_claim_id;
  if (n.status === 'draft' && n.direction === 'outgoing' && !viaEot && (senior || !SENIOR_NOTICE_TYPES.includes(n.notice_type))) out.push('issue');
  if (n.status === 'issued') out.push('acknowledge');
  if (n.status === 'issued' || n.status === 'acknowledged') out.push('respond');
  if (n.status === 'draft' && senior && !viaEot) out.push('time_bar');
  if (n.status !== 'closed' && n.status !== 'time_barred' && !viaEot) out.push('close');
  if ((n.status === 'closed' || n.status === 'time_barred') && senior && !viaEot) out.push('reopen');
  return out;
}
