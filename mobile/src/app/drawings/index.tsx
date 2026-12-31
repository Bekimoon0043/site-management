// Drawings register (contract-drawings.ts): current sheet of every drawing on the project, with its open and
// to-check pin counts. Uploading and revising stay on the web console (office roles); the phone views and pins.
import React from 'react';
import { Stack, router } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { rowsWhere, jf } from '../../lib/counts';
import type { DocumentRevision, ProjectDocument } from '../../lib/contract-office';
import { space } from '../../theme';
import { EmptyState, ListRow, Screen } from '../../components/ui';
import { DrawingsToAcknowledge } from '../../components/DrawingRelease';

interface PinRow { id: string; revision_id: string; needs_check: boolean; deleted_at: string | null }

export default function Drawings() {
  const { project } = useSession();
  const rows = useData(() => {
    const docs = rowsWhere<ProjectDocument>('project_documents', project.id, `AND ${jf('doc_type')} = 'drawing' AND ${jf('deleted_at')} IS NULL`, [], jf('doc_no'));
    const revs = rowsWhere<DocumentRevision>('document_revisions', project.id, `AND ${jf('superseded_at')} IS NULL`);
    const pins = rowsWhere<PinRow>('drawing_pins', project.id, `AND ${jf('deleted_at')} IS NULL`);
    return docs.map((d) => {
      const rev = revs.filter((r) => r.document_id === d.id).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      const mine = rev ? pins.filter((p) => p.revision_id === rev.id) : [];
      const check = mine.filter((p) => p.needs_check).length;
      return {
        id: rev?.id ?? d.id, hasRev: !!rev, title: `${d.doc_no} · ${d.title}`,
        sub: [d.discipline, rev ? `Rev ${rev.rev}` : 'No sheet yet', rev?.status === 'for_construction' ? 'For construction' : rev?.status].filter(Boolean).join(' · '),
        qty: mine.length ? String(mine.length) : undefined,
        chip: check ? { label: `${check} to check`, tone: 'warning' as const, icon: 'map-marker-outline' as const } : null,
      };
    });
  }, [project.id]);
  return (
    <Screen gap={space[2]}>
      <Stack.Screen options={{ title: 'Drawings' }} />
      <DrawingsToAcknowledge />
      {rows.length === 0 ? (
        <EmptyState icon="layers-outline" title="No drawings yet" body="The office uploads drawing sheets on the web console. They appear here once synced." />
      ) : rows.map((r) => (
        <ListRow key={r.id} id={r.id} title={r.title} subtitle={r.sub} qty={r.qty} chip={r.chip} icon="layers-outline" chevron={r.hasRev}
          onPress={r.hasRev ? (id) => router.push(`/drawings/${id}` as never) : undefined} />
      ))}
    </Screen>
  );
}
