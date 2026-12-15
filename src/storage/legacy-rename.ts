/**
 * One-shot adoption of everything this plugin persisted under its old name.
 *
 * The package was renamed from `dsh-chat-bridge` to `dsh-webchat-bridge-plus`,
 * and the strings below are not cosmetic: they are the keys of durable data
 * already on the reader's disk. Without this module an upgrade reads as a fresh
 * install — imported archives, the work-import ledger and the remembered
 * capture preferences would all silently disappear.
 *
 * The rules this file follows, in priority order:
 *
 *  - **Adopt only when the current location is empty.** A reader who already
 *    has data under the new name is never overwritten by stale legacy data.
 *  - **Copy, never move.** The legacy record is left untouched, so a downgrade
 *    or a side-by-side build keeps working. The cost is one stale copy.
 *  - **Verify before reporting success.** Each step reads back what it wrote;
 *    a failure is reported so the caller can log it, and the legacy record
 *    stays intact for the next attempt.
 *  - **Idempotent.** Every step early-returns once the new location is filled,
 *    so calling this on each start costs one existence check.
 *
 * Only the archive database's records are copied here. Its schema is created by
 * the repository itself on open, which keeps the store definitions in one
 * place; if the repository has not opened yet, copying "nothing" is a no-op and
 * the next start retries.
 *
 * This module reads and writes storage keys only. It never reads chat text,
 * credentials or cookies, and it does not interpret the records it copies.
 *
 * @module dsh-webchat-bridge-plus/storage/legacy-rename
 */

import { DATABASE_NAME, DATABASE_VERSION, LEGACY_DATABASE_NAME } from './indexeddb-repository'
import { LEGACY_KEY, TRANSFER_KEY } from './transfer-preferences'
import { LEGACY_DATABASE as LEGACY_RECEIPTS_DATABASE, RECEIPTS_DATABASE } from './work-receipts'

/** Outcome of adopting one stored object; reported for diagnostics only. */
export type AdoptionOutcome = 'adopted' | 'already-current' | 'nothing-to-adopt' | 'failed'

/** Result of one migration run, one entry per thing that could be adopted. */
export interface RenameMigrationReport {
  archives: AdoptionOutcome
  receipts: AdoptionOutcome
  preferences: AdoptionOutcome
  /** Present only when a step failed. Safe to log: it names no user data. */
  detail?: string
}

/**
 * Object stores the archive database owns, with their key paths **and indexes**.
 *
 * The indexes belong here even though adopting records does not need them:
 * opening the target database creates it, and a target created from a key-path
 * list alone has no `fingerprint` index — so every later save fails on
 * `summaries.index('fingerprint')` with `NotFoundError`. Keep this list equal to
 * `openDatabase`'s schema.
 */
const ARCHIVE_STORES = [
  {
    name: 'summaries',
    keyPath: 'archiveId',
    indexes: [
      { name: 'fingerprint', keyPath: 'fingerprint', unique: true },
      { name: 'updatedAt', keyPath: 'sortKey', unique: false },
    ],
  },
  { name: 'archives', keyPath: 'archiveId', indexes: [] },
] as const

/** Object stores the work-import ledger owns, with its key path. */
const RECEIPT_STORES = [{ name: 'receipts', keyPath: 'requestId', indexes: [] }] as const

/** One index definition inside a store. */
interface IndexSpec {
  readonly name: string
  readonly keyPath: string
  readonly unique: boolean
}

/** One object store definition, as the two databases above declare them. */
interface StoreSpec {
  readonly name: string
  readonly keyPath: string
  readonly indexes: readonly IndexSpec[]
}

/**
 * Resolve an IndexedDB factory, or null when the caller has no IndexedDB.
 * @returns the factory available to this client.
 */
function factory(): IDBFactory | null {
  return typeof indexedDB === 'undefined' ? null : indexedDB
}

/**
 * List existing database names without creating anything.
 *
 * `indexedDB.open()` creates the database it is given, so probing by opening
 * would leave an empty legacy database behind on every fresh install. Not every
 * engine implements `databases()`; when it is missing this reports null and the
 * caller falls back to an open, accepting that residue.
 * @param idb - the factory to ask.
 * @returns the names, or null when the engine cannot list them.
 */
async function existingNames(idb: IDBFactory): Promise<string[] | null> {
  if (typeof idb.databases !== 'function') return null
  try {
    const listed = await idb.databases()
    return listed.map(entry => entry.name).filter((name): name is string => typeof name === 'string')
  } catch { return null }
}

/**
 * Open a database, creating the given stores when it has to be created.
 * @param idb - the factory.
 * @param name - database name.
 * @param version - schema version to open at.
 * @param stores - stores to create during an upgrade.
 * @returns the open connection, or null when it could not be opened.
 */
function open(idb: IDBFactory, name: string, version: number, stores: readonly StoreSpec[]): Promise<IDBDatabase | null> {
  return new Promise(resolve => {
    const request = idb.open(name, version)
    request.onupgradeneeded = () => {
      const db = request.result
      for (const store of stores) {
        const target = db.objectStoreNames.contains(store.name)
          ? request.transaction!.objectStore(store.name)
          : db.createObjectStore(store.name, { keyPath: store.keyPath })
        for (const index of store.indexes) {
          if (!target.indexNames.contains(index.name)) {
            target.createIndex(index.name, index.keyPath, { unique: index.unique })
          }
        }
      }
    }
    request.onsuccess = () => { resolve(request.result) }
    // A blocked upgrade means another tab holds an older version; nothing can be
    // adopted this run, and the next start tries again.
    request.onerror = () => { resolve(null) }
    request.onblocked = () => { resolve(null) }
  })
}

/**
 * Count the records of one store.
 * @param db - an open connection.
 * @param store - store name.
 * @returns the count, or null when the store is missing or unreadable.
 */
function count(db: IDBDatabase, store: string): Promise<number | null> {
  return new Promise(resolve => {
    if (!db.objectStoreNames.contains(store)) { resolve(null); return }
    const request = db.transaction(store, 'readonly').objectStore(store).count()
    request.onsuccess = () => { resolve(request.result) }
    request.onerror = () => { resolve(null) }
  })
}

/**
 * Read every record of one store.
 * @param db - an open connection.
 * @param store - store name.
 * @returns the records, or null when unreadable.
 */
function readAll(db: IDBDatabase, store: string): Promise<unknown[] | null> {
  return new Promise(resolve => {
    if (!db.objectStoreNames.contains(store)) { resolve(null); return }
    const request = db.transaction(store, 'readonly').objectStore(store).getAll()
    request.onsuccess = () => { resolve(request.result as unknown[]) }
    request.onerror = () => { resolve(null) }
  })
}

/**
 * Write records into one store and read the count back.
 * @param db - an open connection.
 * @param store - store name.
 * @param rows - records to put.
 * @returns whether every record is present afterwards.
 */
function putAll(db: IDBDatabase, store: string, rows: readonly unknown[]): Promise<boolean> {
  return new Promise(resolve => {
    if (!db.objectStoreNames.contains(store)) { resolve(false); return }
    const transaction = db.transaction(store, 'readwrite')
    const target = transaction.objectStore(store)
    for (const row of rows) target.put(row)
    transaction.oncomplete = () => {
      const verify = db.transaction(store, 'readonly').objectStore(store).count()
      verify.onsuccess = () => { resolve(verify.result >= rows.length) }
      verify.onerror = () => { resolve(false) }
    }
    transaction.onabort = () => { resolve(false) }
    transaction.onerror = () => { resolve(false) }
  })
}

/**
 * Copy one legacy database into its current name.
 *
 * The decision order matters: an absent legacy database means there is nothing
 * to adopt, and a current database that already holds records means the reader
 * has moved on and must not be overwritten by an older copy.
 * @param from - legacy database name.
 * @param to - current database name.
 * @param stores - the stores both databases use.
 * @returns the outcome, without throwing.
 */
async function adoptDatabase(from: string, to: string, stores: readonly StoreSpec[]): Promise<AdoptionOutcome> {
  const idb = factory()
  if (idb === null) return 'nothing-to-adopt'
  const listed = await existingNames(idb)
  if (listed !== null && !listed.includes(from)) return 'nothing-to-adopt'
  if (listed !== null && listed.includes(to)) return 'already-current'

  const legacy = await open(idb, from, 1, stores)
  if (legacy === null) return 'nothing-to-adopt'
  try {
    // Read the stores in parallel: they are independent transactions, and a
    // sequential read would make a two-store copy pay two idle round trips.
    const readResults = await Promise.all(stores.map(store => readAll(legacy, store.name)))
    const rowsByStore = new Map<string, unknown[]>()
    stores.forEach((store, index) => {
      const rows = readResults[index]
      if (rows !== null && rows !== undefined) rowsByStore.set(store.name, rows)
    })
    const total = [...rowsByStore.values()].reduce((sum, rows) => sum + rows.length, 0)
    if (total === 0) return 'nothing-to-adopt'

    // Open the target at the schema version the repository itself uses, so a
    // database this migration creates is indistinguishable from one the
    // repository created — including its indexes.
    const current = await open(idb, to, DATABASE_VERSION, stores)
    if (current === null) return 'failed'
    try {
      // Re-check against the real connection: `databases()` can be stale, and
      // writing into a populated current database would mix two histories.
      const occupied = await Promise.all(stores.map(store => count(current, store.name)))
      if (occupied.some(value => value !== null && value > 0)) return 'already-current'
      // Writes stay sequential on purpose: each one opens its own transaction,
      // and overlapping transactions against one database is what makes an
      // upgrade block behind itself. The store count is one or two.
      for (const [storeName, rows] of rowsByStore) {
        // oxlint-disable-next-line no-await-in-loop -- sequential transactions by design (see above).
        if (!(await putAll(current, storeName, rows))) return 'failed'
      }
      return 'adopted'
    } finally { current.close() }
  } finally { legacy.close() }
}

/**
 * Adopt the pre-rename transfer preference record.
 *
 * The archive and receipt databases are adopted above, but the remembered
 * capture policy lives in a single localStorage string; it is what makes the
 * capture dialog open already acknowledged.
 * @returns the outcome.
 */
function adoptPreferences(): AdoptionOutcome {
  try {
    if (typeof localStorage === 'undefined') return 'nothing-to-adopt'
    const legacy = localStorage.getItem(LEGACY_KEY)
    if (legacy === null) return 'nothing-to-adopt'
    if (localStorage.getItem(TRANSFER_KEY) !== null) return 'already-current'
    localStorage.setItem(TRANSFER_KEY, legacy)
    return localStorage.getItem(TRANSFER_KEY) === legacy ? 'adopted' : 'failed'
  } catch { return 'failed' }
}

/**
 * Adopt everything this plugin persisted under its old name.
 *
 * Safe to call on every start. Never throws: an unmigrated store must not stop
 * the plugin from loading, or the reader would see an empty panel with no
 * explanation instead of their archives.
 * @returns one report entry per adopted object.
 */
export async function migrateLegacyNames(): Promise<RenameMigrationReport> {
  const archives = await adoptDatabase(LEGACY_DATABASE_NAME, DATABASE_NAME, ARCHIVE_STORES)
  const receipts = await adoptDatabase(LEGACY_RECEIPTS_DATABASE, RECEIPTS_DATABASE, RECEIPT_STORES)
  const preferences = adoptPreferences()
  const report: RenameMigrationReport = { archives, receipts, preferences }
  const failed = (Object.entries(report) as [string, AdoptionOutcome][]).filter(([, value]) => value === 'failed')
  return failed.length === 0 ? report : { ...report, detail: `rename migration incomplete: ${failed.map(([key]) => key).join(', ')}` }
}
