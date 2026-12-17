/**
 * Host-half session snapshot: what the guest is handed back on the next run.
 *
 * The invariant these tests protect is the one a live run got wrong: the host
 * process has no Electron session API, so the restore route answers `ok: false`
 * while the site storage it ships is still the login. Anything that reads this
 * route must use that payload, and nothing may overwrite it with a page that
 * merely looks signed out.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  adoptLegacySessionFile, applyGuestSessionHost, backupFile, captureCookies, legacySessionFile, readRestorableSnapshot, readSnapshot,
  restoreCookies, setElectronLoader, setSessionFile,
  writeSnapshot, type ElectronLike, type SessionSnapshot, type StoredCookie,
} from '../src/host/guest-session'
import type { HostSessionPeer, WebServerRoute } from '../src/host/http-util'
import { BROWSER_API } from '../src/shared/browser-protocol'

/** A partition and lease exactly as the shell mints them. */
const PARTITION = 'dsh-sidebar-browser-0123456789abcdef'
const LEASE = '12345678-1234-4123-8123-123456789abc'
const ORIGIN = 'https://chat.deepseek.com'
/** The authenticated owner host session a DSH 0.3 web route receives. */
const OWNER: HostSessionPeer = { id: 'host-session-1', principal: { kind: 'owner' }, signal: { aborted: false } }
/** A guest reservation announcement. */
const BIND = { partition: PARTITION, lease: LEASE }
/** A restore request carrying the reader's explicit consent. */
const RESTORE = { partition: PARTITION, lease: LEASE, consent: true }
/** A save request carrying consent and the official document origin. */
const SAVE = { partition: PARTITION, lease: LEASE, consent: true, origin: ORIGIN }
const TOKEN: [string, string] = ['userToken', '{"value":"synthetic-login","__version":"0"}']
const SIGNED_OUT: [string, string] = ['userToken', '{"value":null,"__version":"0"}']

let root = ''

function snapshotPath(): string { return join(root, 'session.json') }

/** A snapshot that carries a login, as the guest hands it over. */
function savedLogin(): SessionSnapshot {
  return { version: 1, savedAt: '2026-10-09T00:00:00.000Z', cookies: [], storage: [TOKEN], cookie: 'smidV2=synthetic' }
}

function request(method: string, body: unknown, address = '127.0.0.1'): IncomingMessage {
  const stream = Readable.from([Buffer.from(JSON.stringify(body))])
  const fake = stream as unknown as { method: string; socket: { remoteAddress: string } }
  fake.method = method
  fake.socket = { remoteAddress: address }
  return stream as unknown as IncomingMessage
}

function response(): { res: ServerResponse; status: () => number; body: () => Record<string, unknown> } {
  let status = 0
  let text = ''
  const res = {
    writableEnded: false,
    writeHead(code: number): unknown { status = code; return res },
    end(chunk?: string): unknown { text = chunk ?? ''; res.writableEnded = true; return res },
  }
  return {
    res: res as unknown as ServerResponse,
    status: () => status,
    // A route that answers without a body (405) still has to be inspectable.
    body: () => (text === '' ? {} : JSON.parse(text) as Record<string, unknown>),
  }
}

/** Collect the routes the plugin registers on the Host web server. */
function routesOf(connection?: unknown): Map<string, WebServerRoute> {
  const routes = new Map<string, WebServerRoute>()
  const webServer = {
    register(route: WebServerRoute): () => void {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
  }
  const ctx = {
    get: (name: string) => (name === 'webServer' ? webServer : name === 'connection' ? connection : undefined),
    effect: (install: () => () => void) => { install() },
  } as unknown as Context
  applyGuestSessionHost(ctx)
  return routes
}

/** Bind the guest reservation to the host session as the client does on acquire. */
async function boundRoutes(connection?: unknown, peer: HostSessionPeer | null = OWNER): Promise<Map<string, WebServerRoute>> {
  const routes = routesOf(connection)
  const result = await call(routes.get(BROWSER_API.sessionBind)!, 'POST', BIND, '127.0.0.1', peer)
  expect(result.status).toBe(200)
  expect(result.body.ok).toBe(true)
  return routes
}

async function call(
  route: WebServerRoute,
  method: string,
  body: unknown,
  address = '127.0.0.1',
  peer: HostSessionPeer | null = OWNER,
): Promise<{
  status: number
  body: Record<string, unknown>
}> {
  const res = response()
  await route.handler(request(method, body, address), res.res, peer ?? undefined)
  return { status: res.status(), body: res.body() }
}

/** Loader standing in for the harness utility process, which reaches no Electron. */
function withoutElectron(): void {
  setElectronLoader(() => { throw new Error('dsh-webchat-bridge-plus: this process exposes no Electron session API') })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dshcb-session-'))
  setSessionFile(snapshotPath())
  withoutElectron()
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('guest session routes', () => {
  it('adopts the pre-rename saved login so an upgrade does not sign the reader out', () => {
    // The legacy snapshot lives under the old directory name, which the rename
    // no longer reads. The website login is the one thing here a reader cannot
    // cheaply recreate, so it has to be carried across.
    writeSnapshot(legacySessionFile(), savedLogin())
    expect(readSnapshot(snapshotPath())).toBeNull()

    expect(adoptLegacySessionFile()).toBe(true)

    const adopted = readSnapshot(snapshotPath())
    expect(adopted?.cookie).toBe('smidV2=synthetic')
    expect(adopted?.storage).toEqual([TOKEN])
    // The legacy file stays put, so a downgrade still finds its login.
    expect(readSnapshot(legacySessionFile())?.cookie).toBe('smidV2=synthetic')
  })

  it('never lets a stale legacy login shadow a newer saved one', () => {
    writeSnapshot(legacySessionFile(), savedLogin())
    const newer: SessionSnapshot = { ...savedLogin(), cookie: 'smidV2=newer', savedAt: '2026-12-01T00:00:00.000Z' }
    writeSnapshot(snapshotPath(), newer)

    expect(adoptLegacySessionFile()).toBe(false)
    expect(readSnapshot(snapshotPath())?.cookie).toBe('smidV2=newer')
  })

  it('does nothing when there is no legacy snapshot to adopt', () => {
    expect(adoptLegacySessionFile()).toBe(false)
    expect(readSnapshot(snapshotPath())).toBeNull()
  })

  it('ships the saved storage even though the cookie half cannot run', async () => {
    const routes = await boundRoutes()
    writeSnapshot(snapshotPath(), savedLogin())
    const result = await call(routes.get(BROWSER_API.sessionRestore)!, 'POST', RESTORE)
    // This is the shape a live run produces, and the payload is the login: a
    // client that treats `ok: false` as "nothing to restore" starts signed out
    // on every launch.
    expect(result.status).toBe(200)
    expect(result.body.ok).toBe(false)
    expect(String(result.body.error)).toContain('no Electron session API')
    expect(result.body.storage).toEqual([TOKEN])
    expect(result.body.cookie).toBe('smidV2=synthetic')
  })

  it('refuses a partition the shell never issued', async () => {
    const routes = routesOf()
    expect((await call(routes.get(BROWSER_API.sessionRestore)!, 'POST', { partition: 'persist:mine' })).status).toBe(400)
    expect((await call(routes.get(BROWSER_API.sessionSave)!, 'POST', { partition: '../escape' })).status).toBe(400)
    expect((await call(routes.get(BROWSER_API.sessionSave)!, 'POST', {})).status).toBe(400)
  })

  it('refuses a caller that is not the local frame', async () => {
    const routes = routesOf()
    const remote = await call(routes.get(BROWSER_API.sessionRestore)!, 'POST', RESTORE, '10.0.0.7')
    expect(remote.status).toBe(403)
    expect((await call(routes.get(BROWSER_API.sessionSave)!, 'POST', RESTORE, '10.0.0.7')).status).toBe(403)
  })

  it('answers only POST on every session route', async () => {
    const routes = routesOf()
    const paths = [BROWSER_API.sessionBind, BROWSER_API.sessionRestore, BROWSER_API.sessionSave, BROWSER_API.sessionClear]
    const statuses = await Promise.all(paths.map(path => call(routes.get(path)!, 'GET', {}).then(result => result.status)))
    expect(statuses).toEqual([405, 405, 405, 405])
  })

  it('keeps the previous storage when a save carries none', async () => {
    const routes = await boundRoutes()
    writeSnapshot(snapshotPath(), savedLogin())
    // The unload beacon has no state of its own: it must not erase the login.
    await call(routes.get(BROWSER_API.sessionSave)!, 'POST', SAVE)
    expect(readSnapshot(snapshotPath())?.storage).toEqual([TOKEN])
    expect(readSnapshot(snapshotPath())?.cookie).toBe('smidV2=synthetic')
  })

  it('keeps one previous generation and restores from it when the live file is empty', async () => {
    const routes = await boundRoutes()
    writeSnapshot(snapshotPath(), savedLogin())
    // A page that reports no storage at all replaces the live file…
    await call(routes.get(BROWSER_API.sessionSave)!, 'POST', { ...SAVE, storage: [], cookie: '' })
    expect(readSnapshot(snapshotPath())?.storage).toEqual([])
    // …but the generation before it is still on disk, and the restore route
    // hands that back rather than starting the guest with nothing.
    expect(readSnapshot(backupFile(snapshotPath()))?.storage).toEqual([TOKEN])
    expect(readRestorableSnapshot(snapshotPath())?.storage).toEqual([TOKEN])
    const restored = await call(routes.get(BROWSER_API.sessionRestore)!, 'POST', RESTORE)
    expect(restored.body.storage).toEqual([TOKEN])
  })

  it('does not rotate the backup for identical saves', async () => {
    const routes = await boundRoutes()
    writeSnapshot(snapshotPath(), savedLogin())
    await call(routes.get(BROWSER_API.sessionSave)!, 'POST', { ...SAVE, storage: [SIGNED_OUT], cookie: '' })
    const rotated = readFileSync(backupFile(snapshotPath()), 'utf8')
    expect(JSON.parse(rotated).storage).toEqual([TOKEN])
    // The signed-out page keeps reporting the same thing every timer tick: that
    // must not push the last good login out of the backup slot.
    await call(routes.get(BROWSER_API.sessionSave)!, 'POST', { ...SAVE, storage: [SIGNED_OUT], cookie: '' })
    expect(readFileSync(backupFile(snapshotPath()), 'utf8')).toBe(rotated)
  })

  it('restores only official non-HttpOnly cookies, never HttpOnly ones', async () => {
    const httpOnly: StoredCookie = {
      name: 'ds_session_id', value: 'secret', domain: 'chat.deepseek.com', path: '/', secure: true, httpOnly: true,
    }
    const visible: StoredCookie = {
      name: 'theme', value: 'dark', domain: 'chat.deepseek.com', path: '/', secure: true, httpOnly: false,
    }
    writeSnapshot(snapshotPath(), { ...savedLogin(), cookies: [httpOnly, visible] })
    const set = vi.fn(async () => undefined)
    const electron: ElectronLike = {
      session: { fromPartition: () => ({ cookies: { get: async () => [], set } }) },
    }
    setElectronLoader(async () => electron)
    const routes = await boundRoutes()
    const result = await call(routes.get(BROWSER_API.sessionRestore)!, 'POST', RESTORE)
    expect(result.body.ok).toBe(true)
    expect(result.body.cookies).toBe(1)
    expect(set).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ name: 'theme', httpOnly: false, domain: 'chat.deepseek.com' }))
  })

  it('refuses to hand back a saved login without explicit consent', async () => {
    const routes = await boundRoutes()
    writeSnapshot(snapshotPath(), savedLogin())
    const result = await call(routes.get(BROWSER_API.sessionRestore)!, 'POST', { partition: PARTITION, lease: LEASE })
    expect(result.body.storage).toEqual([])
    expect(result.body.cookie).toBe('')
    expect(String(result.body.error)).toContain('login consent required')
  })

  it('refuses to record a login without explicit consent', async () => {
    const routes = await boundRoutes()
    writeSnapshot(snapshotPath(), savedLogin())
    const result = await call(routes.get(BROWSER_API.sessionSave)!, 'POST', { partition: PARTITION, lease: LEASE, origin: ORIGIN, storage: [['userToken', 'changed']], cookie: 'x=1' })
    expect(result.body.ok).toBe(false)
    expect(readSnapshot(snapshotPath())?.storage).toEqual([TOKEN])
  })

  it('refuses a save from a non-official document origin', async () => {
    const routes = await boundRoutes()
    writeSnapshot(snapshotPath(), savedLogin())
    const result = await call(routes.get(BROWSER_API.sessionSave)!, 'POST', { partition: PARTITION, lease: LEASE, consent: true, origin: 'https://evil.example', storage: [['userToken', 'changed']], cookie: 'x=1' })
    expect(result.status).toBe(400)
    expect(readSnapshot(snapshotPath())?.storage).toEqual([TOKEN])
  })

  it('captures only official-site non-HttpOnly cookies', async () => {
    const get = vi.fn(async () => [
      { name: 'official', value: 'v', domain: 'chat.deepseek.com', path: '/', secure: true, httpOnly: false },
      { name: 'sub', value: 'v', domain: '.deepseek.com', path: '/', secure: true, httpOnly: false },
      { name: 'other', value: 'v', domain: 'example.com', path: '/', secure: true, httpOnly: false },
      { name: 'secret', value: 'v', domain: 'chat.deepseek.com', path: '/', secure: true, httpOnly: true },
    ])
    const captured = await captureCookies({ get, set: vi.fn(async () => undefined) })
    // The query is narrowed to the official site and the filter drops HttpOnly
    // and foreign domains, so no other site's credentials reach the snapshot.
    expect(get).toHaveBeenCalledWith({ url: 'https://chat.deepseek.com/' })
    expect(captured.map(cookie => cookie.name)).toEqual(['official', 'sub'])
    expect(captured.every(cookie => cookie.httpOnly !== true)).toBe(true)
  })

  it('never writes an HttpOnly or foreign cookie back onto the partition', async () => {
    const set = vi.fn(async () => undefined)
    const snapshot: SessionSnapshot = {
      ...savedLogin(),
      cookies: [
        { name: 'a', value: 'v', domain: 'chat.deepseek.com', path: '/', secure: true, httpOnly: true },
        { name: 'b', value: 'v', domain: 'example.com', path: '/', secure: true, httpOnly: false },
        { name: 'c', value: 'v', domain: 'chat.deepseek.com', path: '/', secure: true, httpOnly: false },
      ],
    }
    const restored = await restoreCookies({ get: vi.fn(), set }, snapshot)
    expect(restored).toBe(1)
    expect(set).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ name: 'c', domain: 'chat.deepseek.com' }))
  })
  it('clears both the snapshot and its backup on request', async () => {
    const routes = await boundRoutes()
    writeSnapshot(snapshotPath(), savedLogin())
    // A second different save creates the one-generation backup.
    await call(routes.get(BROWSER_API.sessionSave)!, 'POST', { ...SAVE, storage: [['userToken', '{"value":"newer"}']], cookie: 'smidV2=newer' })
    expect(readSnapshot(snapshotPath())).not.toBeNull()
    expect(readSnapshot(backupFile(snapshotPath()))).not.toBeNull()

    const cleared = await call(routes.get(BROWSER_API.sessionClear)!, 'POST', { partition: PARTITION, lease: LEASE })
    expect(cleared.body.ok).toBe(true)
    expect(readSnapshot(snapshotPath())).toBeNull()
    expect(readSnapshot(backupFile(snapshotPath()))).toBeNull()
  })

  it('clears an empty directory without error', async () => {
    const routes = await boundRoutes()
    const result = await call(routes.get(BROWSER_API.sessionClear)!, 'POST', { partition: PARTITION, lease: LEASE })
    expect(result.status).toBe(200)
    expect(result.body.ok).toBe(true)
  })

  it('answers only POST and never a remote caller on the clear route', async () => {
    const route = routesOf().get(BROWSER_API.sessionClear)!
    expect((await call(route, 'GET', {})).status).toBe(405)
    expect((await call(route, 'POST', { partition: PARTITION, lease: LEASE }, '10.0.0.7')).status).toBe(403)
  })

  // ---- host-session and guest-ownership verification ----

  it('refuses every session route when no host session can vouch for the request', async () => {
    const routes = routesOf()
    const cases: [string, unknown][] = [
      [BROWSER_API.sessionBind, BIND],
      [BROWSER_API.sessionRestore, RESTORE],
      [BROWSER_API.sessionSave, SAVE],
      [BROWSER_API.sessionClear, { partition: PARTITION, lease: LEASE }],
    ]
    const results = await Promise.all(cases.map(([path, body]) =>
      call(routes.get(path)!, 'POST', body, '127.0.0.1', null).then(result => [path, result] as const)))
    for (const [path, result] of results) {
      expect(result.status, path).toBe(401)
      expect(String(result.body.error), path).toContain('host session cannot be verified')
    }
  })

  it('refuses a peer that is not the owner, has ended, or carries no identity', async () => {
    const routes = routesOf()
    const bind = routes.get(BROWSER_API.sessionBind)!
    const notOwner: HostSessionPeer = { id: 'peer-2', principal: { kind: 'device' }, signal: { aborted: false } }
    expect((await call(bind, 'POST', BIND, '127.0.0.1', notOwner)).status).toBe(403)
    const ended: HostSessionPeer = { id: 'peer-3', principal: { kind: 'owner' }, signal: { aborted: true } }
    expect((await call(bind, 'POST', BIND, '127.0.0.1', ended)).status).toBe(401)
    const noId: HostSessionPeer = { principal: { kind: 'owner' }, signal: { aborted: false } }
    expect((await call(bind, 'POST', BIND, '127.0.0.1', noId)).status).toBe(401)
  })

  it('refuses snapshot operations for a guest not bound to this host session', async () => {
    const routes = await boundRoutes()
    writeSnapshot(snapshotPath(), savedLogin())
    // A different host session cannot use the binding announced by the owner.
    const other: HostSessionPeer = { id: 'host-session-2', principal: { kind: 'owner' }, signal: { aborted: false } }
    const otherCases: [string, unknown][] = [
      [BROWSER_API.sessionRestore, RESTORE],
      [BROWSER_API.sessionSave, SAVE],
      [BROWSER_API.sessionClear, { partition: PARTITION, lease: LEASE }],
    ]
    const otherResults = await Promise.all(otherCases.map(([path, body]) =>
      call(routes.get(path)!, 'POST', body, '127.0.0.1', other).then(result => [path, result] as const)))
    for (const [path, result] of otherResults) {
      expect(result.status, path).toBe(403)
      expect(String(result.body.error), path).toContain('not owned by this host session')
    }
    // A valid-looking lease still needs the binding first.
    const fresh = routesOf()
    const freshCases: [string, unknown][] = [
      [BROWSER_API.sessionRestore, RESTORE],
      [BROWSER_API.sessionSave, SAVE],
      [BROWSER_API.sessionClear, { partition: PARTITION, lease: LEASE }],
    ]
    const freshResults = await Promise.all(freshCases.map(([path, body]) =>
      call(fresh.get(path)!, 'POST', body).then(result => [path, result.status] as const)))
    for (const [path, status] of freshResults) expect(status, path).toBe(403)
    // After binding, another lease for the same partition is refused.
    const wrongLease = { ...SAVE, lease: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
    expect((await call(routes.get(BROWSER_API.sessionSave)!, 'POST', wrongLease)).status).toBe(403)
    // And the binding is for one partition, not the pattern.
    const wrongPartition = { ...SAVE, partition: 'dsh-sidebar-browser-ffffffffffffffff' }
    expect((await call(routes.get(BROWSER_API.sessionSave)!, 'POST', wrongPartition)).status).toBe(403)
    // The bound owner's own request still goes through.
    expect((await call(routes.get(BROWSER_API.sessionSave)!, 'POST', SAVE)).status).toBe(200)
  })

  it('rejects a bind for a partition or lease the shell could not have issued', async () => {
    const routes = routesOf()
    const bind = routes.get(BROWSER_API.sessionBind)!
    expect((await call(bind, 'POST', { partition: 'persist:mine', lease: LEASE })).status).toBe(400)
    expect((await call(bind, 'POST', { partition: PARTITION, lease: 'lease-1' })).status).toBe(400)
    expect((await call(bind, 'POST', { partition: PARTITION, lease: 'not-a-uuid' })).status).toBe(400)
    expect((await call(bind, 'POST', { partition: PARTITION })).status).toBe(400)
  })

  it('supports the legacy DSH 0.2 host admission check', async () => {
    let rejection: number | undefined
    const connection = { requestRejection: vi.fn(() => rejection) }
    const routes = await boundRoutes(connection, null)
    writeSnapshot(snapshotPath(), savedLogin())
    const saved = await call(routes.get(BROWSER_API.sessionSave)!, 'POST', SAVE, '127.0.0.1', null)
    expect(saved.status).toBe(200)
    expect(saved.body.ok).toBe(true)
    expect(readSnapshot(snapshotPath())?.storage).toEqual([TOKEN])
    expect(connection.requestRejection).toHaveBeenCalled()

    rejection = 401
    const refused = await call(routes.get(BROWSER_API.sessionSave)!, 'POST', SAVE, '127.0.0.1', null)
    expect(refused.status).toBe(401)
    rejection = 503
    expect((await call(routes.get(BROWSER_API.sessionRestore)!, 'POST', RESTORE, '127.0.0.1', null)).status).toBe(503)
  })

  it('refuses old hosts whose admission check is missing, fails, or answers nonsense', async () => {
    const bind = routesOf().get(BROWSER_API.sessionBind)!
    const missing = await call(bind, 'POST', BIND, '127.0.0.1', null)
    expect(missing.status).toBe(401)
    const throwing = { requestRejection: () => { throw new Error('boom') } }
    expect((await call(routesOf(throwing).get(BROWSER_API.sessionBind)!, 'POST', BIND, '127.0.0.1', null)).status).toBe(403)
    const nonsense = { requestRejection: () => 200 }
    expect((await call(routesOf(nonsense).get(BROWSER_API.sessionBind)!, 'POST', BIND, '127.0.0.1', null)).status).toBe(403)
  })
})
