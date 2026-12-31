// admin-users: same contract as supabase/functions/admin-users (create / update / set_active /
// reset_password). Rules shared with the hosted Edge Function: supabase/functions/_shared/user-admin-policy.js.
// When app_settings.mfa_enforced is on, the caller needs an aal2 session (as the hosted function).
// Another administrator's password / role / active state: refused unless no other active administrator
// exists (policy adminOnAdmin). reset_password and deactivation end the target's sessions (refresh tokens).
import { PolicyError, auditRow, authorize, needsSecondPerson } from '../../supabase/functions/_shared/user-admin-policy.js';
import { createAuthUser, revokeUserSessions } from '../lib/auth.mjs';
import { HttpError } from '../lib/http.mjs';
import { hashPassword } from '../lib/passwords.mjs';

const PROFILE_FIELDS = ['full_name', 'phone', 'role'];

export default {
  name: 'admin-users',
  methods: ['POST'],
  async handler(req, ctx) {
    if (!ctx.user) throw new HttpError(401, 'Not signed in');
    const callerId = ctx.user.sub;
    const body = await ctx.readJson();
    const out = await ctx.adminTx(async (query) => {
      const mfa = (await query('select mfa_enforced from public.app_settings where id = 1')).rows[0];
      if (mfa?.mfa_enforced && ctx.user.aal !== 'aal2') {
        throw new HttpError(403, 'Two-factor verification required: confirm with your authenticator code first');
      }
      const projectsOf = async (id) => (await query('select project_id from public.project_members where user_id = $1', [id])).rows.map((r) => r.project_id);
      const p = (await query('select role, is_active from public.profiles where id = $1', [callerId])).rows[0];
      const caller = { id: callerId, role: p?.role ?? '', is_active: !!p?.is_active, projects: await projectsOf(callerId) };
      let target = null;
      if (body.action !== 'create') {
        const t = (await query('select id, role, is_active from public.profiles where id = $1', [body.user_id])).rows[0];
        if (t) target = { id: t.id, role: t.role, is_active: !!t.is_active, projects: await projectsOf(t.id) };
      }
      const activeAdminIds = (await query(`select id from public.profiles where role = 'admin' and is_active`)).rows.map((r) => r.id);
      try { authorize(caller, body, target, { activeAdminIds }); } catch (e) {
        if (e instanceof PolicyError) throw new HttpError(e.status, e.message);
        throw e;
      }
      const audit = (targetId) => {
        const a = auditRow(caller.id, body, targetId);
        return query('insert into public.audit_log (user_id, table_name, record_id, action, new_data) values ($1, $2, $3, $4, $5)',
          [a.user_id, a.table_name, a.record_id, a.action, a.new_data]);
      };
      switch (body.action) {
        case 'create': {
          if (!body.email && !body.phone) throw new HttpError(400, 'Email or phone is required');
          const dup = (await query('select 1 from auth.users where lower(email) = lower($1) or phone = $2', [body.email ?? '', body.phone ?? ''])).rows[0];
          if (dup) throw new HttpError(400, 'A user with this email or phone already exists');
          const id = await createAuthUser(body);
          for (const pid of body.project_ids ?? []) {
            await query('insert into public.project_members (project_id, user_id) values ($1, $2) on conflict do nothing', [pid, id]);
          }
          await audit(id);
          return { user_id: id };
        }
        case 'update': {
          // Making someone an administrator is stored as a request for a second administrator (role_change_requests).
          const pending = needsSecondPerson(body, target);
          for (const k of PROFILE_FIELDS) {
            if (k === 'role' && pending) continue;
            if (body[k] !== undefined) await query(`update public.profiles set "${k}" = $2 where id = $1`, [body.user_id, body[k]]);
          }
          if (body.access_expires_on !== undefined) {
            await query('update public.profiles set access_expires_on = $2 where id = $1', [body.user_id, body.access_expires_on || null]);
          }
          if (body.role && !pending) await query(`update auth.users set raw_app_meta_data = raw_app_meta_data || jsonb_build_object('role', $2::text) where id = $1`, [body.user_id, body.role]);
          let pendingId = null;
          if (pending) {
            if ((await query(`select 1 from public.role_change_requests where user_id = $1 and status = 'pending'`, [body.user_id])).rows[0]) {
              throw new HttpError(400, 'A request for this person is already waiting');
            }
            pendingId = (await query(`insert into public.role_change_requests (user_id, from_role, to_role, reason, requested_by)
              values ($1, $2, 'admin', $3, $4) returning id`, [body.user_id, target.role, String(body.reason).trim(), caller.id])).rows[0].id;
          }
          await audit(body.user_id);
          return { ok: true, pending_request: pendingId };
        }
        case 'set_active': {
          await query('update public.profiles set is_active = $2 where id = $1', [body.user_id, !!body.is_active]);
          await query('update auth.users set banned = $2 where id = $1', [body.user_id, !body.is_active]);
          if (!body.is_active) await revokeUserSessions(body.user_id);
          await audit(body.user_id);
          return { ok: true };
        }
        case 'reset_password': {
          await query('update auth.users set encrypted_password = $2 where id = $1', [body.user_id, hashPassword(body.password)]);
          await revokeUserSessions(body.user_id);
          await audit(body.user_id);
          return { ok: true };
        }
        default:
          throw new HttpError(400, 'Unknown action');
      }
    });
    return { status: 200, body: out };
  },
};
