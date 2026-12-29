// Pull for project messages (20261228000030_messages.sql). The conversation list comes from v_my_conversations
// (titles, unread counts and letter status resolved by the server with the reader's access) and is replaced in
// full every sync, so conversations the user can no longer read disappear from the phone together with their
// messages. Messages: incremental by updated_at for the last 30 days, plus a 30-day backfill for conversations the
// user was just added to. The people list (names for authors / mentions) is cached per project.
import { getDb, kvGet, kvSet, list, upsertServerRows, type Row } from './db';
import { supabase } from './supabase';
import { skipMissingTable } from './tables-pc';
import type { MessagePerson, MyConversation } from './contract-messages';

const PAGE = 1000;
const OVERLAP_MS = 2 * 60 * 1000;
const KEEP_DAYS = 30;
const since30 = () => new Date(Date.now() - KEEP_DAYS * 86400000).toISOString();

async function fetchAll(build: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>, name: string): Promise<Row[]> {
  const out: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await build(offset, offset + PAGE - 1);
    if (error) throw new Error(`${name}: ${error.message}`);
    const rows = (data ?? []) as Row[];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

/** Remove local rows (not waiting to sync) of conversations that are no longer readable. */
function dropConversations(ids: string[]) {
  if (!ids.length) return;
  const d = getDb();
  for (const id of ids) {
    d.runSync(`DELETE FROM rows WHERE tbl = 'v_my_conversations' AND pk = ? AND pending IS NULL`, [id]);
    d.runSync(`DELETE FROM rows WHERE tbl IN ('msg_messages', 'msg_reads') AND parent = ? AND pending IS NULL`, [id]);
  }
}

export async function pullMessageTables(projectId: string | null): Promise<void> {
  try {
    // 1. Conversation list (small; full refresh).
    const convs = await fetchAll((a, b) => supabase.from('v_my_conversations').select('*').order('id').range(a, b), 'v_my_conversations');
    const d = getDb();
    const local = d.getAllSync<{ pk: string }>(`SELECT pk FROM rows WHERE tbl = 'v_my_conversations'`).map((r) => r.pk);
    const now = new Set(convs.map((c) => String(c.id)));
    dropConversations(local.filter((id) => !now.has(id)));
    // The view has no reliable updated_at for unread changes: stamp the pull time so the row always refreshes.
    const t = new Date().toISOString();
    upsertServerRows('v_my_conversations', convs.map((c) => ({ ...c, updated_at: t })));

    // 2. Messages changed since the cursor (last 30 days).
    const cursorKey = 'cursor:msg_messages';
    const cursor = kvGet(cursorKey);
    const from = cursor ? new Date(new Date(cursor).getTime() - OVERLAP_MS).toISOString() : '1970-01-01T00:00:00Z';
    const changed = await fetchAll((a, b) => supabase.from('msg_messages').select('*').gt('updated_at', from).gte('created_at', since30())
      .order('updated_at', { ascending: true }).range(a, b), 'msg_messages');
    if (changed.length) upsertServerRows('msg_messages', changed);
    let maxSeen = cursor;
    for (const m of changed) { const u = String(m.updated_at); if (!maxSeen || u > maxSeen) maxSeen = u; }
    if (maxSeen) kvSet(cursorKey, maxSeen);

    // 3. Backfill conversations seen for the first time (added to an existing group, a new record discussion).
    const known = new Set<string>(JSON.parse(kvGet('msg:known') ?? '[]') as string[]);
    const fresh = [...now].filter((id) => !known.has(id));
    for (let i = 0; i < fresh.length && cursor; i += 50) {
      const ids = fresh.slice(i, i + 50);
      const rows = await fetchAll((a, b) => supabase.from('msg_messages').select('*').in('conversation_id', ids).gte('created_at', since30())
        .order('created_at').range(a, b), 'msg_messages');
      if (rows.length) upsertServerRows('msg_messages', rows);
    }
    kvSet('msg:known', JSON.stringify([...now]));

    // 4. My read markers.
    const reads = await fetchAll((a, b) => supabase.from('msg_reads').select('*').order('conversation_id').range(a, b), 'msg_reads');
    if (reads.length) upsertServerRows('msg_reads', reads);

    // 5. People on the current project (names for authors and mentions).
    if (projectId) {
      const { data, error } = await supabase.rpc('msg_people', { p: { project_id: projectId } });
      if (!error && Array.isArray(data)) kvSet(`msg:people:${projectId}`, JSON.stringify(data));
    }
  } catch (e) {
    skipMissingTable(e); // absent before 20261228000030 → skipped
  }
}

export function cachedPeople(projectId: string): MessagePerson[] {
  try { return JSON.parse(kvGet(`msg:people:${projectId}`) ?? '[]') as MessagePerson[]; } catch { return []; }
}

/** Unread messages on the project (badge on More), from the synced conversation list. */
export function unreadMessages(projectId: string): number {
  return list<MyConversation>('v_my_conversations', { project: projectId }).reduce((s, c) => s + (c.archived_at ? 0 : Number(c.unread) || 0), 0);
}
