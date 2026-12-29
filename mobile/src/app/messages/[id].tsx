// One conversation: messages (last 30 days on the phone), replies in a thread view (?t=<message id>), and a
// composer that works offline — the message is queued (msg_send) and shown at once; photos are queued as
// attachments of that message and uploaded after it reaches the server.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, StyleSheet, TextInput, View, type ScrollViewInstance } from 'react-native';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { LINKABLE_TYPES, MESSAGE_MAX, conversationTitle, extractMentions, type Message, type MyConversation } from '../../lib/contract-messages';
import type { AttachmentRow } from '../../lib/contract-photos';
import { cachedPeople } from '../../lib/sync-messages';
import { capturePhotos, localPhotos } from '../../lib/photos';
import { enqueue, uuid } from '../../lib/sync';
import { mt, type MsgKey } from '../../lib/messages-i18n';
import { ago, fmtDate } from '../../lib/format';
import { useLocale } from '../../lib/i18n';
import { space, useTheme } from '../../theme';
import { Card, Chip, EmptyState, IconButton, PhotoStrip, Row, Screen, SyncDot, Text, haptic, showError, toast } from '../../components/ui';
import { syncStatusMap } from '../../lib/counts';

export default function Conversation() {
  const { id, t: threadId } = useLocalSearchParams<{ id: string; t?: string }>();
  const { profile, project } = useSession();
  useLocale();
  const th = useTheme();
  const scroll = useRef<ScrollViewInstance>(null);
  const [body, setBody] = useState('');
  const data = useData(() => {
    const conv = get<MyConversation>('v_my_conversations', id);
    const msgs = list<Message>('msg_messages', { parent: id, includeDeleted: true }).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const withPhotos = new Set<string>();
    for (const m of msgs) {
      if (localPhotos(m.id).length || list<AttachmentRow>('attachments', { parent: m.id }).some((a) => !a.deleted_at)) withPhotos.add(m.id);
    }
    return { conv, msgs, withPhotos, sync: syncStatusMap() };
  }, [id]);
  const people = useMemo(() => cachedPeople(project.id), [project.id, data]);
  const nameOf = (uid: string) => (uid === profile.id ? mt('msg.you') : people.find((p) => p.id === uid)?.name ?? mt('msg.someone'));
  const conv = data.conv;

  // Opening the conversation marks it read (queued; works offline).
  const unread = Number(conv?.unread ?? 0);
  useEffect(() => {
    if (conv && unread > 0) enqueue('msg_mark_read', { conversation_id: conv.id }, { entityType: 'conversation', entityId: conv.id, label: 'Messages read' });
  }, [conv?.id, unread]); // eslint-disable-line react-hooks/exhaustive-deps

  const thread = threadId ? data.msgs.find((m) => m.id === threadId) ?? null : null;
  const shown = thread ? [thread, ...data.msgs.filter((m) => m.parent_id === thread.id)] : data.msgs.filter((m) => !m.parent_id);
  useEffect(() => { setTimeout(() => scroll.current?.scrollToEnd({ animated: false }), 50); }, [shown.length]);

  if (!conv) return <Screen><Stack.Screen options={{ title: mt('msg.title') }} /><EmptyState icon="forum-outline" title={mt('msg.none')} body={mt('msg.none.body')} /></Screen>;
  const title = conversationTitle(conv);
  const canPost = !conv.archived_at;

  const send = (text: string, msgId = uuid()) => {
    const clean = text.trim().slice(0, MESSAGE_MAX);
    if (!clean) return;
    enqueue('msg_send', {
      id: msgId, conversation_id: conv.id, body: clean, parent_id: thread?.id ?? null, mentions: extractMentions(clean, people), links: [],
    }, { entityType: 'message', entityId: msgId, label: `Message: ${title}` });
    haptic('confirm');
    setBody('');
  };
  const photo = async (source: 'camera' | 'library') => {
    try {
      const msgId = uuid();
      const got = await capturePhotos({ projectId: conv.project_id, entityType: 'message', entityId: msgId }, source);
      if (!got.length) return;
      send(body.trim() || mt('msg.photoBody'), msgId);
      toast.success(mt('msg.queued'));
    } catch (e) { showError(e); }
  };

  const footer = canPost ? (
    <View style={[styles.composer, { borderTopColor: th.border, backgroundColor: th.surface }]}>
      <IconButton icon="camera-outline" accessibilityLabel={mt('msg.photo')} onPress={() => void photo('camera')} />
      <IconButton icon="image-outline" accessibilityLabel={mt('msg.gallery')} onPress={() => void photo('library')} />
      <TextInput value={body} onChangeText={setBody} multiline maxLength={MESSAGE_MAX} accessibilityLabel={mt('msg.placeholder')}
        placeholder={thread ? mt('msg.replyPh') : mt('msg.placeholder')} placeholderTextColor={th.textMuted}
        style={[styles.input, { color: th.text, borderColor: th.border, backgroundColor: th.background }]} />
      <IconButton icon="send" tone="primary" accessibilityLabel={mt('msg.send')} onPress={() => send(body)} />
    </View>
  ) : (
    <View style={[styles.composer, { borderTopColor: th.border }]}><Text variant="bodySm" tone="muted">{conv.archived_at ? mt('msg.archived') : mt('msg.readOnly')}</Text></View>
  );

  return (
    <Screen scroll={false} footer={footer}>
      <Stack.Screen options={{ title: thread ? mt('msg.thread') : title }} />
      <ScrollView ref={scroll} contentContainerStyle={styles.list}>
        {conv.kind === 'letter' && conv.letter_status && !thread ? (
          <Card>
            <Row gap={6} wrap>
              <Chip label={conv.letter_number ?? mt('msg.letter')} tone="info" icon="email-outline" />
              <Chip label={conv.letter_overdue ? mt('msg.letter.overdue') : mt(`msg.letter.${conv.letter_status}` as MsgKey)}
                tone={conv.letter_overdue ? 'danger' : conv.letter_status === 'open' ? 'warning' : 'neutral'} />
            </Row>
            {conv.letter_reply_by ? <Text variant="bodySm" tone="muted">{mt('msg.letter.replyBy', { d: fmtDate(conv.letter_reply_by) })}</Text> : null}
          </Card>
        ) : null}
        {conv.kind === 'record' && conv.entity_type && !thread ? (
          <Card><Row gap={6}><Chip label={LINKABLE_TYPES[conv.entity_type]?.label ?? mt('msg.record')} tone="info" icon="link-variant" /></Row></Card>
        ) : null}
        {people.length === 0 ? <Text variant="caption" tone="muted">{mt('msg.offlineNames')}</Text> : null}
        {shown.length === 0 ? <EmptyState compact icon="message-text-outline" title={mt('msg.empty')} body={mt('msg.empty.body')} /> : shown.map((m) => {
          const mine = m.author_id === profile.id;
          return (
            <View key={m.id} style={[styles.bubble, { backgroundColor: mine ? th.primaryContainer : th.surface, borderColor: th.border },
              mine ? styles.mine : styles.theirs, m.pinned_at ? { borderColor: th.accent } : null]}>
              <Row gap={6}>
                <Text variant="label">{nameOf(m.author_id)}</Text>
                <Text variant="caption" tone="muted">{ago(m.created_at)}</Text>
                {m.edited_at && !m.deleted_at ? <Text variant="caption" tone="muted">({mt('msg.edited')})</Text> : null}
                <SyncDot status={data.sync.get(m.id) ?? null} />
              </Row>
              {m.deleted_at ? <Text variant="bodySm" tone="muted">{mt('msg.deleted')}</Text> : <Text variant="body" selectable>{m.body}</Text>}
              {!m.deleted_at && data.withPhotos.has(m.id) ? (
                <PhotoStrip projectId={m.project_id || conv.project_id} entityType="message" entityId={m.id} canAdd={false} label={mt('msg.photo')} />
              ) : null}
              {!m.deleted_at && (m.links ?? []).length ? (
                <Row gap={6} wrap>{m.links.map((l) => <Chip key={l.entity_id} label={LINKABLE_TYPES[l.entity_type]?.label ?? mt('msg.record')} icon="link-variant" tone="neutral" />)}</Row>
              ) : null}
              {!thread && !m.deleted_at ? (
                <Text variant="caption" tone="primary" onPress={() => router.push(`/messages/${conv.id}?t=${m.id}` as never)} accessibilityRole="button">
                  {m.reply_count ? mt('msg.replies', { n: m.reply_count }) : mt('msg.reply')}
                </Text>
              ) : null}
            </View>
          );
        })}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  list: { padding: space[3], gap: space[2] },
  bubble: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: space[2], gap: 4, maxWidth: '92%' },
  mine: { alignSelf: 'flex-end' },
  theirs: { alignSelf: 'flex-start' },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 4, padding: space[2], borderTopWidth: StyleSheet.hairlineWidth },
  input: { flex: 1, minHeight: 44, maxHeight: 140, borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 16 },
});
