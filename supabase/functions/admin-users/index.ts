// User management (FR-ACC-05, SRS §3 "User management").
// Needs the service role, so it runs as an Edge Function rather than an RPC.
//
//   { action: 'create', email?, phone?, password, full_name, role, project_ids? } -> { user_id }
//   { action: 'update', user_id, full_name?, role?, phone?, access_expires_on?, reason? } -> { ok, pending_request? }
//     (role 'admin' is not applied: it becomes a role-change request a second administrator approves)
//   { action: 'set_active', user_id, is_active }                                   -> { ok }
//   { action: 'reset_password', user_id, password }                                -> { ok }
//
// Who may do what: ../_shared/user-admin-policy.js (same rules as the local server). Every action is written to
// audit_log with the caller's id. When app_settings.mfa_enforced is on, the caller must have signed in with a
// second factor (aal2).

import { createClient } from 'npm:@supabase/supabase-js@2';
import { PolicyError, auditRow, authorize, needsSecondPerson } from '../_shared/user-admin-policy.js';
import { jwtClaims } from '../_shared/security.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-device-id',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

    // Identify the caller from their JWT.
    const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer /, '');
    const { data: { user }, error: authErr } = await admin.auth.getUser(jwt);
    if (authErr || !user) throw new HttpError(401, 'Not signed in');
    const { data: prof } = await admin.from('profiles').select('role, is_active').eq('id', user.id).single();
    const { data: mem } = await admin.from('project_members').select('project_id').eq('user_id', user.id);
    const caller = { id: user.id, role: prof?.role ?? '', is_active: !!prof?.is_active, projects: (mem ?? []).map((m) => m.project_id as string) };

    const { data: settings } = await admin.from('app_settings').select('mfa_enforced').eq('id', 1).maybeSingle();
    if (settings?.mfa_enforced && jwtClaims(jwt).aal !== 'aal2') {
      throw new HttpError(403, 'Two-factor verification required: confirm with your authenticator code first');
    }

    const body = await req.json();
    let target: { id: string; role: string; projects: string[] } | null = null;
    if (body.action !== 'create') {
      const { data: t } = await admin.from('profiles').select('id, role').eq('id', body.user_id).maybeSingle();
      if (t) {
        const { data: tm } = await admin.from('project_members').select('project_id').eq('user_id', t.id);
        target = { id: t.id, role: t.role, projects: (tm ?? []).map((m) => m.project_id as string) };
      }
    }
    authorize(caller, body, target);
    const audit = async (targetId: string) => { await admin.from('audit_log').insert(auditRow(caller.id, body, targetId)); };

    switch (body.action) {
      case 'create': {
        if (!body.email && !body.phone) throw new HttpError(400, 'Email or phone is required');
        const { data, error } = await admin.auth.admin.createUser({
          email: body.email || undefined,
          phone: body.phone || undefined,
          password: body.password,
          email_confirm: true,
          phone_confirm: true,
          user_metadata: { full_name: body.full_name ?? '' },
          app_metadata: { role: body.role ?? 'site_engineer' },
        });
        if (error) throw new HttpError(400, error.message);
        const id = data.user.id;
        // The on_auth_user_created trigger creates the profile; fill in the rest.
        await admin.from('profiles').update({ full_name: body.full_name ?? '', phone: body.phone ?? null }).eq('id', id);
        if (Array.isArray(body.project_ids) && body.project_ids.length) {
          const { error: mErr } = await admin.from('project_members')
            .insert(body.project_ids.map((project_id: string) => ({ project_id, user_id: id })));
          if (mErr) throw new HttpError(400, mErr.message);
        }
        await audit(id);
        return json({ user_id: id });
      }

      case 'update': {
        const pending = needsSecondPerson(body, target);
        const patch: Record<string, unknown> = {};
        if (body.full_name !== undefined) patch.full_name = body.full_name;
        if (body.phone !== undefined) patch.phone = body.phone;
        if (body.role !== undefined && !pending) patch.role = body.role;
        if (body.access_expires_on !== undefined) patch.access_expires_on = body.access_expires_on || null;
        if (Object.keys(patch).length) {
          const { error } = await admin.from('profiles').update(patch).eq('id', body.user_id);
          if (error) throw new HttpError(400, error.message);
        }
        if (body.role !== undefined && !pending) {
          await admin.auth.admin.updateUserById(body.user_id, { app_metadata: { role: body.role } });
        }
        let pendingId: string | null = null;
        if (pending) {
          const { data: r, error: rErr } = await admin.from('role_change_requests')
            .insert({ user_id: body.user_id, from_role: target!.role, to_role: 'admin', reason: String(body.reason).trim(), requested_by: caller.id })
            .select('id').single();
          if (rErr) throw new HttpError(400, rErr.message.includes('role_change_one_pending') ? 'A request for this person is already waiting' : rErr.message);
          pendingId = r.id as string;
        }
        await audit(body.user_id);
        return json({ ok: true, pending_request: pendingId });
      }

      case 'set_active': {
        const active = !!body.is_active;
        const { error } = await admin.from('profiles').update({ is_active: active }).eq('id', body.user_id);
        if (error) throw new HttpError(400, error.message);
        // Ban blocks sign-in and refresh, which ends existing sessions once their access token expires.
        await admin.auth.admin.updateUserById(body.user_id, { ban_duration: active ? 'none' : '876000h' });
        await audit(body.user_id);
        return json({ ok: true });
      }

      case 'reset_password': {
        const { error } = await admin.auth.admin.updateUserById(body.user_id, { password: body.password });
        if (error) throw new HttpError(400, error.message);
        await audit(body.user_id);
        return json({ ok: true });
      }

      default:
        throw new HttpError(400, 'Unknown action');
    }
  } catch (e) {
    const status = e instanceof HttpError || e instanceof PolicyError ? (e as HttpError).status : 500;
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
