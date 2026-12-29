// Messages: the conversations this person can read on the project (from v_my_conversations, synced), grouped by
// kind with unread counts. Creating channels, groups and letters stays on the web console.
import React from 'react';
import { Stack, router } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { list } from '../../lib/db';
import { conversationTitle, type ConversationKind, type MyConversation } from '../../lib/contract-messages';
import { mt, type MsgKey } from '../../lib/messages-i18n';
import { ago } from '../../lib/format';
import { useLocale } from '../../lib/i18n';
import { space } from '../../theme';
import { Banner, Card, EmptyState, ListRow, Screen, Section, type IconName } from '../../components/ui';

const ORDER: ConversationKind[] = ['channel', 'group', 'direct', 'record', 'letter'];
const ICON: Record<ConversationKind, IconName> = {
  channel: 'pound', group: 'lock-outline', direct: 'account-outline', record: 'link-variant', letter: 'email-outline',
};

export default function Messages() {
  const { project } = useSession();
  useLocale();
  const convs = useData(() => list<MyConversation>('v_my_conversations', { project: project.id })
    .sort((a, b) => (b.last_message_at ?? b.created_at).localeCompare(a.last_message_at ?? a.created_at)), [project.id]);

  return (
    <Screen gap={space[3]}>
      <Stack.Screen options={{ title: mt('msg.title') }} />
      {convs.length === 0 ? (
        <EmptyState icon="forum-outline" title={mt('msg.none')} body={mt('msg.none.body')} />
      ) : ORDER.map((k) => {
        const rows = convs.filter((c) => c.kind === k && !c.archived_at);
        if (!rows.length) return null;
        return (
          <Section key={k} title={mt(`msg.kind.${k}` as MsgKey)}>
            <Card flush>
              {rows.map((c) => (
                <ListRow key={c.id} id={c.id} title={conversationTitle(c)} icon={ICON[c.kind]} chevron unread={c.unread > 0}
                  subtitle={c.last_body ? `${c.last_author_name ? `${c.last_author_name.split(' ')[0]}: ` : ''}${c.last_body}` : null}
                  meta={c.last_message_at ? ago(c.last_message_at) : null}
                  qty={c.unread > 0 ? String(c.unread) : null} qtyTone="danger"
                  chip={c.kind === 'letter' && c.letter_status ? {
                    label: c.letter_overdue ? mt('msg.letter.overdue') : mt(`msg.letter.${c.letter_status}` as MsgKey),
                    tone: c.letter_overdue ? 'danger' : c.letter_status === 'open' ? 'warning' : 'neutral',
                  } : null}
                  onPress={(id) => router.push(`/messages/${id}` as never)} />
              ))}
            </Card>
          </Section>
        );
      })}
      <Banner tone="info" text={mt('msg.webOnly')} />
    </Screen>
  );
}
