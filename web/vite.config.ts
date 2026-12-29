import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import { defineConfig, loadEnv, type Plugin } from 'vite'

// Content-Security-Policy for production builds (security audit L8). The dev server needs inline scripts for
// hot reload, so the policy is only added to the built index.html; the API origins come from the .env used to build.
function csp(mode: string): Plugin {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const origin = (u?: string) => { try { return u ? new URL(u).origin : '' } catch { return '' } }
  const api = origin(env.VITE_SUPABASE_URL)
  const connect = ["'self'", api, api.replace(/^http/, 'ws'), origin(env.VITE_MPP_CONVERTER_URL)].filter(Boolean)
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

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  // React Compiler (stable 1.0) via the Babel preset path documented for plugin-react v6.
  plugins: [react(), babel({ presets: [reactCompilerPreset()] }), csp(mode)],
  // 5173 is taken by another app on this machine
  server: { port: 5180, strictPort: true, host: true }, // host: reachable from other devices on the LAN
}))
