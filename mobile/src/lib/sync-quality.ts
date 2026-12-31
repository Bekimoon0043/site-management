// Pull for Quality (20261230000030_quality_acceptance_ncr.sql), current project only: measured quantities with their
// accepted / rejected totals (v_accepted_quantities), inspection decisions and NCRs. No cost on the phone.
import { getDb, upsertServerRows, type Row } from './db';
import { supabase } from './supabase';
import { skipMissingTable } from './tables-pc';

const PAGE = 1000;
export const QUALITY_LOCAL_TABLES = ['v_accepted_quantities', 'quality_acceptances', 'quality_ncrs', 'quality_ncr_events'] as const;

async function fetchAll(build: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>, name: string): Promise<Row[]> {
  const out: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await build(offset, offset + PAGE - 1);
    if (error) throw new Error(`${name}: ${error.message}`);
    const rows = (data ?? []) as Row[];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

/** Replace the project's rows of a table (keeps rows written offline and not yet synced). */
function replace(tbl: string, projectId: string, rows: Row[], stamp = false) {
  const d = getDb();
  const keep = new Set(rows.map((r) => String(r.id)));
  const local = d.getAllSync<{ pk: string }>(`SELECT pk FROM rows WHERE tbl = ? AND project_id = ? AND pending IS NULL`, [tbl, projectId]);
  d.withTransactionSync(() => {
    for (const r of local) if (!keep.has(r.pk)) d.runSync(`DELETE FROM rows WHERE tbl = ? AND pk = ? AND pending IS NULL`, [tbl, r.pk]);
  });
  const t = new Date().toISOString();
  upsertServerRows(tbl, stamp ? rows.map((r) => ({ ...r, updated_at: t })) : rows);
}

export async function pullQualityTables(projectId: string | null): Promise<void> {
  if (!projectId) return;
  try {
    const since = new Date(Date.now() - 120 * 86400000).toISOString();
    const [meas, acc, ncrs, events] = await Promise.all([
      fetchAll((a, b) => supabase.from('v_accepted_quantities').select('*').eq('project_id', projectId).neq('status', 'void').order('measurement_id').range(a, b), 'v_accepted_quantities'),
      fetchAll((a, b) => supabase.from('quality_acceptances').select('*').eq('project_id', projectId).order('id').range(a, b), 'quality_acceptances'),
      fetchAll((a, b) => supabase.from('quality_ncrs').select('*').eq('project_id', projectId).or(`status.in.(open,in_progress,verification),updated_at.gte.${since}`).order('id').range(a, b), 'quality_ncrs'),
      fetchAll((a, b) => supabase.from('quality_ncr_events').select('*').eq('project_id', projectId).gte('created_at', since).order('id').range(a, b), 'quality_ncr_events'),
    ]);
    // the view's totals change without its own updated_at: key by measurement id and stamp the pull time
    replace('v_accepted_quantities', projectId, meas.map((m) => ({ ...m, id: m.measurement_id })), true);
    replace('quality_acceptances', projectId, acc);
    replace('quality_ncrs', projectId, ncrs);
    replace('quality_ncr_events', projectId, events);
  } catch (e) {
    skipMissingTable(e); // absent before 20261230000030 → skipped
  }
}
