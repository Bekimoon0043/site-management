// Pull for the workforce module (SYNC_TABLES_WORKFORCE): roster (no pay or personal data), crews,
// crew members and the last 40 days of crew time cards. Crew members and time-card lines are replaced
// on the server when a crew or card is saved again, so after a pull the phone drops its local children
// of every changed crew / card that the server no longer has.
import { getDb, kvGet, kvSet, upsertServerRows, type Row } from './db';
import { supabase } from './supabase';
import { skipMissingTable } from './tables-pc';
import { today } from './format';

const PAGE = 1000;
const OVERLAP_MS = 2 * 60 * 1000;
const KEEP_DAYS = 40;

const sinceDate = () => {
  const d = new Date(`${today()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - KEEP_DAYS);
  return d.toISOString().slice(0, 10);
};

async function pull(name: string, dated = false): Promise<Row[]> {
  const cursorKey = `cursor:${name}`;
  const cursor = kvGet(cursorKey);
  const since = cursor ? new Date(new Date(cursor).getTime() - OVERLAP_MS).toISOString() : '1970-01-01T00:00:00Z';
  let maxSeen = cursor;
  const all: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    let q = supabase.from(name).select('*').gt('updated_at', since);
    if (dated) q = q.gte('work_date', sinceDate());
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

/** Remove local (non-pending) child rows of the given parents that the server no longer has. */
async function reconcile(child: string, parentCol: string, parents: string[], keyCols: string[]) {
  for (let i = 0; i < parents.length; i += 100) {
    const ids = parents.slice(i, i + 100);
    const { data, error } = await supabase.from(child).select(keyCols.join(',')).in(parentCol, ids);
    if (error) return; // keep what we have; the next sync tries again
    const keep = new Set(((data ?? []) as unknown as Row[]).map((r) => keyCols.map((k) => String(r[k])).join('|')));
    const d = getDb();
    const local = d.getAllSync<{ pk: string }>(
      `SELECT pk FROM rows WHERE tbl = ? AND pending IS NULL AND parent IN (${ids.map(() => '?').join(',')})`, [child, ...ids]);
    for (const r of local) if (!keep.has(r.pk)) d.runSync('DELETE FROM rows WHERE tbl = ? AND pk = ?', [child, r.pk]);
  }
}

export async function pullWorkforceTables(): Promise<void> {
  try {
    await pull('v_worker_roster');
    const crews = await pull('crews');
    await pull('crew_members');
    if (crews.length) await reconcile('crew_members', 'crew_id', crews.map((c) => String(c.id)), ['crew_id', 'worker_id']);
    const cards = await pull('time_cards', true);
    await pull('time_card_lines', true);
    if (cards.length) await reconcile('time_card_lines', 'time_card_id', cards.map((c) => String(c.id)), ['id']);
  } catch (e) {
    skipMissingTable(e); // absent before 20261223000040 → skipped
  }
}
