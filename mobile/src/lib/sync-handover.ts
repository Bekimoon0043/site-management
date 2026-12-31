// Pull for commissioning / handover / warranty (20261231000071_handover.sql), current project only, for internal staff
// who open the register on the web (HANDOVER_VIEW_ROLES): systems, their tests, handover packs with checklist items,
// and warranty claims (v_warranty_claims without the repair-cost columns — no money on the phone).
import { getDb, upsertServerRows, type Row } from './db';
import { supabase } from './supabase';
import { skipMissingTable } from './tables-pc';
import { myRole } from './me';
import { HANDOVER_VIEW_ROLES } from './contract-handover';
import { HO_TABLES } from './optimistic-handover';

const PAGE = 1000;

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
function replace(tbl: string, projectId: string, rows: Row[]) {
  const d = getDb();
  const keep = new Set(rows.map((r) => String(r.id)));
  const local = d.getAllSync<{ pk: string }>(`SELECT pk FROM rows WHERE tbl = ? AND project_id = ? AND pending IS NULL`, [tbl, projectId]);
  d.withTransactionSync(() => {
    for (const r of local) if (!keep.has(r.pk)) d.runSync(`DELETE FROM rows WHERE tbl = ? AND pk = ? AND pending IS NULL`, [tbl, r.pk]);
  });
  upsertServerRows(tbl, rows);
}

export async function pullHandoverTables(projectId: string | null): Promise<void> {
  const role = myRole();
  if (!projectId || !role || !HANDOVER_VIEW_ROLES.includes(role)) return;
  try {
    const since = new Date(Date.now() - 180 * 86400000).toISOString();
    const [systems, tests, packs, items, claims] = await Promise.all([
      fetchAll((a, b) => supabase.from('commissioning_systems').select('*').eq('project_id', projectId).order('id').range(a, b), 'commissioning_systems'),
      fetchAll((a, b) => supabase.from('commissioning_tests').select('*').eq('project_id', projectId).order('id').range(a, b), 'commissioning_tests'),
      fetchAll((a, b) => supabase.from('handover_packs').select('*').eq('project_id', projectId).order('id').range(a, b), 'handover_packs'),
      fetchAll((a, b) => supabase.from('handover_pack_items').select('*').eq('project_id', projectId).order('id').range(a, b), 'handover_pack_items'),
      fetchAll((a, b) => supabase.from('v_warranty_claims').select('*').eq('project_id', projectId)
        .or(`status.in.(reported,acknowledged,in_repair,repaired),updated_at.gte.${since}`).order('id').range(a, b), 'v_warranty_claims'),
    ]);
    replace(HO_TABLES.systems, projectId, systems);
    replace(HO_TABLES.tests, projectId, tests);
    replace(HO_TABLES.packs, projectId, packs);
    replace(HO_TABLES.items, projectId, items);
    replace(HO_TABLES.claims, projectId, claims.map(({ repair_cost: _c, recovered_amount: _r, ...rest }) => rest as Row));
  } catch (e) {
    skipMissingTable(e); // absent before 20261231000071 → skipped
  }
}
