/**
 * dsh 0.2.2-rc.1 compatibility.
 *
 * 0.2.2 replaced the plain fallback handler with a webserver *resource*: the
 * SPA index is answered by mapping the HTTP request to a Fetch `Request` and
 * building a `Response` from what `connection.authorizeIndex` writes through a
 * stand-in object. The request therefore arrives with `headers` as a
 * `Headers` instance, not node's plain lowercase-keyed object — the exact
 * regression that made the login page loop in 0.2.2-rc.1, because
 * `req.headers.cookie` silently reads `undefined`.
 *
 * These tests pin both request shapes and the resource-route guard, so a
 * future version bump cannot reintroduce the loop unnoticed.
 */

import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { createSession } from '../src/auth.js'
import { ensureCredentials } from '../src/credentials.js'
import { apply, installConnectionAuth, requestHeader } from '../src/reverse-proxy-fix.js'
import { useTempHome } from './helpers.js'

const SESSION = 'dsh_session=ok'
const validate = (cookie) => cookie === SESSION

/** The connection service surface both dsh versions expose. */
function createConnection() {
  return {
    browserPeer: { id: 'owner' },
    isTrusted: () => true,
    admit() {
      return { rejection: 401 }
    },
    authorizeIndex() {
      return false
    },
    requestRejection() {
      return 401
    }
  }
}

/**
 * The adapter `@deepseek-ai/dsh-host-frontend-static` 0.2.2-rc.1 installs
 * around `connection.authorizeIndex`: it records `writeHead`/`end` and turns a
 * refusal into a Fetch `Response`. A session that is accepted returns
 * `undefined`, which is how the index gets served.
 * @param conn the patched connection service.
 * @param request the Fetch request the webserver resource received.
 * @returns the refusal response, or undefined to serve the index.
 */
function frontendStaticRefusal(conn, request) {
  let status = 401
  let headers = new Headers()
  let body
  const allowed = conn.authorizeIndex(request, {
    writeHead(nextStatus, nextHeaders) {
      status = nextStatus
      headers = new Headers(nextHeaders)
    },
    end(text) {
      body = text
    }
  })
  return allowed ? undefined : new Response(body, { status, headers })
}

/** A Fetch request as the 0.2.2 fallback resource builds it. */
function fetchRequest(path = '/', headers = {}) {
  return new Request(`http://harness.test${path}`, { headers })
}

/** A node:http-shaped request as dsh 0.2.1 hands it to the gate. */
function nodeRequest(path = '/', headers = {}) {
  return { method: 'GET', url: path, headers }
}

/** A node:http response stand-in that can also take renewal headers. */
function createNodeRes() {
  return {
    status: undefined,
    headers: undefined,
    renewed: Object.create(null),
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    setHeader(name, value) {
      this.renewed[name] = value
    },
    end() {}
  }
}

test('requestHeader reads node:http and Fetch request headers alike', () => {
  assert.equal(requestHeader(nodeRequest('/', { cookie: SESSION }), 'cookie'), SESSION)
  assert.equal(requestHeader(fetchRequest('/', { cookie: SESSION }), 'cookie'), SESSION)
  assert.equal(requestHeader(fetchRequest('/', { cookie: SESSION }), 'Cookie'), SESSION)
  // node repeats some headers as arrays; the joined form is what a Fetch
  // Headers instance would expose.
  assert.equal(
    requestHeader(nodeRequest('/', { accept: ['text/html', 'application/json'] }), 'accept'),
    'text/html, application/json'
  )
  assert.equal(requestHeader(nodeRequest('/', {}), 'cookie'), undefined)
  assert.equal(requestHeader({}, 'cookie'), undefined)
  assert.equal(requestHeader(undefined, 'cookie'), undefined)
})

test('0.2.2 accepts the index for a session carried by a Fetch request', () => {
  const conn = createConnection()
  installConnectionAuth(conn, { validateSession: validate })
  assert.equal(frontendStaticRefusal(conn, fetchRequest('/', { cookie: SESSION })), undefined)
})

test('0.2.2 still redirects an unauthenticated index to the login page', () => {
  const conn = createConnection()
  installConnectionAuth(conn, { validateSession: validate })
  const refusal = frontendStaticRefusal(conn, fetchRequest('/'))
  assert.ok(refusal instanceof Response)
  assert.equal(refusal.status, 302)
  assert.equal(refusal.headers.get('location'), './_auth/login')
})

test('0.2.1 keeps the node:http contract', () => {
  const conn = createConnection()
  installConnectionAuth(conn, { validateSession: validate })
  const res = createNodeRes()
  assert.equal(conn.authorizeIndex(nodeRequest('/', { cookie: SESSION }), res), true)
  assert.equal(res.status, undefined, 'an accepted index writes no response')

  const denied = createNodeRes()
  assert.equal(conn.authorizeIndex(nodeRequest('/'), denied), false)
  assert.equal(denied.status, 302)
  assert.equal(denied.headers.Location, './_auth/login')
})

test('0.2.2 renews nothing through its write-only stand-in but keeps the session', () => {
  // A due session is renewed on 0.2.1 through `setHeader`; the 0.2.2 stand-in
  // implements no `setHeader`, so the index must still be served and the
  // heartbeat owns renewal instead of the request failing.
  const due = `dsh_session=${createSession(Date.now() - 10 * 60 * 1000)}`
  const conn = createConnection()
  installConnectionAuth(conn, { validateSession: (cookie) => cookie === due })
  const res = createNodeRes()
  delete res.setHeader
  assert.equal(conn.authorizeIndex(nodeRequest('/', { cookie: due }), res), true)
})

// ── Resource routes under DSH_AUTH_PROTECT_ROUTES ────────────────────────────

const tables = { exact: new Map(), prefixes: new Map(), upgrades: new Map() }
let conn
let webServer
/** A signed session minted from the credential store the guard validates with. */
let liveSession = ''

function createCtx() {
  return {
    webServer,
    get: (name) => (name === 'connection' ? conn : undefined),
    effect: (fn) => fn(),
    on: () => {}
  }
}

before(() => {
  useTempHome()
  process.env.DSH_AUTH_USER = 'admin'
  process.env.DSH_AUTH_PASS = 'initial-password'
  delete process.env.DSH_AUTH_LANG
  process.env.DSH_AUTH_PROTECT_ROUTES = '1'
  ensureCredentials()
  liveSession = `dsh_session=${createSession()}`

  webServer = {
    protocol: 'http:',
    exact: tables.exact,
    prefixes: tables.prefixes,
    upgrades: tables.upgrades,
    register(route) {
      const table = route.kind === 'exact' ? tables.exact : tables.prefixes
      table.set(route.path, route)
      return () => table.delete(route.path)
    },
    registerUpgrade(route) {
      tables.upgrades.set(route.path, route)
      return () => tables.upgrades.delete(route.path)
    }
  }
  conn = createConnection()
  apply(createCtx())
})

test('a resource route registered on 0.2.2 is gated by the plugin session', async () => {
  const route = {
    kind: 'exact',
    path: '/third-party',
    resource: () => new Response('secret', { status: 200 })
  }
  webServer.register(route)

  const signedIn = route.resource(
    new Request('http://harness.test/third-party', { headers: { cookie: liveSession } })
  )
  assert.equal(signedIn.status, 200)
  assert.equal(await signedIn.text(), 'secret')

  const anonymous = route.resource(new Request('http://harness.test/third-party'))
  assert.equal(anonymous.status, 401)
  assert.deepEqual(await anonymous.json(), { error: 'unauthorized' })

  // An in-process read arrives with the Peer its caller already admitted.
  const inProcess = route.resource(new Request('http://harness.test/third-party'), { id: 'owner' })
  assert.equal(inProcess.status, 200)
  assert.equal(await inProcess.text(), 'secret')
})

test('a resource navigation without a session is redirected to the login page', () => {
  const route = {
    kind: 'exact',
    path: '/third-party-page',
    resource: () => new Response('<html></html>', { status: 200 })
  }
  webServer.register(route)
  const response = route.resource(
    new Request('http://harness.test/third-party-page', {
      headers: { accept: 'text/html,application/xhtml+xml' }
    })
  )
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), '/_auth/login')
})
