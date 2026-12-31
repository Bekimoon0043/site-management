// Optimistic local apply for the message outbox RPCs (contract-messages.ts): a message written offline shows at
// once in the thread (marked "waiting to sync"); reading a conversation clears its unread count on the phone.
// The server re-checks membership, the conversation state and every mention when the op is pushed.
import type { Message, MyConversation, RpcMapMessages } from './contract-messages';
import { get, putPending, type Row } from './db';
import { myId } from './me';

export type RpcMapMessagesApp = Pick<RpcMapMessages, 'msg_send' | 'msg_mark_read'>;
type Name = keyof RpcMapMessagesApp;
const NAMES: Record<Name, true> = { msg_send: true, msg_mark_read: true };
export const MESSAGE_RPCS = new Set<string>(Object.keys(NAMES));

/** Local copy without the _pending marker. */
const clean = <T extends object>(r: T): T => { const { _pending: _, ...rest } = r as T & { _pending?: string }; return rest as T; };

export function applyOptimisticMessages<N extends Name>(rpc: N, payload: RpcMapMessagesApp[N], op: string): void {
  const t = new Date().toISOString();
  if (rpc === 'msg_send') {
    const x = payload as RpcMapMessagesApp['msg_send'];
    const found = get<MyConversation>('v_my_conversations', x.conversation_id);
    const conv = found ? clean(found) : null;
    const row: Message = {
      id: x.id, conversation_id: x.conversation_id, project_id: conv?.project_id ?? '', author_id: myId(), parent_id: x.parent_id ?? null,
      kind: 'text', body: x.body, mentions: x.mentions ?? [], links: x.links ?? [], reply_count: 0, edited_at: null, deleted_at: null,
      deleted_by: null, pinned_at: null, pinned_by: null, created_at: t, updated_at: t,
    };
    putPending('msg_messages', row as unknown as Row, op);
    if (conv) putPending('v_my_conversations', { ...conv, unread: 0, last_body: x.body, last_author_id: myId(), last_message_at: t, last_read_at: t } as unknown as Row, op);
    if (x.parent_id) {
      const found2 = get<Message>('msg_messages', x.parent_id);
      const parent = found2 ? clean(found2) : null;
      if (parent) putPending('msg_messages', { ...parent, reply_count: (parent.reply_count ?? 0) + 1 } as unknown as Row, op);
    }
  } else if (rpc === 'msg_mark_read') {
    const x = payload as RpcMapMessagesApp['msg_mark_read'];
    const found = get<MyConversation>('v_my_conversations', x.conversation_id);
    const conv = found ? clean(found) : null;
    if (conv) putPending('v_my_conversations', { ...conv, unread: 0, last_read_at: t } as unknown as Row, op);
    putPending('msg_reads', { conversation_id: x.conversation_id, user_id: myId(), last_read_at: t, updated_at: t } as unknown as Row, op);
  }
}
