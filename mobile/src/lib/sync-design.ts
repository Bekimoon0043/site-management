// Pull for the Design section (20261228000011_design.sql), current project only. Folders and documents come from the
// v_design_* views (with the reader's own access level) and every design table is replaced in full each sync, so a
// folder the administrator closes disappears from the phone with its documents, revisions and comments.
// Files are not downloaded: the document screen opens a signed link while online.
import { getDb, upsertServerRows, type Row } from './db';
import { supabase } from './supabase';
import { skipMissingTable } from './tables-pc';

const PAGE = 1000;
export const DESIGN_LOCAL_TABLES = ['v_design_folders', 'v_design_documents', 'design_revisions', 'design_reviews', 'design_review_steps', 'design_comments'] as const;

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

export async function pullDesignTables(projectId: string | null): Promise<void> {
  if (!projectId) return;
  try {
    const [folders, docs, revs, reviews, steps, comments] = await Promise.all([
      fetchAll((a, b) => supabase.from('v_design_folders').select('*').eq('project_id', projectId).order('id').range(a, b), 'v_design_folders'),
      fetchAll((a, b) => supabase.from('v_design_documents').select('*').eq('project_id', projectId).is('deleted_at', null).order('id').range(a, b), 'v_design_documents'),
      fetchAll((a, b) => supabase.from('design_revisions').select('*').eq('project_id', projectId).order('id').range(a, b), 'design_revisions'),
      fetchAll((a, b) => supabase.from('design_reviews').select('*').eq('project_id', projectId).order('id').range(a, b), 'design_reviews'),
      fetchAll((a, b) => supabase.from('design_review_steps').select('*').eq('project_id', projectId).order('id').range(a, b), 'design_review_steps'),
      fetchAll((a, b) => supabase.from('design_comments').select('*').eq('project_id', projectId).is('deleted_at', null).order('id').range(a, b), 'design_comments'),
    ]);
    // Views carry my_level / counts that change without updated_at: stamp the pull time so they always refresh.
    replace('v_design_folders', projectId, folders, true);
    replace('v_design_documents', projectId, docs, true);
    replace('design_revisions', projectId, revs);
    replace('design_reviews', projectId, reviews);
    replace('design_review_steps', projectId, steps);
    replace('design_comments', projectId, comments);
  } catch (e) {
    skipMissingTable(e); // absent before 20261228000011 → skipped
  }
}
