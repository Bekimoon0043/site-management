// Password hashing.
//
//   new hashes   scrypt$<salt hex>$<hash hex>          (N=16384, r=8, p=1, 32-byte key — Node's defaults)
//   accepted     $2a$ / $2b$ / $2y$ bcrypt             (imported from Supabase Auth: tools/import-supabase-users.mjs)
//
// checkPassword() verifies either; needsRehash() tells the caller to replace a bcrypt hash with scrypt
// after a successful sign-in (lib/auth.mjs does it transparently).
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';

const BCRYPT = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

export const hashPassword = (pw) => {
  const salt = randomBytes(16).toString('hex');
  return `scrypt$${salt}$${scryptSync(String(pw), salt, 32).toString('hex')}`;
};

export const isBcrypt = (stored) => typeof stored === 'string' && BCRYPT.test(stored);

/** True when `stored` is a valid hash this server should replace (bcrypt) after the password checked out. */
export const needsRehash = (stored) => isBcrypt(stored);

// A fixed scrypt hash: an unknown account / empty hash still costs one scrypt, so response time
// does not reveal whether the login exists.
const DUMMY = hashPassword(randomBytes(12).toString('hex'));

export const checkPassword = (pw, stored) => {
  pw = String(pw ?? '');
  if (isBcrypt(stored)) {
    // bcrypt only looks at the first 72 bytes (as GoTrue's Go implementation, which rejects longer ones).
    if (Buffer.byteLength(pw, 'utf8') > 72) return false;
    try { return bcrypt.compareSync(pw, stored); } catch { return false; }
  }
  const parts = typeof stored === 'string' ? stored.split('$') : [];
  const ok = parts.length === 3 && parts[0] === 'scrypt' && /^[0-9a-f]+$/.test(parts[1]) && /^[0-9a-f]{64}$/.test(parts[2]);
  const [, salt, hash] = ok ? parts : DUMMY.split('$');
  const match = timingSafeEqual(Buffer.from(hash, 'hex'), scryptSync(pw, salt, 32));
  return ok && match;
};
