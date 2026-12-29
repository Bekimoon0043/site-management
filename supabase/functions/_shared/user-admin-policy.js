// Who may manage which user accounts (security audit H1). Shared by the admin-users Edge Function
// (Deno) and the local server (Node), so both enforce the same rules.
//
//   admin        everyone
//   manager      site/office roles, procurement and client accounts — not admin, manager, finance, coordinator
//   coordinator  site roles and client accounts, only in projects they are a member of
//
// Nobody changes their own role or deactivates themselves; passwords need at least PASSWORD_MIN characters.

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
 * @param {{ id: string, role: string, projects: string[] } | null} target  (null for create)
 */
export function authorize(caller, body, target) {
  if (!caller?.is_active || !MANAGERS.includes(caller.role)) deny('Only management can manage users');
  const can = MANAGEABLE[caller.role];
  const newRole = body.role;
  if (newRole !== undefined && (typeof newRole !== 'string' || !ROLES.includes(newRole))) throw new PolicyError(400, 'Invalid role');
  const sharesProject = (t) => t.projects.some((p) => caller.projects.includes(p));

  if (body.action === 'create') {
    const role = newRole ?? 'site_engineer';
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
  if (body.action === 'reset_password') checkPassword(body.password);
}

/** Audit row for a user-management action: who did what to whom (never the password). */
export function auditRow(callerId, body, targetId) {
  const data = {};
  for (const k of ['role', 'full_name', 'phone', 'email', 'is_active', 'project_ids']) if (body[k] !== undefined) data[k] = body[k];
  if (body.action === 'reset_password') data.password_reset = true;
  return { user_id: callerId, table_name: 'auth.users', record_id: targetId, action: `user_${body.action}`, new_data: data };
}
