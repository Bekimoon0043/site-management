// Design register on the phone (synced, current project): reviews waiting for me, then folders and their documents.
// Used by /design and as the home tab of external accounts (architect / consultant / supervisor).
import React, { useState } from 'react';
import { router } from 'expo-router';
import { useData, useSession } from '../lib/app';
import { list } from '../lib/db';
import type { DesignDocumentRow, DesignFolderRow, DesignReview, DesignReviewStep } from '../lib/contract-design';
import { dt, type DesignKey } from '../lib/design-i18n';
import { fmtDate, today } from '../lib/format';
import { useLocale } from '../lib/i18n';
import { space } from '../theme';
import { Banner, Card, EmptyState, FilterChip, ListRow, Row, Screen, SearchInput, Section } from './ui';

export interface MyReview { step: DesignReviewStep; review: DesignReview; doc: DesignDocumentRow | null }

export function myDesignReviews(projectId: string, me: string): MyReview[] {
  const steps = list<DesignReviewStep>('design_review_steps', { project: projectId }).filter((s) => s.reviewer_id === me && s.status === 'pending');
  const reviews = list<DesignReview>('design_reviews', { project: projectId });
  const docs = list<DesignDocumentRow>('v_design_documents', { project: projectId });
  return steps.flatMap((s) => {
    const review = reviews.find((r) => r.id === s.review_id && r.status === 'open');
    return review ? [{ step: s, review, doc: docs.find((d) => d.id === review.document_id) ?? null }] : [];
  }).sort((a, b) => (a.step.due_date ?? '9999').localeCompare(b.step.due_date ?? '9999'));
}

export function DesignHome() {
  const { profile, project } = useSession();
  useLocale();
  const [folder, setFolder] = useState<string>('');
  const [q, setQ] = useState('');
  const data = useData(() => ({
    folders: list<DesignFolderRow>('v_design_folders', { project: project.id }).filter((f) => f.my_level !== 'none' && !f.archived_at)
      .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)),
    docs: list<DesignDocumentRow>('v_design_documents', { project: project.id }).sort((a, b) => a.doc_no.localeCompare(b.doc_no)),
    mine: myDesignReviews(project.id, profile.id),
  }), [project.id, profile.id]);
  const sub = (id: string): string[] => [id, ...data.folders.filter((f) => f.parent_id === id).flatMap((f) => sub(f.id))];
  const inFolder = folder ? new Set(sub(folder)) : null;
  const docs = data.docs.filter((d) => (!inFolder || inFolder.has(d.folder_id)) && (!q || `${d.doc_no} ${d.title}`.toLowerCase().includes(q.toLowerCase())));
  const open = (id: string) => router.push(`/design/${id}` as never);

  return (
    <Screen gap={space[3]}>
      {data.mine.length ? (
        <Section title={dt('dz.reviews')}>
          <Card flush>
            {data.mine.map((m) => {
              const due = m.step.due_date ?? m.review.due_date;
              const late = !!due && due < today();
              return (
                <ListRow key={m.step.id} id={m.review.document_id} icon="clipboard-check-outline" chevron unread
                  title={m.doc ? `${m.doc.doc_no} · ${m.doc.title}` : m.review.number}
                  subtitle={`${m.review.number} · ${dt(`dz.purpose.${m.review.purpose}` as DesignKey)}`}
                  meta={due ? dt('dz.due', { d: fmtDate(due) }) : null}
                  chip={late ? { label: dt('dz.overdue'), tone: 'danger' } : null} onPress={open} />
              );
            })}
          </Card>
        </Section>
      ) : null}
      <SearchInput value={q} onChangeText={setQ} onClear={() => setQ('')} placeholder={dt('dz.search')} accessibilityLabel={dt('dz.search')} />
      {data.folders.length ? (
        <Row gap={6} wrap>
          <FilterChip label={dt('dz.all')} selected={!folder} onPress={() => setFolder('')} />
          {data.folders.filter((f) => !f.parent_id).map((f) => (
            <FilterChip key={f.id} label={f.name} count={f.documents} selected={folder === f.id} onPress={() => setFolder(f.id)} />
          ))}
        </Row>
      ) : null}
      {docs.length === 0 ? <EmptyState icon="file-document-outline" title={dt('dz.none')} body={dt('dz.none.body')} /> : (
        <Card flush>
          {docs.map((d) => (
            <ListRow key={d.id} id={d.id} icon="file-document-outline" chevron title={`${d.doc_no} · ${d.title}`}
              subtitle={[d.current_rev ? dt('dz.rev', { r: d.current_rev }) : null, d.current_state ? dt(`dz.state.${d.current_state}` as DesignKey) : null,
                d.current_status ? dt(`dz.status.${d.current_status}` as DesignKey) : null].filter(Boolean).join(' · ')}
              meta={d.folder_name}
              qty={d.open_comments ? String(d.open_comments) : null} qtyTone="danger" onPress={open} />
          ))}
        </Card>
      )}
      <Banner tone="info" text={dt('dz.webMore')} />
    </Screen>
  );
}
