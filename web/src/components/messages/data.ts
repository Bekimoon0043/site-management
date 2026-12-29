// Project communications: RPC wrappers and loaders (migration 20261228000030_messages.sql). All writes go
// through security-definer RPCs; reads use RLS (each reader sees only conversations they may read).
import { check, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import type {
  ConversationDetail, LinkPreview, Message, MessageLink, MessagePerson, MessageSearchHit, MessageSettings,
  MessageUserSetting, MyConversation, RpcMapMessages, RpcNameMessages,
} from '../../lib/contract-messages';
import type { AttachmentRow } from '../../lib/contract-photos';

/** Poll interval for the open conversation and the list (the API has no realtime on the local server). */
export const MESSAGE_POLL_MS = 10_000;
export const LIST_POLL_MS = 20_000;

/** Calls a messaging RPC with a fresh op_id (same contract as lib/supabase rpc). */
export async function msgRpc<N extends RpcNameMessages, R = Record<string, unknown>>(
  name: N, payload: Omit<RpcMapMessages[N], 'op_id'> & { op_id?: string },
): Promise<R> {
  const p = { op_id: crypto.randomUUID(), ...payload };
  const { data, error } = await supabase.rpc(name, { p });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return data as R;
}

/** Read-only RPC (no cache invalidation). */
async function readRpc<R>(name: RpcNameMessages, p: Record<string, unknown>): Promise<R> {
  const { data, error } = await supabase.rpc(name, { p });
  if (error) throw new Error(error.message);
  return data as R;
}

const ensured = new Set<string>();
export async function loadConversations(projectId: string): Promise<MyConversation[]> {
  // Makes sure the project's General channel exists (older projects, restored data) — once per session.
  if (!ensured.has(projectId)) {
    ensured.add(projectId);
    await readRpc('msg_ensure_project', { project_id: projectId }).catch(() => null);
  }
  const rows = check(await supabase.from('v_my_conversations').select('*').eq('project_id', projectId)
    .order('last_message_at', { ascending: false, nullsFirst: false }).limit(500)) as MyConversation[];
  return rows;
}

export async function loadMessages(conversationId: string): Promise<Message[]> {
  const rows = check(await supabase.from('msg_messages').select('*').eq('conversation_id', conversationId)
    .order('created_at', { ascending: false }).limit(400)) as Message[];
  return rows.reverse();
}

export async function loadAttachments(messageIds: string[]): Promise<AttachmentRow[]> {
  if (!messageIds.length) return [];
  const out: AttachmentRow[] = [];
  for (let i = 0; i < messageIds.length; i += 150) {
    const rows = check(await supabase.from('attachments').select('*').eq('entity_type', 'message')
      .in('entity_id', messageIds.slice(i, i + 150))) as AttachmentRow[];
    out.push(...rows.filter((r) => !r.deleted_at));
  }
  return out;
}

export const loadDetail = (conversationId: string) =>
  readRpc<ConversationDetail>('msg_conversation_detail', { conversation_id: conversationId });
export const loadPeople = async (projectId: string) =>
  ((await readRpc<MessagePerson[] | null>('msg_people', { project_id: projectId })) ?? []);
export const loadLinkPreviews = async (projectId: string, links: MessageLink[]) =>
  (links.length ? ((await readRpc<LinkPreview[] | null>('msg_link_preview', { project_id: projectId, links })) ?? []) : []);
export const searchMessages = async (projectId: string, q: string, conversationId?: string | null) =>
  ((await readRpc<MessageSearchHit[] | null>('msg_search', { project_id: projectId, q, conversation_id: conversationId ?? null })) ?? []);

/** Unread messages in the project (nav badge). */
export async function unreadTotal(projectId: string): Promise<number> {
  const n = await readRpc<number | null>('msg_unread_total', { project_id: projectId });
  return Number(n ?? 0);
}

export async function markRead(conversationId: string) {
  const { error } = await supabase.rpc('msg_mark_read', { p: { conversation_id: conversationId } });
  if (error) throw new Error(error.message);
}

export async function loadSettings(): Promise<MessageSettings | null> {
  const rows = check(await supabase.from('msg_settings').select('*').limit(1)) as MessageSettings[];
  return rows[0] ?? null;
}
export async function loadUserSettings(): Promise<MessageUserSetting[]> {
  return check(await supabase.from('msg_user_settings').select('*')) as MessageUserSetting[];
}

/** Admin / letter-manager export of one conversation as JSON rows. */
export const exportConversation = (conversationId: string) =>
  readRpc<{ conversation: Record<string, unknown>; messages: Record<string, unknown>[] }>('msg_export', { conversation_id: conversationId });

/** Relative short time for the list. */
export function shortWhen(v: string | null | undefined): string {
  if (!v) return '';
  const d = new Date(v);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const diff = (now.getTime() - d.getTime()) / 86400000;
  if (diff < 7) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
