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
import type { WebServerRoute } from '../src/host/http-util'
import { BROWSER_API } from '../src/shared/browser-protocol'

/** A partition exactly as the shell mints it. */
const PARTITION = 'dsh-sidebar-browser-0123456789abcdef'
const ORIGIN = 'https://chat.deepseek.com'
/** A restore request carrying the reader's explicit consent. */
const RESTORE = { partition: PARTITION, consent: true }
/** A save request carrying consent and the official document origin. */
const SAVE = { partition: PARTITION, consent: true, origin: ORIGIN }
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
function routesOf(): Map<string, WebServerRoute> {
  const routes = new Map<string, WebServerRoute>()
  const webServer = {
    register(route: WebServerRoute): () => void {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
  }
  const ctx = {
    get: (name: string) => (name === 'webServer' ? webServer : undefined),
    effect: (install: () => () => void) => { install() },
  } as unknown as Context
  applyGuestSessionHost(ctx)
  return routes
}

async function call(route: WebServerRoute, method: string, body: unknown, address?: string): Promise<{
  status: number
  body: Record<string, unknown>
}> {
  const res = response()
  await route.handler(request(method, body, address), res.res)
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
    writeSnapshot(snapshotPath(), savedLogin())
    const result = await call(routesOf().get(BROWSER_API.sessionRestore)!, 'POST', RESTORE)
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

  it('answers only POST on both routes', async () => {
    const routes = routesOf()
    expect((await call(routes.get(BROWSER_API.sessionRestore)!, 'GET', {})).status).toBe(405)
    expect((await call(routes.get(BROWSER_API.sessionSave)!, 'GET', {})).status).toBe(405)
  })

  it('keeps the previous storage when a save carries none', async () => {
    const routes = routesOf()
    writeSnapshot(snapshotPath(), savedLogin())
    // The unload beacon has no state of its own: it must not erase the login.
    await call(routes.get(BROWSER_API.sessionSave)!, 'POST', SAVE)
    expect(readSnapshot(snapshotPath())?.storage).toEqual([TOKEN])
    expect(readSnapshot(snapshotPath())?.cookie).toBe('smidV2=synthetic')
  })

  it('keeps one previous generation and restores from it when the live file is empty', async () => {
    const routes = routesOf()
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
    const routes = routesOf()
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
    const result = await call(routesOf().get(BROWSER_API.sessionRestore)!, 'POST', RESTORE)
    expect(result.body.ok).toBe(true)
    expect(result.body.cookies).toBe(1)
    expect(set).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ name: 'theme', httpOnly: false, domain: 'chat.deepseek.com' }))
  })

  it('refuses to hand back a saved login without explicit consent', async () => {
    writeSnapshot(snapshotPath(), savedLogin())
    const result = await call(routesOf().get(BROWSER_API.sessionRestore)!, 'POST', { partition: PARTITION })
    expect(result.body.storage).toEqual([])
    expect(result.body.cookie).toBe('')
    expect(String(result.body.error)).toContain('login consent required')
  })

  it('refuses to record a login without explicit consent', async () => {
    const routes = routesOf()
    writeSnapshot(snapshotPath(), savedLogin())
    const result = await call(routes.get(BROWSER_API.sessionSave)!, 'POST', { partition: PARTITION, origin: ORIGIN, storage: [['userToken', 'changed']], cookie: 'x=1' })
    expect(result.body.ok).toBe(false)
    expect(readSnapshot(snapshotPath())?.storage).toEqual([TOKEN])
  })

  it('refuses a save from a non-official document origin', async () => {
    const routes = routesOf()
    writeSnapshot(snapshotPath(), savedLogin())
    const result = await call(routes.get(BROWSER_API.sessionSave)!, 'POST', { partition: PARTITION, consent: true, origin: 'https://evil.example', storage: [['userToken', 'changed']], cookie: 'x=1' })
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
    const routes = routesOf()
    writeSnapshot(snapshotPath(), savedLogin())
    // A second different save creates the one-generation backup.
    await call(routes.get(BROWSER_API.sessionSave)!, 'POST', { ...SAVE, storage: [['userToken', '{"value":"newer"}']], cookie: 'smidV2=newer' })
    expect(readSnapshot(snapshotPath())).not.toBeNull()
    expect(readSnapshot(backupFile(snapshotPath()))).not.toBeNull()

    const cleared = await call(routes.get(BROWSER_API.sessionClear)!, 'POST', { partition: PARTITION })
    expect(cleared.body.ok).toBe(true)
    expect(readSnapshot(snapshotPath())).toBeNull()
    expect(readSnapshot(backupFile(snapshotPath()))).toBeNull()
  })

  it('clears an empty directory without error', async () => {
    const result = await call(routesOf().get(BROWSER_API.sessionClear)!, 'POST', {})
    expect(result.status).toBe(200)
    expect(result.body.ok).toBe(true)
  })

  it('answers only POST and never a remote caller on the clear route', async () => {
    const route = routesOf().get(BROWSER_API.sessionClear)!
    expect((await call(route, 'GET', {})).status).toBe(405)
    expect((await call(route, 'POST', {}, '10.0.0.7')).status).toBe(403)
  })
})
