// Contract for project communications (migration 20261228000030_messages.sql): channels, private groups, direct
// messages, record discussions ("Discuss" on any record) and numbered formal letters, with mentions, links to
// records, attachments, pins, read state. Copy next to contract.ts in each app (npm run sync:contract).

export interface Op { op_id?: string }

export type ConversationKind = 'channel' | 'group' | 'direct' | 'record' | 'letter';
export type MessageKind = 'text' | 'letter' | 'system';
export type LetterStatus = 'open' | 'replied' | 'closed';

export const CONVERSATION_KIND_LABELS: Record<ConversationKind, string> = {
  channel: 'Channel', group: 'Group', direct: 'Direct message', record: 'Discussion', letter: 'Letter',
};
export const LETTER_STATUS_LABELS: Record<LetterStatus, string> = { open: 'Awaiting reply', replied: 'Replied', closed: 'Closed' };
/** Roles that create channels (the administrator is the super admin). */
export const CHANNEL_CREATOR_ROLES = ['admin', 'manager', 'coordinator'] as const;
/** Roles that only see conversations they are listed in. */
export const EXTERNAL_MESSAGE_ROLES = ['architect', 'consultant', 'supervisor', 'client'] as const;
export const MESSAGE_MAX = 8000;

/** A linked record: only the reference is stored; each reader resolves it with their own access. */
export interface MessageLink { entity_type: string; entity_id: string }
export interface LinkPreview extends MessageLink { visible: boolean; title: string | null }

/** Record types that can be discussed or linked (app.msg_record_table + design documents). */
export const LINKABLE_TYPES: Record<string, { label: string; route: (id: string) => string }> = {
  project_document: { label: 'Drawing / document', route: () => '/drawings' },
  rfi: { label: 'RFI', route: () => '/office#rfis' },
  submittal: { label: 'Submittal', route: () => '/office#submittals' },
  snag: { label: 'Snag', route: () => '/quality#snags' },
  inspection: { label: 'Inspection', route: (id) => `/quality/inspections/${id}` },
  meeting: { label: 'Meeting', route: () => '/office#meetings' },
  risk: { label: 'Risk', route: () => '/office#risks' },
  material_request: { label: 'Request', route: (id) => `/requests/${id}` },
  purchase_order: { label: 'Purchase order', route: (id) => `/procurement/po/${id}` },
  variation: { label: 'Variation', route: () => '/billing#variations' },
  form_submission: { label: 'Site form', route: () => '/forms#entries' },
  design_document: { label: 'Design document', route: (id) => `/design?doc=${id}` },
};

export interface Conversation {
  id: string; project_id: string; kind: ConversationKind; name: string | null; topic: string | null; open_internal: boolean;
  is_default: boolean; entity_type: string | null; entity_id: string | null; archived_at: string | null; created_by: string | null;
  created_at: string; last_message_at: string | null; updated_at: string;
}
/** v_my_conversations — one row per conversation the caller can read. */
export interface MyConversation extends Conversation {
  title: string | null; is_member: boolean; last_read_at: string | null; unread: number;
  last_body: string | null; last_author_id: string | null; last_author_name: string | null;
  letter_number: string | null; letter_status: LetterStatus | null; letter_reply_by: string | null; letter_overdue: boolean | null;
}
export interface ConversationMember { conversation_id: string; user_id: string; member_role: 'owner' | 'member'; added_by: string | null; added_at: string; updated_at: string }
export interface Message {
  id: string; conversation_id: string; project_id: string; author_id: string; parent_id: string | null; kind: MessageKind;
  body: string; mentions: string[]; links: MessageLink[]; reply_count: number; edited_at: string | null; deleted_at: string | null;
  deleted_by: string | null; pinned_at: string | null; pinned_by: string | null; created_at: string; updated_at: string;
}
export interface Letter {
  message_id: string; conversation_id: string; project_id: string; number: string; subject: string; to_users: string[]; cc_users: string[];
  reply_by: string | null; status: LetterStatus; replied_at: string | null; replied_by: string | null; closed_at: string | null;
  closed_by: string | null; created_by: string; created_at: string; updated_at: string;
}
export interface MessagePerson { id: string; name: string; role: string; messaging_enabled: boolean }
export interface ConversationDetail {
  id: string; kind: ConversationKind; title: string | null; topic: string | null; open_internal: boolean; is_default: boolean;
  archived_at: string | null; entity_type: string | null; entity_id: string | null; can_manage: boolean; can_post: boolean;
  members: { id: string; name: string | null; member_role: 'owner' | 'member'; role: string }[];
  letter: (Letter & { to_names: (string | null)[]; cc_names: (string | null)[]; overdue: boolean }) | null;
}
export interface MessageSearchHit {
  id: string; conversation_id: string; parent_id: string | null; author_id: string; author_name: string | null; body: string;
  created_at: string; conversation_title: string | null;
}
export interface MessageSettings { id: 1; edit_window_minutes: number; retention_days: number | null; updated_by: string | null; updated_at: string }
export interface MessageUserSetting { user_id: string; messaging_enabled: boolean; note: string | null; updated_by: string | null; updated_at: string }

// ---------------------------------------------------------------------------
// RPC payloads (all take { p: payload })
// ---------------------------------------------------------------------------
export interface CreateConversationPayload extends Op {
  id: string; project_id: string; kind: 'channel' | 'group'; name: string; topic?: string | null; open_internal?: boolean; member_ids?: string[];
}
export interface SendMessagePayload extends Op {
  id: string; conversation_id: string; body: string; parent_id?: string | null; mentions?: string[]; links?: MessageLink[];
}
export interface SendLetterPayload extends Op {
  id: string; project_id: string; subject: string; body: string; to: string[]; cc?: string[]; reply_by?: string | null; links?: MessageLink[];
}
export interface RpcMapMessages {
  msg_ensure_project: { project_id: string };
  msg_create_conversation: CreateConversationPayload;
  msg_open_direct: { project_id: string; user_id: string };
  msg_open_record: { project_id: string; entity_type: string; entity_id: string };
  msg_update_conversation: { conversation_id: string; name?: string; topic?: string | null; open_internal?: boolean; archived?: boolean };
  msg_set_members: { conversation_id: string; add?: string[]; remove?: string[] };
  msg_send: SendMessagePayload;
  msg_edit: { message_id: string; body: string };
  msg_delete: { message_id: string };
  msg_pin: { message_id: string; pinned: boolean };
  msg_mark_read: { conversation_id: string; at?: string };
  msg_send_letter: SendLetterPayload;
  msg_letter_action: { message_id: string; action: 'close' | 'reopen' };
  msg_people: { project_id: string };
  msg_link_preview: { project_id: string; links: MessageLink[] };
  msg_search: { project_id: string; q: string; conversation_id?: string | null };
  msg_conversation_detail: { conversation_id: string };
  msg_unread_total: { project_id: string };
  msg_admin_set_user: { user_id: string; enabled: boolean; note?: string | null };
  msg_admin_settings: { edit_window_minutes?: number; retention_days?: number | null };
  msg_run_retention: Record<string, never>;
  msg_export: { conversation_id: string };
}
export type RpcNameMessages = keyof RpcMapMessages;

/** Phone sync: conversations / members / letters in full, messages from the last 30 days. */
export const SYNC_TABLES_MESSAGES = [
  { name: 'msg_conversations', pk: ['id'] },
  { name: 'msg_members', pk: ['conversation_id', 'user_id'], parent: 'conversation_id' },
  { name: 'msg_reads', pk: ['conversation_id', 'user_id'] },
  { name: 'msg_letters', pk: ['message_id'] },
  { name: 'msg_messages', pk: ['id'], parent: 'conversation_id' },
] as const;

/** "@Name" tokens in a draft → the ids of the people whose names appear (longest names first). */
export function extractMentions(body: string, people: { id: string; name: string }[]): string[] {
  const found = new Set<string>();
  const lower = body.toLowerCase();
  for (const p of [...people].sort((a, b) => b.name.length - a.name.length)) {
    if (p.name && lower.includes(`@${p.name.toLowerCase()}`)) found.add(p.id);
  }
  return [...found];
}

/** Conversation title with a fallback per kind. */
export function conversationTitle(c: Pick<MyConversation, 'kind' | 'title' | 'name'>): string {
  return c.title || c.name || CONVERSATION_KIND_LABELS[c.kind];
}
