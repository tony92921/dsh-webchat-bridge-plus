/**
 * The rename migration: what a reader who upgrades from `dsh-chat-bridge` keeps.
 *
 * These tests exist because the migration is the only part of the rename that
 * can destroy data. Every case here is a real upgrade shape:
 *
 *  - a legacy install with archives and preferences, which must be adopted;
 *  - an already-migrated install, which must not be touched again;
 *  - a fresh install, which must not have a legacy database created for it;
 *  - an install that already has new-name data, which must win over the old.
 *
 * The migration is exercised through the real IndexedDB implementation
 * (`fake-indexeddb`) rather than a stub, because the failure worth guarding
 * against is a mis-shaped transaction, which a stub would not reproduce.
 *
 * @module dsh-webchat-bridge-plus/tests/legacy-rename
 */

import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, describe, expect, it } from 'vitest'
import { DATABASE_NAME, LEGACY_DATABASE_NAME } from '../src/storage/indexeddb-repository'
import { migrateLegacyNames } from '../src/storage/legacy-rename'
import { LEGACY_KEY, TRANSFER_KEY } from '../src/storage/transfer-preferences'
import { LEGACY_DATABASE as LEGACY_RECEIPTS_DATABASE, RECEIPTS_DATABASE } from '../src/storage/work-receipts'

/** Records the migration may adopt, shaped like the plugin's own rows. */
const ARCHIVE_ROWS = [
  { archiveId: 'archive-1', title: 'First' },
  { archiveId: 'archive-2', title: 'Second' },
]

/** One work-import receipt, shaped like the ledger's rows. */
const RECEIPT_ROWS = [{ requestId: 'request-1', nativeSessionId: 'session-request-1' }]

/** Minimal localStorage stand-in; jsdom is not part of this project's test setup. */
function stubLocalStorage(seed: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(seed))
  return {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(key: string) { return map.get(key) ?? null },
    key(index: number) { return [...map.keys()][index] ?? null },
    removeItem(key: string) { map.delete(key) },
    setItem(key: string, value: string) { map.set(key, value) },
  }
}

/**
 * Create one database with the given stores and rows.
 * @param factory - the IndexedDB factory.
 * @param name - database name.
 * @param stores - store names and their key paths.
 * @param rows - rows per store name.
 * @returns when the rows are committed.
 */
function seedDatabase(
  factory: IDBFactory,
  name: string,
  stores: readonly { name: string; keyPath: string }[],
  rows: Record<string, readonly unknown[]>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, 1)
    request.onupgradeneeded = () => {
      for (const store of stores) request.result.createObjectStore(store.name, { keyPath: store.keyPath })
    }
    request.onsuccess = () => {
      const db = request.result
      const storeNames = stores.map(store => store.name)
      const transaction = db.transaction(storeNames, 'readwrite')
      for (const store of stores) {
        for (const row of rows[store.name] ?? []) transaction.objectStore(store.name).put(row)
      }
      transaction.oncomplete = () => { db.close(); resolve() }
      transaction.onabort = () => { db.close(); reject(new Error('seed aborted')) }
    }
    request.onerror = () => { reject(new Error('seed open failed')) }
  })
}

/**
 * Read every row of one store.
 * @param factory - the IndexedDB factory.
 * @param name - database name.
 * @param store - store name.
 * @returns the rows, or an empty array when the database or store is absent.
 */
function rowsOf(factory: IDBFactory, name: string, store: string): Promise<unknown[]> {
  return new Promise(resolve => {
    const request = factory.open(name)
    request.onupgradeneeded = () => { request.transaction?.abort() }
    request.onsuccess = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(store)) { db.close(); resolve([]); return }
      const read = db.transaction(store, 'readonly').objectStore(store).getAll()
      read.onsuccess = () => { db.close(); resolve(read.result as unknown[]) }
      read.onerror = () => { db.close(); resolve([]) }
    }
    request.onerror = () => { resolve([]) }
  })
}

/**
 * List database names the factory currently holds.
 * @param factory - the IndexedDB factory.
 * @returns the names.
 */
async function names(factory: IDBFactory): Promise<string[]> {
  const listed = await factory.databases()
  return listed.map(entry => entry.name).filter((name): name is string => typeof name === 'string')
}

/** The archive database's two stores, matching the repository's own schema. */
const ARCHIVE_STORES = [
  { name: 'summaries', keyPath: 'archiveId' },
  { name: 'archives', keyPath: 'archiveId' },
] as const

/** The work-import ledger's single store. */
const RECEIPT_STORES = [{ name: 'receipts', keyPath: 'requestId' }] as const

describe('rename migration', () => {
  let factory: IDBFactory

  beforeEach(() => {
    // A fresh in-memory IndexedDB per case, so no case can see another's rows.
    factory = new IDBFactory()
    ;(globalThis as { indexedDB?: IDBFactory }).indexedDB = factory
    ;(globalThis as { localStorage?: Storage }).localStorage = stubLocalStorage()
  })

  it('adopts a legacy install: archives, receipts and the remembered preferences', async () => {
    await seedDatabase(factory, LEGACY_DATABASE_NAME, ARCHIVE_STORES, {
      summaries: ARCHIVE_ROWS,
      archives: ARCHIVE_ROWS,
    })
    await seedDatabase(factory, LEGACY_RECEIPTS_DATABASE, RECEIPT_STORES, { receipts: RECEIPT_ROWS })
    const legacyPreferences = JSON.stringify({ schemaVersion: 1, policy: 'rendered-context-v2', workspaceId: 'w1', quickEnabled: true })
    localStorage.setItem(LEGACY_KEY, legacyPreferences)

    const report = await migrateLegacyNames()

    expect(report).toEqual({ archives: 'adopted', receipts: 'adopted', preferences: 'adopted' })
    // The rows arrived, and the legacy databases are still there for a downgrade.
    expect(await rowsOf(factory, DATABASE_NAME, 'summaries')).toHaveLength(2)
    expect(await rowsOf(factory, RECEIPTS_DATABASE, 'receipts')).toHaveLength(1)
    expect(await names(factory)).toEqual(expect.arrayContaining([LEGACY_DATABASE_NAME, DATABASE_NAME]))
    expect(localStorage.getItem(TRANSFER_KEY)).toBe(legacyPreferences)
    expect(localStorage.getItem(LEGACY_KEY)).toBe(legacyPreferences)
  })

  it('is idempotent: a second run reports the current state and adds nothing', async () => {
    await seedDatabase(factory, LEGACY_DATABASE_NAME, ARCHIVE_STORES, {
      summaries: ARCHIVE_ROWS,
      archives: ARCHIVE_ROWS,
    })
    await migrateLegacyNames()

    const second = await migrateLegacyNames()

    expect(second.archives).toBe('already-current')
    expect(await rowsOf(factory, DATABASE_NAME, 'summaries')).toHaveLength(2)
  })

  it('does nothing on a fresh install and creates no legacy database', async () => {
    const report = await migrateLegacyNames()

    expect(report).toEqual({ archives: 'nothing-to-adopt', receipts: 'nothing-to-adopt', preferences: 'nothing-to-adopt' })
    // The point of this assertion: probing must not leave an empty legacy store
    // behind, which would look like a half-finished migration on the next start.
    expect(await names(factory)).not.toContain(LEGACY_DATABASE_NAME)
  })

  it('never overwrites archives the reader already has under the current name', async () => {
    await seedDatabase(factory, LEGACY_DATABASE_NAME, ARCHIVE_STORES, {
      summaries: ARCHIVE_ROWS,
      archives: ARCHIVE_ROWS,
    })
    await seedDatabase(factory, DATABASE_NAME, ARCHIVE_STORES, {
      summaries: [{ archiveId: 'current-1', title: 'Kept' }],
      archives: [{ archiveId: 'current-1', title: 'Kept' }],
    })

    const report = await migrateLegacyNames()

    expect(report.archives).toBe('already-current')
    const rows = await rowsOf(factory, DATABASE_NAME, 'summaries') as { archiveId: string }[]
    expect(rows.map(row => row.archiveId)).toEqual(['current-1'])
  })

  it('keeps a current preference record over the legacy one', async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify({ workspaceId: 'old' }))
    localStorage.setItem(TRANSFER_KEY, JSON.stringify({ workspaceId: 'current' }))

    const report = await migrateLegacyNames()

    expect(report.preferences).toBe('already-current')
    expect(JSON.parse(localStorage.getItem(TRANSFER_KEY) ?? '{}')).toEqual({ workspaceId: 'current' })
  })

  it('reports an empty legacy database as nothing to adopt', async () => {
    // A legacy database that exists but holds no records: adoption would copy
    // zero rows and report success, which would hide a real empty-archive case.
    await seedDatabase(factory, LEGACY_DATABASE_NAME, ARCHIVE_STORES, { summaries: [], archives: [] })

    const report = await migrateLegacyNames()

    expect(report.archives).toBe('nothing-to-adopt')
    expect(await rowsOf(factory, DATABASE_NAME, 'summaries')).toEqual([])
  })
})
