import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import { defineConfig, loadEnv, type Plugin } from 'vite'

// Content-Security-Policy for production builds (security audit L8). The dev server needs inline scripts for
// hot reload, so the policy is only added to the built index.html; the API origins come from the .env used to build.
function csp(mode: string): Plugin {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const origin = (u?: string) => { try { return u ? new URL(u).origin : '' } catch { return '' } }
  const api = origin(env.VITE_SUPABASE_URL)
  // VITE_STORAGE_URL: optional origin of the object store, when the API hands out presigned URLs to it.
  const connect = ["'self'", api, api.replace(/^http/, 'ws'), origin(env.VITE_STORAGE_URL), origin(env.VITE_MPP_CONVERTER_URL)]
    .filter(Boolean)
  const policy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src ${connect.join(' ')}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ')
  return {
    name: 'site-console-csp',
    apply: 'build',
    transformIndexHtml: (html) => html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`),
  }
}

// Production builds must know the API: an empty URL/key would ship a console that cannot sign in, and a
// service_role key would hand every visitor full database access. Fail the build instead.
function requireApiEnv(mode: string) {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const problems: string[] = []
  const url = env.VITE_SUPABASE_URL?.trim()
  const key = env.VITE_SUPABASE_ANON_KEY?.trim()
  if (!url) problems.push('VITE_SUPABASE_URL is empty')
  else {
    try {
      if (!/^https?:$/.test(new URL(url).protocol)) problems.push('VITE_SUPABASE_URL must be an http(s) URL')
    } catch { problems.push('VITE_SUPABASE_URL is not a valid URL') }
    if (/YOUR-PROJECT|your-project/.test(url)) problems.push('VITE_SUPABASE_URL is still the .env.example placeholder')
  }
  if (!key) problems.push('VITE_SUPABASE_ANON_KEY is empty')
  else if (key.startsWith('sb_secret_')) problems.push('VITE_SUPABASE_ANON_KEY is a Supabase SECRET key; use the publishable/anon key')
  else if (!key.startsWith('sb_publishable_')) { // hosted Supabase publishable keys are not JWTs
    let role: unknown
    try { role = JSON.parse(Buffer.from(key.split('.')[1] ?? '', 'base64url').toString('utf8')).role } catch { role = undefined }
    if (role !== 'anon') problems.push(`VITE_SUPABASE_ANON_KEY must be a JWT with role "anon" (got ${role === undefined ? 'an unreadable key' : `role "${String(role)}"`})`)
  }
  if (problems.length) throw new Error(`Refusing to build the web console:\n  - ${problems.join('\n  - ')}\nSet them in web/.env or as build-time Variables of the Railway web service.`)
}

// https://vite.dev/config/
export default defineConfig(({ command, mode }) => {
  if (command === 'build') requireApiEnv(mode)
  return {
    // React Compiler (stable 1.0) via the Babel preset path documented for plugin-react v6.
    plugins: [react(), babel({ presets: [reactCompilerPreset()] }), csp(mode)],
    // 5173 is taken by another app on this machine
    server: { port: 5180, strictPort: true, host: true }, // host: reachable from other devices on the LAN
  }
})
