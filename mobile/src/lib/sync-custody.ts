// Pull for site custody (SYNC_TABLES_CUSTODY, migration 20261230000010_custody.sql): custody lines (store issues to
// accept), the field ledger (moves), counts and open discrepancies. Quantities only — custody costs never reach phones.
// The balance is computed on the phone from the moves, so entries made offline show at once.
import { kvGet, kvSet, upsertServerRows, type Row } from './db';
import { supabase } from './supabase';
import { skipMissingTable } from './tables-pc';
import { SYNC_TABLES_CUSTODY } from './contract-custody';

const PAGE = 1000;
const OVERLAP_MS = 2 * 60 * 1000;

async function pull(name: string): Promise<void> {
  const cursorKey = `cursor:${name}`;
  const cursor = kvGet(cursorKey);
  const since = cursor ? new Date(new Date(cursor).getTime() - OVERLAP_MS).toISOString() : '1970-01-01T00:00:00Z';
  let maxSeen = cursor;
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase.from(name).select('*').gt('updated_at', since)
      .order('updated_at', { ascending: true }).range(offset, offset + PAGE - 1);
    if (error) throw new Error(`${name}: ${error.message}`);
    const rows = (data ?? []) as Row[];
    if (rows.length) {
      upsertServerRows(name, rows);
      const last = rows[rows.length - 1].updated_at as string;
      if (!maxSeen || last > maxSeen) maxSeen = last;
    }
    if (rows.length < PAGE) break;
  }
  if (maxSeen) kvSet(cursorKey, maxSeen);
}

export async function pullCustodyTables(): Promise<void> {
  try {
    for (const t of SYNC_TABLES_CUSTODY) await pull(t.name);
  } catch (e) {
    skipMissingTable(e); // absent before 20261230000010 → skipped
  }
}
