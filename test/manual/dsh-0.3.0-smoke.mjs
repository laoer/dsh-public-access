/**
 * Manual end-to-end smoke test against a real dsh 0.3.0-rc.1 installation.
 *
 * `npm test` runs on fixtures, because CI has no dsh installed. This script is
 * the other half: it boots the shipped `WebServer` and `HostConnectionService`
 * from the running installation, mounts the plugin's real `apply()`, and drives
 * it over HTTP. It is not part of the suite — run it after changing any 0.3.x
 * surface:
 *
 *   DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh" \
 *     "$DSH_NODE_EXECUTABLE" test/manual/dsh-0.3.0-smoke.mjs
 *
 * `DSH_NODE_EXECUTABLE` is the Electron binary that ships with the app; plain
 * `node` cannot read the packaged `.asar`. In a dsh CLI install, point
 * `DSH_INSTALL_DIR` at `node_modules/@deepseek-ai/dsh` and use your `node`.
 *
 * What it proves, in both credential modes:
 *
 * - an anonymous document request is redirected to the login page;
 * - the plugin's own routes are reachable without a native credential;
 * - a plugin session is admitted by the 0.3.0 Provider on `/` and `/api`;
 * - the Host/Origin fence still answers 403 for an undeclared authority;
 * - with `DSH_AUTH_REQUIRE_SESSION=1` a native credential is refused while the
 *   plugin session keeps working.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const sessionOnly = process.argv.includes('--session-only')

if (!process.argv.includes('--single')) {
  // Two independent processes: the plugin reads the session-only switch once
  // per activation, and each mode deserves a pristine composition.
  for (const extra of [[], ['--session-only']]) {
    const child = spawnSync(process.execPath, [self, '--single', ...extra], {
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    })
    if (child.status !== 0) process.exit(child.status ?? 1)
  }
  process.exit(0)
}

const installDir = process.env.DSH_INSTALL_DIR
if (installDir === undefined || installDir === '') {
  console.error('DSH_INSTALL_DIR must name the running @deepseek-ai/dsh package directory')
  process.exit(2)
}
const packages = path.resolve(installDir, '..')
const repo = path.resolve(path.dirname(self), '..', '..')

const failures = []
function expect(label, actual, wanted) {
  const ok = actual === wanted
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${actual}${ok ? '' : ` (wanted ${wanted})`}`)
  if (!ok) failures.push(label)
}

const cordis = await import(`file://${path.join(packages, 'cordis/lib/index.js')}`)
const webserver = await import(`file://${path.join(packages, 'dsh-host-webserver/lib/index.js')}`)
const connection = await import(`file://${path.join(packages, 'dsh-client-connection/lib/index.js')}`)

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-public-access-smoke-'))
process.env.DSH_AUTH_USER = 'admin'
process.env.DSH_AUTH_PASS = 'smoke-password'
process.env.DSH_AUTH_LANG = 'en'
if (sessionOnly) process.env.DSH_AUTH_REQUIRE_SESSION = '1'
else delete process.env.DSH_AUTH_REQUIRE_SESSION

const app = new cordis.Context()
app.plugin(webserver.WebServer, { host: '127.0.0.1', port: 0, compression: 'none' })
app.plugin(connection, { trustedHosts: [], maxRequestBodyBytes: 1 << 20 })
await new Promise((resolve) => setTimeout(resolve, 400))

// Stand-in for the native Token provider: it registers first, exactly like the
// shipped authentication-token row, and accepts one synthetic header.
const nativePeer = app.connection.createPeer({ principal: { kind: 'owner' } })
app.connection.authentication.register({
  authenticate: (request) => (new Headers(request.headers).get('x-native') === '1' ? nativePeer : undefined)
})

// Stand-in for frontend-static: the same policy function rc.1 ships — the
// document is `required`, every other path is an anonymous asset.
app.webServer.registerFallback({
  auth: (request) => (new URL(request.url).pathname === '/' ? 'required' : 'anonymous'),
  resource: () => Promise.resolve(new Response('<html>SPA</html>', { headers: { 'content-type': 'text/html' } }))
})

const plugin = await import(`file://${path.join(repo, 'src/reverse-proxy-fix.js')}`)
// Mount the way the loader does: a child fiber carrying the plugin's own
// `inject` list. Calling `apply(app)` on the root would hide cordis' rule that
// a plugin fiber may not read a nested service off another service — the exact
// trap that broke the first real boot of the 0.3.0 port.
app.provide('webStartup', { openBrowser: false, trustedHosts: [] })
app.plugin({ name: 'reverse-proxy-fix', inject: plugin.inject, apply: plugin.apply })
await new Promise((resolve) => setTimeout(resolve, 50))

const dshVersion = JSON.parse(fs.readFileSync(path.join(installDir, 'package.json'), 'utf8')).version
console.log(`\n[smoke] dsh ${dshVersion} — session-only ${sessionOnly ? 'on' : 'off'}`)

/** One raw HTTP exchange; `fetch` refuses to set the Host header. */
function request(pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: app.webServer.port, path: pathname, method, headers },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res))
      }
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function run() {
  const login = await request('/_auth/login')
  expect('GET /_auth/login', login.statusCode, 200)

  const anonymous = await request('/')
  expect('GET / (anonymous)', anonymous.statusCode, 302)
  expect('GET / (anonymous) Location', anonymous.headers.location, './_auth/login')

  const missing = await request('/api/x')
  expect('GET /api/x (anonymous)', missing.statusCode, 401)

  const untrusted = await request('/', { headers: { host: 'evil.example' } })
  expect('GET / (untrusted Host)', untrusted.statusCode, 403)
  const untrustedLogin = await request('/_auth/login', { headers: { host: 'evil.example' } })
  expect('GET /_auth/login (untrusted Host)', untrustedLogin.statusCode, 403)

  const signIn = await request('/_auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'username=admin&password=smoke-password'
  })
  expect('POST /_auth/login', signIn.statusCode, 302)
  const cookie = (signIn.headers['set-cookie'] ?? [''])[0].split(';')[0]
  expect('POST /_auth/login Set-Cookie', cookie.startsWith('dsh_session='), true)

  const signedIn = await request('/', { headers: { cookie } })
  expect('GET / (plugin session)', signedIn.statusCode, 200)

  // 404 (no route registered) means the Provider admitted the request; 401
  // would mean the credential was refused.
  const api = await request('/api/x', { headers: { cookie } })
  expect('GET /api/x (plugin session)', api.statusCode, 404)

  const heartbeat = await request('/_auth/renew', { method: 'POST', headers: { cookie, 'x-dsh-renew': '1' } })
  expect('POST /_auth/renew', heartbeat.statusCode, 204)

  const nativeDocument = await request('/', { headers: { 'x-native': '1' } })
  const nativeApi = await request('/api/x', { headers: { 'x-native': '1' } })
  if (sessionOnly) {
    expect('GET / (native credential, session-only)', nativeDocument.statusCode, 302)
    expect('GET /api/x (native credential, session-only)', nativeApi.statusCode, 401)
  } else {
    expect('GET / (native credential)', nativeDocument.statusCode, 200)
    expect('GET /api/x (native credential)', nativeApi.statusCode, 404)
  }

  if (failures.length > 0) {
    console.error(`\n[smoke] ${failures.length} failure(s): ${failures.join(', ')}`)
    process.exit(1)
  }
  console.log('[smoke] all checks passed\n')
  process.exit(0)
}

await run()
