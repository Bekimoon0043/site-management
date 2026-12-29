// Drawing sheet viewer (contract-drawings.ts). Image sheets: zoom with the buttons (and pinch on iOS), tap "Add pin"
// then tap the plan to drop a note or raise a snag right there. PDF sheets open in the system viewer; their pins
// are listed below. Pins save offline through the outbox (save_drawing_pin); superseded revisions are read-only.
import React, { useMemo, useState } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get } from '../../lib/db';
import { jf, rowsWhere } from '../../lib/counts';
import { signedUrl } from '../../lib/photos';
import { enqueue, uuid } from '../../lib/sync';
import { nextDocNumber } from '../../lib/device';
import { DRAWING_ROLES, PIN_ENTITY_LABELS, type PinEntityType } from '../../lib/contract-drawings';
import type { DocumentRevision, ProjectDocument } from '../../lib/contract-office';
import type { Snag } from '../../lib/contract-field';
import { radius, space, useTheme } from '../../theme';
import {
  Banner, Button, Card, ChipGroup, EmptyState, Field, ListRow, Row, Screen, Section, Sheet, Text, haptic, showError, toast,
} from '../../components/ui';

interface Pin {
  id: string; origin_id: string; revision_id: string; page: number; x: number; y: number; entity_type: PinEntityType;
  entity_id: string | null; note: string | null; needs_check: boolean; created_by: string; deleted_at: string | null; _pending?: string;
}
interface Attachment { id: string; entity_type: string; entity_id: string; storage_path: string; mime_type: string | null; created_at: string; deleted_at?: string | null }

const ZOOMS = [1, 1.5, 2, 3, 4];
type Filter = 'all' | 'open' | 'check';

function pinLabel(p: Pin): { title: string; open: boolean } {
  if (p.entity_type === 'snag' && p.entity_id) {
    const s = get<Snag>('snags', p.entity_id);
    return { title: s ? `${s.number} · ${s.title}` : 'Snag', open: !s || !['closed', 'cancelled'].includes(s.status) };
  }
  if (p.entity_type === 'note') return { title: p.note ?? 'Note', open: true };
  return { title: PIN_ENTITY_LABELS[p.entity_type], open: true };
}

function openRecord(p: Pin) {
  if (!p.entity_id) return;
  if (p.entity_type === 'snag') router.push(`/snags/${p.entity_id}` as never);
  else if (p.entity_type === 'inspection') router.push(`/inspections/${p.entity_id}` as never);
  else toast.show(`${PIN_ENTITY_LABELS[p.entity_type]} opens on the web console`);
}

export default function DrawingSheet() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile, project } = useSession();
  const t = useTheme();
  const { width } = useWindowDimensions();
  const [zoom, setZoom] = useState(0);
  const [aspect, setAspect] = useState(0.7);
  const [uri, setUri] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [placing, setPlacing] = useState(false);
  const [draft, setDraft] = useState<{ x: number; y: number } | null>(null);
  const [kind, setKind] = useState<'note' | 'snag'>('note');
  const [text, setText] = useState('');
  const [sel, setSel] = useState<Pin | null>(null);

  const d = useData(() => {
    const rev = get<DocumentRevision>('document_revisions', id);
    const doc = rev ? get<ProjectDocument>('project_documents', rev.document_id) : null;
    const file = rowsWhere<Attachment>('attachments', project.id, `AND ${jf('entity_type')} = 'document_revision' AND ${jf('entity_id')} = ?`, [id], `${jf('created_at')} DESC`, 1)[0] ?? null;
    const pins = rowsWhere<Pin>('drawing_pins', project.id, `AND ${jf('revision_id')} = ? AND ${jf('deleted_at')} IS NULL`, [id]);
    const current = rev ? rowsWhere<DocumentRevision>('document_revisions', project.id, `AND ${jf('document_id')} = ? AND ${jf('superseded_at')} IS NULL`, [rev.document_id])[0] ?? null : null;
    return { rev, doc, file, pins, current };
  }, [id, project.id]);

  const isPdf = !!d.file && (d.file.mime_type === 'application/pdf' || d.file.storage_path.toLowerCase().endsWith('.pdf'));
  const path = d.file?.storage_path ?? null;
  React.useEffect(() => {
    let live = true;
    setUri(null);
    if (path && !isPdf) signedUrl(path).then((u) => { if (live) setUri(u); }).catch(() => undefined);
    return () => { live = false; };
  }, [path, isPdf]);

  const role = profile.role as string;
  const readOnly = !!d.rev?.superseded_at;
  const canPin = !readOnly && (DRAWING_ROLES.pin as readonly string[]).includes(role);
  const labelled = useMemo(() => d.pins.map((p) => ({ p, ...pinLabel(p) })), [d.pins]);
  const shown = labelled.filter((r) => filter === 'all' || (filter === 'open' ? r.open : r.p.needs_check));

  if (!d.rev || !d.doc) return <Screen><EmptyState icon="layers-outline" title="Sheet not on this phone" body="Sync, then open it again." /></Screen>;

  const w = (width - space[4] * 2) * ZOOMS[zoom];
  const h = w * aspect;

  const save = () => {
    if (!draft) return;
    const body = text.trim();
    if (!body) { showError(kind === 'snag' ? 'Say what is wrong.' : 'Write a note.'); return; }
    const pinId = uuid();
    const loc = `${d.doc!.doc_no} rev ${d.rev!.rev}`;
    try {
      if (kind === 'snag') {
        const number = nextDocNumber(project.code, 'SNG');
        enqueue('save_drawing_pin', { id: pinId, revision_id: id, page: 1, x: draft.x, y: draft.y,
          new_snag: { id: uuid(), number, title: body, severity: 'medium', location_text: loc } }, { entityType: 'drawing_pin', entityId: pinId, label: `${number} raised on ${d.doc!.doc_no}` });
        toast.success(`${number} raised · saved on phone`);
      } else {
        enqueue('save_drawing_pin', { id: pinId, revision_id: id, page: 1, x: draft.x, y: draft.y, entity_type: 'note', note: body },
          { entityType: 'drawing_pin', entityId: pinId, label: `Pin on ${d.doc!.doc_no}` });
        toast.success('Pin saved on phone');
      }
      haptic('confirm');
      setDraft(null); setText(''); setPlacing(false);
    } catch (e) { showError(e); }
  };

  const remove = (p: Pin) => {
    enqueue('delete_drawing_pin', { id: p.id }, { entityType: 'drawing_pin', entityId: p.id, label: `Pin removed from ${d.doc!.doc_no}` });
    setSel(null);
  };
  const canEdit = (p: Pin) => !readOnly && (p.created_by === profile.id || (DRAWING_ROLES.moveAny as readonly string[]).includes(role));

  return (
    <Screen gap={space[3]}>
      <Stack.Screen options={{ title: `${d.doc.doc_no} rev ${d.rev.rev}` }} />
      <Text variant="titleSm">{d.doc.title}</Text>
      {readOnly ? (
        <Banner tone="warning" icon="history" title="Superseded revision" text="Kept for the record — pins can't be changed here."
          actions={d.current ? [{ label: `Open rev ${d.current.rev}`, onPress: () => router.replace(`/drawings/${d.current!.id}` as never) }] : undefined} />
      ) : null}
      {!d.file ? <Banner tone="info" icon="file-document-outline" text="No sheet file uploaded yet (upload on the web console)." /> : null}

      {d.file && isPdf ? (
        <Card>
          <Text variant="body">This sheet is a PDF. Open it to read it; place pins on the web console.</Text>
          <Button title="Open PDF" icon="file-pdf-box" variant="tonal" onPress={async () => {
            const u = await signedUrl(d.file!.storage_path).catch(() => null);
            if (u) Linking.openURL(u); else showError('Could not open the sheet — check your connection.');
          }} />
        </Card>
      ) : null}

      {d.file && !isPdf ? (
        <>
          <Row style={{ gap: space[2], alignItems: 'center' }}>
            <Button title="" icon="minus" variant="outline" size="sm" onPress={() => setZoom((z) => Math.max(0, z - 1))} />
            <Text variant="label">{Math.round(ZOOMS[zoom] * 100)}%</Text>
            <Button title="" icon="plus" variant="outline" size="sm" onPress={() => setZoom((z) => Math.min(ZOOMS.length - 1, z + 1))} />
            <View style={{ flex: 1 }} />
            {canPin ? <Button title={placing ? 'Cancel' : 'Add pin'} icon={placing ? 'close' : 'map-marker-outline'} size="sm" variant={placing ? 'outline' : 'primary'}
              onPress={() => setPlacing((v) => !v)} /> : null}
          </Row>
          {placing ? <Banner tone="info" icon="map-marker-outline" text="Tap the plan where the pin goes." /> : null}
          <ScrollView style={[styles.frame, { borderColor: t.border, backgroundColor: t.surfaceMuted, maxHeight: width * 1.2 }]} maximumZoomScale={3} minimumZoomScale={1} nestedScrollEnabled>
            <ScrollView horizontal nestedScrollEnabled>
              <Pressable disabled={!placing} onPress={(e) => {
                const x = Math.min(1, Math.max(0, e.nativeEvent.locationX / w));
                const y = Math.min(1, Math.max(0, e.nativeEvent.locationY / h));
                setDraft({ x, y });
              }} style={{ width: w, height: h }}>
                {uri ? <Image source={{ uri, cacheKey: path ?? undefined }} cachePolicy="memory-disk" contentFit="fill" style={{ width: w, height: h }}
                  onLoad={(e) => { if (e.source.width) setAspect(e.source.height / e.source.width); }} /> : null}
                {shown.map(({ p, open }) => (
                  <Pressable key={p.id} hitSlop={8} disabled={placing} onPress={() => setSel(p)}
                    style={[styles.pin, { left: p.x * w - 11, top: p.y * h - 22, opacity: open ? 1 : 0.5,
                      backgroundColor: p.needs_check ? t.warning : p.entity_type === 'snag' ? t.danger : t.primary,
                      borderColor: sel?.id === p.id ? t.text : t.surface }]} />
                ))}
                {draft ? <View style={[styles.pin, { left: draft.x * w - 11, top: draft.y * h - 22, backgroundColor: t.accent, borderColor: t.surface }]} /> : null}
              </Pressable>
            </ScrollView>
          </ScrollView>
        </>
      ) : null}

      <Section title={`Pins (${shown.length})`}>
        <ChipGroup<Filter> scroll value={filter} onChange={setFilter} options={[
          { value: 'all', label: 'All' }, { value: 'open', label: 'Open' }, { value: 'check', label: 'To check' },
        ]} />
        {shown.length === 0 ? <Text variant="bodySm" tone="muted">No pins.</Text> : (
          <Card flush>
            {shown.map(({ p, title }) => (
              <ListRow key={p.id} id={p.id} title={title} subtitle={PIN_ENTITY_LABELS[p.entity_type]} icon="map-marker-outline"
                chip={p.needs_check ? { label: 'Check position', tone: 'warning', icon: 'map-marker-outline' } : null}
                sync={p._pending ? 'pending' : null} chevron onPress={() => setSel(p)} />
            ))}
          </Card>
        )}
      </Section>

      <Sheet visible={!!draft} onClose={() => setDraft(null)} title="New pin"
        footer={<Button title={kind === 'snag' ? 'Raise snag here' : 'Save pin'} block onPress={save} />}>
        <ChipGroup<'note' | 'snag'> value={kind} onChange={setKind} options={[{ value: 'note', label: 'Note' }, { value: 'snag', label: 'New snag' }]} />
        <Field label={kind === 'snag' ? 'What is wrong' : 'Note'} value={text} onChangeText={setText} multiline autoCapitalize="sentences" />
      </Sheet>

      <Sheet visible={!!sel} onClose={() => setSel(null)} title={sel ? pinLabel(sel).title : ''} subtitle={sel ? PIN_ENTITY_LABELS[sel.entity_type] : undefined}>
        {sel?.needs_check ? <Banner tone="warning" text="Carried from the previous revision — check the position on the web console." /> : null}
        {sel?.entity_id && (sel.entity_type === 'snag' || sel.entity_type === 'inspection') ? <Button title="Open record" icon="open-in-new" variant="tonal" block onPress={() => { const p = sel; setSel(null); openRecord(p); }} /> : null}
        {sel && canEdit(sel) ? <Button title="Remove pin" variant="dangerOutline" block onPress={() => remove(sel)} /> : null}
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  frame: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md },
  pin: { position: 'absolute', width: 22, height: 22, borderRadius: 11, borderBottomRightRadius: 0, borderWidth: 2, transform: [{ rotate: '45deg' }] },
});
