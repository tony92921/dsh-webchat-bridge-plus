/**
 * Very old rows are real, but the website's fresh sidebar renders only its first
 * batch after a navigation. The plugin's mirror keeps rows it has seen earlier
 * (see `mergeItems`), so a delete on one of those older rows used to open the
 * conversation, find no anchor in the re-minted list, and report
 * `WEB_DELETE_ROW_NOT_FOUND` for a conversation that plainly still existed.
 *
 * The fix walks the site's own list the way a reader would: reach the end, wait
 * for the next batch, repeat. These tests pin that order (look, then load more,
 * only then refuse), the payload that carries the timing, and the scroll/wait
 * algorithm itself against a tiny page simulation.
 *
 * @module dsh-webchat-bridge-plus/tests/delete-old-row
 */

import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { webDeleteScript } from '../src/adapters/deepseek-delete-reader'
import { webHistoryScript } from '../src/adapters/deepseek-history-reader'
import { advanceWebsiteList } from '../src/adapters/deepseek-list-scroll'

const SOURCE = readFileSync(new URL('../src/adapters/deepseek-delete-reader.ts', import.meta.url), 'utf8')

/** One function source, by its `const NAME = async` up to the matching brace. */
function functionSource(name: string): string {
  const start = SOURCE.indexOf(`const ${name} = async`)
  if (start < 0) throw new Error(`no such function: ${name}`)
  let depth = 0
  let seenBody = false
  for (let index = start; index < SOURCE.length; index++) {
    const char = SOURCE[index]
    if (char === '{') { depth++; seenBody = true } else if (char === '}') {
      depth--
      if (seenBody && depth === 0) return SOURCE.slice(start, index + 1)
    }
  }
  throw new Error(`unterminated function: ${name}`)
}

const TIMINGS = {
  settleAttempts: 12, settleDelay: 250, maxCandidates: 40,
  rowSearchMs: 5000, rowWaitMs: 1000, rowPollMs: 100, quietLoadRounds: 2,
  reachRounds: 4,
}

/** A simulated sidebar: rows arrive a few polls after a scroll reaches the end. */
function sidebarSimulation(targetAfterBatches: number | undefined) {
  interface Row { getAttribute: (name: string) => string | null }
  const rows: Row[] = []
  const clock = { now: 0 }
  const events: string[] = []
  let top = 0
  let loading = false
  let ticksLeft = 0
  let batches = 0
  const targetId = 'target-old-conversation'

  const append = (id: string): void => {
    rows.push({ getAttribute: (name: string) => name === 'href' ? `/a/chat/s/${id}` : null })
  }
  append('new-1')
  append('new-2')

  const arrivalTicks = 3
  const schedule = (): void => {
    if (loading || targetAfterBatches === undefined || batches >= targetAfterBatches) return
    loading = true
    ticksLeft = arrivalTicks
  }
  const tick = (): void => {
    if (!loading) return
    ticksLeft--
    if (ticksLeft > 0) return
    loading = false
    batches++
    append(`batch-${batches}-a`)
    if (batches === targetAfterBatches) append(targetId)
    else append(`batch-${batches}-b`)
  }

  const inner = {
    // The list box overflows even while only its first small batch is mounted.
    get scrollHeight() { return Math.max(rows.length * 40, 800) },
    get clientHeight() { return 400 },
    get scrollTop() { return top },
    set scrollTop(value: number) {
      top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight))
    },
    dispatchEvent: (event: { type: string }): boolean => {
      events.push(event.type)
      if (top >= inner.scrollHeight - inner.clientHeight - 1) schedule()
      return true
    },
    querySelectorAll: () => [],
  }
  const root = {
    // The container itself does not overflow; its inner box does. The helper
    // must pick the inner box, or every scroll is a silent no-op.
    get scrollHeight() { return rows.length * 40 },
    get clientHeight() { return rows.length * 40 },
    querySelectorAll: (selector: string) => selector === 'a._546d736' ? rows : selector === '*' ? [inner] : [],
  }
  const locateRow = (): Row | undefined => rows.find(row => row.getAttribute('href') === `/a/chat/s/${targetId}`)
  const pause = async (ms: number): Promise<void> => {
    clock.now += ms
    tick()
  }
  return {
    input: {
      root,
      options: { ...TIMINGS, advanceList: advanceWebsiteList },
      pause,
      locateRow,
    },
    rows,
    events,
    clock,
    top: () => top,
    inner,
  }
}

async function runRowSearch(simulation: ReturnType<typeof sidebarSimulation>): Promise<unknown> {
  const source = `${functionSource('locateRowThroughMore')}; globalThis.searchResult = locateRowThroughMore()`
  // The reader is TypeScript; transpile the extracted arrow the same way the
  // build does before evaluating it with the page inputs as plain globals.
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  class FakeEvent { constructor(readonly type: string) {} }
  const context = vm.createContext({
    ...simulation.input,
    Event: FakeEvent,
    Date: { now: () => simulation.clock.now },
  })
  vm.runInContext(js, context)
  return await (context as { searchResult: Promise<unknown> }).searchResult
}

describe('deleting a conversation older than the rendered batch', () => {
  it('looks for the row first, then loads older batches before refusing', () => {
    const remove = functionSource('removeConversation')
    const firstLook = remove.indexOf('row = locateRow()')
    const loadMore = remove.indexOf('row = await locateRowThroughMore()')
    const refusal = remove.indexOf('return failure(ROW_NOT_FOUND)')
    expect(firstLook).toBeGreaterThanOrEqual(0)
    expect(loadMore).toBeGreaterThan(firstLook)
    expect(refusal).toBeGreaterThan(loadMore)
  })

  it('waits for the row or a growing count around the shared scroll gesture', () => {
    const helper = functionSource('locateRowThroughMore')
    expect(helper).toContain('options.advanceList(root, options.reachRounds)')
    expect(helper).toContain('if (now > rows)')
    expect(helper).toContain('quietRounds >= options.quietLoadRounds')
    expect(helper).toContain('Date.now() < deadline')
  })

  it('uses the very same scroll function as the sidebar auto-load / load-more path', () => {
    // Both guest scripts embed the one shared implementation, not copies of it.
    const shared = advanceWebsiteList.toString()
    expect(shared).toContain('box.scrollTop - 400')
    expect(shared).toMatch(/box\.dispatchEvent\(new Event\(['"]scroll['"]\)\)/)
    expect(webHistoryScript(true, true)).toContain(shared)
    expect(webDeleteScript('https://chat.deepseek.com/a/chat/s/target', TIMINGS)).toContain(shared)
  })

  it('carries the row-search budget and polling timings into the guest payload', () => {
    const script = webDeleteScript('https://chat.deepseek.com/a/chat/s/target', TIMINGS)
    expect(script).toContain('"rowSearchMs":5000')
    expect(script).toContain('"rowWaitMs":1000')
    expect(script).toContain('"rowPollMs":100')
    expect(script).toContain('"quietLoadRounds":2')
    expect(script).toContain('"reachRounds":4')
  })

  it('scrolls batch by batch until the old row is rendered', async () => {
    const simulation = sidebarSimulation(2)
    const found = await runRowSearch(simulation) as { getAttribute: (name: string) => string | null } | undefined
    expect(found?.getAttribute('href')).toBe('/a/chat/s/target-old-conversation')
    // The target only arrived in the second batch: reaching the end must have
    // happened more than once, and the simulated list is now fully loaded.
    expect(simulation.rows.length).toBe(6)
    expect(simulation.events.filter(type => type === 'scroll').length).toBeGreaterThanOrEqual(2)
    expect(simulation.clock.now).toBeLessThan(TIMINGS.rowSearchMs)
  })

  it('gives up promptly once the list stops producing rows', async () => {
    const simulation = sidebarSimulation(undefined)
    const found = await runRowSearch(simulation)
    expect(found).toBeUndefined()
    // Two quiet waits of rowWaitMs each, not the whole five-second budget and
    // certainly not the carrier's full timeout.
    expect(simulation.clock.now).toBeLessThanOrEqual(TIMINGS.rowWaitMs * TIMINGS.quietLoadRounds + TIMINGS.rowPollMs * 4)
  })
})
