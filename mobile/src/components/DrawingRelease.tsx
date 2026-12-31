// Reissued drawings to acknowledge, and work released to me by the weekly release gate (migration 20261231000060).
// Both lists come from the server when online; acknowledging is queued through the outbox (acknowledge_drawing) so
// it also works offline and syncs later.
import React, { useCallback, useEffect, useState } from 'react';
import { router } from 'expo-router';
import { useSession } from '../lib/app';
import { supabase } from '../lib/supabase';
import { enqueue } from '../lib/sync';
import { ui } from '../lib/ui-i18n';
import { fmtDate } from '../lib/format';
import type { DrawingToAck, ReleasedWork } from '../lib/contract-drawings';
import { Banner, Button, Card, Row, Section, Text, haptic, toast } from './ui';

function useRpc<T>(name: string, projectId: string): { rows: T[] | null; offline: boolean; reload: () => void } {
  const [rows, setRows] = useState<T[] | null>(null);
  const [offline, setOffline] = useState(false);
  const load = useCallback(() => {
    void supabase.rpc(name, { p_project: projectId }).then(({ data, error }) => {
      if (error) { setOffline(true); setRows([]); return; }
      setOffline(false); setRows((data ?? []) as T[]);
    }, () => { setOffline(true); setRows([]); });
  }, [name, projectId]);
  useEffect(load, [load]);
  return { rows, offline, reload: load };
}

/** Drawings reissued since you last confirmed them: tap "I have this revision" before working from them. */
export function DrawingsToAcknowledge() {
  const { project } = useSession();
  const { rows } = useRpc<DrawingToAck>('my_drawings_to_acknowledge', project.id);
  const [done, setDone] = useState<Set<string>>(new Set());
  const list = (rows ?? []).filter((r) => !done.has(r.revision_id));
  if (!list.length) return null;
  const ack = (r: DrawingToAck) => {
    enqueue('acknowledge_drawing', { revision_id: r.revision_id }, { entityType: 'document_revision', entityId: r.revision_id, label: `${r.doc_no} rev ${r.rev}` });
    haptic('confirm');
    setDone((s) => new Set(s).add(r.revision_id));
    toast.show(ui('Acknowledged — syncs when online'));
  };
  return (
    <Section title="New revisions to acknowledge">
      <Banner tone="warning" icon="alert-outline" text="These drawings were reissued. Check the new revision, then confirm you have it." />
      {list.map((r) => (
        <Card key={r.revision_id} dense onPress={() => router.push(`/drawings/${r.revision_id}` as never)}>
          <Text variant="titleSm">{`${r.doc_no} · rev ${r.rev}`}</Text>
          <Text tone="muted" variant="bodySm">{r.title}</Text>
          {r.impacts ? <Text tone="muted" variant="bodySm">{`${r.impacts} ${ui('affected')}`}</Text> : null}
          <Row gap={8}><Button title="I have this revision" icon="check" size="sm" onPress={() => ack(r)} /></Row>
        </Card>
      ))}
    </Section>
  );
}

/** Work released to me for this and next week. Only released work is ready to start. */
export function ReleasedToMe() {
  const { project } = useSession();
  const { rows, offline } = useRpc<ReleasedWork>('my_released_work', project.id);
  if (rows == null) return null;
  return (
    <Section title="Released to me">
      {offline ? <Text tone="muted" variant="bodySm">Connect to see released work.</Text>
        : !rows.length ? <Text tone="muted" variant="bodySm">Nothing released to you yet.</Text>
          : rows.map((r) => (
            <Card key={r.commitment_id} dense>
              <Text variant="titleSm">{r.description !== r.task ? `${r.task} · ${r.description}` : r.task}</Text>
              <Text tone="muted" variant="bodySm">{`W${r.week_no} · ${fmtDate(r.week_start)} – ${fmtDate(r.week_end)}${r.target_pct != null ? ` · → ${Math.round(r.target_pct)} %` : ''}`}</Text>
            </Card>
          ))}
    </Section>
  );
}
