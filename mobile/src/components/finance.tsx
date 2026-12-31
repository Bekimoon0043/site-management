// Shared bits of the phone finance screens: an online loader that keeps the last copy for offline viewing, the
// offline / error / last-updated banners, and status chips for batches and advances.
import React, { useCallback, useState } from 'react';
import { RefreshControl } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useSession, useSyncState } from '../lib/app';
import { cached, type Advance, type AdvanceStatus, type BatchStatus, type Cached } from '../lib/finance';
import { ft, type FcKey } from '../lib/finance-i18n';
import { ago } from '../lib/format';
import type { Tone } from '../theme';
import { Banner } from './ui';

/** Loads online on focus (and pull-to-refresh); shows the cached copy offline or until the first answer. */
export function useFinData<T>(what: string, load: (projectId: string) => Promise<Cached<T>>, empty: T) {
  const { project } = useSession();
  const { online } = useSyncState();
  const [box, setBox] = useState<Cached<T>>(() => cached(what, project.id, empty));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    setLoading(true);
    try { setBox(await load(project.id)); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); setBox(cached(what, project.id, empty)); }
    finally { setLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, what]);
  useFocusEffect(useCallback(() => { if (online) void reload(); else setBox(cached(what, project.id, empty)); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [online, reload, project.id, what]));
  const refresh = <RefreshControl refreshing={loading} onRefresh={() => { if (online) void reload(); }} />;
  return { data: box.data, at: box.at, loading, error, reload, online, refresh };
}

/** Offline, load-error and "updated …" banners above a finance list. */
export function FinStatus({ online, error, at, onRetry }: { online: boolean; error: string | null; at: string | null; onRetry: () => void }) {
  return (
    <>
      {!online ? <Banner tone="warning" icon="cloud-off-outline" title={ft('fc.offline')} text={at ? ft('fc.offline.list') : ft('fc.never')} /> : null}
      {online && error ? <Banner tone="danger" title={ft('fc.loadFail')} text={error} actions={[{ label: ft('fc.retry'), onPress: onRetry }]} /> : null}
    </>
  );
}
export function FinUpdated({ at }: { at: string | null }) {
  return at ? <Banner tone="info" icon="sync" text={ft('fc.updated', { t: ago(at) })} /> : null;
}

export const BATCH_TONE: Record<BatchStatus, Tone> = { draft: 'neutral', submitted: 'warning', approved: 'info', sent: 'success', cancelled: 'neutral' };
export const batchStatus = (s: BatchStatus) => ({ label: ft(`fc.b.${s}` as FcKey), tone: BATCH_TONE[s] });

const ADV_TONE: Record<AdvanceStatus, Tone> = { requested: 'warning', approved: 'info', issued: 'info', settled: 'success', rejected: 'danger', cancelled: 'neutral' };
export const advanceStatus = (a: Pick<Advance, 'status' | 'overdue'>) => (a.overdue
  ? { label: ft('fc.overdue'), tone: 'danger' as Tone }
  : { label: ft(`fc.a.${a.status}` as FcKey), tone: ADV_TONE[a.status] });
