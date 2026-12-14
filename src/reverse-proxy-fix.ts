import {
  getLoginPage,
  getSessionPolicy,
  inspectSession,
  issueSession,
  renewSession,
  validateLogin,
  validateSession
} from './auth.js'
import type { SessionInfo, SessionPolicy } from './auth.js'
import {
  LANGUAGE_COOKIE,
  configuredLocale,
  loginMessages,
  parseLocale,
  resolveLocale
} from './login-i18n.js'
import type { Locale } from './login-i18n.js'
import {
  MIN_PASSWORD_LENGTH,
  changePassword,
  ensureCredentials,
  getUsername
} from './credentials.js'
import { loginRateLimiter } from './rate-limit.js'

export const name = 'reverse-proxy-fix'
export const inject = ['webServer', 'connection', 'webStartup']

// Relative redirect targets. They are relative on purpose so the same
// handlers work at the root and behind a prefix-stripping proxy:
// - after login, `../` goes from /_auth/login to / (or /ui/_auth/login to /ui/)
// - after logout, `login` goes from /_auth/logout to /_auth/login (sibling)
// - the index redirect goes from / to /_auth/login (or /ui/ to /ui/_auth/login)
export const LOGIN_SUCCESS_LOCATION = '../'
export const LOGOUT_LOCATION = 'login'
export const INDEX_LOGIN_LOCATION = './_auth/login'

// Cookie attributes shared by every dsh_session cookie we issue or clear.
const SESSION_COOKIE = 'dsh_session'
const MAX_LOGIN_BODY_BYTES = 64 * 1024
/** Maximum accepted body on the password-change endpoint. */
const MAX_PASSWORD_BODY_BYTES = 16 * 1024

// Renewal endpoint used by the browser heartbeat. The route is registered
// beside /_auth/login, so it is reachable without a session (it validates the
// cookie itself) and works the same at the root and behind a prefix proxy.
const RENEW_PATH = '/_auth/renew'
/** Password change for the signed-in administrator. */
export const PASSWORD_PATH = '/_auth/password'
// A custom request header is the CSRF guard: a cross-site form, image, or
// link cannot set it, and same-origin fetch does not need a preflight for it.
const RENEW_HEADER = 'x-dsh-renew'

/** One `connection.admit` answer: the admitted Peer, or the status refusing it. */
interface PeerAdmissionLike {
  peer?: unknown
  rejection?: number
}

/**
 * The credential-verifier registry dsh 0.3.0 attaches to the connection
 * service as `connection.authentication`.
 *
 * `register` adds a Provider after the existing registrations; `authenticate`
 * is the decision point that walks them in order and answers the first live
 * Peer. The plugin uses the registry in both directions: the default mode adds
 * a Provider, and `DSH_AUTH_REQUIRE_SESSION` wraps `authenticate` because a
 * Provider alone cannot exclude the native providers registered before it.
 */
interface AuthenticationRegistryLike {
  register: (provider: { authenticate: (request: any) => unknown }) => () => Promise<void> | void
  authenticate?: (request: any) => PeerAdmissionLike
}

/**
 * The connection service as this plugin meets it, across the supported lines.
 *
 * 0.2.1–0.2.2 expose `admit` / `authorizeIndex` / `requestRejection` and let a
 * plugin wrap them; 0.3.0 replaced all three with the nested
 * `connection.authentication` registry plus a per-route `auth` policy on the
 * webserver. Only `browserPeer` survives both, because every accepted plugin
 * session is admitted as the process owner's Peer.
 */
interface ConnectionLike {
  browserPeer?: unknown
  /** 0.3.0: Provider registry and the decision point that walks it. */
  authentication?: AuthenticationRegistryLike
  /** 0.2.2: `/api` and upgrade admission. */
  admit?: (req: any) => PeerAdmissionLike
  /**
   * 0.2.1: `/api` admission before `admit` existed. Also 0.2.x's
   * non-`admit` gate for the index when a caller asks it directly.
   */
  requestRejection?: (req: any) => number | undefined
  /** 0.2.1–0.2.2: the SPA index gate. Gone in 0.3.0. */
  authorizeIndex?: (req: any, res: any) => boolean
  /** 0.2.1–0.2.2: Host/Origin fence for the plugin's own routes. */
  isTrusted?: (req: any) => boolean
}

/**
 * Read one request header from either shape dsh hands an auth gate.
 *
 * dsh 0.2.1 called `connection.authorizeIndex` with the node:http
 * `IncomingMessage` itself, whose `headers` is a plain lowercase-keyed object.
 * dsh 0.2.2 serves the SPA through a webserver *resource* instead: the host
 * webserver maps the HTTP request to a Fetch `Request` before the fallback
 * runs, so `headers` is a `Headers` instance. Property access then yields
 * `undefined` instead of throwing, which silently turns "this browser holds a
 * valid session" into "no session" and bounces every signed-in visit back to
 * `/_auth/login` — the login-loop symptom. Reading both shapes is what keeps
 * the gate version-agnostic.
 * @param request a node:http request or a Fetch `Request`.
 * @param name lowercase header name (node lowercases its keys; `Headers.get` is
 *   case-insensitive).
 * @returns the value, or `undefined` when absent.
 */
export function requestHeader(request: any, name: string): string | undefined {
  const headers = request?.headers
  if (headers === undefined || headers === null) return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' ? value : undefined
  }
  const value = headers[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.join(', ')
  return undefined
}

interface AuthOptions {
  validateSession?: (cookieHeader: string | undefined) => boolean
  inspectSession?: (cookieHeader: string | undefined) => SessionInfo | undefined
  /** Plugin context; without it the index-load renewal is skipped. */
  ctx?: any
}

/**
 * Whether the plugin session is the *only* accepted credential.
 *
 * Off by default: the printed launch-token URL keeps working as an alternate
 * entry, which is what a single-user install expects. With it on,
 * `?token=` bootstrap and the native 30-day browser cookie are both refused,
 * leaving the revocable plugin session as the sole way in. Documented as
 * `DSH_AUTH_REQUIRE_SESSION`.
 */
export function requirePluginSession(): boolean {
  const raw = process.env.DSH_AUTH_REQUIRE_SESSION
  return raw === '1' || raw === 'true' || raw === 'yes'
}

/**
 * Whether third-party webserver routes should be put behind the plugin
 * session too.
 *
 * Opt-in (`DSH_AUTH_PROTECT_ROUTES=1`): wrapping `webServer.register` reaches
 * into the harness's private route tables, which is exactly the kind of
 * coupling this plugin otherwise avoids. Off by default, with a startup
 * diagnostic that names the routes left outside the gate.
 */
export function protectOtherRoutes(): boolean {
  const raw = process.env.DSH_AUTH_PROTECT_ROUTES
  return raw === '1' || raw === 'true' || raw === 'yes'
}

/**
 * Whether the request reached this process over TLS, directly or through an
 * advertised HTTPS proxy. Only the listener's own protocol and the configured
 * public URL decide; forwarded headers are client-controlled.
 */
function isSecureRequest(ctx: any, _req: any): boolean {
  const startup = ctx.get('webStartup')
  if (startup?.tls !== undefined) return true
  if (typeof startup?.publicUrl === 'string' && startup.publicUrl.startsWith('https:')) return true
  try {
    return ctx.webServer.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Build one Set-Cookie value.
 */
function sessionCookie(name: string, value: string, maxAge: number, secure: boolean): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

/** Seconds until `expiresAt`, for the cookie's Max-Age. */
function cookieMaxAge(expiresAt: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1000))
}

/** Only the injected heartbeat may renew; require its header and a same-site fetch. */
function renewalAllowed(req: any): boolean {
  if (requestHeader(req, RENEW_HEADER) !== '1') return false
  return sameSiteFetch(req)
}

/**
 * Whether this is a same-site (or non-browser) request.
 *
 * `Sec-Fetch-Site` is set by browsers and cannot be forged from a cross-site
 * page, so it is a reliable guard for state-changing GETs. A missing header
 * (curl, old browser) is treated as same-site: the alternative is breaking
 * non-browser clients for no security gain, since forged headers are checked
 * against the session cookie anyway.
 */
function sameSiteFetch(req: any): boolean {
  const site = requestHeader(req, 'sec-fetch-site')
  if (typeof site !== 'string') return true
  return site === 'same-origin' || site === 'same-site' || site === 'none'
}

/**
 * Serve `/_auth/renew`: slide a still-valid session forward.
 *
 * Rotate-only design: an invalid or missing session is never given a cookie,
 * a session renewed within the step is answered `204` without a Set-Cookie,
 * and the absolute cap is enforced inside `renewSession`, so this endpoint
 * cannot extend a session past its lifetime.
 */
function handleRenewRoute(ctx: any, req: any, res: any): void {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Cache-Control': 'no-store', Allow: 'POST' })
    res.end()
    return
  }
  if (!renewalAllowed(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end('forbidden')
    return
  }

  const info = inspectSession(requestHeader(req, 'cookie'))
  if (info === undefined) {
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end('unauthorized')
    return
  }

  const renewed = renewSession(info)
  const headers: Record<string, string | string[]> = { 'Cache-Control': 'no-store' }
  if (renewed !== undefined) {
    headers['Set-Cookie'] = sessionCookie(
      SESSION_COOKIE,
      renewed.value,
      cookieMaxAge(renewed.expiresAt),
      isSecureRequest(ctx, req)
    )
  }
  res.writeHead(204, headers)
  res.end()
}

/**
 * Renew opportunistically on an index load, where a response object exists.
 * The header is set before the framework writes its own, so it survives;
 * a renewal that is throttled or capped simply leaves the cookie alone.
 */
function renewOnIndex(ctx: any, req: any, res: any, info: SessionInfo): void {
  if (ctx === undefined || typeof res?.setHeader !== 'function') return
  const renewed = renewSession(info)
  if (renewed === undefined) return
  try {
    res.setHeader(
      'Set-Cookie',
      sessionCookie(
        SESSION_COOKIE,
        renewed.value,
        cookieMaxAge(renewed.expiresAt),
        isSecureRequest(ctx, req)
      )
    )
  } catch {
    // Headers already sent: the browser keeps its current cookie, and the
    // heartbeat or the next index load renews instead.
  }
}

/**
 * Resolve the login-page locale for this request.
 *
 * `explicit` says whether `?lang=` picked it, which is the only case worth
 * persisting: an auto-detected locale must keep following the browser, and a
 * deployment default must stay overridable by the visitor.
 */
function requestLocale(req: any): { locale: Locale; explicit: boolean } {
  let lang: string | undefined
  try {
    lang = new URL(req.url ?? '/', 'http://dsh.invalid').searchParams.get('lang') ?? undefined
  } catch {
    lang = undefined
  }
  const locale = resolveLocale({
    lang,
    cookieHeader: requestHeader(req, 'cookie'),
    acceptLanguage: requestHeader(req, 'accept-language')
  })
  return { locale, explicit: parseLocale(lang) !== undefined }
}

/** Remember an explicit language pick for a year. */
function languageCookie(locale: Locale, secure: boolean): string {
  return `${LANGUAGE_COOKIE}=${locale}; Path=/; SameSite=Lax; Max-Age=31536000${secure ? '; Secure' : ''}`
}

/**
 * Send the login page in the request's locale, remembering an explicit pick.
 * @param status HTTP status (429 for a throttled attempt).
 * @param error optional, already-localized error banner.
 */
function sendLoginPage(ctx: any, req: any, res: any, status = 200, error?: string): void {
  const { locale, explicit } = requestLocale(req)
  const headers: Record<string, string | string[]> = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store'
  }
  if (explicit) headers['Set-Cookie'] = languageCookie(locale, isSecureRequest(ctx, req))
  res.writeHead(status, headers)
  res.end(getLoginPage(locale, error))
}

/**
 * Read a bounded request body.
 * @returns the raw body, or `undefined` when the caller exceeded the cap.
 */
function readBody(req: any, res: any, limit: number): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    const finish = (value: Buffer | undefined) => {
      if (done) return
      done = true
      resolve(value)
    }
    req.on('data', (chunk: Buffer) => {
      if (done) return
      total += chunk.length
      if (total > limit) {
        finish(undefined)
        res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end('payload too large')
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(Buffer.concat(chunks)))
    req.on('error', () => finish(undefined))
  })
}

/** Send a JSON response, optionally with Set-Cookie headers. */
function sendJson(res: any, status: number, body: unknown, cookies?: string[]): void {
  const headers: Record<string, string | string[]> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }
  if (cookies !== undefined && cookies.length > 0) headers['Set-Cookie'] = cookies
  res.writeHead(status, headers)
  res.end(JSON.stringify(body))
}

/**
 * Serve `/_auth/login`. GET (and anything else) shows the page; POST validates
 * the body, mints a session cookie, and redirects to the relative root.
 *
 * Failed attempts feed {@link loginRateLimiter}: five misses from one address
 * lock it for 30 seconds, and a global wave slows every non-loopback caller
 * down exponentially. A successful attempt clears that address.
 */
function handleLoginRoute(ctx: any, req: any, res: any): void {
  if (req.method !== 'POST') {
    sendLoginPage(ctx, req, res)
    return
  }

  const verdict = loginRateLimiter.check(req)
  if (!verdict.allowed) {
    const { locale } = requestLocale(req)
    res.setHeader?.('Retry-After', String(verdict.retryAfterSeconds))
    res.setHeader?.('Cache-Control', 'no-store')
    sendLoginPage(
      ctx,
      req,
      res,
      429,
      loginMessages(locale).lockedOut(verdict.retryAfterSeconds)
    )
    return
  }

  void readBody(req, res, MAX_LOGIN_BODY_BYTES).then((body) => {
    if (body === undefined) return
    const params = new URLSearchParams(body.toString())
    const username = params.get('username') || ''
    const password = params.get('password') || ''

    const conn = ctx.get('connection') as ConnectionLike | undefined
    let trusted = true
    try {
      // 0.3.0 dropped `connection.isTrusted`: its source fence runs before any
      // Provider, so an untrusted authority never reaches this handler and the
      // missing method reads as "already checked". On 0.2.x the login route is
      // registered directly on the webserver and this is the only fence.
      trusted = typeof conn?.isTrusted !== 'function' || conn.isTrusted(req)
    } catch {
      trusted = false
    }
    if (!trusted) {
      const { locale } = requestLocale(req)
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(
        getLoginPage(locale, loginMessages(locale).untrustedHost(requestHeader(req, 'host') ?? 'unknown'))
      )
      return
    }

    if (validateLogin(username, password)) {
      loginRateLimiter.recordSuccess(req)
      const session = issueSession()
      res.writeHead(302, {
        'Set-Cookie': sessionCookie(
          SESSION_COOKIE,
          session.value,
          cookieMaxAge(session.expiresAt),
          isSecureRequest(ctx, req)
        ),
        'Cache-Control': 'no-store',
        // From /_auth/login (or /ui/_auth/login) `../` resolves to `/`
        // (or `/ui/`); `./` would resolve to the /_auth/ directory.
        'Location': LOGIN_SUCCESS_LOCATION
      })
      res.end()
    } else {
      loginRateLimiter.recordFailure(req)
      const { locale } = requestLocale(req)
      sendLoginPage(ctx, req, res, 200, loginMessages(locale).wrongCredentials)
    }
  })
}

/**
 * Serve `/_auth/password`: change the signed-in administrator's password.
 *
 * Only POST, only JSON, only with a live session. A successful change rotates
 * the session secret server-side, so every other browser is signed out at
 * once; the caller gets a fresh cookie so it stays signed in.
 */
function handlePasswordRoute(ctx: any, req: any, res: any): void {
  const { locale } = requestLocale(req)
  const messages = loginMessages(locale)
  if (req.method === 'GET') {
    // The settings panel reads identity, the deployment locale, and its copy
    // from here, so the panel needs no duplicated translations.
    if (!validateSession(requestHeader(req, 'cookie'))) {
      sendJson(res, 401, { ok: false, code: 'session-required', error: messages.sessionRequired })
      return
    }
    sendJson(res, 200, {
      ok: true,
      username: getUsername(),
      locale,
      messages: messages.panel
    })
    return
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Cache-Control': 'no-store', Allow: 'POST' })
    res.end()
    return
  }
  if (!validateSession(requestHeader(req, 'cookie'))) {
    sendJson(res, 401, { ok: false, code: 'session-required', error: messages.sessionRequired })
    return
  }
  // Same-site JSON only: a cross-site form cannot send this content type, so
  // the endpoint needs no separate CSRF token.
  const contentType = requestHeader(req, 'content-type') ?? ''
  if (!contentType.toLowerCase().includes('application/json')) {
    sendJson(res, 415, { ok: false, code: 'json-required', error: messages.requestRejected })
    return
  }
  if (!sameSiteFetch(req)) {
    sendJson(res, 403, { ok: false, code: 'cross-site', error: messages.requestRejected })
    return
  }

  const verdict = loginRateLimiter.check(req)
  if (!verdict.allowed) {
    res.setHeader?.('Retry-After', String(verdict.retryAfterSeconds))
    sendJson(res, 429, {
      ok: false,
      code: 'rate-limited',
      retryAfter: verdict.retryAfterSeconds,
      error: messages.lockedOut(verdict.retryAfterSeconds)
    })
    return
  }

  void readBody(req, res, MAX_PASSWORD_BODY_BYTES).then((body) => {
    if (body === undefined) return
    let payload: { oldPassword?: unknown; newPassword?: unknown }
    try {
      payload = JSON.parse(body.toString()) as { oldPassword?: unknown; newPassword?: unknown }
    } catch {
      sendJson(res, 400, { ok: false, code: 'invalid-json', error: messages.requestRejected })
      return
    }
    const oldPassword = typeof payload.oldPassword === 'string' ? payload.oldPassword : ''
    const newPassword = typeof payload.newPassword === 'string' ? payload.newPassword : ''
    if (oldPassword === '' || newPassword === '') {
      sendJson(res, 400, { ok: false, code: 'missing-field', error: messages.passwordRequired })
      return
    }
    if (newPassword.trim().length < MIN_PASSWORD_LENGTH) {
      sendJson(res, 400, {
        ok: false,
        code: 'too-short',
        error: messages.passwordTooShort(MIN_PASSWORD_LENGTH)
      })
      return
    }

    const result = changePassword(oldPassword, newPassword)
    if (!result.ok) {
      if (result.reason === 'wrong-password') loginRateLimiter.recordFailure(req)
      sendJson(res, 401, {
        ok: false,
        code: result.reason,
        error: result.reason === 'too-short'
          ? messages.passwordTooShort(MIN_PASSWORD_LENGTH)
          : messages.wrongPassword
      })
      return
    }
    loginRateLimiter.recordSuccess(req)
    // The store rotated its secret, so the caller's old cookie is dead too:
    // hand it a fresh one and keep it signed in.
    const session = issueSession()
    sendJson(
      res,
      200,
      { ok: true, username: result.username },
      [
        sessionCookie(
          SESSION_COOKIE,
          session.value,
          cookieMaxAge(session.expiresAt),
          isSecureRequest(ctx, req)
        )
      ]
    )
  })
}

/**
 * Clear the plugin session and any upstream native browser-auth cookies the
 * request carries, so "logout" cannot leave a 30-day dsh cookie behind.
 *
 * POST is the documented method. GET still works when the request is same-site
 * (an old bookmark, or a link rendered by the SPA), but a cross-site GET — the
 * only way another page could force a logout — is refused.
 */
function handleLogoutRoute(ctx: any, req: any, res: any): void {
  if (req.method !== 'POST' && !(req.method === 'GET' && sameSiteFetch(req))) {
    res.writeHead(405, { 'Cache-Control': 'no-store', Allow: 'POST' })
    res.end()
    return
  }
  const secure = isSecureRequest(ctx, req)
  const cookies = [sessionCookie(SESSION_COOKIE, '', 0, secure)]
  const header = requestHeader(req, 'cookie')
  if (header) {
    const seen = new Set([SESSION_COOKIE])
    for (const segment of header.split(';')) {
      const at = segment.indexOf('=')
      if (at === -1) continue
      const name = segment.slice(0, at).trim()
      if (!name.startsWith('dsh-auth-') || seen.has(name)) continue
      seen.add(name)
      cookies.push(sessionCookie(name, '', 0, secure))
    }
  }
  // From /_auth/logout (or /ui/_auth/logout) `login` resolves to the
  // sibling /_auth/login (or /ui/_auth/login); `./_auth/login` would
  // duplicate the /_auth/ segment.
  res.writeHead(302, {
    'Set-Cookie': cookies,
    'Cache-Control': 'no-store',
    'Location': LOGOUT_LOCATION
  })
  res.end()
}

/**
 * Which connection surface the running dsh exposes, as reported by
 * {@link installConnectionAuth}.
 */
export interface ConnectionAuthInstallation {
  /** `provider`: 0.3.0 credentials registry; `legacy`: 0.2.x method patches. */
  mode: 'provider' | 'legacy'
  /**
   * 0.3.0: true when a Provider was registered, false when
   * `DSH_AUTH_REQUIRE_SESSION` wrapped `authenticate` instead.
   */
  providerRegistered: boolean
  /** 0.2.x: the original bound methods, for tests and diagnostics. */
  origAuthorizeIndex?: (req: any, res: any) => boolean
  origRequestRejection?: (req: any) => number | undefined
}

/**
 * Layer the plugin session onto the connection auth gate.
 *
 * dsh 0.3.0 removed `connection.admit`'s HTTP call sites: the webserver now
 * resolves each route's `auth` policy and asks `connection.authentication`,
 * whose Providers verify the presented credential. This plugin therefore
 * registers a Provider that accepts its own `dsh_session` cookie as the process
 * owner's Peer, and leaves the native launch-token / signed-cookie Provider
 * untouched.
 *
 * dsh 0.2.1–0.2.2 had no such registry: `/api` and upgrades went through
 * `connection.admit`, and the SPA index through `connection.authorizeIndex`.
 * Both surfaces are still patched in place, and the 0.2.x pair does not hand
 * `authorizeIndex` the same request — 0.2.1 passes node:http, 0.2.2's
 * frontend-static fallback passes a Fetch `Request` — so every header read goes
 * through {@link requestHeader}.
 *
 * With `DSH_AUTH_REQUIRE_SESSION` on the fall-through disappears. On 0.2.x the
 * `admit` / `requestRejection` wrapper decides before the native gate; on
 * 0.3.0 a Provider cannot exclude Providers registered before it, so the
 * decision point itself is wrapped instead.
 *
 * The Host/Origin fence still applies either way: 0.2.x enforces it inside
 * `admit` (and in the plugin's own login route), while 0.3.0 checks the source
 * before any credential Provider runs.
 * @param conn the connection service instance.
 * @param options optional `validateSession` / `inspectSession` / `ctx` overrides (tests).
 * @returns the detected surface and, on 0.2.x, the original bound methods.
 */
export function installConnectionAuth(
  conn: ConnectionLike | undefined,
  options: AuthOptions = {}
): ConnectionAuthInstallation {
  const validate = options.validateSession ?? validateSession
  const registry = authenticationRegistry(conn, options.ctx)
  if (registry !== undefined) {
    if (conn === undefined || conn === null) {
      throw new Error('reverse-proxy-fix: ctx.connection auth gate not found; dsh version mismatch')
    }
    return installAuthenticationProvider(conn, registry, validate)
  }
  return installLegacyConnectionAuth(conn, options)
}

/**
 * Locate the 0.3.0 credential registry without tripping cordis' service proxy.
 *
 * `connection.authentication` is a *nested service*: reading it off the
 * connection service object is the same as `ctx['connection.authentication']`,
 * which cordis refuses ("cannot get property … without inject") unless the
 * calling plugin declares it. Declaring it in `inject` is not an option — the
 * service does not exist on 0.2.x, so the plugin would never activate there.
 * `ctx.get(name)` reads the registry directly, without injection, and returns
 * `undefined` when this dsh does not have it.
 *
 * The direct read stays as a fallback for hand-built test doubles, which are
 * plain objects rather than service proxies.
 * @param conn the connection service, if any.
 * @param ctx the plugin context (carries the services).
 * @returns the registry, or undefined when this dsh predates it.
 */
function authenticationRegistry(conn: any, ctx: any): AuthenticationRegistryLike | undefined {
  if (typeof ctx?.get === 'function') {
    const provided = ctx.get('connection.authentication')
    if (provided !== undefined && provided !== null && typeof provided.register === 'function') {
      return provided as AuthenticationRegistryLike
    }
  }
  try {
    const candidate = conn?.authentication
    return candidate !== undefined && candidate !== null && typeof candidate.register === 'function'
      ? candidate
      : undefined
  } catch {
    // A real service proxy refuses the nested read; only `ctx.get` reaches it.
    return undefined
  }
}

/**
 * 0.3.0 registration: add the plugin session as one more credential Provider.
 *
 * The Provider answers a live Peer or `undefined`; `undefined` means "not my
 * credential", so the native token Provider keeps working exactly as shipped.
 * @param conn the connection service (supplies `browserPeer`).
 * @param registry the `connection.authentication` registry.
 * @param validate the session validator.
 * @returns the installation record.
 */
function installAuthenticationProvider(
  conn: ConnectionLike,
  registry: AuthenticationRegistryLike,
  validate: (cookieHeader: string | undefined) => boolean
): ConnectionAuthInstallation {
  if (conn.browserPeer === undefined || conn.browserPeer === null) {
    throw new Error('reverse-proxy-fix: connection.browserPeer not found; dsh version mismatch')
  }
  if (requirePluginSession()) {
    // A Provider only adds a credential; it cannot remove the native one. The
    // registry walks Providers in registration order and the token Provider
    // registers first, so the exclusivity switch has to sit on the decision
    // point. This mirrors what the 0.2.x `admit` wrapper did.
    const origAuthenticate = registry.authenticate
    if (typeof origAuthenticate !== 'function') {
      throw new Error('reverse-proxy-fix: connection.authentication decision point not found; dsh version mismatch')
    }
    registry.authenticate = (request: any) =>
      validate(requestHeader(request, 'cookie')) ? { peer: conn.browserPeer } : { rejection: 401 }
    return { mode: 'provider', providerRegistered: false }
  }
  registry.register({
    authenticate: (request: any) =>
      validate(requestHeader(request, 'cookie')) ? conn.browserPeer : undefined
  })
  return { mode: 'provider', providerRegistered: true }
}

/**
 * 0.2.1–0.2.2 registration: wrap the three methods their connection service
 * exposes, in place.
 * @param conn the connection service instance.
 * @param options session validators and the plugin context.
 * @returns the installation record with the original bound methods.
 */
function installLegacyConnectionAuth(
  conn: ConnectionLike | undefined,
  options: AuthOptions
): ConnectionAuthInstallation {
  const authorizeIndex = conn?.authorizeIndex
  const requestRejection = conn?.requestRejection
  if (
    conn === undefined ||
    conn === null ||
    typeof authorizeIndex !== 'function' ||
    typeof requestRejection !== 'function'
  ) {
    throw new Error('reverse-proxy-fix: ctx.connection auth gate not found; dsh version mismatch')
  }
  const validate = options.validateSession ?? validateSession
  const inspect = options.inspectSession ?? inspectSession
  const sessionOnly = requirePluginSession()
  const origAuthorizeIndex = authorizeIndex.bind(conn)
  const origRequestRejection = requestRejection.bind(conn)

  if (typeof conn.admit === 'function') {
    if (!conn.browserPeer) {
      throw new Error('reverse-proxy-fix: connection.browserPeer not found; dsh version mismatch')
    }
    const origAdmit = conn.admit.bind(conn)
    conn.admit = (req: any) => {
      let trusted = true
      try {
        trusted = typeof conn.isTrusted !== 'function' || conn.isTrusted(req)
      } catch {
        trusted = false
      }
      if (trusted && validate(requestHeader(req, 'cookie'))) return { peer: conn.browserPeer }
      if (sessionOnly) return { rejection: 401 }
      return origAdmit(req)
    }
  } else {
    // 0.1.x compatibility: `/api` was gated by requestRejection there.
    conn.requestRejection = (req: any) => {
      if (validate(requestHeader(req, 'cookie'))) return undefined
      if (sessionOnly) return 401
      return origRequestRejection(req)
    }
  }

  conn.authorizeIndex = (req: any, res: any) => {
    const cookie = requestHeader(req, 'cookie')
    if (validate(cookie)) {
      // A page load is the one place the gate has a response object, so it is
      // also a free renewal point for browsers that never run the heartbeat
      // (JS disabled, or an index rendered by another deployment).
      const info = inspect(cookie)
      if (info !== undefined) renewOnIndex(options.ctx, req, res, info)
      return true
    }
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://dsh.invalid')
    } catch {
      url = new URL('/', 'http://dsh.invalid')
    }
    if (sessionOnly) {
      redirectToLogin(res)
      return false
    }
    if (url.searchParams.has('token')) return origAuthorizeIndex(req, res)
    if (origRequestRejection(req) === undefined) return true
    redirectToLogin(res)
    return false
  }

  return { mode: 'legacy', providerRegistered: false, origAuthorizeIndex, origRequestRejection }
}

/**
 * Paths that render the SPA document and therefore need the session gate.
 *
 * dsh's frontend-static fallback (0.2.2 and 0.3.0 alike) answers exactly the
 * root and `index.html` with the document; every other path is an asset, a
 * registered route, or a 404.
 * @param pathname the request path.
 * @returns true for the two document paths.
 */
export function isIndexPath(pathname: string): boolean {
  return pathname === '/' || pathname === '/index.html'
}

/** Answer an unauthenticated document request with the login redirect. */
function redirectToLogin(res: any): void {
  if (res === undefined || res === null) return
  if (res.headersSent === true) return
  try {
    res.writeHead(302, { 'Cache-Control': 'no-store', 'Location': INDEX_LOGIN_LOCATION })
    res.end()
  } catch {
    // The carrier already answered; leave its refusal in place.
  }
}

/**
 * What the native gate says about a request the plugin session did not cover.
 *
 * `allow` means a launch token or native cookie is present, so the document
 * should render; `forbidden` means the Host/Origin fence refused it and dsh's
 * own 403 is more accurate than a login redirect; `deny` is the case the login
 * page exists for.
 *
 * `connection.admit` is asked first because it applies the source fence before
 * the credential chain: an untrusted authority comes back as a 403 without
 * reaching any Provider, which is the only way to tell "wrong host" from
 * "not signed in". On 0.3.0 that call throws once the fence has passed, because
 * `admit` then reads `this.authentication` — a nested service a plugin fiber
 * may not touch without declaring it in `inject`, and declaring it would
 * deadlock every 0.2.x profile. The registry is therefore read through
 * `ctx.get('connection.authentication')` instead, which needs no injection.
 * @param ctx the plugin context (carries `connection` and its registry).
 * @param req the incoming request.
 * @returns the native verdict.
 */
export function nativeAdmission(ctx: any, req: any): 'allow' | 'deny' | 'forbidden' {
  const conn = ctx?.get?.('connection')
  try {
    if (typeof conn?.admit === 'function') {
      const result = conn.admit(req) as PeerAdmissionLike | undefined
      if (result === undefined || result === null || result.peer !== undefined) return 'allow'
      return result.rejection === 403 ? 'forbidden' : 'deny'
    }
    if (typeof conn?.requestRejection === 'function') {
      const rejection = conn.requestRejection(req) as number | undefined
      if (rejection === undefined) return 'allow'
      return rejection === 403 ? 'forbidden' : 'deny'
    }
  } catch {
    // The fence passed; `admit` could not reach the registry from this fiber.
    return registryAdmission(ctx, req)
  }
  return registryAdmission(ctx, req)
}

/**
 * Ask the 0.3.0 credential registry directly, without the source fence.
 *
 * The verdict only decides login-redirect versus pass-through; the stock
 * admission still runs afterwards and re-applies the fence, so a request this
 * calls `allow` cannot reach a route the fence would refuse.
 * @param ctx the plugin context.
 * @param req the incoming request.
 * @returns the credential verdict, or `allow` when this dsh has no registry.
 */
function registryAdmission(ctx: any, req: any): 'allow' | 'deny' {
  let registry: any
  try {
    registry = ctx?.get?.('connection.authentication')
  } catch {
    registry = undefined
  }
  if (registry === undefined || registry === null || typeof registry.authenticate !== 'function') return 'allow'
  try {
    const result = registry.authenticate(req) as PeerAdmissionLike | undefined
    return result !== undefined && result !== null && result.peer !== undefined ? 'allow' : 'deny'
  } catch {
    return 'allow'
  }
}

/**
 * The 0.3.0 document gate, installed on `webserver/request`.
 *
 * 0.3.0 deleted `connection.authorizeIndex`, and its replacement — the
 * synchronous `webserver/authorize` decision — can only allow or deny a
 * request; it cannot write the 302 that sends a browser to the login page. The
 * `webserver/request` waterfall runs before route selection and hands the
 * listener a real `ServerResponse`, so the redirect lives here. A session that
 * is valid is renewed on the page load and passed on; the stock gate then
 * admits it through the Provider registered by
 * {@link installAuthenticationProvider}.
 *
 * The source fence is checked first: a request whose Host is not this
 * deployment's authority keeps dsh's 403 rather than being redirected to a
 * login page it could never complete. Only the allow/deny split is ours — the
 * plugin never decides that an untrusted authority is legitimate.
 * @param ctx the plugin context (reads `connection` for the native fall-through).
 * @param options session validators (tests).
 * @returns the waterfall listener.
 */
export function createIndexGate(
  ctx: any,
  options: AuthOptions = {}
): (req: any, res: any, next: () => Promise<void>) => Promise<void> {
  const validate = options.validateSession ?? validateSession
  const inspect = options.inspectSession ?? inspectSession
  return async function indexGate(req: any, res: any, next: () => Promise<void>): Promise<void> {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
    if (method !== 'GET' && method !== 'HEAD') return next()
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://dsh.invalid')
    } catch {
      return next()
    }
    if (!isIndexPath(url.pathname)) return next()

    const cookie = requestHeader(req, 'cookie')
    // The source fence answers first, exactly as it does for every other
    // route: an undeclared authority gets dsh's own 403 instead of a login
    // page it could never sign in to. This also keeps 403 and 302 apart in
    // session-only mode, where no credential is consulted at all.
    const native = nativeAdmission(ctx, req)
    if (native === 'forbidden') return next()
    if (validate(cookie)) {
      const info = inspect(cookie)
      if (info !== undefined) renewOnIndex(ctx, req, res, info)
      return next()
    }
    if (requirePluginSession()) {
      redirectToLogin(res)
      return
    }
    // A launch-token URL is the native bootstrap. The Token row consumes it in
    // its own earlier listener; passing it on keeps that flow intact.
    if (url.searchParams.has('token')) return next()
    if (native === 'allow') return next()
    redirectToLogin(res)
  }
}

/**
 * Put later-registered webserver routes behind the plugin session.
 *
 * Opt-in, because it reaches into the harness's route tables. Two pieces:
 * routes registered after activation are wrapped on the way in, and routes
 * that already exist (another plugin may have won the activation race) are
 * wrapped in place. Both route currencies are covered — node:http handler
 * routes, and the Fetch `Response` resources dsh 0.2.2 may register instead —
 * while only exact/prefix/upgrade routes are touched: the fallback seat serves
 * the SPA shell and its static assets, and the shell is already gated by
 * `authorizeIndex` (0.2.x) or the request-level document gate (0.3.0).
 * @param ctx the plugin context (for `webServer`).
 * @param isPublicRoute paths that must stay reachable without a session.
 * @returns a cleanup function that restores the original registration methods.
 */
function guardOtherRoutes(ctx: any, isPublicRoute: (path: string) => boolean): () => void {
  const webserver = ctx.webServer
  /**
   * Wrap a webserver *resource* route. dsh 0.2.2 routes may answer with a Fetch
   * `Response` instead of owning a node:http response, so they cannot be
   * guarded through `writeHead`; the refusal is expressed in the resource's own
   * currency. An in-process read arrives with the Peer its caller already
   * admitted, so it is left to the resource.
   * @param route the route object to wrap in place.
   * @returns the same route.
   */
  const wrapResource = (route: any): any => {
    if (route === null || typeof route !== 'object') return route
    if (typeof route.path === 'string' && isPublicRoute(route.path)) return route
    if (typeof route.resource !== 'function') return route
    const resource = route.resource
    route.resource = (request: any, peer: unknown) => {
      if (peer !== undefined || validateSession(requestHeader(request, 'cookie'))) {
        return resource(request, peer)
      }
      const isNavigation =
        (request.method === 'GET' || request.method === 'HEAD') &&
        String(requestHeader(request, 'accept') ?? '').includes('text/html')
      if (isNavigation) {
        return new Response(null, {
          status: 302,
          headers: { 'Cache-Control': 'no-store', Location: '/_auth/login' }
        })
      }
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
      })
    }
    return route
  }

  const wrap = (route: any): any => {
    if (route === null || typeof route !== 'object') return route
    if (typeof route.path === 'string' && isPublicRoute(route.path)) return route
    if (typeof route.resource === 'function') return wrapResource(route)
    if (typeof route.handler !== 'function') return route
    const handler = route.handler
    route.handler = function guarded(req: any, res: any) {
      if (validateSession(requestHeader(req, 'cookie'))) return handler(req, res)
      const isNavigation =
        (req.method === 'GET' || req.method === 'HEAD') &&
        String(requestHeader(req, 'accept') ?? '').includes('text/html')
      if (isNavigation) {
        res.writeHead(302, { 'Cache-Control': 'no-store', Location: '/_auth/login' })
        res.end()
        return undefined
      }
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return undefined
    }
    return route
  }

  const wrapUpgrade = (route: any): any => {
    if (route === null || typeof route !== 'object') return route
    if (typeof route.path === 'string' && isPublicRoute(route.path)) return route
    if (typeof route.handler !== 'function') return route
    const handler = route.handler
    route.handler = (req: any, socket: any, head: any) => {
      if (!validateSession(requestHeader(req, 'cookie'))) {
        socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
        return undefined
      }
      return handler(req, socket, head)
    }
    return route
  }

  const tables = webserver as unknown as {
    exact?: Map<string, any>
    prefixes?: Map<string, any>
    upgrades?: Map<string, any>
  }
  for (const route of tables.exact?.values() ?? []) wrap(route)
  for (const route of tables.prefixes?.values() ?? []) wrap(route)
  for (const route of tables.upgrades?.values() ?? []) wrapUpgrade(route)

  const origRegister = webserver.register.bind(webserver)
  const origRegisterUpgrade = webserver.registerUpgrade?.bind(webserver)
  webserver.register = (route: any) => origRegister(wrap(route))
  if (origRegisterUpgrade !== undefined) {
    webserver.registerUpgrade = (route: any) => origRegisterUpgrade(wrapUpgrade(route))
  }
  return () => {
    webserver.register = origRegister
    if (origRegisterUpgrade !== undefined) webserver.registerUpgrade = origRegisterUpgrade
  }
}

/**
 * Paths that are unauthenticated by design or already gated by dsh itself.
 *
 * `/api` (and its prefix) passes the connection credential gate —
 * `admit` on 0.2.x, `connection.authentication` on 0.3.0 — the index passes
 * `authorizeIndex` or the request-level document gate, `/connect` is the
 * upstream launch-token exchange, and `/plugins` serves the client module
 * bundles the page needs before any session exists. Reporting them as
 * "uncovered" would bury the routes that genuinely are.
 * @param path a registered route path.
 * @returns true when the path must not appear in the diagnostic.
 */
export function inherentlyCoveredPath(path: string): boolean {
  const bare = path.replace(/\*$/, '')
  return (
    bare === '/api' ||
    bare.startsWith('/api/') ||
    bare === '/connect' ||
    bare === '/plugins' ||
    bare.startsWith('/plugins/')
  )
}

/**
 * Report the routes the plugin session does not cover.
 *
 * dsh's own admission gate covers `/api`, upgrades and the index; a route
 * another plugin registers on the webserver directly is outside it. Listing
 * them at startup turns "only install plugins you trust" from a README
 * sentence into something an operator can actually check.
 * @param ctx the plugin context.
 * @param isPublicRoute paths the plugin itself owns.
 * @returns the uncovered paths (also logged).
 */
export function reportUncoveredRoutes(ctx: any, isPublicRoute: (path: string) => boolean): string[] {
  const tables = (ctx.webServer ?? {}) as unknown as {
    exact?: Map<string, { path?: unknown }>
    prefixes?: Map<string, { path?: unknown }>
  }
  const uncovered: string[] = []
  for (const route of tables.exact?.values() ?? []) {
    if (typeof route.path !== 'string') continue
    if (isPublicRoute(route.path) || inherentlyCoveredPath(route.path)) continue
    uncovered.push(route.path)
  }
  for (const route of tables.prefixes?.values() ?? []) {
    if (typeof route.path !== 'string') continue
    if (isPublicRoute(route.path) || inherentlyCoveredPath(route.path)) continue
    uncovered.push(`${route.path}*`)
  }
  if (uncovered.length > 0) {
    console.warn(
      `[reverse-proxy-fix] ${uncovered.length} webserver route(s) are outside the plugin session gate: ${uncovered.join(', ')}`
    )
    console.warn(
      '[reverse-proxy-fix] set DSH_AUTH_PROTECT_ROUTES=1 to guard them, or only install plugins you trust'
    )
  }
  return uncovered
}

/**
 * Browser-side heartbeat: renews the session while the user is actually
 * working, so a long-lived SPA tab keeps the cookie sliding instead of
 * expiring mid-session.
 *
 * `new URL('_auth/renew', location.href)` mirrors the relative-URL strategy of
 * the login form: `/` resolves to `/_auth/renew`, `/ui/` to `/ui/_auth/renew`,
 * which a prefix-stripping proxy maps back to the route.
 */
function renewalScript(policy: SessionPolicy): string {
  // Never tighter than a minute: the server throttles anyway, and a tiny
  // interval would just add requests.
  const step = Math.max(60 * 1000, Math.round(policy.renew))
  return `;(function(){var step=${step};var lastInput=Date.now(),lastRenew=0;function mark(){lastInput=Date.now();}['pointerdown','keydown','touchstart'].forEach(function(t){addEventListener(t,mark,{passive:true,capture:true});});function renew(){if(document.visibilityState==='hidden')return;if(lastInput<=lastRenew)return;lastRenew=Date.now();try{fetch(new URL('_auth/renew',location.href),{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'x-dsh-renew':'1'}}).catch(function(){});}catch(e){}}setInterval(renew,step);})();`
}

/** Index injections shared by every deployment. */
function indexInjections(policy: SessionPolicy): Array<{ kind: string; placement: string; text: string }> {
  return [
    {
      kind: 'script',
      placement: 'head',
      // dsh computes connection.isLoopback from globalThis.__DSH_TRANSPORT__
      // (ownsHost) or the page hostname. ownsHost is an unused hook that dsh
      // never populates, so a public-IP deployment reads as non-loopback and
      // loses host-side settings persistence plus file-open. Set ownsHost so
      // authenticated public access behaves like loopback.
      text: `globalThis.__DSH_TRANSPORT__=Object.assign({},globalThis.__DSH_TRANSPORT__,{ownsHost:true});`
    },
    {
      kind: 'script',
      placement: 'head',
      // Web Crypto's randomUUID is absent on plain-HTTP origins. Several RPC
      // paths mint request ids with it, so every API call fails without this
      // shim. Prefer getRandomValues when present; keep a Math.random fallback
      // for the rare engine that has no Web Crypto at all.
      text: `;(function(){var c=typeof crypto!=='undefined'?crypto:undefined;if(!c){try{c=globalThis.crypto={};}catch(e){return;}}if(typeof c.randomUUID==='function')return;c.randomUUID=function(){var b;if(typeof c.getRandomValues==='function'){b=c.getRandomValues(new Uint8Array(16));}else{b=new Uint8Array(16);for(var i=0;i<16;i++)b[i]=Math.floor(Math.random()*256);}b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;var h='';for(var i=0;i<16;i++){if(i===4||i===6||i===8||i===10)h+='-';var x=b[i].toString(16);h+=x.length<2?'0'+x:x;}return h;};})();`
    },
    {
      kind: 'script',
      placement: 'body',
      // Sliding renewal: only fires while the tab is visible AND the user has
      // touched it since the previous tick, so an open-but-unattended tab
      // still idles out. The server decides whether a renewal is due.
      text: renewalScript(policy)
    }
  ]
}

/** Paths the plugin itself owns; they must stay reachable without a session. */
function pluginPath(path: string): boolean {
  return (
    path === '/_auth/login' ||
    path === '/_auth/logout' ||
    path === RENEW_PATH ||
    path === PASSWORD_PATH ||
    // Upstream's DeepSeek-account OAuth callback arrives as a cross-site
    // navigation and must not be swallowed by a login wall.
    path === '/oauth/callback'
  )
}

/** Print the one-time first-run password so the operator cannot miss it. */
function announceBootstrap(result: ReturnType<typeof ensureCredentials>): void {
  if (result.status === 'generated') {
    const bar = '='.repeat(72)
    console.log(`\n${bar}`)
    console.log('[reverse-proxy-fix] No DSH_AUTH_PASS configured: generated an administrator password.')
    console.log(`[reverse-proxy-fix]   username: ${result.username}`)
    console.log(`[reverse-proxy-fix]   password: ${result.generatedPassword}`)
    console.log(`[reverse-proxy-fix]   also saved in: ${result.initialPasswordFile}`)
    console.log('[reverse-proxy-fix] Change it under Settings -> Auth, or run:')
    console.log('[reverse-proxy-fix]   dsh --profile web auth-reset')
    console.log(`${bar}\n`)
    return
  }
  if (result.status === 'seeded') {
    console.warn(
      '[reverse-proxy-fix] Imported the administrator account from DSH_AUTH_USER/DSH_AUTH_PASS into the credential file.'
    )
    console.warn(
      '[reverse-proxy-fix] Remove those variables and rotate the password under Settings -> Auth (environment variables are readable by other local users).'
    )
    return
  }
  if (result.envIgnored) {
    console.warn(
      '[reverse-proxy-fix] DSH_AUTH_PASS is set but ignored: the stored credential file wins. Use Settings -> Auth or `dsh --profile web auth-reset` to change the password.'
    )
  }
}

export function apply(ctx: any): void {
  console.log('[reverse-proxy-fix] Adapting to dsh 0.2.1-0.3.0 browser auth...')

  const webServer = ctx.webServer
  // Resolve the sliding-renewal policy once so a malformed override fails at
  // startup instead of weakening the session silently per request.
  const policy = getSessionPolicy()
  // Same fail-fast treatment for a mistyped DSH_AUTH_LANG.
  configuredLocale()
  // First activation creates the credential file (random password when the
  // environment carries none) and normalizes its permissions.
  const bootstrap = ensureCredentials()
  announceBootstrap(bootstrap)

  // ── Public login / logout / renew routes (no session required) ───────────
  // Registered as ordinary webserver routes so they sit ahead of the SPA
  // fallback. `auth: 'anonymous'` is what keeps them reachable on dsh 0.3.0,
  // where every route defaults to `required` and would otherwise be answered
  // with a 401 by the connection gate before the handler runs. The source
  // fence still applies to anonymous routes there, and the handlers validate
  // their own credentials.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/_auth/login',
    auth: 'anonymous',
    handler: (req: any, res: any) => handleLoginRoute(ctx, req, res)
  }), 'reverse-proxy-fix: /_auth/login route')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/_auth/logout',
    auth: 'anonymous',
    handler: (req: any, res: any) => handleLogoutRoute(ctx, req, res)
  }), 'reverse-proxy-fix: /_auth/logout route')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: RENEW_PATH,
    auth: 'anonymous',
    handler: (req: any, res: any) => handleRenewRoute(ctx, req, res)
  }), 'reverse-proxy-fix: /_auth/renew route')

  // Session-authenticated password change for the settings panel. Anonymous at
  // the webserver layer because the plugin session, not the native token, is
  // the credential it accepts; the handler answers 401 `session-required`.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: PASSWORD_PATH,
    auth: 'anonymous',
    handler: (req: any, res: any) => handlePasswordRoute(ctx, req, res)
  }), 'reverse-proxy-fix: /_auth/password route')

  // ── Drive the connection auth gate with the plugin session ───────────────
  // A valid session is admitted as the owner browser peer; otherwise the
  // native token / cookie flow runs unchanged. On 0.2.x that is a method
  // patch; on 0.3.0 it is a Provider in connection.authentication, because the
  // webserver now resolves route `auth` before any handler runs.
  const conn = ctx.get('connection')
  const installation = installConnectionAuth(conn, { ctx })

  // ── 0.3.0 document gate ──────────────────────────────────────────────────
  // connection.authorizeIndex is gone, and webserver/authorize cannot write a
  // redirect, so the login wall for `/` lives in the request waterfall. The
  // 0.2.x line keeps its authorizeIndex gate and needs no listener.
  if (installation.mode === 'provider') {
    ctx.on('webserver/request', createIndexGate(ctx, { ctx }))
  }

  // ── Third-party routes: guarded only when asked, always reported ─────────
  if (protectOtherRoutes()) {
    ctx.effect(
      () => guardOtherRoutes(ctx, pluginPath),
      'reverse-proxy-fix: guard third-party routes'
    )
  } else {
    // Other plugins activate around us, so report on the next tick.
    setImmediate(() => {
      try {
        reportUncoveredRoutes(ctx, pluginPath)
      } catch {
        // Diagnostics must never take the web server down.
      }
    })
  }

  // ── Browser-side polyfills + renewal heartbeat, injected into the index ──
  ctx.on('webserver/index-inject', (table: any[]) => {
    table.push(...indexInjections(policy))
  })

  const hours = Number((policy.idle / 3600000).toFixed(2))
  const days = policy.absolute === 0 ? 'unlimited' : `${Number((policy.absolute / 86400000).toFixed(2))}d`
  const renewMinutes = Number((policy.renew / 60000).toFixed(2))
  const gate = installation.mode === 'legacy'
    ? 'legacy-methods'
    : installation.providerRegistered ? 'provider' : 'provider+session-only'
  console.log(
    `[reverse-proxy-fix] Plugin session auth + polyfills installed (user ${getUsername()}, gate ${gate}, idle ${hours}h, max ${days}, renew ${renewMinutes}m, session-only ${requirePluginSession() ? 'on' : 'off'})`
  )
}
