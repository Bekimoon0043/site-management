// /functions/v1/<name> — function modules loaded from local-server/functions/*.mjs.
//
// Only TOP-LEVEL *.mjs files are mounted (sub-folders such as _lib/, sql/, __tests__/ and files
// starting with "_" or "." are not). A module mounts when its default export is
//
//   export default {
//     name: 'my-function',            // URL segment; defaults to the file name
//     methods: ['POST'],              // optional; default: every method (OPTIONS is answered by CORS)
//     verifyJwt: true,                // optional; false = an invalid bearer token is ignored (ctx.user null)
//     async handler(req, ctx) { return { status: 200, headers: {…}, body } },
//   }
//
// req: the Node http.IncomingMessage (method, url, headers — lower-case names).
// Response body: undefined/null → empty; Buffer → raw; string → text/plain unless headers set
// Content-Type; anything else → JSON. A thrown HttpError(status, message) or an Error with
// .status becomes a JSON error; a database error is mapped like the REST API.
//
// ctx (see makeContext):
//   env           process.env
//   log(...a)     console.log with a [fn:<name>] prefix; also log.info / log.warn / log.error
//   user          verified JWT claims of a signed-in user (role 'authenticated' with sub), else null
//   claims        verified JWT claims of any valid token (anon key included), else null
//   url           URL of the request (null for scheduled jobs)
//   readJson()    request body parsed as JSON ({} when empty); readBody() → Buffer. Read once, cached.
//   adminQuery(sql, params) → { rows, rowCount }
//                 privileged statement, autocommit (its own transaction), claims role service_role,
//                 run as the owner role (owns tables + functions: RLS does not apply, EXECUTE on all)
//   adminTx(fn)   several privileged statements in ONE transaction: fn(query) with
//                 query(sql, params) → { rows, rowCount }; adminQuery inside joins it
//   asUser(uid, fn)  fn(query) in one transaction as that user (RLS applies)
//   functionName

import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { adminQuery, asService, asUser, db } from './db.mjs';
import { HttpError, bearerClaims, pgError, readBody, send } from './http.mjs';

const NAME = /^[a-z0-9][a-z0-9_-]*$/;
const registry = new Map();     // name -> { name, handler, methods, verifyJwt, file }
const modules = new Map();      // file base name -> module namespace
let functionsDir = null;
let cronTick = null;            // async (req, res, url) => void, set by the server

const query = (sql, params) => db.query(sql, params);

export function makeLogger(prefix) {
  const log = (...a) => console.log(prefix, ...a);
  log.info = log;
  log.warn = (...a) => console.warn(prefix, ...a);
  log.error = (...a) => console.error(prefix, ...a);
  return log;
}

/** The ctx object handed to handlers and to scheduled JS jobs. */
export function makeContext({ name, req = null, url = null, claims = null }) {
  let body = null;
  const readAll = async () => (body ??= req ? await readBody(req) : Buffer.alloc(0));
  return {
    functionName: name,
    env: process.env,
    log: makeLogger(`[fn:${name}]`),
    claims,
    user: claims && claims.role === 'authenticated' && claims.sub ? claims : null,
    url,
    readBody: readAll,
    readJson: async () => {
      const b = await readAll();
      return b.length ? JSON.parse(b.toString('utf8')) : {};
    },
    adminQuery,
    adminTx: (fn) => asService(() => fn(query)),
    asUser: (uid, fn) => asUser(uid, () => fn(query)),
  };
}

/** Load (or reload) every top-level *.mjs in dir. Returns the mounted names. */
export async function loadFunctions(dir) {
  functionsDir = dir;
  registry.clear();
  let files = [];
  try {
    files = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.mjs') && !/^[_.]/.test(d.name)).map((d) => d.name).sort();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  for (const f of files) {
    const base = basename(f, '.mjs');
    let mod;
    try {
      mod = await loadFunctionModule(base);
    } catch (e) {
      console.error(`functions: ${f} failed to load: ${e.message}`);
      continue;
    }
    const def = mod.default;
    if (!def || typeof def.handler !== 'function') continue;
    const name = def.name ?? base;
    if (!NAME.test(name) || name.startsWith('_')) { console.error(`functions: ${f}: invalid name "${name}"`); continue; }
    if (registry.has(name)) { console.error(`functions: ${f}: duplicate name "${name}"`); continue; }
    registry.set(name, {
      name, handler: def.handler.bind(def), file: f, verifyJwt: def.verifyJwt !== false,
      methods: Array.isArray(def.methods) ? def.methods.map((m) => m.toUpperCase()) : null,
    });
  }
  return [...registry.keys()];
}

/** Import local-server/functions/<base>.mjs (cached) — also used by the scheduler for js: jobs. */
export async function loadFunctionModule(base) {
  if (!NAME.test(base)) throw new Error(`invalid function module "${base}"`);
  if (!functionsDir) throw new Error('loadFunctions() has not been called');
  if (!modules.has(base)) modules.set(base, await import(pathToFileURL(join(functionsDir, `${base}.mjs`)).href));
  return modules.get(base);
}

export const mountedFunctions = () => [...registry.values()].map(({ name, file, methods }) => ({ name, file, methods }));

export const setCronTick = (fn) => { cronTick = fn; };

function sendResult(res, out) {
  const status = Number(out?.status ?? 200);
  const headers = { ...(out?.headers ?? {}) };
  const hasType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
  const body = out?.body;
  if (body === undefined || body === null) return send(res, status, undefined, headers);
  if (Buffer.isBuffer(body)) return send(res, status, body, headers);
  if (typeof body === 'string') {
    return send(res, status, Buffer.from(body, 'utf8'), hasType ? headers : { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  }
  return send(res, status, body, headers);
}

/** path: the part after /functions/v1 (e.g. "/admin-users"). */
export async function handleFunctions(req, res, path, url) {
  if (path === '/_cron/tick') {
    if (!cronTick) throw new HttpError(404, 'Not found');
    return cronTick(req, res, url);
  }
  const name = path.replace(/^\//, '').split('/')[0];
  const fn = registry.get(name);
  if (!fn || (fn.methods && !fn.methods.includes(req.method))) throw new HttpError(404, 'Not found');
  let claims = null;
  if (fn.verifyJwt) claims = bearerClaims(req);
  else { try { claims = bearerClaims(req); } catch { claims = null; } }
  const ctx = makeContext({ name, req, url, claims });
  let out;
  try {
    out = await fn.handler(req, ctx);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (Number.isInteger(e?.status) && !e.code) throw new HttpError(e.status, e.message);
    if (e?.code) {
      const { status, body } = pgError(e);
      ctx.log.warn(`→ ${status}: ${e.message}`);
      return send(res, status, body);
    }
    throw e;
  }
  return sendResult(res, out);
}
