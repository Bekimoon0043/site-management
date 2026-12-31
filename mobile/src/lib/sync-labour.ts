// Pull for labour admin (SYNC_TABLES_LABOUR, 20261230000080_labour_admin.sql): leave (last 60 days and ahead),
// crew rosters for the last 14 days and ahead, and site requests. No pay data (corrections stay on the web).
// Roster lines are replaced on the server when a roster is saved again, so after a pull the phone drops its local
// lines of every changed roster that the server no longer has.
import { getDb, kvGet, kvSet, upsertServerRows, type Row } from './db';
import { supabase } from './supabase';
import { skipMissingTable } from './tables-pc';
import { today } from './format';

const PAGE = 1000;
const OVERLAP_MS = 2 * 60 * 1000;

const daysBack = (n: number) => {
  const d = new Date(`${today()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};

async function pull(name: string, filter?: { col: string; from: string }): Promise<Row[]> {
  const cursorKey = `cursor:${name}`;
  const cursor = kvGet(cursorKey);
  const since = cursor ? new Date(new Date(cursor).getTime() - OVERLAP_MS).toISOString() : '1970-01-01T00:00:00Z';
  let maxSeen = cursor;
  const all: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    let q = supabase.from(name).select('*').gt('updated_at', since);
    if (filter) q = q.gte(filter.col, filter.from);
    const { data, error } = await q.order('updated_at', { ascending: true }).range(offset, offset + PAGE - 1);
    if (error) throw new Error(`${name}: ${error.message}`);
    const rows = (data ?? []) as Row[];
    if (rows.length) {
      upsertServerRows(name, rows);
      all.push(...rows);
      const last = rows[rows.length - 1].updated_at as string;
      if (!maxSeen || last > maxSeen) maxSeen = last;
    }
    if (rows.length < PAGE) break;
  }
  if (maxSeen) kvSet(cursorKey, maxSeen);
  return all;
}

async function reconcileLines(rosterIds: string[]) {
  for (let i = 0; i < rosterIds.length; i += 100) {
    const ids = rosterIds.slice(i, i + 100);
    const { data, error } = await supabase.from('crew_roster_lines').select('id').in('roster_id', ids);
    if (error) return;
    const keep = new Set(((data ?? []) as unknown as Row[]).map((r) => String(r.id)));
    const d = getDb();
    const local = d.getAllSync<{ pk: string }>(
      `SELECT pk FROM rows WHERE tbl = 'crew_roster_lines' AND pending IS NULL AND parent IN (${ids.map(() => '?').join(',')})`, ids);
    for (const r of local) if (!keep.has(r.pk)) d.runSync(`DELETE FROM rows WHERE tbl = 'crew_roster_lines' AND pk = ?`, [r.pk]);
  }
}

export async function pullLabourTables(): Promise<void> {
  try {
    await pull('worker_leave', { col: 'to_date', from: daysBack(60) });
    const rosters = await pull('crew_rosters', { col: 'work_date', from: daysBack(14) });
    await pull('crew_roster_lines', { col: 'work_date', from: daysBack(14) });
    if (rosters.length) await reconcileLines(rosters.map((r) => String(r.id)));
    await pull('site_admin_requests');
  } catch (e) {
    skipMissingTable(e); // absent before 20261230000080 → skipped
  }
}
