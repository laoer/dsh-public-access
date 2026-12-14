/**
 * dsh 0.2.2-rc.5 compatibility.
 *
 * The rc.1 file next to this one pins what the plugin *observes* at runtime —
 * the Fetch `Request` shape the index gate receives. This file pins what the
 * plugin *depends on by declaration*, so a release that renames a service
 * field, tightens the webserver schema, changes the index-injection row union,
 * moves the client-bundle discovery rule, or drops the `web-startup` row fails
 * here instead of on a public deployment:
 *
 * - `WebServer.Config` still rejects only the all-zero binds, so the in-place
 *   widening remains both necessary and sufficient;
 * - the `webStartup` payload keeps exactly the fields the 0.2.2 composition
 *   reads (`web-server`, `web-runtime`, and `connection` consume it);
 * - `webserver/index-inject` rows stay valid `IndexInjection` objects;
 * - the browser half is still found through `exports["./client"]`, and the
 *   manifest keeps the bundle patch, client platform, and engines range.
 *
 * Verified against the installed 0.2.2-rc.5 package sources; the fixture below
 * reproduces that release's `WebServer.Config` declarations.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { before, test } from 'node:test'
import z from '@deepseek-ai/schemastery'
import { apply as applyAuthGate } from '../src/reverse-proxy-fix.js'
import { apply as applyStartup, WEB_STARTUP_SERVICE } from '../src/web-startup.js'
import { widenHostMember } from '../src/webserver-schema.js'
import { ensureCredentials } from '../src/credentials.js'
import { useTempHome } from './helpers.js'

/** The fields `@deepseek-ai/dsh-web-app` 0.2.2-rc.5 reads from `webStartup`. */
const COMPOSITION_READS = ['host', 'openBrowser', 'port', 'publicUrl', 'tls', 'trustedHosts']

/**
 * The 0.2.2-rc.5 `@deepseek-ai/dsh-host-webserver` `WebServer.Config`.
 *
 * Its `host` member rejects an unspecified (all-zero) address but accepts any
 * concrete literal, is `.required()`, and sits beside the TLS and compression
 * members — the exact shape the plugin's in-place widening has to preserve.
 * @returns a fresh schemastery object schema.
 */
function rc5WebServerConfig() {
  const wildcard = new Set(['0.0.0.0', '::', '::0.0.0.0', '0:0:0:0:0:0:0:0'])
  return z.object({
    host: z
      .transform(z.string(), (value) => {
        if (isIP(value) === 0) throw new Error(`webserver: host ${JSON.stringify(value)} is not an IP literal`)
        if (wildcard.has(value)) {
          throw new Error(`webserver: host ${JSON.stringify(value)} is an unspecified (wildcard) address, which is not supported`)
        }
        return value
      })
      .required(),
    port: z.natural().max(65535).required(),
    // An omitted object must not become `{}` and fail the required pair fields.
    tls: z
      .object({
        certFile: z.string().required(),
        keyFile: z.string().required()
      })
      .default(undefined),
    compression: z.union([z.const('none'), z.const('gzip')]).default('gzip'),
    compressionLevel: z.number().step(1).min(0).max(9).default(1),
    compressionThresholdBytes: z.natural().default(1024)
  })
}

test('the rc.5 webserver schema is widened in place without disturbing the rest', () => {
  const config = rc5WebServerConfig()
  assert.throws(() => config({ host: '0.0.0.0', port: 3080 }))
  assert.throws(() => config({ host: '::', port: 3080 }))

  assert.equal(widenHostMember(config), true)

  // Wildcard and concrete literals now validate...
  for (const host of ['0.0.0.0', '::', '192.168.1.9', 'fd00::1']) {
    assert.equal(config({ host, port: 3080 }).host, host)
  }
  // ...while the members the plugin must not touch keep validating as declared.
  assert.throws(() => config({ host: 'example.test', port: 3080 }), /expected string/)
  assert.throws(() => config({ port: 3080 }), /missing required value/)
  assert.throws(() => config({ host: '0.0.0.0', port: 70000 }))
  assert.equal(config({ host: '0.0.0.0', port: 3080 }).tls, undefined)
  const tls = { certFile: 'server-chain.pem', keyFile: 'server-key.pem' }
  assert.deepEqual(config({ host: '0.0.0.0', port: 3080, tls }).tls, tls)
  assert.equal(config({ host: '0.0.0.0', port: 3080 }).compression, 'gzip')
})

/**
 * A Cordis context stand-in for one `dsh --profile web` invocation.
 * @param argv the inner command-line arguments the launcher hands over.
 * @param options `baseUrl` reproduces the profile root the boot path reports.
 * @returns the context, the services it provided, and the exit codes it took.
 */
function startupContext(argv, { baseUrl } = {}) {
  const provided = []
  const exits = []
  const ctx = {
    baseUrl,
    provide(name, value) {
      provided.push({ name, value })
    },
    get(name) {
      if (name === 'cmdlineArgs') return { get: () => argv }
      if (name === 'appExit') return (code) => exits.push(code)
      return undefined
    },
    on() {},
    effect(fn) {
      return fn()
    }
  }
  return { ctx, provided, exits }
}

test('web-startup provides exactly the webStartup fields the rc.5 composition reads', () => {
  const { ctx, provided, exits } = startupContext([
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--no-open',
    '--trusted-host',
    'app.example'
  ])
  applyStartup(ctx)

  assert.deepEqual(exits, [])
  assert.equal(provided.length, 1)
  assert.equal(provided[0].name, WEB_STARTUP_SERVICE)
  const value = provided[0].value
  assert.deepEqual(Object.keys(value).sort(), ['host', 'openBrowser', 'port', 'trustedHosts'])
  for (const key of Object.keys(value)) {
    assert.ok(COMPOSITION_READS.includes(key), `unexpected webStartup field ${key}`)
  }
  assert.equal(value.host, '127.0.0.1')
  assert.equal(value.port, 0)
  assert.equal(value.openBrowser, false)
  // A loopback bind contributes no derived LAN authority of its own.
  assert.deepEqual(value.trustedHosts, ['app.example'])
})

test('--host 0.0.0.0 fails closed when the rc.5 schema cannot be widened', () => {
  const { ctx, provided, exits } = startupContext(['--host', '0.0.0.0'])
  const write = process.stderr.write
  process.stderr.write = () => true
  try {
    applyStartup(ctx)
  } finally {
    process.stderr.write = write
  }
  assert.deepEqual(exits, [1])
  assert.deepEqual(provided, [])
})

/** Index-injection listeners the host half registered. */
let injectionListeners = []

before(() => {
  useTempHome()
  process.env.DSH_AUTH_USER = 'admin'
  process.env.DSH_AUTH_PASS = 'initial-password'
  process.env.DSH_AUTH_LANG = 'en'
  delete process.env.DSH_AUTH_PROTECT_ROUTES
  ensureCredentials()

  // The webserver and connection surfaces 0.2.2-rc.5 exposes.
  const exact = new Map()
  const prefixes = new Map()
  const upgrades = new Map()
  const webServer = {
    protocol: 'http:',
    exact,
    prefixes,
    upgrades,
    register(route) {
      ;(route.kind === 'exact' ? exact : prefixes).set(route.path, route)
      return () => {}
    },
    registerUpgrade(route) {
      upgrades.set(route.path, route)
      return () => {}
    }
  }
  const connection = {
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
  applyAuthGate({
    webServer,
    get: (name) => (name === 'connection' ? connection : undefined),
    effect: (fn) => fn(),
    on: (event, listener) => {
      if (event === 'webserver/index-inject') injectionListeners.push(listener)
    }
  })
})

test('every index row the plugin contributes is a valid rc.5 IndexInjection', () => {
  const table = []
  for (const emit of injectionListeners) emit(table)

  assert.ok(table.length >= 3, 'the plugin contributes the transport, crypto, and renewal rows')
  for (const row of table) {
    // rc.5's union: { kind: 'script', placement: 'head' | 'body', text: string }.
    assert.equal(row.kind, 'script')
    assert.ok(row.placement === 'head' || row.placement === 'body', `bad placement ${row.placement}`)
    assert.equal(typeof row.text, 'string')
    assert.ok(row.text.length > 0)
    // A literal `</script` would close the element early in both rc.5 renderers.
    assert.ok(!row.text.includes('</script'), 'row text would close the script element early')
  }

  const injected = table.map((row) => row.text).join('\n')
  assert.match(injected, /ownsHost/)
  assert.match(injected, /randomUUID/)
  assert.match(injected, /_auth\/renew/)
})

test('the manifest keeps the rc.5 bundle, client, and engine contracts', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  // rc.5's module registry finds the browser half through this subpath export.
  assert.equal(pkg.exports['./client'], './src/client/index.js')
  // DSH evaluates the range with `includePrerelease: true`, so the whole 0.2.x
  // prerelease line satisfies it, and the 0.3.x line is admitted by 2.4.0's
  // Provider-based connection integration.
  assert.equal(pkg.engines.dsh, '>=0.2.1-rc.2 <0.4.0-0')

  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /- id: web-startup\r?\n  disabled: true/)
  assert.match(patch, /name: '@timgong\/dsh-public-access\/web-startup'/)
  assert.match(patch, /name: '@timgong\/dsh-public-access'/)
})
