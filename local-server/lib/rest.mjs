// /rest/v1 — PostgREST subset: table reads/writes (filters, order, paging, one-level embeds,
// upsert) and /rpc/<fn>, executed under RLS as the caller (anon or authenticated), like Supabase.
import { db, tx } from './db.mjs';
import { HttpError, bearerClaims, readJson, send } from './http.mjs';

const settings = { maxRows: 1000 };
export const configureRest = (opts = {}) => Object.assign(settings, opts);

let fkeys = [];    // { name, table, column, ftable, fcolumn }
let pkeys = {};    // table -> [cols]
let relations = new Set();

/** Read foreign keys, primary keys and relation names of schema public (after migrations). */
export async function loadCatalog() {
  fkeys = (await db.query(`
    select c.conname as name, c.conrelid::regclass::text as table, a.attname as column, c.confrelid::regclass::text as ftable, fa.attname as fcolumn
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    join pg_attribute fa on fa.attrelid = c.confrelid and fa.attnum = c.confkey[1]
    where c.contype = 'f' and array_length(c.conkey, 1) = 1 and c.connamespace = 'public'::regnamespace`)).rows
    .map((r) => ({ ...r, table: r.table.replace(/^public\./, ''), ftable: r.ftable.replace(/^public\./, '') }));
  pkeys = {};
  for (const r of (await db.query(`
    select tc.relname as table, array_agg(a.attname order by array_position(i.indkey, a.attnum)) as cols
    from pg_index i join pg_class tc on tc.oid = i.indrelid
    join pg_attribute a on a.attrelid = tc.oid and a.attnum = any (i.indkey)
    where i.indisprimary and tc.relnamespace = 'public'::regnamespace group by tc.relname`)).rows) pkeys[r.table] = r.cols;
  relations = new Set((await db.query(`
    select table_name from information_schema.tables where table_schema = 'public' and table_name not like '\\_%'`)).rows
    .map((r) => r.table_name));
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
const q = (id) => {
  if (!IDENT.test(id)) throw new HttpError(400, `Invalid identifier "${id}"`);
  return `"${id}"`;
};
const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns', 'or', 'and']);

function splitTop(s) {
  const out = []; let depth = 0; let cur = ''; let quoted = false;
  for (const ch of s) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '(') depth++;
    if (!quoted && ch === ')') depth--;
    if (!quoted && ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseSelect(s) {
  return splitTop(s || '*').map((item) => {
    if (item === '*') return { type: 'star' };
    // [alias:]name[!hint][!inner|!left](…) — hint = FK constraint or column name, as in PostgREST
    const m = item.match(/^(?:([a-z_][a-z0-9_]*)\s*:\s*)?([a-z_][a-z0-9_]*)((?:![a-z0-9_]+)*)\((.*)\)$/s);
    if (m) {
      const bangs = m[3].split('!').filter(Boolean);
      return { type: 'embed', alias: m[1] ?? m[2], name: m[2], inner: bangs.includes('inner'),
        hint: bangs.find((b) => b !== 'inner' && b !== 'left') ?? null, items: parseSelect(m[4]) };
    }
    const col = item.split(':').pop().split('::')[0].trim();
    return { type: 'col', name: col };
  });
}

class Params {
  constructor() { this.values = []; }
  add(v) { this.values.push(v); return `$${this.values.length}`; }
}

function condition(alias, col, expr, P) {
  let neg = false;
  if (expr.startsWith('not.')) { neg = true; expr = expr.slice(4); }
  const dot = expr.indexOf('.');
  const op = expr.slice(0, dot);
  const val = expr.slice(dot + 1);
  const c = `${alias}.${q(col)}`;
  const ops = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };
  let sql;
  if (ops[op]) sql = `${c} ${ops[op]} ${P.add(val)}`;
  else if (op === 'is') {
    const v = val.toLowerCase();
    if (!['null', 'true', 'false', 'unknown'].includes(v)) throw new HttpError(400, `Invalid is value ${val}`);
    sql = `${c} is ${v}`;
  } else if (op === 'in') {
    const items = splitTop(val.replace(/^\(|\)$/g, '')).map((x) => x.replace(/^"|"$/g, ''));
    sql = items.length ? `${c} in (${items.map((x) => P.add(x)).join(', ')})` : 'false';
  } else if (op === 'like' || op === 'ilike') sql = `${c} ${op} ${P.add(val.replace(/\*/g, '%'))}`;
  else if (op === 'cs') sql = `${c} @> ${P.add(val)}`;
  else throw new HttpError(400, `Unsupported operator ${op}`);
  return neg ? `not (${sql})` : sql;
}

// Like PostgREST: several FKs between the two tables are ambiguous unless the embed names one (name!fk_or_column(…)).
function relation(from, to, hint) {
  const ok = (f) => !hint || f.name === hint || f.column === hint;
  const cands = [
    ...fkeys.filter((f) => f.table === from && f.ftable === to && ok(f)).map((f) => ({ kind: 'm2o', local: f.column, remote: f.fcolumn, fk: f.name })),
    ...(from === to ? [] : fkeys.filter((f) => f.table === to && f.ftable === from && ok(f)).map((f) => ({ kind: 'o2m', local: f.fcolumn, remote: f.column, fk: f.name }))),
  ];
  if (cands.length > 1) {
    throw new HttpError(300, `Could not embed because more than one relationship was found for '${from}' and '${to}'`,
      { code: 'PGRST201', hint: `Try changing '${to}' to one of: ${cands.map((c) => `${to}!${c.fk}`).join(', ')}` });
  }
  if (cands.length) return cands[0];
  throw new HttpError(400, `Could not find a relationship between '${from}' and '${to}'`, { code: 'PGRST200' });
}

function selectList(table, alias, items, embedFilters, P, where, seq) {
  return items.map((it) => {
    if (it.type === 'star') return `${alias}.*`;
    if (it.type === 'col') return `${alias}.${q(it.name)}`;
    if (!relations.has(it.name)) throw new HttpError(400, `Unknown relation ${it.name}`);
    const rel = relation(table, it.name, it.hint);
    const ea = `e${++seq.n}`;
    const conds = [`${ea}.${q(rel.remote)} = ${alias}.${q(rel.local)}`,
      ...(embedFilters[it.name] ?? []).map(([col, expr]) => condition(ea, col, expr, P))];
    const inner = `select ${selectList(it.name, ea, it.items, {}, P, null, seq)} from public.${q(it.name)} ${ea} where ${conds.join(' and ')}`;
    if (it.inner && where) where.push(`exists (select 1 from public.${q(it.name)} ${ea} where ${conds.join(' and ')})`);
    return rel.kind === 'm2o'
      ? `(select row_to_json(_x) from (${inner}) _x) as ${q(it.alias)}`
      : `(select coalesce(json_agg(_x), '[]'::json) from (${inner}) _x) as ${q(it.alias)}`;
  }).join(', ');
}

function whereClause(url, alias, P) {
  const where = [];
  const embedFilters = {};
  for (const [key, val] of url.searchParams) {
    if (RESERVED.has(key)) continue;
    if (key.includes('.')) {
      const [rel, col] = key.split('.');
      (embedFilters[rel] ??= []).push([col, val]);
    } else where.push(condition(alias, key, val, P));
  }
  for (const key of ['or', 'and']) {
    const v = url.searchParams.get(key);
    if (!v) continue;
    const parts = splitTop(v.replace(/^\(|\)$/g, '')).map((p) => {
      const d = p.indexOf('.');
      return condition(alias, p.slice(0, d), p.slice(d + 1), P);
    });
    where.push(`(${parts.join(key === 'or' ? ' or ' : ' and ')})`);
  }
  return { where, embedFilters };
}

function orderClause(url, alias) {
  const o = url.searchParams.get('order');
  if (!o) return '';
  return ' order by ' + o.split(',').map((part) => {
    const [col, ...mods] = part.split('.');
    return `${alias}.${q(col)}${mods.includes('desc') ? ' desc' : ' asc'}${mods.includes('nullsfirst') ? ' nulls first' : mods.includes('nullslast') ? ' nulls last' : ''}`;
  }).join(', ');
}

export async function handleRest(req, res, path, url) {
  const claims = bearerClaims(req);
  const role = claims?.role === 'authenticated' ? 'authenticated' : 'anon';
  const ctx = { sub: claims?.sub, role, claims: claims ?? undefined, headers: { 'x-device-id': req.headers['x-device-id'] } };
  const prefer = req.headers.prefer ?? '';
  const wantObject = (req.headers.accept ?? '').includes('vnd.pgrst.object');

  // RPC
  const rpc = path.match(/^\/rpc\/([a-z_][a-z0-9_]*)$/);
  if (rpc) {
    const args = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readJson(req);
    const P = new Params();
    const named = Object.entries(args).map(([k, v]) => `${q(k)} => ${P.add(v !== null && typeof v === 'object' ? JSON.stringify(v) : v)}`);
    // Set-returning functions (returns table / setof) come back as a JSON array, like PostgREST.
    const setof = (await db.query(`select coalesce(bool_or(proretset), false) as s from pg_proc where pronamespace = 'public'::regnamespace and proname = $1`, [rpc[1]])).rows[0]?.s;
    const out = await tx(ctx, () => db.query(setof
      ? `select coalesce(json_agg(x), '[]'::json) as r from public.${q(rpc[1])}(${named.join(', ')}) x`
      : `select to_json(public.${q(rpc[1])}(${named.join(', ')})) as r`, P.values));
    return send(res, 200, out.rows[0]?.r ?? null);
  }

  const table = path.replace(/^\//, '');
  if (!relations.has(table)) throw new HttpError(404, `relation "public.${table}" does not exist`, { code: '42P01' });
  const seq = { n: 0 };   // embed alias counter, per request
  const P = new Params();
  const { where, embedFilters } = whereClause(url, 't0', P);
  const whereSql = () => (where.length ? ` where ${where.join(' and ')}` : '');

  if (req.method === 'GET' || req.method === 'HEAD') {
    const list = selectList(table, 't0', parseSelect(url.searchParams.get('select')), embedFilters, P, where, seq);
    // Hosted Supabase caps every response at max_rows (1000 by default) — mimic it so truncated lists show up locally.
    const limit = Math.min(Number(url.searchParams.get('limit') ?? settings.maxRows), settings.maxRows);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const page = ` limit ${limit}${offset ? ` offset ${offset}` : ''}`;
    const rows = req.method === 'HEAD' ? [] : (await tx(ctx, () => db.query(
      `select coalesce(json_agg(_r), '[]'::json) as data from (select ${list} from public.${q(table)} t0${whereSql()}${orderClause(url, 't0')}${page}) _r`,
      P.values))).rows[0].data;
    const headers = {};
    if (prefer.includes('count=')) {
      // count query reuses the filter params; embeds only matter for !inner filters already in `where`
      const total = (await tx(ctx, () => db.query(`select count(*)::int n from public.${q(table)} t0${whereSql()}`, P.values))).rows[0].n;
      headers['Content-Range'] = rows.length ? `${offset}-${offset + rows.length - 1}/${total}` : `*/${total}`;
    }
    if (req.method === 'HEAD') return send(res, 200, undefined, headers);
    if (wantObject) {
      if (rows.length !== 1) throw new HttpError(406, 'JSON object requested, multiple (or no) rows returned', { code: 'PGRST116', details: `The result contains ${rows.length} rows` });
      return send(res, 200, rows[0], headers);
    }
    return send(res, 200, rows, headers);
  }

  const returning = prefer.includes('return=representation');
  const finish = (rows, status) => {
    if (!returning) return send(res, status === 201 ? 201 : 204);
    if (wantObject) {
      if (rows.length !== 1) throw new HttpError(406, 'JSON object requested, multiple (or no) rows returned', { code: 'PGRST116' });
      return send(res, status, rows[0]);
    }
    return send(res, status, rows);
  };

  if (req.method === 'POST') {
    let body = await readJson(req);
    if (!Array.isArray(body)) body = [body];
    if (!body.length) return finish([], 201);
    const cols = [...new Set(body.flatMap((r) => Object.keys(r)))];
    const colSql = cols.map(q).join(', ');
    let conflict = '';
    if (prefer.includes('resolution=')) {
      const target = (url.searchParams.get('on_conflict') ?? (pkeys[table] ?? ['id']).join(',')).split(',').map((c) => c.trim());
      const updates = cols.filter((c) => !target.includes(c));
      conflict = ` on conflict (${target.map(q).join(', ')}) ` + (prefer.includes('ignore-duplicates') || !updates.length
        ? 'do nothing'
        : `do update set ${updates.map((c) => `${q(c)} = excluded.${q(c)}`).join(', ')}`);
    }
    const rows = (await tx(ctx, () => db.query(
      `with w as (insert into public.${q(table)} (${colSql}) select ${colSql} from json_populate_recordset(null::public.${q(table)}, ${P.add(JSON.stringify(body))}::json)${conflict} returning *)
       select coalesce(json_agg(w), '[]'::json) as data from w`, P.values))).rows[0].data;
    return finish(rows, 201);
  }

  if (req.method === 'PATCH') {
    const body = await readJson(req);
    const cols = Object.keys(body);
    if (!cols.length) return finish([], 200);
    const rows = (await tx(ctx, () => db.query(
      `with w as (update public.${q(table)} t0 set ${cols.map((c) => `${q(c)} = _s.${q(c)}`).join(', ')}
         from json_populate_record(null::public.${q(table)}, ${P.add(JSON.stringify(body))}::json) _s${whereSql()} returning t0.*)
       select coalesce(json_agg(w), '[]'::json) as data from w`, P.values))).rows[0].data;
    return finish(rows, 200);
  }

  if (req.method === 'DELETE') {
    if (!where.length) throw new HttpError(400, 'DELETE requires a filter', { code: '21000' });
    const rows = (await tx(ctx, () => db.query(
      `with w as (delete from public.${q(table)} t0${whereSql()} returning t0.*) select coalesce(json_agg(w), '[]'::json) as data from w`,
      P.values))).rows[0].data;
    return finish(rows, 200);
  }
  throw new HttpError(405, 'Method not allowed');
}
