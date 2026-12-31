// Project communications: channels, private groups, direct messages, record discussions and formal letters.
// Access is decided by the database (msg_can_read / msg_can_manage); this page only hides buttons that would fail.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Archive, AtSign, Download, FileText, Hash, Link2, Lock, Mail, MessageSquare, MessagesSquare, Paperclip, Pencil, Pin, PinOff,
  Plus, Reply, Send, Settings2, Trash2, Users, X,
} from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { invalidate, useAsync } from '../../lib/hooks';
import { date, dateTime, exportExcel } from '../../lib/format';
import { downloadAttachment, isImage, uploadFile, withUrls, type AttachmentWithUrl } from '../../lib/photos';
import {
  CHANNEL_CREATOR_ROLES, CONVERSATION_KIND_LABELS, EXTERNAL_MESSAGE_ROLES, LETTER_STATUS_LABELS, LINKABLE_TYPES, MESSAGE_MAX,
  conversationTitle, extractMentions, type ConversationDetail, type ConversationKind, type LinkPreview, type Message,
  type MessageLink, type MessagePerson, type MyConversation,
} from '../../lib/contract-messages';
import { Badge, Banner, Empty, ErrorBanner, Field, Loading, Modal, Drawer, Page, SearchInput, Tabs, confirm, useHashTab, toast, useBusy } from '../../components/ui';
import {
  LIST_POLL_MS, MESSAGE_POLL_MS, exportConversation, loadAttachments, loadConversations, loadDetail, loadLinkPreviews, loadMessages,
  loadPeople, loadSettings, loadUserSettings, markRead, msgRpc, searchMessages, shortWhen,
} from '../../components/messages/data';
import '../../components/messages/messages.css';

import { L } from '../../lib/i18n';
type Tab = 'chat' | 'letters' | 'admin';
const KIND_ORDER: ConversationKind[] = ['channel', 'group', 'direct', 'record', 'letter'];
const KIND_GROUP: Record<ConversationKind, string> = {
  channel: 'Channels', group: 'Private groups', direct: 'Direct messages', record: 'Record discussions', letter: 'Letters',
};
const KIND_ICON: Record<ConversationKind, ReactNode> = {
  channel: <Hash size={14} aria-hidden />, group: <Lock size={14} aria-hidden />, direct: <AtSign size={14} aria-hidden />,
  record: <Link2 size={14} aria-hidden />, letter: <Mail size={14} aria-hidden />,
};

function parseShare(v: string | null): MessageLink | null {
  const m = v?.match(/^([a-z_]{2,40}):([0-9a-f-]{36})$/i);
  return m ? { entity_type: m[1], entity_id: m[2] } : null;
}

export function Messages() {
  const auth = useAuth();
  const projectId = useProjectId();
  const role = auth.profile?.role ?? '';
  const isAdmin = role === 'admin';
  const [params, setParams] = useSearchParams();
  const current = params.get('c');
  const [tab, setTab] = useHashTab<Tab>(['chat', 'letters', 'admin'], 'chat');
  const [q, setQ] = useState('');
  const [dlg, setDlg] = useState<null | 'channel' | 'group' | 'direct' | 'letter'>(null);
  const share = parseShare(params.get('share'));

  const list = useAsync(() => loadConversations(projectId), [projectId], { key: 'msg-list', enabled: !!projectId, refetchInterval: LIST_POLL_MS });
  const people = useAsync(() => loadPeople(projectId), [projectId], { key: 'msg-people', enabled: !!projectId, staleTime: 120_000 });
  const hits = useAsync(() => searchMessages(projectId, q.trim()), [projectId, q], { key: 'msg-search', enabled: !!projectId && q.trim().length >= 2 });

  const open = (id: string, thread?: string | null) => {
    const next = new URLSearchParams(params);
    next.set('c', id);
    if (thread) next.set('t', thread); else next.delete('t');
    setParams(next, { replace: false }); // no hash → back on the Conversations tab
  };

  // Land on General when nothing is selected (desktop layout shows both panes).
  const convs = useMemo(() => list.data ?? [], [list.data]);
  useEffect(() => {
    if (!current && convs.length && tab === 'chat') {
      const g = convs.find((c) => c.is_default) ?? convs.find((c) => !c.archived_at) ?? convs[0];
      const next = new URLSearchParams(params);
      next.set('c', g.id);
      setParams(next, { replace: true });
    }
  }, [current, convs, tab, params, setParams]);

  const canCreateChannel = (CHANNEL_CREATOR_ROLES as readonly string[]).includes(role);
  const external = (EXTERNAL_MESSAGE_ROLES as readonly string[]).includes(role);
  const letters = convs.filter((c) => c.kind === 'letter');
  const totalUnread = convs.reduce((s, c) => s + (c.unread || 0), 0);

  const tabs = [
    { key: 'chat' as const, label: L("Conversations"), count: totalUnread || undefined },
    { key: 'letters' as const, label: L("Letters"), count: letters.filter((l) => l.letter_status === 'open').length || undefined },
    ...(isAdmin ? [{ key: 'admin' as const, label: L("Administration") }] : []),
  ];

  return (
    <Page title={L("Messages")} subtitle={external ? L("Conversations you are part of on this project") : L("Project channels, groups, direct messages and formal letters")}
      actions={<>
        {!external && <button onClick={() => setDlg('letter')}><Mail size={16} aria-hidden />{L("New letter")}</button>}
        <button className="primary" onClick={() => setDlg('direct')}><Plus size={16} aria-hidden />{L("New message")}</button>
      </>}>
      <Tabs tabs={tabs} value={tab} onChange={setTab} label={L("Messages sections")} />
      <ErrorBanner error={list.error} onRetry={list.reload} />
      {tab === 'chat' && (
        <div className="msg-layout">
          <aside className="msg-list" aria-label={L("Conversations")}>
            <div className="msg-list-head">
              <SearchInput value={q} onChange={setQ} placeholder={L("Search messages…")} />
              <div className="msg-list-actions">
                {canCreateChannel && <button className="small" onClick={() => setDlg('channel')} title={L("New channel")}><Hash size={14} aria-hidden />{L("Channel")}</button>}
                <button className="small" onClick={() => setDlg('group')} title={L("New private group")}><Users size={14} aria-hidden />{L("Group")}</button>
              </div>
            </div>
            {q.trim().length >= 2 ? (
              <SearchResults loading={hits.loading && !hits.data} hits={hits.data ?? []} onOpen={(c, t) => { open(c, t); }} />
            ) : !list.data ? <Loading lines={6} /> : convs.length === 0 ? (
              <Empty inline title={L("No conversations yet")}>{L("Start a direct message or a group.")}</Empty>
            ) : (
              KIND_ORDER.map((k) => {
                const rows = convs.filter((c) => c.kind === k && !c.archived_at);
                if (!rows.length) return null;
                return (
                  <div key={k} className="msg-group">
                    <div className="msg-group-title">{KIND_GROUP[k]}</div>
                    {rows.map((c) => <ConversationRow key={c.id} c={c} active={c.id === current} onClick={() => open(c.id)} />)}
                  </div>
                );
              })
            )}
            {list.data && convs.some((c) => c.archived_at) && (
              <details className="msg-group">
                <summary className="msg-group-title">{L("Archived")}</summary>
                {convs.filter((c) => c.archived_at).map((c) => <ConversationRow key={c.id} c={c} active={c.id === current} onClick={() => open(c.id)} />)}
              </details>
            )}
          </aside>
          <section className="msg-main">
            {current ? (
              <ConversationView key={current} id={current} projectId={projectId} people={people.data ?? []}
                summary={convs.find((c) => c.id === current)} threadId={params.get('t')} share={share}
                onThread={(t) => open(current, t)}
                onShareUsed={() => { const n = new URLSearchParams(params); n.delete('share'); setParams(n, { replace: true }); }} />
            ) : (
              <Empty title={L("Select a conversation")} icon={<MessagesSquare size={28} aria-hidden />}>{L("Pick a conversation on the left or start a new one.")}</Empty>
            )}
          </section>
        </div>
      )}
      {tab === 'letters' && <LettersTab letters={letters} onOpen={(id) => open(id)} onNew={external ? undefined : () => setDlg('letter')} />}
      {tab === 'admin' && isAdmin && <AdminTab people={people.data ?? []} reloadPeople={people.reload} />}

      {(dlg === 'channel' || dlg === 'group') && (
        <NewConversation kind={dlg} projectId={projectId} people={people.data ?? []} meId={auth.profile?.id ?? ''}
          onClose={() => setDlg(null)} onCreated={(id) => { setDlg(null); list.reload(); open(id); }} />
      )}
      {dlg === 'direct' && (
        <NewDirect projectId={projectId} people={(people.data ?? []).filter((p) => p.id !== auth.profile?.id)}
          onClose={() => setDlg(null)} onOpened={(id) => { setDlg(null); list.reload(); open(id); }} />
      )}
      {dlg === 'letter' && (
        <NewLetter projectId={projectId} people={(people.data ?? []).filter((p) => p.id !== auth.profile?.id)} share={share}
          onClose={() => setDlg(null)} onSent={(id) => { setDlg(null); list.reload(); open(id); }} />
      )}
    </Page>
  );
}

function ConversationRow({ c, active, onClick }: { c: MyConversation; active: boolean; onClick: () => void }) {
  return (
    <button className={`msg-conv${active ? ' active' : ''}${c.unread ? ' unread' : ''}`} onClick={onClick} aria-current={active ? 'true' : undefined}>
      <span className="msg-conv-icon">{KIND_ICON[c.kind]}</span>
      <span className="msg-conv-body">
        <span className="msg-conv-title">
          <span className="msg-conv-name">{conversationTitle(c)}</span>
          <span className="msg-conv-when">{shortWhen(c.last_message_at)}</span>
        </span>
        <span className="msg-conv-last">
          {c.kind === 'letter' && c.letter_status && <Badge label={L(LETTER_STATUS_LABELS[c.letter_status])} tone={c.letter_overdue ? 'danger' : c.letter_status === 'open' ? 'warning' : 'neutral'} />}
          {c.last_body ? <>{c.last_author_name ? `${c.last_author_name.split(' ')[0]}: ` : ''}{c.last_body}</> : <em>{L("No messages yet")}</em>}
        </span>
      </span>
      {c.unread > 0 && <span className="msg-unread" aria-label={`${c.unread} unread`}>{c.unread > 99 ? '99+' : c.unread}</span>}
    </button>
  );
}

function SearchResults({ loading, hits, onOpen }: { loading: boolean; hits: { id: string; conversation_id: string; parent_id: string | null; author_name: string | null; body: string; created_at: string; conversation_title: string | null }[]; onOpen: (c: string, t: string | null) => void }) {
  if (loading) return <Loading lines={4} />;
  if (!hits.length) return <Empty inline>{L("No messages match.")}</Empty>;
  return (
    <div className="msg-group">
      <div className="msg-group-title">{hits.length} result{hits.length === 1 ? '' : 's'}</div>
      {hits.map((h) => (
        <button key={h.id} className="msg-conv" onClick={() => onOpen(h.conversation_id, h.parent_id)}>
          <span className="msg-conv-icon"><MessageSquare size={14} aria-hidden /></span>
          <span className="msg-conv-body">
            <span className="msg-conv-title"><span className="msg-conv-name">{h.conversation_title ?? L("Conversation")}</span><span className="msg-conv-when">{shortWhen(h.created_at)}</span></span>
            <span className="msg-conv-last">{h.author_name ? `${h.author_name}: ` : ''}{h.body}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// One conversation: header, pinned, messages, composer, thread drawer
// ---------------------------------------------------------------------------
function ConversationView({ id, projectId, people, summary, threadId, share, onThread, onShareUsed }: {
  id: string; projectId: string; people: MessagePerson[]; summary?: MyConversation; threadId: string | null;
  share: MessageLink | null; onThread: (t: string | null) => void; onShareUsed: () => void;
}) {
  const auth = useAuth();
  const me = auth.profile?.id ?? '';
  const detail = useAsync(() => loadDetail(id), [id], { key: 'msg-detail' });
  const msgs = useAsync(() => loadMessages(id), [id], { key: 'msg-messages', refetchInterval: MESSAGE_POLL_MS });
  const settings = useAsync(loadSettings, [], { key: 'msg-settings', staleTime: 300_000 });
  const ids = useMemo(() => (msgs.data ?? []).map((m) => m.id), [msgs.data]);
  const files = useAsync(async () => withUrls(await loadAttachments(ids)), [ids.join(',')], { key: 'msg-files', enabled: ids.length > 0 });
  const links = useMemo(() => {
    const seen = new Map<string, MessageLink>();
    for (const m of msgs.data ?? []) for (const l of m.links ?? []) seen.set(`${l.entity_type}:${l.entity_id}`, l);
    if (detail.data?.kind === 'record' && detail.data.entity_type && detail.data.entity_id) {
      seen.set(`${detail.data.entity_type}:${detail.data.entity_id}`, { entity_type: detail.data.entity_type, entity_id: detail.data.entity_id });
    }
    return [...seen.values()];
  }, [msgs.data, detail.data]);
  const previews = useAsync(() => loadLinkPreviews(projectId, links), [projectId, links.map((l) => l.entity_id).join(',')], { key: 'msg-links', enabled: links.length > 0, staleTime: 60_000 });
  const [showMembers, setShowMembers] = useState(false);
  const [showPinned, setShowPinned] = useState(false);
  const [editing, setEditing] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  // Mark as read whenever the newest message changes while the conversation is open.
  const newest = msgs.data?.[msgs.data.length - 1]?.id;
  useEffect(() => {
    if (!msgs.data) return;
    void markRead(id).then(() => invalidate('msg-list', 'navcounts')).catch(() => null);
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [id, newest]); // eslint-disable-line react-hooks/exhaustive-deps

  const d = detail.data;
  const all = msgs.data ?? [];
  const top = all.filter((m) => !m.parent_id);
  const pinned = all.filter((m) => m.pinned_at && !m.deleted_at);
  const byFile = useMemo(() => {
    const map = new Map<string, AttachmentWithUrl[]>();
    for (const f of files.data ?? []) map.set(f.entity_id, [...(map.get(f.entity_id) ?? []), f]);
    return map;
  }, [files.data]);
  const previewOf = (l: MessageLink) => (previews.data ?? []).find((p) => p.entity_type === l.entity_type && p.entity_id === l.entity_id);
  const windowMin = settings.data?.edit_window_minutes ?? 15;
  const thread = threadId ? all.find((m) => m.id === threadId) : null;
  const reload = () => { msgs.reload(); detail.reload(); invalidate('msg-list'); };

  if (detail.error) return <ErrorBanner error={detail.error} onRetry={detail.reload} />;
  if (!d) return <Loading lines={6} />;
  const title = d.title ?? conversationTitle({ kind: d.kind, title: summary?.title ?? null, name: null });
  const isLetter = d.kind === 'letter';

  const archive = async () => {
    const ok = await confirm({ title: d.archived_at ? L("Restore this conversation?") : L("Archive this conversation?"), body: d.archived_at ? undefined : L("Members can still read it, but nobody can post."), confirm: d.archived_at ? L("Restore") : L("Archive") });
    if (!ok) return;
    try { await msgRpc('msg_update_conversation', { conversation_id: id, archived: !d.archived_at }); reload(); } catch (e) { toast.error((e as Error).message); }
  };
  const doExport = async () => {
    try {
      const x = await exportConversation(id);
      await exportExcel(`messages-${title.replace(/[^\w-]+/g, '_').slice(0, 40)}`, x.messages);
    } catch (e) { toast.error((e as Error).message); }
  };
  const leave = async () => {
    if (!(await confirm({ title: L("Leave this conversation?"), confirm: L("Leave"), danger: true }))) return;
    try { await msgRpc('msg_set_members', { conversation_id: id, remove: [me] }); invalidate('msg-list'); toast.success(L(L("You left the conversation"))); } catch (e) { toast.error((e as Error).message); }
  };
  const isMember = d.members.some((m) => m.id === me);

  return (
    <div className="msg-conv-view">
      <header className="msg-head">
        <div className="msg-head-titles">
          <h2>{KIND_ICON[d.kind]} {title}</h2>
          <div className="msg-head-sub">
            {L(CONVERSATION_KIND_LABELS[d.kind])}
            {d.kind === 'channel' && (d.open_internal ? L(" · open to project staff") : L(" · members only"))}
            {d.members.length > 0 && <>{' · '}{d.members.length} member{d.members.length === 1 ? '' : 's'}</>}
            {d.topic && <> · {d.topic}</>}
          </div>
        </div>
        <div className="msg-head-actions">
          {pinned.length > 0 && <button className="small ghost" onClick={() => setShowPinned(true)}><Pin size={14} aria-hidden />{pinned.length}</button>}
          {d.kind !== 'direct' && <button className="small ghost" onClick={() => setShowMembers(true)}><Users size={14} aria-hidden />{L("Members")}</button>}
          {d.can_manage && (d.kind === 'channel' || d.kind === 'group') && <button className="small ghost" onClick={() => setEditing(true)} title={L("Edit")}><Settings2 size={14} aria-hidden /></button>}
          {d.can_manage && !d.is_default && d.kind !== 'direct' && <button className="small ghost" onClick={archive} title={d.archived_at ? L("Restore") : L("Archive")}><Archive size={14} aria-hidden /></button>}
          {(auth.profile?.role === 'admin' || (isLetter && d.can_manage)) && <button className="small ghost" onClick={doExport} title={L("Export to Excel")}><Download size={14} aria-hidden /></button>}
          {isMember && (d.kind === 'group' || (d.kind === 'channel' && !d.is_default)) && <button className="small ghost" onClick={leave}>{L("Leave")}</button>}
        </div>
      </header>
      {d.kind === 'record' && d.entity_type && d.entity_id && <LinkCard link={{ entity_type: d.entity_type, entity_id: d.entity_id }} preview={previewOf({ entity_type: d.entity_type, entity_id: d.entity_id })} />}
      {isLetter && d.letter && <LetterHeader d={d} onChanged={reload} />}
      {d.archived_at && <Banner tone="warn">{L("Archived on")}{' '}{date(d.archived_at)}{' '}{L("— read only.")}</Banner>}
      <ErrorBanner error={msgs.error} onRetry={msgs.reload} />
      <div className="msg-stream" role="log" aria-live="polite">
        {!msgs.data ? <Loading lines={5} /> : top.length === 0 ? (
          <Empty inline title={L("No messages yet")}>{L("Say hello — type @ to mention someone.")}</Empty>
        ) : top.map((m) => (
          <MessageItem key={m.id} m={m} me={me} people={people} files={byFile.get(m.id) ?? []} previewOf={previewOf} windowMin={windowMin}
            canModerate={auth.profile?.role === 'admin'} canPin={d.can_manage || d.kind === 'group' || d.kind === 'direct' || d.kind === 'record'}
            onReply={() => onThread(m.id)} onChanged={reload} />
        ))}
        <div ref={endRef} />
      </div>
      {d.can_post ? (
        <Composer conversationId={id} projectId={projectId} people={people} share={share} onShareUsed={onShareUsed} onSent={reload}
          placeholder={isLetter ? L("Reply to this letter…") : `${L("Message")} ${title}`} />
      ) : (
        <div className="msg-readonly">{d.archived_at ? L("This conversation is archived.") : L("You can read this conversation but not post in it.")}</div>
      )}

      {thread && (
        <Drawer title={L("Thread")} subtitle={title} onClose={() => onThread(null)}>
          <div className="msg-thread">
            <MessageItem m={thread} me={me} people={people} files={byFile.get(thread.id) ?? []} previewOf={previewOf} windowMin={windowMin}
              canModerate={auth.profile?.role === 'admin'} canPin={false} onChanged={reload} />
            <div className="msg-thread-sep">{thread.reply_count} repl{thread.reply_count === 1 ? 'y' : 'ies'}</div>
            {all.filter((m) => m.parent_id === thread.id).map((m) => (
              <MessageItem key={m.id} m={m} me={me} people={people} files={byFile.get(m.id) ?? []} previewOf={previewOf} windowMin={windowMin}
                canModerate={auth.profile?.role === 'admin'} canPin={false} onChanged={reload} />
            ))}
            {d.can_post && <Composer conversationId={id} projectId={projectId} people={people} parentId={thread.id} onSent={reload} placeholder={L("Reply in thread…")} />}
          </div>
        </Drawer>
      )}
      {showPinned && (
        <Drawer title={L("Pinned messages")} subtitle={title} onClose={() => setShowPinned(false)}>
          {pinned.map((m) => (
            <MessageItem key={m.id} m={m} me={me} people={people} files={byFile.get(m.id) ?? []} previewOf={previewOf} windowMin={windowMin}
              canModerate={false} canPin={d.can_manage || d.kind !== 'channel'} onChanged={reload} />
          ))}
        </Drawer>
      )}
      {showMembers && <MembersDrawer d={d} people={people} me={me} onClose={() => setShowMembers(false)} onChanged={reload} />}
      {editing && <EditConversation d={d} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); }} />}
    </div>
  );
}

function LetterHeader({ d, onChanged }: { d: ConversationDetail; onChanged: () => void }) {
  const l = d.letter!;
  const { busy, run } = useBusy();
  const act = (action: 'close' | 'reopen') => run(async () => { await msgRpc('msg_letter_action', { message_id: l.message_id, action }); onChanged(); })
    .then((ok) => { if (!ok) toast.error(L(L("Could not change the letter"))); });
  return (
    <div className="msg-letter">
      <div className="msg-letter-row">
        <strong>{l.number}</strong>
        <Badge label={L(LETTER_STATUS_LABELS[l.status])} tone={l.overdue ? 'danger' : l.status === 'open' ? 'warning' : l.status === 'replied' ? 'success' : 'neutral'} />
        {l.reply_by && <span className={l.overdue ? 'msg-overdue' : ''}>{L("Reply by")}{' '}{date(l.reply_by)}{l.overdue ? L(" (overdue)") : ''}</span>}
        <span className="grow" />
        {d.can_manage && l.status !== 'closed' && <button className="small" disabled={busy} onClick={() => void act('close')}>{L("Close letter")}</button>}
        {d.can_manage && l.status === 'closed' && <button className="small" disabled={busy} onClick={() => void act('reopen')}>{L("Reopen")}</button>}
      </div>
      <div className="msg-letter-subject">{l.subject}</div>
      <div className="msg-letter-meta">{L("To:")}{' '}{l.to_names.filter(Boolean).join(', ') || '—'}{l.cc_names.length > 0 && <>{' '}{L("· Cc:")}{' '}{l.cc_names.filter(Boolean).join(', ')}</>}</div>
    </div>
  );
}

function renderBody(body: string, people: MessagePerson[]): ReactNode {
  const names = people.map((p) => p.name).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!names.length) return body;
  const esc = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`@(${esc.join('|')})`, 'gi');
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of body.matchAll(re)) {
    if (m.index! > last) out.push(body.slice(last, m.index));
    out.push(<span key={m.index} className="msg-mention">{m[0]}</span>);
    last = m.index! + m[0].length;
  }
  out.push(body.slice(last));
  return out;
}

function MessageItem({ m, me, people, files, previewOf, windowMin, canModerate, canPin, onReply, onChanged }: {
  m: Message; me: string; people: MessagePerson[]; files: AttachmentWithUrl[]; previewOf: (l: MessageLink) => LinkPreview | undefined;
  windowMin: number; canModerate: boolean; canPin: boolean; onReply?: () => void; onChanged: () => void;
}) {
  const [edit, setEdit] = useState<string | null>(null);
  const { busy, run } = useBusy();
  const author = people.find((p) => p.id === m.author_id)?.name ?? (m.author_id === me ? 'You' : 'Former member');
  const mine = m.author_id === me;
  const inWindow = Date.now() - new Date(m.created_at).getTime() < windowMin * 60_000;
  const canEdit = mine && inWindow && !m.deleted_at && m.kind === 'text';
  const canDelete = !m.deleted_at && m.kind !== 'letter' && ((mine && inWindow) || canModerate);
  const act = (fn: () => Promise<unknown>, ok?: string) => run(fn).then((done) => { if (done) { onChanged(); if (ok) toast.success(ok); } });
  const saveEdit = () => act(async () => { await msgRpc('msg_edit', { message_id: m.id, body: edit!.trim() }); setEdit(null); });
  const del = async () => {
    if (!(await confirm({ title: mine ? L("Delete this message?") : L("Remove this message as moderator?"), body: L("The text is replaced by “message deleted”. The change is recorded in the audit log."), confirm: L("Delete"), danger: true }))) return;
    void act(() => msgRpc('msg_delete', { message_id: m.id }));
  };
  if (m.kind === 'system') return <div className="msg-system">{m.body} · {shortWhen(m.created_at)}</div>;
  return (
    <article className={`msg-item${mine ? ' mine' : ''}${m.pinned_at ? ' pinned' : ''}`}>
      <div className="msg-avatar" aria-hidden>{author.slice(0, 1).toUpperCase()}</div>
      <div className="msg-content">
        <div className="msg-meta">
          <strong>{author}</strong>
          <time dateTime={m.created_at} title={dateTime(m.created_at)}>{shortWhen(m.created_at)}</time>
          {m.edited_at && !m.deleted_at && <span className="msg-edited">{L("(edited)")}</span>}
          {m.kind === 'letter' && <Badge label={L("Letter")} tone="info" />}
          {m.pinned_at && <Pin size={12} aria-label={L("Pinned")} />}
        </div>
        {m.deleted_at ? <div className="msg-deleted">{L("Message deleted")}</div> : edit !== null ? (
          <div className="msg-edit">
            <textarea value={edit} onChange={(e) => setEdit(e.target.value)} maxLength={MESSAGE_MAX} rows={3} aria-label={L("Edit message")} />
            <div className="msg-edit-actions">
              <button className="small" onClick={() => setEdit(null)}>{L("Cancel")}</button>
              <button className="small primary" disabled={busy || !edit.trim()} onClick={() => void saveEdit()}>{L("Save")}</button>
            </div>
          </div>
        ) : <div className="msg-body">{renderBody(m.body, people)}</div>}
        {!m.deleted_at && (m.links ?? []).map((l) => <LinkCard key={`${l.entity_type}:${l.entity_id}`} link={l} preview={previewOf(l)} />)}
        {!m.deleted_at && files.length > 0 && (
          <div className="msg-files">
            {files.map((f) => isImage(f) && f.url ? (
              <a key={f.id} href={f.url} target="_blank" rel="noreferrer" className="msg-thumb"><img src={f.url} alt={f.file_name ?? 'Photo'} loading="lazy" /></a>
            ) : (
              <button key={f.id} className="small msg-file" onClick={() => void downloadAttachment(f)}><FileText size={14} aria-hidden />{f.file_name ?? L("Document")}</button>
            ))}
          </div>
        )}
        <div className="msg-actions">
          {onReply && !m.deleted_at && <button className="link-btn" onClick={onReply}><Reply size={12} aria-hidden />{m.reply_count ? `${m.reply_count} repl${m.reply_count === 1 ? 'y' : 'ies'}` : L("Reply")}</button>}
          {canEdit && edit === null && <button className="link-btn" onClick={() => setEdit(m.body)}><Pencil size={12} aria-hidden />{L("Edit")}</button>}
          {canPin && !m.deleted_at && <button className="link-btn" disabled={busy} onClick={() => void act(() => msgRpc('msg_pin', { message_id: m.id, pinned: !m.pinned_at }))}>
            {m.pinned_at ? <><PinOff size={12} aria-hidden />{L("Unpin")}</> : <><Pin size={12} aria-hidden />{L("Pin")}</>}</button>}
          {canDelete && <button className="link-btn danger" disabled={busy} onClick={() => void del()}><Trash2 size={12} aria-hidden />{L("Delete")}</button>}
        </div>
      </div>
    </article>
  );
}

/** Record link card: the title only appears when the reader may open the record. */
function LinkCard({ link, preview }: { link: MessageLink; preview?: LinkPreview }) {
  const t = LINKABLE_TYPES[link.entity_type];
  const label = t?.label ?? link.entity_type.replace(/_/g, ' ');
  if (preview && !preview.visible) {
    return <div className="msg-link no-access"><Lock size={14} aria-hidden /><span>{label}{' '}{L("· you don't have access to this record")}</span></div>;
  }
  const body = <><Link2 size={14} aria-hidden /><span className="msg-link-type">{label}</span><span className="msg-link-title">{preview?.title ?? (preview ? '—' : L("Loading…"))}</span></>;
  return t && preview?.visible ? <Link className="msg-link" to={t.route(link.entity_id)}>{body}</Link> : <div className="msg-link">{body}</div>;
}

// ---------------------------------------------------------------------------
// Composer: text, @mentions, attachments (photos / PDF), a shared record link
// ---------------------------------------------------------------------------
function Composer({ conversationId, projectId, people, parentId, share, onShareUsed, onSent, placeholder }: {
  conversationId: string; projectId: string; people: MessagePerson[]; parentId?: string; share?: MessageLink | null;
  onShareUsed?: () => void; onSent: () => void; placeholder: string;
}) {
  const [body, setBody] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [links, setLinks] = useState<MessageLink[]>(share ? [share] : []);
  const [mention, setMention] = useState<{ q: string; start: number } | null>(null);
  const [pick, setPick] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const { busy, error, run } = useBusy();
  const choices = mention ? people.filter((p) => p.name.toLowerCase().includes(mention.q.toLowerCase())).slice(0, 8) : [];
  const preview = useAsync(() => loadLinkPreviews(projectId, links), [projectId, links.map((l) => l.entity_id).join(',')], { key: 'msg-links', enabled: links.length > 0 });

  const onChange = (v: string) => {
    setBody(v);
    const caret = ta.current?.selectionStart ?? v.length;
    const m = v.slice(0, caret).match(/(^|\s)@([^\s@]{0,30})$/);
    setMention(m ? { q: m[2], start: caret - m[2].length - 1 } : null);
    setPick(0);
  };
  const insert = (p: MessagePerson) => {
    if (!mention) return;
    const caret = ta.current?.selectionStart ?? body.length;
    const next = `${body.slice(0, mention.start)}@${p.name} ${body.slice(caret)}`;
    setBody(next);
    setMention(null);
    requestAnimationFrame(() => { ta.current?.focus(); const pos = mention.start + p.name.length + 2; ta.current?.setSelectionRange(pos, pos); });
  };
  const send = () => run(async () => {
    const text = body.trim() || (files.length ? (files.length === 1 ? '📎 Attachment' : `📎 ${files.length} attachments`) : '');
    if (!text) return;
    const id = crypto.randomUUID();
    await msgRpc('msg_send', { id, conversation_id: conversationId, body: text, parent_id: parentId ?? null, mentions: extractMentions(text, people), links });
    const failed: string[] = [];
    for (const f of files) {
      try { await uploadFile(f, { projectId, entityType: 'message', entityId: id }); } catch (e) { failed.push((e as Error).message); }
    }
    if (failed.length) toast.error(`${L("Message sent, but")} ${failed.length} ${L("file(s) failed")}: ${failed[0]}`);
    setBody(''); setFiles([]); setLinks([]); onShareUsed?.();
    onSent();
  });
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && choices.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setPick((i) => (i + 1) % choices.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setPick((i) => (i - 1 + choices.length) % choices.length); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); insert(choices[pick]); return; }
      if (e.key === 'Escape') { setMention(null); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); }
  };

  return (
    <div className="msg-composer">
      {error && <div className="msg-error" role="alert">{error}</div>}
      {links.length > 0 && (
        <div className="msg-chips">
          {links.map((l) => {
            const p = (preview.data ?? []).find((x) => x.entity_id === l.entity_id);
            return <span key={l.entity_id} className="msg-chip"><Link2 size={12} aria-hidden />{LINKABLE_TYPES[l.entity_type]?.label ?? l.entity_type}: {p?.visible ? p.title : p ? L("no access") : '…'}
              <button className="icon-btn sm" aria-label={L("Remove link")} onClick={() => setLinks(links.filter((x) => x !== l))}><X size={12} /></button></span>;
          })}
        </div>
      )}
      {files.length > 0 && (
        <div className="msg-chips">
          {files.map((f, i) => <span key={i} className="msg-chip"><Paperclip size={12} aria-hidden />{f.name}
            <button className="icon-btn sm" aria-label={`${L("Remove")} ${f.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}><X size={12} /></button></span>)}
        </div>
      )}
      <div className="msg-composer-row">
        <button className="icon-btn" title={L("Attach photos or PDF")} aria-label={L("Attach photos or PDF")} onClick={() => fileRef.current?.click()}><Paperclip size={18} /></button>
        <input ref={fileRef} type="file" multiple accept="image/*,application/pdf" hidden
          onChange={(e) => { setFiles([...files, ...Array.from(e.target.files ?? [])].slice(0, 10)); e.target.value = ''; }} />
        <div className="msg-input-wrap">
          <textarea ref={ta} value={body} rows={2} maxLength={MESSAGE_MAX} placeholder={`${placeholder} ${L("— Enter to send, Shift+Enter for a new line")}`}
            aria-label={L("Message")} onChange={(e) => onChange(e.target.value)} onKeyDown={onKey} onBlur={() => setTimeout(() => setMention(null), 150)} />
          {mention && choices.length > 0 && (
            <ul className="msg-mentions" role="listbox" aria-label={L("Mention someone")}>
              {choices.map((p, i) => (
                <li key={p.id} role="option" aria-selected={i === pick} className={i === pick ? 'active' : ''} onMouseDown={(e) => { e.preventDefault(); insert(p); }}>
                  <strong>{p.name}</strong><span>{p.role.replace(/_/g, ' ')}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <button className="primary" disabled={busy || (!body.trim() && !files.length)} onClick={() => void send()} aria-label={L("Send")}>
          {busy ? <span className="spinner" /> : <Send size={16} aria-hidden />}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------
function PeoplePicker({ people, value, onChange, label }: { people: MessagePerson[]; value: string[]; onChange: (v: string[]) => void; label: string }) {
  const [q, setQ] = useState('');
  const shown = people.filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase()) || p.role.includes(q.toLowerCase()));
  return (
    <div className="msg-picker" aria-label={label}>
      <input type="search" value={q} placeholder={L("Filter people…")} onChange={(e) => setQ(e.target.value)} aria-label={`${L("Filter")} ${label}`} />
      <div className="msg-picker-list">
        {shown.length === 0 && <div className="muted">{L("Nobody matches.")}</div>}
        {shown.map((p) => (
          <label key={p.id} className="msg-picker-row">
            <input type="checkbox" checked={value.includes(p.id)} disabled={!p.messaging_enabled}
              onChange={(e) => onChange(e.target.checked ? [...value, p.id] : value.filter((x) => x !== p.id))} />
            <span>{p.name}</span><span className="muted">{p.role.replace(/_/g, ' ')}{!p.messaging_enabled && L(" · messaging off")}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

function NewConversation({ kind, projectId, people, meId, onClose, onCreated }: {
  kind: 'channel' | 'group'; projectId: string; people: MessagePerson[]; meId: string; onClose: () => void; onCreated: (id: string) => void;
}) {
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [openInternal, setOpenInternal] = useState(true);
  const [members, setMembers] = useState<string[]>([]);
  const { busy, error, run } = useBusy();
  const save = () => run(async () => {
    const id = crypto.randomUUID();
    await msgRpc('msg_create_conversation', { id, project_id: projectId, kind, name: name.trim(), topic: topic.trim() || null, open_internal: kind === 'channel' ? openInternal : false, member_ids: members });
    onCreated(id);
  });
  return (
    <Modal title={kind === 'channel' ? L("New channel") : L("New private group")} onClose={onClose} size="md"
      footer={<><button onClick={onClose}>{L("Cancel")}</button><button className="primary" disabled={busy || name.trim().length < 2} onClick={() => void save()}>{busy && <span className="spinner" />}{L("Create")}</button></>}>
      <ErrorBanner error={error} />
      <Field label={L("Name")} required><input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={kind === 'channel' ? L("e.g. Structure coordination") : L("e.g. Façade team")} /></Field>
      <Field label={L("Topic")}><input value={topic} maxLength={300} onChange={(e) => setTopic(e.target.value)} /></Field>
      {kind === 'channel' && (
        <Field label={L("Open to all project staff")} check hint={L("Architects, consultants, supervisors and clients only ever see conversations they are added to.")}>
          <input type="checkbox" checked={openInternal} onChange={(e) => setOpenInternal(e.target.checked)} />
        </Field>
      )}
      <Field label={L("Members")} hint={kind === 'group' ? L("Only members can read a private group.") : undefined}>
        <PeoplePicker people={people.filter((p) => p.id !== meId)} value={members} onChange={setMembers} label={L("Members")} />
      </Field>
    </Modal>
  );
}

function NewDirect({ projectId, people, onClose, onOpened }: { projectId: string; people: MessagePerson[]; onClose: () => void; onOpened: (id: string) => void }) {
  const [q, setQ] = useState('');
  const { busy, error, run } = useBusy();
  const openWith = (userId: string) => run(async () => {
    const r = await msgRpc<'msg_open_direct', { id: string }>('msg_open_direct', { project_id: projectId, user_id: userId });
    onOpened(r.id);
  });
  const shown = people.filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase()));
  return (
    <Modal title={L("New direct message")} subtitle={L("People assigned to this project")} onClose={onClose} footer={<button onClick={onClose}>{L("Close")}</button>}>
      <ErrorBanner error={error} />
      <input type="search" value={q} placeholder={L("Find a person…")} onChange={(e) => setQ(e.target.value)} aria-label={L("Find a person")} autoFocus />
      <div className="msg-picker-list tall">
        {shown.length === 0 && <div className="muted">{L("Nobody matches.")}</div>}
        {shown.map((p) => (
          <button key={p.id} className="msg-person" disabled={busy || !p.messaging_enabled} onClick={() => void openWith(p.id)}>
            <span className="msg-avatar sm" aria-hidden>{p.name.slice(0, 1).toUpperCase()}</span>
            <span>{p.name}</span><span className="muted">{p.role.replace(/_/g, ' ')}{!p.messaging_enabled && L(" · messaging off")}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}

function NewLetter({ projectId, people, share, onClose, onSent }: { projectId: string; people: MessagePerson[]; share: MessageLink | null; onClose: () => void; onSent: (id: string) => void }) {
  const [f, setF] = useState({ subject: '', body: '', reply_by: '' });
  const [to, setTo] = useState<string[]>([]);
  const [cc, setCc] = useState<string[]>([]);
  const { busy, error, run } = useBusy();
  const save = () => run(async () => {
    const r = await msgRpc<'msg_send_letter', { conversation_id: string; number: string }>('msg_send_letter', {
      id: crypto.randomUUID(), project_id: projectId, subject: f.subject.trim(), body: f.body.trim(), to, cc: cc.filter((x) => !to.includes(x)),
      reply_by: f.reply_by || null, links: share ? [share] : [],
    });
    toast.success(`${L("Letter")} ${r.number} ${L("sent")}`);
    onSent(r.conversation_id);
  });
  return (
    <Modal title={L("New formal letter")} subtitle={L("Numbered, tracked until replied or closed")} onClose={onClose} size="lg"
      footer={<><button onClick={onClose}>{L("Cancel")}</button><button className="primary" disabled={busy || f.subject.trim().length < 3 || !f.body.trim() || !to.length} onClick={() => void save()}>{busy && <span className="spinner" />}{L("Send letter")}</button></>}>
      <ErrorBanner error={error} />
      <Field label={L("Subject")} required><input value={f.subject} maxLength={200} onChange={(e) => setF({ ...f, subject: e.target.value })} /></Field>
      <div className="msg-two">
        <Field label={L("To")} required><PeoplePicker people={people} value={to} onChange={setTo} label={L("To")} /></Field>
        <Field label={L("Cc")}><PeoplePicker people={people.filter((p) => !to.includes(p.id))} value={cc} onChange={setCc} label={L("Cc")} /></Field>
      </div>
      <Field label={L("Reply by")}><input type="date" value={f.reply_by} onChange={(e) => setF({ ...f, reply_by: e.target.value })} /></Field>
      <Field label={L("Letter")} required wide><textarea rows={8} value={f.body} maxLength={MESSAGE_MAX} onChange={(e) => setF({ ...f, body: e.target.value })} /></Field>
      {share && <LinkCard link={share} />}
    </Modal>
  );
}

function EditConversation({ d, onClose, onSaved }: { d: ConversationDetail; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(d.title ?? '');
  const [topic, setTopic] = useState(d.topic ?? '');
  const [openInternal, setOpenInternal] = useState(d.open_internal);
  const { busy, error, run } = useBusy();
  const save = () => run(async () => {
    await msgRpc('msg_update_conversation', { conversation_id: d.id, name: name.trim(), topic: topic.trim() || null, ...(d.kind === 'channel' ? { open_internal: openInternal } : {}) });
    onSaved();
  });
  return (
    <Modal title={`${L("Edit")} ${L(CONVERSATION_KIND_LABELS[d.kind]).toLowerCase()}`} onClose={onClose}
      footer={<><button onClick={onClose}>{L("Cancel")}</button><button className="primary" disabled={busy || name.trim().length < 2} onClick={() => void save()}>{L("Save")}</button></>}>
      <ErrorBanner error={error} />
      <Field label={L("Name")} required><input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} disabled={d.is_default} /></Field>
      <Field label={L("Topic")}><input value={topic} maxLength={300} onChange={(e) => setTopic(e.target.value)} /></Field>
      {d.kind === 'channel' && !d.is_default && <Field label={L("Open to all project staff")} check><input type="checkbox" checked={openInternal} onChange={(e) => setOpenInternal(e.target.checked)} /></Field>}
    </Modal>
  );
}

function MembersDrawer({ d, people, me, onClose, onChanged }: { d: ConversationDetail; people: MessagePerson[]; me: string; onClose: () => void; onChanged: () => void }) {
  const [add, setAdd] = useState<string[]>([]);
  const { busy, error, run } = useBusy();
  const memberIds = new Set(d.members.map((m) => m.id));
  const save = () => run(async () => { await msgRpc('msg_set_members', { conversation_id: d.id, add }); setAdd([]); onChanged(); });
  const remove = (id: string) => run(async () => { await msgRpc('msg_set_members', { conversation_id: d.id, remove: [id] }); onChanged(); });
  const canAdd = d.can_manage && !d.archived_at && d.kind !== 'record';
  return (
    <Drawer title={L("Members")} subtitle={d.title ?? undefined} onClose={onClose}>
      <ErrorBanner error={error} />
      {d.kind === 'channel' && d.open_internal && <Banner tone="info">{L("Open channel: all internal project staff can read it. Listed members also include external people you added.")}</Banner>}
      {d.kind === 'record' && <Banner tone="info">{L("Everyone who can open the linked record can read this discussion.")}</Banner>}
      <ul className="msg-members">
        {d.members.map((m) => (
          <li key={m.id}>
            <span className="msg-avatar sm" aria-hidden>{(m.name ?? '?').slice(0, 1).toUpperCase()}</span>
            <span>{m.name ?? L("Unknown")}{m.id === me && L(" (you)")}</span>
            <span className="muted">{m.role.replace(/_/g, ' ')}{m.member_role === 'owner' && L(" · owner")}</span>
            {d.can_manage && m.id !== me && d.kind !== 'letter' && <button className="icon-btn sm" aria-label={`${L("Remove")} ${m.name}`} disabled={busy} onClick={() => void remove(m.id)}><X size={14} /></button>}
          </li>
        ))}
      </ul>
      {canAdd && (
        <>
          <h3 className="msg-sub">{L("Add people")}</h3>
          <PeoplePicker people={people.filter((p) => !memberIds.has(p.id))} value={add} onChange={setAdd} label={L("Add people")} />
          <div className="msg-edit-actions"><button className="primary" disabled={busy || !add.length} onClick={() => void save()}>{L("Add")}{' '}{add.length || ''}</button></div>
        </>
      )}
    </Drawer>
  );
}

function LettersTab({ letters, onOpen, onNew }: { letters: MyConversation[]; onOpen: (id: string) => void; onNew?: () => void }) {
  const [status, setStatus] = useState<'all' | 'open' | 'replied' | 'closed'>('all');
  const rows = letters.filter((l) => status === 'all' || l.letter_status === status)
    .sort((a, b) => (b.letter_number ?? '').localeCompare(a.letter_number ?? ''));
  return (
    <div className="msg-letters">
      <div className="msg-letters-bar">
        <Tabs variant="segmented" value={status} onChange={setStatus} label={L("Letter status")}
          tabs={[{ key: 'all', label: L("All") }, { key: 'open', label: L("Awaiting reply") }, { key: 'replied', label: L("Replied") }, { key: 'closed', label: L("Closed") }]} />
        {onNew && <button onClick={onNew}><Plus size={16} aria-hidden />{L("New letter")}</button>}
      </div>
      {rows.length === 0 ? <Empty inline title={L("No letters")}>{L("Formal letters you send or receive appear here with their number and status.")}</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>{L("No.")}</th><th>{L("Subject")}</th><th>{L("Status")}</th><th>{L("Reply by")}</th><th>{L("Last activity")}</th><th /></tr></thead>
          <tbody>
            {rows.map((l) => (
              <tr key={l.id} className="clickable" onClick={() => onOpen(l.id)}>
                <td className="nowrap"><strong>{l.letter_number}</strong></td>
                <td>{(l.title ?? '').replace(/^.*? — /, '')}{l.unread > 0 && <> <span className="msg-unread inline">{l.unread}</span></>}</td>
                <td>{l.letter_status && <Badge label={L(LETTER_STATUS_LABELS[l.letter_status])} tone={l.letter_overdue ? 'danger' : l.letter_status === 'open' ? 'warning' : l.letter_status === 'replied' ? 'success' : 'neutral'} />}</td>
                <td className={l.letter_overdue ? 'msg-overdue' : ''}>{l.letter_reply_by ? date(l.letter_reply_by) : '—'}</td>
                <td>{shortWhen(l.last_message_at)}</td>
                <td><button className="small" onClick={(e) => { e.stopPropagation(); onOpen(l.id); }}>{L("Open")}</button></td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </div>
  );
}

function AdminTab({ people, reloadPeople }: { people: MessagePerson[]; reloadPeople: () => void }) {
  const settings = useAsync(loadSettings, [], { key: 'msg-settings' });
  const userSettings = useAsync(loadUserSettings, [], { key: 'msg-user-settings' });
  const [win, setWin] = useState<string>('');
  const [ret, setRet] = useState<string>('');
  const { busy, error, run } = useBusy();
  useEffect(() => {
    if (settings.data) { setWin(String(settings.data.edit_window_minutes)); setRet(settings.data.retention_days == null ? '' : String(settings.data.retention_days)); }
  }, [settings.data]);
  const save = () => run(async () => {
    await msgRpc('msg_admin_settings', { edit_window_minutes: Number(win), retention_days: ret.trim() ? Number(ret) : null });
    settings.reload(); toast.success(L(L("Message settings saved")));
  });
  const retention = async () => {
    if (!(await confirm({ title: L("Apply retention now?"), body: L("Messages older than the retention period are removed (letters and pinned messages are kept). This runs nightly anyway."), confirm: L("Apply"), danger: true }))) return;
    void run(async () => { const r = await msgRpc<'msg_run_retention', { removed: number }>('msg_run_retention', {}); toast.success(`${r.removed} ${L("old message(s) removed")}`); });
  };
  const toggle = (p: MessagePerson) => run(async () => {
    await msgRpc('msg_admin_set_user', { user_id: p.id, enabled: !p.messaging_enabled });
    reloadPeople(); userSettings.reload();
  });
  return (
    <div className="msg-admin">
      <ErrorBanner error={error ?? settings.error} />
      <section className="card">
        <h3 className="msg-sub">{L("Rules")}</h3>
        <div className="msg-two">
          <Field label={L("Edit / delete window (minutes)")} hint={L("Authors can change or delete their own messages within this time. 0 = never.")}>
            <input type="number" min={0} max={1440} value={win} onChange={(e) => setWin(e.target.value)} />
          </Field>
          <Field label={L("Keep messages for (days)")} hint={L("Blank = keep forever. Minimum 30. Letters and pinned messages are always kept.")}>
            <input type="number" min={30} value={ret} onChange={(e) => setRet(e.target.value)} />
          </Field>
        </div>
        <div className="msg-edit-actions">
          <button onClick={() => void retention()} disabled={busy || !settings.data?.retention_days}>{L("Apply retention now")}</button>
          <button className="primary" onClick={() => void save()} disabled={busy}>{L("Save rules")}</button>
        </div>
      </section>
      <section className="card">
        <h3 className="msg-sub">{L("Who can message on this project")}</h3>
        <p className="muted">{L("Switching messaging off stops a person from reading and posting in every conversation. Who can see which conversation is decided by membership; external roles (architect, consultant, supervisor, client) only see conversations they are added to.")}</p>
        <div className="table-wrap"><table>
          <thead><tr><th>{L("Person")}</th><th>{L("Role")}</th><th>{L("Messaging")}</th><th /></tr></thead>
          <tbody>
            {people.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td><td>{p.role.replace(/_/g, ' ')}</td>
                <td>{p.messaging_enabled ? <Badge label={L("On")} tone="success" /> : <Badge label={L("Off")} tone="danger" />}</td>
                <td>{p.role !== 'admin' && <button className="small" disabled={busy} onClick={() => void toggle(p)}>{p.messaging_enabled ? L("Switch off") : L("Switch on")}</button>}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </section>
    </div>
  );
}
