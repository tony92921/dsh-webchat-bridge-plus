/**
 * Browser-local preference for collecting deep-thinking content.
 *
 * The switch is deliberately off by default because enabling it makes the
 * webpage capture click thinking-area headers. Like the other plugin settings
 * it applies in memory immediately and reports a failed persistence separately.
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  CAPTURE_REASONING_KEY, createCaptureReasoningStore,
} from '../src/storage/capture-reasoning'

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

describe('deep-thinking capture preference', () => {
  it('defaults to off when the reader has never chosen', () => {
    ;(globalThis as { localStorage?: Storage }).localStorage = memoryStorage()
    expect(createCaptureReasoningStore().getSnapshot()).toBe(false)
  })

  it('reads an earlier opt-in and ignores unrelated values', () => {
    ;(globalThis as { localStorage?: Storage }).localStorage = memoryStorage({ [CAPTURE_REASONING_KEY]: 'true' })
    expect(createCaptureReasoningStore().getSnapshot()).toBe(true)
    ;(globalThis as { localStorage?: Storage }).localStorage = memoryStorage({ [CAPTURE_REASONING_KEY]: 'yes' })
    expect(createCaptureReasoningStore().getSnapshot()).toBe(false)
  })

  it('applies and persists a change, notifying subscribers once', () => {
    const storage = memoryStorage()
    ;(globalThis as { localStorage?: Storage }).localStorage = storage
    const store = createCaptureReasoningStore()
    let notifications = 0
    const off = store.subscribe(() => { notifications += 1 })

    expect(store.setEnabled(true).ok).toBe(true)
    expect(store.getSnapshot()).toBe(true)
    expect(storage.getItem(CAPTURE_REASONING_KEY)).toBe('true')
    expect(notifications).toBe(1)

    expect(store.setEnabled(true).ok).toBe(true)
    expect(notifications).toBe(1)

    expect(store.setEnabled(false).ok).toBe(true)
    expect(store.getSnapshot()).toBe(false)
    expect(storage.getItem(CAPTURE_REASONING_KEY)).toBe('false')
    expect(notifications).toBe(2)
    off()
  })

  it('keeps the new choice for this run but reports a failed read-back', () => {
    ;(globalThis as { localStorage?: Storage }).localStorage = lockedStorage()
    const store = createCaptureReasoningStore()
    let notified = false
    store.subscribe(() => { notified = true })
    const result = store.setEnabled(true)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('PLUGIN_SETTINGS_UNAVAILABLE')
    expect(store.getSnapshot()).toBe(true)
    expect(notified).toBe(true)
  })
})
