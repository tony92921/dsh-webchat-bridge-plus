/**
 * Browser-local preference for the DSH-sidebar conversation list.
 *
 * The setting defaults to the previous behaviour (enabled), applies immediately
 * in memory, and reports a persistence failure without hiding the new choice.
 *
 * @module dsh-webchat-bridge-plus/tests/sidebar-preference
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  createDshSidebarPreferenceStore, USE_DSH_SIDEBAR_KEY,
} from '../src/storage/sidebar-preference'

/** Minimal localStorage stand-in; jsdom is not part of this project's test setup. */
function memoryStorage(seed: Record<string, string> = {}): Storage {
  const values = new Map(Object.entries(seed))
  return {
    get length() { return values.size },
    clear() { values.clear() },
    getItem(key: string) { return values.get(key) ?? null },
    key(index: number) { return [...values.keys()][index] ?? null },
    removeItem(key: string) { values.delete(key) },
    setItem(key: string, value: string) { values.set(key, value) },
  }
}

/** A storage whose writes are silently dropped, so read-back cannot confirm them. */
function lockedStorage(): Storage {
  return {
    ...memoryStorage(),
    setItem: () => {},
  }
}

const originalStorage = (globalThis as { localStorage?: Storage }).localStorage

afterEach(() => {
  if (originalStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage
  else (globalThis as { localStorage?: Storage }).localStorage = originalStorage
})

describe('DSH sidebar preference', () => {
  it('defaults to enabled when the reader has never chosen', () => {
    ;(globalThis as { localStorage?: Storage }).localStorage = memoryStorage()
    const store = createDshSidebarPreferenceStore()
    expect(store.getSnapshot()).toBe(true)
  })

  it('reads a stored choice made earlier', () => {
    ;(globalThis as { localStorage?: Storage }).localStorage = memoryStorage({ [USE_DSH_SIDEBAR_KEY]: 'false' })
    expect(createDshSidebarPreferenceStore().getSnapshot()).toBe(false)
  })

  it('applies and persists a change, notifying subscribers once', () => {
    const storage = memoryStorage()
    ;(globalThis as { localStorage?: Storage }).localStorage = storage
    const store = createDshSidebarPreferenceStore()
    let notifications = 0
    const off = store.subscribe(() => { notifications++ })

    expect(store.setEnabled(false).ok).toBe(true)
    expect(store.getSnapshot()).toBe(false)
    expect(storage.getItem(USE_DSH_SIDEBAR_KEY)).toBe('false')
    expect(notifications).toBe(1)

    // Asking for the current value again neither writes nor notifies.
    expect(store.setEnabled(false).ok).toBe(true)
    expect(notifications).toBe(1)

    expect(store.setEnabled(true).ok).toBe(true)
    expect(store.getSnapshot()).toBe(true)
    expect(storage.getItem(USE_DSH_SIDEBAR_KEY)).toBe('true')
    expect(notifications).toBe(2)
    off()
  })

  it('keeps the new choice for this run but reports a failed read-back', () => {
    ;(globalThis as { localStorage?: Storage }).localStorage = lockedStorage()
    const store = createDshSidebarPreferenceStore()
    let notified = false
    store.subscribe(() => { notified = true })
    const result = store.setEnabled(false)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('PLUGIN_SETTINGS_UNAVAILABLE')
    expect(store.getSnapshot()).toBe(false)
    expect(notified).toBe(true)
  })
})
