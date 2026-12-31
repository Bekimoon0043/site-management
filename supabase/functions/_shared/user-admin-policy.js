// Who may manage which user accounts (security audit H1). Shared by the admin-users Edge Function
// (Deno) and the local server (Node), so both enforce the same rules.
//
//   admin        everyone
//   manager      site/office roles, procurement and client accounts — not admin, manager, finance, coordinator
//   coordinator  site roles and client accounts, only in projects they are a member of
//
// Nobody changes their own role or deactivates themselves; passwords need at least PASSWORD_MIN characters.
// Administrator grants need a second person (migration 20261230000060): 'create' cannot make an administrator and an
// 'update' to admin becomes a pending role-change request (needsSecondPerson) that another administrator approves.
// Account end dates (access_expires_on) are set by administrators only, never on themselves or on administrators.
// Another administrator's password, active state and role are not changed by an administrator (account takeover /
// lock-out by one person): they are refused with "ask the second administrator" — except while no OTHER active
// administrator exists (single-administrator recovery, e.g. reactivating a deactivated one). See adminOnAdmin().

export const ROLES = ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'admin', 'security', 'finance', 'client', 'architect', 'consultant', 'supervisor'];
export const MANAGERS = ['admin', 'manager', 'coordinator'];
export const PASSWORD_MIN = 10;

const SITE = ['store_keeper', 'site_engineer', 'office_engineer', 'security', 'client'];
export const MANAGEABLE = {
  admin: ROLES,
  manager: [...SITE, 'procurement'],
  coordinator: SITE,
};

export class PolicyError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const deny = (msg) => { throw new PolicyError(403, msg); };

/** Roles the caller may give to an account (for the Users page role picker). */
export const assignableRoles = (callerRole) => MANAGEABLE[callerRole] ?? [];

export function checkPassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) {
    throw new PolicyError(400, `Password must be at least ${PASSWORD_MIN} characters`);
  }
}

/**
 * Throws PolicyError when the caller may not do this.
 * @param {{ id: string, role: string, is_active: boolean, projects: string[] }} caller
 * @param {{ action: string, role?: string, project_ids?: string[], password?: string }} body
 * @param {{ id: string, role: string, is_active?: boolean, projects: string[] } | null} target  (null for create)
 * @param {{ activeAdminIds?: string[] }} [opts]  ids of active administrators (for adminOnAdmin); unknown = refuse
 */
export function authorize(caller, body, target, opts = {}) {
  if (!caller?.is_active || !MANAGERS.includes(caller.role)) deny('Only management can manage users');
  const can = MANAGEABLE[caller.role];
  const newRole = body.role;
  if (newRole !== undefined && (typeof newRole !== 'string' || !ROLES.includes(newRole))) throw new PolicyError(400, 'Invalid role');
  const sharesProject = (t) => t.projects.some((p) => caller.projects.includes(p));

  if (body.action === 'create') {
    const role = newRole ?? 'site_engineer';
    if (role === 'admin') deny('Create the account with another role, then ask for administrator access — a second administrator approves it');
    if (body.access_expires_on && caller.role !== 'admin') deny('Only an administrator can set an account end date');
    if (!can.includes(role)) deny(`Your role cannot create ${role.replace('_', ' ')} accounts — ask an administrator`);
    if (caller.role === 'coordinator') {
      const ids = Array.isArray(body.project_ids) ? body.project_ids : [];
      if (!ids.length) deny('Add the new user to one of your projects');
      if (ids.some((p) => !caller.projects.includes(p))) deny('You can only add users to projects you are a member of');
    }
    checkPassword(body.password);
    return;
  }

  if (!['update', 'set_active', 'reset_password'].includes(body.action)) throw new PolicyError(400, 'Unknown action');
  if (!target) throw new PolicyError(404, 'User not found');
  const self = target.id === caller.id;

  if (self) {
    if (body.action === 'set_active') throw new PolicyError(400, 'You cannot deactivate yourself');
    if (body.action === 'update' && newRole !== undefined && newRole !== target.role) deny('You cannot change your own role');
  } else {
    if (!can.includes(target.role)) deny(`Only an administrator can manage ${target.role.replace('_', ' ')} accounts`);
    if (caller.role === 'coordinator' && !sharesProject(target)) deny('You can only manage users in your projects');
  }
  if (body.action === 'update' && newRole !== undefined && newRole !== target.role && !can.includes(newRole)) {
    deny(`Your role cannot give the ${newRole.replace('_', ' ')} role — ask an administrator`);
  }
  if (body.action === 'update' && body.access_expires_on !== undefined) {
    if (caller.role !== 'admin') deny('Only an administrator can set an account end date');
    if (self) deny('You cannot change your own end date');
    if (body.access_expires_on && (target.role === 'admin' || newRole === 'admin')) throw new PolicyError(400, 'Administrator accounts cannot have an end date');
    if (body.access_expires_on && !/^\d{4}-\d{2}-\d{2}$/.test(body.access_expires_on)) throw new PolicyError(400, 'End date must be YYYY-MM-DD');
  }
  if (needsSecondPerson(body, target)) {
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason.length < 3) throw new PolicyError(400, 'Give the reason for making this person an administrator');
  }
  if (!self && adminOnAdmin(caller, body, target, opts)) {
    deny("Another administrator's password, role or active state can only be changed by them or with a second administrator — ask the second administrator");
  }
  if (body.action === 'reset_password') checkPassword(body.password);
}

/**
 * True when this is a sensitive change (reset_password, set_active, role change) to ANOTHER administrator's
 * account while some active administrator other than the caller exists (the target itself, if active, counts).
 * Without opts.activeAdminIds the answer is "refuse".
 */
export function adminOnAdmin(caller, body, target, opts = {}) {
  if (!target || target.id === caller.id || target.role !== 'admin') return false;
  const sensitive = body.action === 'reset_password' || body.action === 'set_active'
    || (body.action === 'update' && body.role !== undefined && body.role !== target.role);
  if (!sensitive) return false;
  const active = Array.isArray(opts.activeAdminIds) ? opts.activeAdminIds : [target.id];
  return active.some((id) => id !== caller.id);
}

/** True when the update makes someone an administrator: it is stored as a request for a second administrator. */
export const needsSecondPerson = (body, target) =>
  body.action === 'update' && body.role === 'admin' && !!target && target.role !== 'admin';

/** Audit row for a user-management action: who did what to whom (never the password). */
export function auditRow(callerId, body, targetId) {
  const data = {};
  for (const k of ['role', 'full_name', 'phone', 'email', 'is_active', 'project_ids', 'access_expires_on', 'reason']) if (body[k] !== undefined) data[k] = body[k];
  if (body.action === 'reset_password') data.password_reset = true;
  return { user_id: callerId, table_name: 'auth.users', record_id: targetId, action: `user_${body.action}`, new_data: data };
}
