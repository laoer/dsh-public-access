/**
 * dsh 0.3.0-rc.1 compatibility.
 *
 * 0.3.0 replaced the whole browser-auth seam this plugin used on the 0.2.x
 * line, and none of the three removals is a rename:
 *
 * - `connection.admit` is no longer called for HTTP at all; the webserver
 *   resolves each route's `auth` policy and asks `connection.authentication`,
 *   a Provider registry whose decision point walks registrations in order.
 * - `connection.authorizeIndex` and `connection.requestRejection` are gone.
 * - `webserver/authorize` is a synchronous allow/deny bail, so it cannot write
 *   the 302 the login wall needs; the document gate must live in the
 *   `webserver/request` waterfall instead.
 *
 * These tests pin the replacement contracts: the Provider accepted the plugin
 * cookie as the owner Peer, every plugin route declares `auth: 'anonymous'`,
 * and the request-level gate redirects, renews, and passes launch tokens
 * through. They also pin the 0.3.0 `WebServer.Config` shape the in-place host
 * widening has to keep working against.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { before, test } from 'node:test'
import z from '@deepseek-ai/schemastery'
import { createSession } from '../src/auth.js'
import { ensureCredentials } from '../src/credentials.js'
import {
  apply,
  createIndexGate,
  installConnectionAuth,
  isIndexPath,
  nativeAdmission
} from '../src/reverse-proxy-fix.js'
import { widenHostMember } from '../src/webserver-schema.js'
import { useTempHome } from './helpers.js'

const SESSION = 'dsh_session=ok'
const validate = (cookie) => cookie === SESSION

/** The fields `@deepseek-ai/dsh-web-app` 0.3.0-rc.1 reads from `webStartup`. */
const COMPOSITION_READS = ['host', 'openBrowser', 'port', 'publicUrl', 'tls', 'trustedHosts']

/**
 * The 0.3.0-rc.1 `@deepseek-ai/dsh-host-webserver` `WebServer.Config`.
 *
 * Its `host` member parses the value as an IP literal (zone ids included),
 * rejects an unspecified address with the longer 0.3.0 message, and is
 * `.required()`; the neighbours are port, the TLS pair, and compression. This
 * is the exact shape the plugin's in-place widening must preserve.
 * @returns a fresh schemastery object schema.
 */
function rc1WebServerConfig() {
  const wildcard = new Set(['0.0.0.0', '::', '::0.0.0.0', '0:0:0:0:0:0:0:0'])
  return z.object({
    host: z
      .transform(z.string(), (value) => {
        if (isIP(value) === 0) throw new Error(`webserver: host ${JSON.stringify(value)} is not an IP literal`)
        if (wildcard.has(value)) {
          throw new Error(
            `webserver: host ${JSON.stringify(value)} is an unspecified (wildcard) address, which is not supported: ` +
              'binding every interface would expose remote code execution to the network; bind one concrete IPv4 or ' +
              'IPv6 address of a local interface instead'
          )
        }
        return value
      })
      .required(),
    port: z.natural().max(65535).required(),
    tls: z
      .object({
        certFile: z.string().required(),
        keyFile: z.string().required()
      })
      .default(undefined),
    compression: z.union([z.const('none'), z.const('gzip')]).default('none'),
    compressionLevel: z.number().step(1).min(0).max(9).default(1),
    compressionThresholdBytes: z.natural().default(1024)
  })
}

test('the rc.1 webserver schema is widened in place without disturbing the rest', () => {
  const config = rc1WebServerConfig()
  assert.throws(() => config({ host: '0.0.0.0', port: 3080 }), /wildcard/)
  assert.equal(widenHostMember(config), true)

  for (const host of ['0.0.0.0', '::', '127.0.0.1', '192.168.1.9', 'fd00::1']) {
    assert.equal(config({ host, port: 3080 }).host, host)
  }
  // The members the plugin must not touch keep validating as declared.
  assert.throws(() => config({ host: 'example.test', port: 3080 }), /expected string/)
  assert.throws(() => config({ port: 3080 }), /missing required value/)
  assert.throws(() => config({ host: '0.0.0.0', port: 70000 }))
  assert.equal(config({ host: '0.0.0.0', port: 3080 }).tls, undefined)
  // 0.3.0's shipped default is `none`; widening must not replace it.
  assert.equal(config({ host: '0.0.0.0', port: 3080 }).compression, 'none')
})

/**
 * A 0.3.0-rc.1 connection service: a Provider registry plus `browserPeer`, and
 * an `admit` that only the non-HTTP callers use now.
 * @param options `admitAnswer` is what the untouched native path answers.
 * @returns the service and the recorded registrations.
 */
function createConn030({ admitAnswer = { rejection: 401 } } = {}) {
  const registered = []
  const admissions = { count: 0 }
  const browserPeer = { id: 'owner' }
  const conn = {
    browserPeer,
    authentication: {
      authenticate() {
        admissions.count += 1
        return admitAnswer
      },
      register(provider) {
        registered.push(provider)
        return async () => {}
      }
    },
    admit() {
      admissions.count += 1
      return admitAnswer
    }
  }
  return { conn, browserPeer, registered, admissions }
}

test('0.3.0 registers a Provider instead of patching admit', () => {
  const { conn, browserPeer, registered } = createConn030()
  const admission = conn.admit
  const decision = conn.authentication.authenticate

  const installation = installConnectionAuth(conn, { validateSession: validate })

  assert.deepEqual(installation, { mode: 'provider', providerRegistered: true })
  assert.equal(registered.length, 1)
  assert.equal(conn.admit, admission, 'admit is not a call site anymore and must stay untouched')
  assert.equal(conn.authentication.authenticate, decision, 'the registry decision point stays native')

  const provider = registered[0]
  assert.equal(provider.authenticate({ headers: { cookie: SESSION } }), browserPeer)
  assert.equal(provider.authenticate({ headers: {} }), undefined)
  // A Fetch `Headers` instance is accepted too: the carrier hands Providers
  // whichever shape its transport owns.
  assert.equal(
    provider.authenticate(new Request('http://harness.test/', { headers: { cookie: SESSION } })),
    browserPeer
  )
})

test('a Provider needs the owner Peer to admit against', () => {
  const { conn } = createConn030()
  delete conn.browserPeer
  assert.throws(
    () => installConnectionAuth(conn, { validateSession: validate }),
    /browserPeer/
  )
})

test('the registry is read through ctx.get, never off the service proxy', () => {
  // `connection.authentication` is a nested service: cordis' Service proxy
  // throws on `conn.authentication` unless the plugin declares it in `inject`,
  // which would deadlock every 0.2.x profile. Real boot found this; the stub
  // below reproduces the proxy's refusal so it cannot regress.
  const registered = []
  const browserPeer = { id: 'owner' }
  const registry = {
    authenticate: () => ({ rejection: 401 }),
    register(provider) {
      registered.push(provider)
      return async () => {}
    }
  }
  const conn = {
    browserPeer,
    get authentication() {
      throw new Error('cannot get property "connection.authentication" without inject')
    },
    admit: () => ({ rejection: 401 })
  }
  const ctx = {
    get: (name) =>
      name === 'connection.authentication' ? registry : name === 'connection' ? conn : undefined
  }

  const installation = installConnectionAuth(conn, { ctx, validateSession: validate })

  assert.deepEqual(installation, { mode: 'provider', providerRegistered: true })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].authenticate({ headers: { cookie: SESSION } }), browserPeer)
})

test('DSH_AUTH_REQUIRE_SESSION wraps the decision point on 0.3.0', () => {
  // A Provider can only add a credential; the native Providers register first,
  // so exclusivity has to sit on `authenticate` itself.
  process.env.DSH_AUTH_REQUIRE_SESSION = '1'
  try {
    const { conn, browserPeer, registered } = createConn030()
    const original = conn.authentication.authenticate

    const installation = installConnectionAuth(conn, { validateSession: validate })

    assert.deepEqual(installation, { mode: 'provider', providerRegistered: false })
    assert.equal(registered.length, 0)
    assert.notEqual(conn.authentication.authenticate, original)
    assert.deepEqual(conn.authentication.authenticate({ headers: { cookie: SESSION } }), { peer: browserPeer })
    assert.deepEqual(conn.authentication.authenticate({ headers: {} }), { rejection: 401 })
  } finally {
    delete process.env.DSH_AUTH_REQUIRE_SESSION
  }
})

/** A plugin-shaped context that serves the connection service and its registry. */
function nativeCtx(conn, registry) {
  return {
    get: (name) =>
      name === 'connection' ? conn : name === 'connection.authentication' ? registry : undefined
  }
}

test('nativeAdmission keeps the three outcomes apart', () => {
  assert.equal(nativeAdmission(nativeCtx({ admit: () => ({ peer: { id: 'native' } }) }), {}), 'allow')
  assert.equal(nativeAdmission(nativeCtx({ admit: () => ({ rejection: 401 }) }), {}), 'deny')
  assert.equal(nativeAdmission(nativeCtx({ admit: () => ({ rejection: 403 }) }), {}), 'forbidden')
  assert.equal(nativeAdmission(nativeCtx({ requestRejection: () => undefined }), {}), 'allow')
  assert.equal(nativeAdmission(nativeCtx({ requestRejection: () => 401 }), {}), 'deny')
  assert.equal(nativeAdmission(nativeCtx(undefined, undefined), {}), 'allow', 'an unknown surface must not wall the UI off')
})

test('a fence-passing admit that cannot reach its registry still finds the credential', () => {
  // Real 0.3.0: `admit` applies the fence, then reads the nested
  // `authentication` service, which a plugin fiber has not injected — so the
  // call throws exactly when the fence passed and a credential decision is due.
  const serviceLike = {
    admit() {
      throw new Error('cannot get property "connection.authentication" without inject')
    }
  }
  assert.equal(
    nativeAdmission(nativeCtx(serviceLike, { authenticate: () => ({ peer: { id: 'native' } }) }), {}),
    'allow'
  )
  assert.equal(
    nativeAdmission(nativeCtx(serviceLike, { authenticate: () => ({ rejection: 401 }) }), {}),
    'deny'
  )
  assert.equal(
    nativeAdmission(nativeCtx(serviceLike, { authenticate() { throw new Error('boom') } }), {}),
    'allow',
    'an unexpected throw must never wall the UI off'
  )
})

test('the document gate covers exactly the SPA document paths', () => {
  assert.equal(isIndexPath('/'), true)
  assert.equal(isIndexPath('/index.html'), true)
  for (const path of ['/_auth/login', '/api', '/plugins/x/client.js', '/assets/index.js', '/settings']) {
    assert.equal(isIndexPath(path), false, path)
  }
})

/** A response stand-in covering both the redirect and the renewal paths. */
function createRes() {
  return {
    status: undefined,
    headers: undefined,
    renewed: Object.create(null),
    headersSent: false,
    ended: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    setHeader(name, value) {
      this.renewed[name] = value
    },
    end() {
      this.ended = true
    }
  }
}

/** Run one gate decision, reporting the response and whether it passed on. */
async function gateOnce(gate, request) {
  const res = createRes()
  let passed = 0
  await gate(request, res, async () => {
    passed += 1
  })
  return { res, passed }
}

function gateFor(conn, options = {}) {
  const ctx = nativeCtx(conn, options.registry)
  return createIndexGate(ctx, { validateSession: validate, ...options })
}

test('the document gate redirects an unauthenticated navigation to the login page', async () => {
  const { conn } = createConn030()
  const { res, passed } = await gateOnce(gateFor(conn), {
    method: 'GET',
    url: '/',
    headers: { accept: 'text/html' }
  })
  assert.equal(passed, 0)
  assert.equal(res.status, 302)
  assert.equal(res.headers.Location, './_auth/login')
  assert.equal(res.headers['Cache-Control'], 'no-store')
  assert.equal(res.ended, true)
})

test('the document gate passes a valid session on and renews it', async () => {
  const due = `dsh_session=${createSession(Date.now() - 10 * 60 * 1000)}`
  const { conn } = createConn030()
  const gate = createIndexGate(
    { get: () => conn },
    { validateSession: (cookie) => cookie === due }
  )
  const { res, passed } = await gateOnce(gate, { method: 'GET', url: '/', headers: { cookie: due } })
  assert.equal(passed, 1)
  assert.equal(res.status, undefined, 'an accepted document writes no response of its own')
  assert.match(String(res.renewed['Set-Cookie']), /^dsh_session=/)
})

test('the document gate leaves assets, POSTs, and launch tokens alone', async () => {
  const { conn } = createConn030()

  const asset = await gateOnce(gateFor(conn), { method: 'GET', url: '/plugins/x/client.js', headers: {} })
  assert.equal(asset.passed, 1)

  const post = await gateOnce(gateFor(conn), { method: 'POST', url: '/', headers: {} })
  assert.equal(post.passed, 1)

  // The Token row consumes `/?token=` in its own earlier request listener.
  const token = await gateOnce(gateFor(conn), { method: 'GET', url: '/?token=abc', headers: {} })
  assert.equal(token.passed, 1)

  // A native credential the plugin session did not cover still opens the UI.
  const native = createConn030({ admitAnswer: { peer: { id: 'native' } } })
  const nativeGate = await gateOnce(gateFor(native.conn), { method: 'GET', url: '/', headers: {} })
  assert.equal(nativeGate.passed, 1)

  // An untrusted authority keeps dsh's own 403 instead of a login redirect.
  const untrusted = createConn030({ admitAnswer: { rejection: 403 } })
  const forbidden = await gateOnce(gateFor(untrusted.conn), { method: 'GET', url: '/', headers: {} })
  assert.equal(forbidden.passed, 1)
  assert.equal(forbidden.res.status, undefined)
})

test('the document gate lets a real 0.3.0 native credential through', async () => {
  // The service proxy refuses `admit` once the fence passes; the registry
  // lookup is what keeps a launch-token browser out of the login wall.
  const serviceLike = {
    admit() {
      throw new Error('cannot get property "connection.authentication" without inject')
    }
  }
  const registry = { authenticate: () => ({ peer: { id: 'native' } }) }
  const { res, passed } = await gateOnce(gateFor(serviceLike, { registry }), {
    method: 'GET',
    url: '/',
    headers: {}
  })
  assert.equal(passed, 1)
  assert.equal(res.status, undefined)
})

test('DSH_AUTH_REQUIRE_SESSION also refuses launch tokens at the document gate', async () => {
  process.env.DSH_AUTH_REQUIRE_SESSION = '1'
  try {
    const { conn } = createConn030({ admitAnswer: { peer: { id: 'native' } } })
    const { res, passed } = await gateOnce(gateFor(conn), {
      method: 'GET',
      url: '/?token=abc',
      headers: {}
    })
    assert.equal(passed, 0)
    assert.equal(res.status, 302)
  } finally {
    delete process.env.DSH_AUTH_REQUIRE_SESSION
  }
})

test('the source fence answers before the login redirect, even in session-only mode', async () => {
  // An undeclared Host must keep dsh's own 403: redirecting it to a login page
  // it could never complete hides the real reason and weakens the fence.
  process.env.DSH_AUTH_REQUIRE_SESSION = '1'
  try {
    const { conn } = createConn030({ admitAnswer: { rejection: 403 } })
    const { res, passed } = await gateOnce(gateFor(conn), {
      method: 'GET',
      url: '/',
      headers: {}
    })
    assert.equal(passed, 1, 'the request continues to the stock fence')
    assert.equal(res.status, undefined, 'the plugin writes no redirect')
  } finally {
    delete process.env.DSH_AUTH_REQUIRE_SESSION
  }
})

/** Capture the routes and event listeners `apply` installs. */
function applyContext(conn) {
  const webServer = {
    protocol: 'http:',
    exact: new Map(),
    prefixes: new Map(),
    upgrades: new Map(),
    register(route) {
      const table = route.kind === 'exact' ? this.exact : this.prefixes
      table.set(route.path, route)
      return () => table.delete(route.path)
    },
    registerUpgrade(route) {
      this.upgrades.set(route.path, route)
      return () => this.upgrades.delete(route.path)
    }
  }
  const listeners = new Map()
  const ctx = {
    webServer,
    get: (name) => {
      if (name === 'connection') return conn
      if (name === 'connection.authentication') return conn.authentication
      return undefined
    },
    effect: (fn) => fn(),
    on: (event, listener) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    }
  }
  return { ctx, webServer, listeners }
}

let liveSession = ''

before(() => {
  useTempHome()
  process.env.DSH_AUTH_USER = 'admin'
  process.env.DSH_AUTH_PASS = 'initial-password'
  process.env.DSH_AUTH_LANG = 'en'
  delete process.env.DSH_AUTH_PROTECT_ROUTES
  delete process.env.DSH_AUTH_REQUIRE_SESSION
  ensureCredentials()
  liveSession = `dsh_session=${createSession()}`
})

test('every plugin route is anonymous and the document gate is installed once', () => {
  const { conn, registered } = createConn030()
  const { ctx, webServer, listeners } = applyContext(conn)

  apply(ctx)

  assert.equal(registered.length, 1, 'the plugin session is one Provider')
  for (const path of ['/_auth/login', '/_auth/logout', '/_auth/renew', '/_auth/password']) {
    const route = webServer.exact.get(path)
    assert.ok(route !== undefined, `${path} is registered`)
    assert.equal(route.auth, 'anonymous', `${path} must stay reachable without the native credential`)
  }
  assert.equal(listeners.get('webserver/request')?.length, 1, 'the 0.3.0 document gate listens once')
  assert.equal(listeners.get('webserver/index-inject')?.length, 1)
})

test('the installed gate lets a live session reach the document', async () => {
  const { conn } = createConn030()
  const { ctx, listeners } = applyContext(conn)
  apply(ctx)
  const gate = listeners.get('webserver/request')[0]

  const passed = await gateOnce(gate, {
    method: 'GET',
    url: '/',
    headers: { cookie: liveSession }
  })
  assert.equal(passed.passed, 1)
})

test('the rc.1 composition still reads exactly the fields web-startup provides', () => {
  // `dsh-web-app` 0.3.0-rc.1 reads openBrowser/host/port/publicUrl/tls/trustedHosts
  // and nothing else, so the replacement row stays a drop-in.
  const source = readFileSync(new URL('../src/web-startup.ts', import.meta.url), 'utf8')
  for (const field of ['openBrowser', 'host', 'port', 'publicUrl', 'trustedHosts', 'tls']) {
    assert.match(source, new RegExp(`\\b${field}\\b`), `web-startup provides ${field}`)
    assert.ok(COMPOSITION_READS.includes(field))
  }
})

test('the manifest keeps the rc.1 bundle, client, and engine contracts', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  // rc.1's module registry still finds the browser half through this subpath
  // export, and `settings.section` is still a list slot.
  assert.equal(pkg.exports['./client'], './src/client/index.js')
  // DSH evaluates the range with `includePrerelease: true`; `<0.4.0-0` admits
  // every 0.3.x prerelease while 2.4.0's Provider integration is the gate.
  assert.equal(pkg.engines.dsh, '>=0.2.1-rc.2 <0.4.0-0')

  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /- id: web-startup\r?\n  disabled: true/)
  assert.match(patch, /name: '@timgong\/dsh-public-access\/web-startup'/)
  assert.match(patch, /name: '@timgong\/dsh-public-access'/)
})
