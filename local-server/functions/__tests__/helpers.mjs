// Test helpers: fake ctx (records SQL + params) and a global fetch stub.

export function fakeReq({ method = 'POST', headers = {} } = {}) {
  const h = {};
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
  return { method, headers: h, url: '/' };
}

/**
 * responder(sql, params) → rows array (or throws). Every call is recorded in ctx.queries.
 */
export function fakeCtx({ env = {}, body = {}, responder = () => [] } = {}) {
  const queries = [];
  const logs = [];
  return {
    env,
    queries,
    logs,
    user: null,
    log: (...a) => logs.push(a),
    readJson: async () => (body instanceof Error ? Promise.reject(body) : body),
    adminQuery: async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: await responder(sql, params) };
    },
    asUser: async () => { throw new Error('asUser not expected'); },
  };
}

/** Replaces global fetch; handler(url, init) → { status?, json }. Returns { calls, restore }. */
export function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), init, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const r = (await handler(call)) ?? { json: {} };
    return {
      ok: (r.status ?? 200) < 400,
      status: r.status ?? 200,
      json: async () => r.json,
    };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

export const NID = '11111111-2222-4333-8444-555555555555';
export const UID = '99999999-8888-4777-8666-555555555555';
