// Contractual notice register (spec M24) — migration 20261231000021_contract_notices.sql.
// Copied to web/src/lib and mobile/src/lib; keep the copies identical.

export interface Op { op_id?: string }

export type NoticeType = 'delay' | 'claim' | 'eot' | 'variation' | 'instruction' | 'suspension' | 'defects' | 'payment' | 'termination' | 'other';
export type NoticeDirection = 'outgoing' | 'incoming';
export type NoticeStatus = 'draft' | 'issued' | 'acknowledged' | 'responded' | 'closed' | 'time_barred';
export type NoticeDelivery = 'hand' | 'email' | 'letter' | 'courier' | 'portal' | 'other';
export type NoticeSource = 'rfi' | 'site_instruction' | 'variation' | 'eot_claim' | 'meeting_action' | 'other';

export const NOTICE_TYPE_LABELS: Record<NoticeType, string> = {
  delay: 'Delay notice', claim: 'Claim notice', eot: 'Extension of time', variation: 'Variation notice', instruction: 'Instruction',
  suspension: 'Suspension', defects: 'Defects notice', payment: 'Payment notice', termination: 'Termination', other: 'Other notice',
};
export const NOTICE_STATUS_LABELS: Record<NoticeStatus, string> = {
  draft: 'Not issued yet', issued: 'Issued', acknowledged: 'Acknowledged', responded: 'Responded', closed: 'Closed', time_barred: 'Time-barred',
};
export const NOTICE_DELIVERY_LABELS: Record<NoticeDelivery, string> = {
  hand: 'By hand', email: 'Email', letter: 'Letter', courier: 'Courier', portal: 'Portal', other: 'Other',
};
export const NOTICE_SOURCE_LABELS: Record<NoticeSource, string> = {
  rfi: 'RFI', site_instruction: 'Site instruction', variation: 'Variation', eot_claim: 'EOT claim', meeting_action: 'Meeting action', other: 'Other',
};
/** Notice types only the coordinator / manager may issue (the server re-checks). */
export const SENIOR_NOTICE_TYPES: NoticeType[] = ['claim', 'eot', 'suspension', 'termination'];
/** Roles that prepare and record notices (contract admin roles). */
export const NOTICE_ROLES = ['office_engineer', 'coordinator', 'manager', 'admin'] as const;

/** Row of v_contract_notices. */
export interface ContractNotice {
  id: string; project_id: string; number: string; notice_type: NoticeType; direction: NoticeDirection; title: string; description: string | null;
  event_date: string | null; discovered_on: string | null; notice_days: number | null; deadline: string | null;
  sender: string | null; recipient: string | null; reference: string | null; signatory: string | null; delivery_method: NoticeDelivery | null;
  issued_on: string | null; issued_late: boolean; acknowledged_on: string | null; response_due: string | null; responded_on: string | null;
  response_ref: string | null; response_note: string | null; status: NoticeStatus; closed_reason: string | null;
  source_type: NoticeSource | null; source_id: string | null; eot_claim_id: string | null; owner_id: string | null; owner_name: string | null;
  created_by: string; created_at: string; updated_at: string;
  type_label: string; days_left: number | null; is_overdue: boolean; response_overdue: boolean; response_side: string;
}

export interface NoticePeriod { notice_type: NoticeType; label: string; notice_days: number; response_days: number; is_default: boolean }

export interface SaveContractNoticePayload extends Op {
  id: string; project_id: string; notice_type: NoticeType; direction?: NoticeDirection; title: string; description?: string;
  event_date?: string; discovered_on?: string; sender?: string; recipient?: string; reference?: string; signatory?: string;
  delivery_method?: NoticeDelivery; owner_id?: string; source_type?: NoticeSource; source_id?: string; issued_on?: string; response_due?: string;
}
export interface ContractNoticeActionPayload extends Op {
  notice_id: string; action: 'issue' | 'acknowledge' | 'respond' | 'close' | 'time_bar' | 'reopen';
  issued_on?: string; reference?: string; delivery_method?: NoticeDelivery; signatory?: string; recipient?: string;
  acknowledged_on?: string; responded_on?: string; response_ref?: string; note?: string; reason?: string;
}
export interface SaveNoticePeriodsPayload extends Op {
  project_id: string; periods: { notice_type: NoticeType; notice_days: number; response_days?: number }[];
}

export interface RpcMapNotices {
  save_contract_notice: SaveContractNoticePayload;     // → { ok, id, number, status, deadline, response_due }
  contract_notice_action: ContractNoticeActionPayload; // → { ok, id, number, status, issued_late }
  save_notice_periods: SaveNoticePeriodsPayload;       // → { ok }
}

/** Plain-words "what is next" for a notice. */
export function noticeNext(n: Pick<ContractNotice, 'status' | 'direction' | 'deadline' | 'response_due' | 'is_overdue' | 'response_overdue'>): string {
  if (n.status === 'draft') return n.is_overdue ? 'Past its deadline — issue now or mark time-barred' : n.deadline ? 'Issue before the deadline' : 'Issue it';
  if (n.status === 'issued' || n.status === 'acknowledged') {
    if (n.direction === 'incoming') return n.response_overdue ? 'Our response is overdue' : 'We must respond';
    return n.response_overdue ? 'Their response is overdue — follow up' : 'Waiting for their response';
  }
  if (n.status === 'responded') return 'Close it when settled';
  return '';
}
