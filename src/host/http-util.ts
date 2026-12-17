/**
 * Shared host HTTP helpers for the loopback-only plugin routes.
 *
 * Both the guest engine routes and the session snapshot routes must stay
 * reachable only from the local GUI frame: the session routes carry the user's
 * saved login, so any non-loopback caller is refused before a body is read.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** Structural view of the authenticated DSH Host peer passed to 0.3.x routes. */
export interface HostSessionPeer {
  readonly id?: unknown
  readonly principal?: { readonly kind?: unknown } | undefined
  readonly signal?: { readonly aborted?: boolean; addEventListener?(type: 'abort', listener: () => void, options?: { once?: boolean }): void } | undefined
}

/** Structural view of the legacy (0.2.x) connection admission check. */
interface LegacyConnectionGuard {
  requestRejection?(req: IncomingMessage): number | undefined
}

/** Result of verifying which host session a request belongs to. */
export type HostSessionCheck = { ok: true; key: string; peer?: HostSessionPeer } | { ok: false; status: number }

/**
 * Verify that a route request was admitted by an authenticated DSH host session.
 *
 * DSH 0.3.x authenticates before dispatch and passes the admitted {@link PeerScope}
 * as the handler's third argument; its principal must be the local owner and the
 * session still alive. DSH 0.2.x calls handlers with `(req, res)` only and leaves
 * the check to `connection.requestRejection(req)`. If neither source can vouch
 * for the request — an old host without that method, a malformed peer, or a
 * throwing admission check — the request is refused rather than trusted on the
 * strength of loopback alone.
 * @param connection - the Host connection service, when the composition has one.
 * @param req - the incoming request.
 * @param peer - the authenticated peer from DSH 0.3.x, if supplied.
 * @returns the host-session key and peer, or the refusal status.
 */
export function verifyHostSession(connection: unknown, req: IncomingMessage, peer: HostSessionPeer | undefined): HostSessionCheck {
  if (peer !== undefined) {
    if (typeof peer.id !== 'string' || peer.id === '') return { ok: false, status: 401 }
    if (peer.principal?.kind !== 'owner') return { ok: false, status: 403 }
    if (peer.signal?.aborted === true) return { ok: false, status: 401 }
    return { ok: true, key: `peer:${peer.id}`, peer }
  }
  const guard = connection as LegacyConnectionGuard | undefined
  if (guard !== undefined && typeof guard.requestRejection === 'function') {
    try {
      const rejection = guard.requestRejection(req)
      if (rejection === undefined) return { ok: true, key: 'legacy-session' }
      return { ok: false, status: rejection >= 400 && rejection < 600 ? rejection : 403 }
    } catch {
      return { ok: false, status: 403 }
    }
  }
  return { ok: false, status: 401 }
}

/** One exact-path web server route. */
export interface WebServerRoute {
  kind: 'exact'
  path: string
  /** DSH 0.3.x route policy; older hosts ignore the field. */
  auth?: 'required'
  handler(req: IncomingMessage, res: ServerResponse, peer?: HostSessionPeer): void | Promise<void>
}

/** True for the loopback addresses the local GUI frame can originate from. */
export function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Refuse a non-loopback caller; returns false when the request was answered. */
export function loopbackGuard(req: IncomingMessage, res: ServerResponse): boolean {
  const address = typeof req.socket.remoteAddress === 'string' ? req.socket.remoteAddress : undefined
  if (isLoopback(address)) return true
  writeJson(res, 403, { ok: false, error: 'loopback only' })
  return false
}

/** Write a JSON response body. */
export function writeJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

/** Read a JSON request body as a plain object; malformed/oversized reads as {}. */
export function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      size += chunk.length
      if (size > 64 * 1024) { reject(new Error('request body too large')); req.destroy() }
    })
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
        resolve(typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {})
      } catch { reject(new Error('invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

/** String field accessor; undefined for anything that is not a string. */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Boolean field accessor; undefined for anything that is not a boolean. */
export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}
