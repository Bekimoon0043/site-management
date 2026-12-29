// Design document on the phone: current revision, revisions, open the file (signed link, online), comments with
// replies (written offline, sent when online) and my review outcome (A / B / C / D, comment required for B–D).
import React, { useState } from 'react';
import { Linking, StyleSheet, TextInput, View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { supabase } from '../../lib/supabase';
import { enqueue, uuid } from '../../lib/sync';
import {
  designCan, type DesignComment, type DesignDocumentRow, type DesignReview, type DesignReviewStep, type DesignRevision, type ReviewOutcome,
} from '../../lib/contract-design';
import { dt, type DesignKey } from '../../lib/design-i18n';
import { ago, fmtDate, today } from '../../lib/format';
import { useLocale } from '../../lib/i18n';
import { cachedPeople } from '../../lib/sync-messages';
import { syncStatusMap } from '../../lib/counts';
import { space, useTheme } from '../../theme';
import { Button, Card, Chip, EmptyState, FilterChip, Row, Screen, Section, SyncDot, Text, haptic, showError, toast } from '../../components/ui';

const OUTCOMES: ReviewOutcome[] = ['A', 'B', 'C', 'D'];

export default function DesignDocumentScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile, project } = useSession();
  useLocale();
  const th = useTheme();
  const [revId, setRevId] = useState<string | null>(null);
  const [body, setBody] = useState('');
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ReviewOutcome | null>(null);
  const [why, setWhy] = useState('');
  const [opening, setOpening] = useState(false);
  const data = useData(() => {
    const doc = get<DesignDocumentRow>('v_design_documents', id);
    const revisions = list<DesignRevision>('design_revisions', { parent: id }).sort((a, b) => b.seq - a.seq);
    const reviews = list<DesignReview>('design_reviews', { project: project.id }).filter((r) => r.document_id === id);
    const steps = list<DesignReviewStep>('design_review_steps', { project: project.id }).filter((s) => reviews.some((r) => r.id === s.review_id));
    const comments = list<DesignComment>('design_comments', { project: project.id }).filter((c) => c.document_id === id && !c.deleted_at)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    return { doc, revisions, reviews, steps, comments, sync: syncStatusMap() };
  }, [id, project.id]);
  const people = cachedPeople(project.id) as unknown as { id?: string; user_id?: string; full_name: string }[];
  const nameOf = (u: string) => (u === profile.id ? dt('dz.you') : people.find((p) => (p.id ?? p.user_id) === u)?.full_name ?? dt('dz.someone'));

  if (!data.doc) return <Screen><Stack.Screen options={{ title: dt('dz.title') }} /><EmptyState icon="file-document-outline" title={dt('dz.notFound')} body={dt('dz.notFound.body')} /></Screen>;
  const doc = data.doc;
  const rev = data.revisions.find((r) => r.id === (revId ?? doc.current_revision_id)) ?? data.revisions[0] ?? null;
  const openReview = rev ? data.reviews.find((r) => r.revision_id === rev.id && r.status === 'open') ?? null : null;
  const myStep = openReview ? data.steps.find((s) => s.review_id === openReview.id && s.reviewer_id === profile.id && s.status === 'pending') ?? null : null;
  const amReviewer = !!openReview && data.steps.some((s) => s.review_id === openReview.id && s.reviewer_id === profile.id);
  const canComment = designCan(doc.my_level, 'comment') || amReviewer;
  const roots = rev ? data.comments.filter((c) => c.revision_id === rev.id && !c.parent_id) : [];
  const replies = (cid: string) => data.comments.filter((c) => c.parent_id === cid);

  const openFile = async () => {
    if (!rev) return;
    setOpening(true);
    try {
      const { data: files, error } = await supabase.from('attachments').select('storage_path').eq('entity_type', 'design_revision').eq('entity_id', rev.id)
        .is('deleted_at', null).order('created_at', { ascending: false }).limit(1);
      if (error) throw new Error(dt('dz.needOnline'));
      if (!files?.length) { toast.show(dt('dz.noFile')); return; }
      const s = await supabase.storage.from('attachments').createSignedUrl(String(files[0].storage_path), 600);
      if (s.error || !s.data?.signedUrl) throw new Error(dt('dz.needOnline'));
      await Linking.openURL(s.data.signedUrl);
    } catch (e) { showError(e); } finally { setOpening(false); }
  };
  const send = () => {
    const text = body.trim().slice(0, 4000);
    if (!text || !rev) return;
    const cid = uuid();
    enqueue('save_design_comment', { id: cid, revision_id: rev.id, parent_id: replyTo, body: text, review_id: openReview?.id ?? null, mentions: [] },
      { entityType: 'design_comment', entityId: cid, label: `${doc.doc_no}: ${dt('dz.comments')}` });
    haptic('confirm');
    toast.success(dt('dz.queued'));
    setBody(''); setReplyTo(null);
  };
  const decide = () => {
    if (!openReview || !outcome) return;
    if (outcome !== 'A' && !why.trim()) { toast.error(dt('dz.needComment')); return; }
    enqueue('decide_design_review', { review_id: openReview.id, outcome, comment: why.trim() || null },
      { entityType: 'design_review', entityId: openReview.id, label: `${openReview.number}: ${outcome}` });
    haptic('confirm');
    toast.success(dt('dz.recorded', { o: outcome }));
    setOutcome(null); setWhy('');
  };
  const inputStyle = [styles.input, { color: th.text, borderColor: th.border, backgroundColor: th.background }];

  return (
    <Screen gap={space[3]}>
      <Stack.Screen options={{ title: doc.doc_no }} />
      <Card>
        <Text variant="titleSm">{doc.title}</Text>
        {rev ? (
          <Row gap={6} wrap>
            <Chip label={dt('dz.rev', { r: rev.rev })} tone="primary" />
            <Chip label={dt(`dz.state.${rev.state}` as DesignKey)} tone={rev.state === 'published' ? 'success' : 'neutral'} />
            <Chip label={rev.suitability} tone="neutral" />
            <Chip label={dt(`dz.status.${rev.status}` as DesignKey)} tone={rev.status === 'approved' || rev.status === 'approved_with_comments' ? 'success' : rev.status === 'draft' ? 'neutral' : rev.status === 'under_review' ? 'warning' : 'danger'} />
            {rev.superseded_at ? <Chip label={dt('dz.superseded')} tone="danger" /> : null}
          </Row>
        ) : null}
        {rev?.notes ? <Text variant="bodySm" tone="muted">{rev.notes}</Text> : null}
        <Button title={dt('dz.open')} icon="open-in-new" onPress={() => void openFile()} busy={opening} block />
      </Card>

      {data.revisions.length > 1 ? (
        <Section title={dt('dz.revisions')}>
          <Row gap={6} wrap>
            {data.revisions.map((r) => (
              <FilterChip key={r.id} label={`${r.rev}${r.id === doc.current_revision_id ? ` · ${dt('dz.current')}` : ''}`} selected={r.id === rev?.id} onPress={() => setRevId(r.id)} />
            ))}
          </Row>
        </Section>
      ) : null}

      {openReview && myStep ? (
        <Section title={dt('dz.decide')}>
          <Card>
            <Text variant="bodySm">{openReview.number} · {dt(`dz.purpose.${openReview.purpose}` as DesignKey)}
              {myStep.due_date ? ` · ${dt('dz.due', { d: fmtDate(myStep.due_date) })}${myStep.due_date < today() ? ` · ${dt('dz.overdue')}` : ''}` : ''}</Text>
            <Row gap={6} wrap>
              {OUTCOMES.map((o) => <FilterChip key={o} label={dt(`dz.outcome.${o}` as DesignKey)} selected={outcome === o} onPress={() => setOutcome(o)}
                tone={o === 'A' || o === 'B' ? 'success' : 'danger'} />)}
            </Row>
            <TextInput value={why} onChangeText={setWhy} multiline maxLength={4000} placeholder={dt('dz.outcomeComment')} accessibilityLabel={dt('dz.outcomeComment')}
              placeholderTextColor={th.textMuted} style={inputStyle} />
            <Button title={dt('dz.record')} onPress={decide} disabled={!outcome} block />
          </Card>
        </Section>
      ) : null}

      <Section title={dt('dz.comments')}>
        {canComment ? (
          <Card>
            {replyTo ? <Text variant="caption" tone="primary" onPress={() => setReplyTo(null)}>{dt('dz.reply')} ✕</Text> : null}
            <TextInput value={body} onChangeText={setBody} multiline maxLength={4000} placeholder={replyTo ? dt('dz.replyPh') : dt('dz.commentPh')}
              accessibilityLabel={dt('dz.commentPh')} placeholderTextColor={th.textMuted} style={inputStyle} />
            <Button title={dt('dz.send')} icon="send" onPress={send} disabled={!body.trim()} block />
          </Card>
        ) : <Text variant="bodySm" tone="muted">{dt('dz.readOnly')}</Text>}
        {roots.length === 0 ? <EmptyState compact icon="message-text-outline" title={dt('dz.noComments')} /> : roots.map((c) => (
          <Card key={c.id}>
            <Row gap={6} wrap>
              <Text variant="label">{nameOf(c.created_by)}</Text>
              <Text variant="caption" tone="muted">{ago(c.created_at)}</Text>
              <Chip small label={dt(`dz.cstatus.${c.status}` as DesignKey)} tone={c.status === 'open' ? 'warning' : c.status === 'answered' ? 'info' : 'neutral'} />
              <SyncDot status={data.sync.get(c.id) ?? null} />
            </Row>
            {c.x !== null ? <Text variant="caption" tone="muted">{dt('dz.pinned', { p: c.page ?? 1 })}</Text> : null}
            <Text variant="body" selectable>{c.body}</Text>
            {replies(c.id).map((r) => (
              <View key={r.id} style={[styles.reply, { borderLeftColor: th.border }]}>
                <Row gap={6}><Text variant="label">{nameOf(r.created_by)}</Text><Text variant="caption" tone="muted">{ago(r.created_at)}</Text><SyncDot status={data.sync.get(r.id) ?? null} /></Row>
                <Text variant="body" selectable>{r.body}</Text>
              </View>
            ))}
            {canComment && c.status !== 'closed' ? <Text variant="caption" tone="primary" accessibilityRole="button" onPress={() => setReplyTo(c.id)}>{dt('dz.reply')}</Text> : null}
          </Card>
        ))}
      </Section>
    </Screen>
  );
}

const styles = StyleSheet.create({
  input: { minHeight: 64, maxHeight: 160, borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 16, marginVertical: space[2] },
  reply: { borderLeftWidth: 2, paddingLeft: space[2], marginTop: space[2], gap: 2 },
});
