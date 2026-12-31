// Shared checks for Edge Functions: constant-time secret comparison and JWT claim reading.

const enc = new TextEncoder();

/** Constant-time string comparison (only the length can leak). */
export function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = enc.encode(a), y = enc.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Fails closed: a missing secret means nobody is allowed in. */
export function headerSecretOk(req: Request, header: string, secret: string | undefined): boolean {
  return !!secret && safeEqual(req.headers.get(header), secret);
}

/** Claims of a JWT that has ALREADY been verified (e.g. by auth.getUser). */
export function jwtClaims(jwt: string): Record<string, unknown> {
  try {
    const part = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part + '='.repeat((4 - (part.length % 4)) % 4)));
  } catch {
    return {};
  }
}
