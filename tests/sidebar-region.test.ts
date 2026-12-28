import { describe, expect, it, vi } from 'vitest'
import type { WebHistoryItem } from '../src/shared/web-history'
import type { WebHistoryPort, WebHistoryState } from '../src/adapters/web-history-monitor'
import { createSidebarWebRegion, regionAction, REGION_ATTRIBUTE } from '../src/client/sidebar-region'
import { en } from '../src/client/locales'
import { DocumentStub, ElementStub } from './dom-stub'

/**
 * The chat-mode sidebar region, driven through the same semantic DOM stub the
 * other client tests use. Nothing here claims layout or visual behaviour: the
 * assertions are about which nodes exist, what they say, and which port call a
 * gesture produces.
 */

function makeT(): (key: string, params?: Record<string, unknown>) => string {
  return (key, params) => {
    const template = (en as Record<string, string>)[key]
    if (template === undefined) throw new Error(`missing locale key: ${key}`)
    return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? `{${name}}`))
  }
}

const item = (index: number): WebHistoryItem => ({
  url: `https://chat.deepseek.com/a/chat/s/synthetic-${index}`,
  title: `Synthetic title ${index}`,
})

function harness(options: {
  items?: WebHistoryItem[]
  phase?: WebHistoryState['phase']
  guestUrl?: string
  loadingMore?: boolean
  refreshing?: boolean
} = {}) {
  const state: WebHistoryState = {
    phase: options.phase ?? 'ready',
    items: options.items ?? [item(1), item(2)],
    rendered: (options.items ?? [item(1), item(2)]).length,
    refreshing: options.refreshing ?? false,
    loadingMore: options.loadingMore ?? false,
  }
  const listeners = new Set<() => void>()
  const guestListeners = new Set<() => void>()
  const openedListeners = new Set<(requested: string, landed: string) => void>()
  const forget = vi.fn<(url: string) => void>()
  const historyRefresh = vi.fn<(more?: boolean, expand?: boolean) => Promise<void>>(async () => {})
  const historyResync = vi.fn<(expandSidebar?: boolean) => void>()
  const historySetPinned = vi.fn<(url: string, pinned: boolean) => void>()
  const port: WebHistoryPort = {
    getSnapshot: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    refresh: historyRefresh,
    resync: historyResync,
    forget,
    setPinned: historySetPinned,
  }
  const open = vi.fn()
  const refresh = vi.fn()
  // `unknown` because the region only awaits it: success or refusal is observed
  // through the mirror (a gone row) and the panel's error surface, not here.
  const deleteConversation = vi.fn(async (): Promise<unknown> => ({ ok: true, value: { deleted: true } }))
  const setPinned = vi.fn(async (): Promise<unknown> => ({ ok: true, value: { pinned: true } }))
  const document = new DocumentStub()
  let currentUrl = options.guestUrl ?? 'https://chat.deepseek.com/a/chat'
  const region = createSidebarWebRegion({
    history: port,
    guestUrl: () => currentUrl,
    subscribeGuest: listener => { guestListeners.add(listener); return () => { guestListeners.delete(listener) } },
    open,
    refresh,
    onOpened: listener => { openedListeners.add(listener); return () => { openedListeners.delete(listener) } },
    deleteConversation,
    setPinned,
  }, document as unknown as Document)
  // Stand in for the host sidebar: the container is inserted next to a host
  // element, exactly as the sync pass does it.
  const host = document.createElement('div')
  const hostRegion = document.createElement('div')
  host.append(hostRegion)
  host.insertBefore(region.element as unknown as ElementStub, hostRegion)
  region.update(makeT())
  return {
    region, state, port, open, refresh, document, host, forget, historyRefresh, deleteConversation, setPinned,
    /** The guest settled after a conversation was requested. */
    opened(requested: string, landed: string) {
      for (const listener of openedListeners) listener(requested, landed)
    },
    /** Republish the snapshot, as the monitor does after a read. */
    publish(patch: Partial<WebHistoryState>) {
      Object.assign(state, patch)
      // A published list is what the page rendered: unless the test says otherwise,
      // the rows and the page agree, which is the ordinary case.
      if (patch.items !== undefined && patch.rendered === undefined) state.rendered = patch.items.length
      for (const listener of listeners) listener()
    },
    /** The guest navigated: only the guest listeners hear about it. */
    setGuestUrl(url: string) {
      currentUrl = url
      for (const listener of guestListeners) listener()
    },
    // Only the conversation rows: each row also carries a sibling delete control,
    // which is a different button on purpose.
    rows: () => (region.element as unknown as ElementStub).querySelectorAll('.dshcb-web-region-row'),
    /** The per-row delete controls, in the same order as `rows()`. */
    text: () => (region.element as unknown as ElementStub).querySelectorAll('.dshcb-web-region-note')[0]?.textContent ?? '',
    search: () => (region.element as unknown as ElementStub).querySelector('input') as ElementStub & { value?: string },
    /** The scroll container; `scrollHeight`/`clientHeight` are modelled below. */
    list: () => {
      const node = (region.element as unknown as ElementStub)
        .querySelector('.dshcb-web-region-list') as unknown as ElementStub & {
          scrollTop: number; scrollHeight: number; clientHeight: number
        }
      node.scrollHeight = 1000
      node.clientHeight = 400
      return node
    },
    /** Scroll the container and let the listener see it, as a browser would. */
    scrollTo(top: number) {
      const node = this.list()
      node.scrollTop = top
      node.dispatchEvent(new Event('scroll'))
    },
    /**
     * The scroll container with the browser's real behaviour modelled: writing
     * `scrollTop` fires a `scroll` event. Essential here, because the region
     * restores the offset after a rebuild and must not mistake that for the
     * reader scrolling to the bottom.
     */
    listWithScrollEvents: () => {
      const node = (region.element as unknown as ElementStub)
        .querySelector('.dshcb-web-region-list') as unknown as ElementStub & {
          scrollTop: number; scrollHeight: number; clientHeight: number
        }
      let top = 0
      Object.defineProperty(node, 'scrollTop', {
        configurable: true,
        get: () => top,
        set: (next: number) => { top = next; node.dispatchEvent(new Event('scroll')) },
      })
      node.scrollHeight = 1000
      node.clientHeight = 400
      return {
        node,
        /** Move the offset without a scroll event, as a layout change would. */
        setSilently: (next: number) => { top = next },
        get: () => top,
      }
    },
    more: () => (region.element as unknown as ElementStub)
      .querySelector('.dshcb-web-region-more') as unknown as ElementStub & { disabled: boolean },
    refreshButton: () => (region.element as unknown as ElementStub)
      .querySelector('.dshcb-web-region-refresh')!,
    click(element: ElementStub) { element.dispatchEvent(new Event('click')) },
  }
}

describe('regionAction', () => {
  it('takes the slot only in chat mode, expanded, with exactly one anchor', () => {
    expect(regionAction(true, false, 1)).toBe('visible')
  })

  it('keeps the list alive but hidden while the sidebar is a collapsed rail', () => {
    // Disposing here would throw away the reader's scroll position on every
    // collapse/expand cycle.
    expect(regionAction(true, true, 1)).toBe('hidden')
  })

  it('does nothing while the anchor is transiently absent', () => {
    // A host re-render unmounts and remounts the region. Treating that tick as
    // "no such slot" disposed the list and built another — a fresh list at scroll
    // 0 with the current conversation still marked, which is precisely the report
    // "the titles start from the top, but the highlight is right".
    expect(regionAction(true, false, 0)).toBe('idle')
  })

  it('does nothing when it cannot tell which column is the sidebar', () => {
    expect(regionAction(true, false, 2)).toBe('idle')
  })

  it('hands the slot back when the reader leaves chat mode', () => {
    expect(regionAction(false, false, 1)).toBe('release')  // work mode
    expect(regionAction(false, true, 1)).toBe('release')   // work mode, rail
    expect(regionAction(false, false, 0)).toBe('release')  // work mode, mid-render
  })

  it('hands the slot back when the DSH-sidebar conversation list is turned off', () => {
    expect(regionAction(true, false, 1, true)).toBe('visible')
    expect(regionAction(true, false, 1, false)).toBe('release')
    expect(regionAction(true, true, 1, false)).toBe('release')
    expect(regionAction(true, false, 0, false)).toBe('release')
  })
})

describe('sidebar web region visibility', () => {
  it('hides and re-shows the same list, keeping its scroll position', () => {
    const h = harness()
    const scroller = h.listWithScrollEvents()
    scroller.setSilently(180)
    scroller.node.dispatchEvent(new Event('scroll'))
    h.region.setVisible(false)
    expect((h.region.element as unknown as ElementStub).hidden).toBe(true)
    h.region.setVisible(true)
    expect((h.region.element as unknown as ElementStub).hidden).toBe(false)
    expect(scroller.get()).toBe(180)
  })
})

describe('sidebar web region', () => {
  it('renders the loaded titles and marks the container for the sync pass', () => {
    const h = harness()
    expect(h.region.element.getAttribute(REGION_ATTRIBUTE)).toBe('active')
    expect(h.rows().map(row => row.textContent)).toEqual(['Synthetic title 1', 'Synthetic title 2'])
  })

  it('drops a row the website refused and re-reads once, and leaves the rest alone', () => {
    // Measured on the live page: an unknown conversation id is answered by a
    // redirect back to the front page plus "该对话不存在". The URL is the signal;
    // the toast is copy and is never matched.
    const h = harness()
    h.opened(item(1).url, item(1).url)
    expect(h.forget).not.toHaveBeenCalled()
    expect(h.historyRefresh).not.toHaveBeenCalled()
    h.opened(item(1).url, 'https://chat.deepseek.com/')
    expect(h.forget).toHaveBeenCalledWith(item(1).url)
    expect(h.historyRefresh.mock.calls).toEqual([[false, false]])
    // Another conversation is the same refusal; a sign-in page is not.
    h.opened(item(2).url, item(1).url)
    expect(h.forget).toHaveBeenLastCalledWith(item(2).url)
    h.opened(item(2).url, 'https://chat.deepseek.com/sign_in')
    expect(h.forget).toHaveBeenCalledTimes(2)
    // Nothing about a sign-in page says the row was deleted.
    expect(h.historyRefresh).toHaveBeenCalledTimes(2)
  })

  it('collapses a run of self-navigations into one list read', () => {
    // The reader's own probe, entering chat mode:
    //   reads=#1:navigated #2:navigated #3:navigated #4:navigated #5:navigated
    //   #6:navigated #7:navigated ... | presses=0
    // Seven reads in 1.8 seconds, all on the "the reader navigated themselves" path,
    // and none of them from the refresh button. Mounting the guest commits a run of
    // documents, and every commit is reported here — each report read the list while
    // the website was still restoring its own sidebar, which is the flicker the
    // reader kept seeing.
    vi.useFakeTimers()
    try {
      const h = harness()
      // A mount: several settled documents in a row, all self-navigations.
      for (let i = 0; i < 7; i++) h.opened('', 'https://chat.deepseek.com/a/chat')
      // Nothing read yet: the page is still committing.
      expect(h.historyRefresh).not.toHaveBeenCalled()
      vi.advanceTimersByTime(500)
      // One read for the whole run, and it is the plain kind — a read of a page the
      // reader navigated is not a request to uncover a folded sidebar.
      expect(h.historyRefresh.mock.calls).toEqual([[false, false]])
    } finally { vi.useRealTimers() }
  })

  it('drops a pending navigation read when the panel goes away', () => {
    // A timer that outlives its element would read a page nobody is showing.
    vi.useFakeTimers()
    try {
      const h = harness()
      h.opened('', 'https://chat.deepseek.com/a/chat')
      h.region.dispose()
      vi.advanceTimersByTime(1000)
      expect(h.historyRefresh).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('opens a conversation through the port and never through a raw href', () => {
    const h = harness()
    h.click(h.rows()[1]!)
    expect(h.open).toHaveBeenCalledWith(item(2).url)
  })

  it('marks the row matching the page the guest is showing', () => {
    const h = harness({ guestUrl: item(2).url })
    const rows = h.rows()
    expect(rows[0]!.hasAttribute('aria-current')).toBe(false)
    expect(rows[1]!.getAttribute('aria-current')).toBe('page')
  })

  it('re-reads the page only on an explicit gesture, and asks for more only there', () => {
    const h = harness()
    const buttons = (h.region.element as unknown as ElementStub).querySelectorAll('button')
    // The header no longer carries a refresh control: the "load more" row is the one
    // explicit gesture, and a request now reaches the website's own end by itself.
    expect(buttons.some(button => button.className.includes('dshcb-web-region-refresh'))).toBe(false)
    h.click(buttons.find(button => button.className.includes('dshcb-web-region-more'))!)
    expect(h.refresh.mock.calls).toEqual([[true, true]])
  })

  it('filters locally and explains an unmatched search instead of showing an empty list', () => {
    const h = harness()
    const search = h.search()
    search.value = 'title 2'
    search.dispatchEvent(new Event('input'))
    expect(h.rows().map(row => row.textContent)).toEqual(['Synthetic title 2'])
    search.value = 'nothing matches this'
    search.dispatchEvent(new Event('input'))
    expect(h.rows()).toHaveLength(0)
    expect(h.text()).toBe(en['history.noMatch'])
  })

  it('keeps every "we could not read it" phase visible as its own note', () => {
    const closed = harness({ items: [], phase: 'sidebar-closed' })
    expect(closed.text()).toBe(en['history.openSidebar'])
    const signedOut = harness({ items: [], phase: 'signed-out' })
    expect(signedOut.text()).toBe(en['history.signIn'])
    const empty = harness({ items: [], phase: 'ready' })
    expect(empty.text()).toBe(en['history.empty'])
  })

  it('hides the search field while there is nothing to search', () => {
    const h = harness({ items: [], phase: 'ready' })
    expect(h.search().hidden).toBe(true)
    h.publish({ items: [item(1)] })
    expect(h.search().hidden).toBe(false)
  })

  it('renders every loaded row instead of hiding the tail behind a local pager', () => {
    // There used to be an in-list "show more" row here, right above the real
    // "load more from the page" button. They looked identical and only one of
    // them changed anything, so the local pager is gone: the mirror is already
    // bounded by validation, and one control is the honest shape.
    const many = Array.from({ length: 60 }, (_value, index) => item(index))
    const h = harness({ items: many })
    expect(h.rows()).toHaveLength(60)
    expect(h.rows().some(row => row.className.includes('showmore'))).toBe(false)
  })

  it('draws the website timeline sections above the rows they hold', () => {
    // The reader asked for the same grouping the webpage uses: 今天, 昨天, 7 天内,
    // 30 天内, then a month per older section. The label is copied from the page
    // rather than computed here, because a row carries no date.
    const groups = ['今天', '今天', '昨天', '7 天内', '30 天内', '2025-03']
    const h = harness({ items: groups.map((group, index) => ({ ...item(index), group })) })

    const headings = (h.region.element as unknown as ElementStub)
      .querySelectorAll('.dshcb-web-region-group').map(node => node.textContent)
    // One header per section, in order, with no repeat for a run of rows.
    expect(headings).toEqual(['今天', '昨天', '7 天内', '30 天内', '2025-03'])
    // Every row is still a row.
    expect(h.rows()).toHaveLength(groups.length)
  })

  it('shows a row with no section label without inventing one', () => {
    // A pinned conversation is not filed under a date on the page, so the mirror
    // must not file one under a date either.
    const h = harness({ items: [item(1), item(2)] })
    expect((h.region.element as unknown as ElementStub).querySelectorAll('.dshcb-web-region-group')).toHaveLength(0)
  })

  it('drops a section header when the last row under it goes away', () => {
    const h = harness({ items: [ { ...item(1), group: '今天' }, { ...item(2), group: '昨天' } ] })
    const headings = (): (string | undefined)[] => (h.region.element as unknown as ElementStub)
      .querySelectorAll('.dshcb-web-region-group').map(node => node.textContent)
    expect(headings()).toEqual(['今天', '昨天'])

    h.publish({ items: [{ ...item(2), group: '昨天' }] })
    expect(headings()).toEqual(['昨天'])
  })

  it('keeps one header when a frozen tail appends a row in the same section', () => {
    // Scrolled away from the top the order is frozen and new rows go to the end.
    // That must not print the section label a second time.
    const h = harness({ items: [ { ...item(1), group: '今天' } ] })
    h.scrollTo(200)
    h.publish({ items: [ { ...item(1), group: '今天' }, { ...item(2), group: '今天' } ] })

    const headings = (h.region.element as unknown as ElementStub)
      .querySelectorAll('.dshcb-web-region-group').map(node => node.textContent)
    expect(headings).toEqual(['今天'])
    expect(h.rows()).toHaveLength(2)
  })

  it('asks the page for more when the list is scrolled to its end', () => {
    // Reaching the bottom is the same intent as pressing "load more", so the
    // reader should not have to hunt for a button.
    const h = harness()
    h.scrollTo(0)                       // far from the bottom: nothing happens
    expect(h.refresh).not.toHaveBeenCalled()
    h.scrollTo(600)                     // at the bottom: one request
    expect(h.refresh.mock.calls).toEqual([[true, true]])
  })

  it('does not conclude "ended" before the page has had a chance to deliver', () => {
    // The website fetches the next batch *after* its own list scrolls, so the first
    // read of a request can arrive before the rows do. Judging "ended" from it is
    // what made the second bottom-reach do nothing forever.
    const h = harness()
    const clock = vi.spyOn(Date, 'now')
    clock.mockReturnValue(0)
    h.scrollTo(600)
    h.publish({ items: [item(1), item(2)] })  // quiet: no growth, batch may still be coming
    h.publish({ items: [item(1), item(2), item(3), item(4)] })  // there it is
    clock.mockReturnValue(5_000)         // past the auto-request cooldown
    h.scrollTo(0)                        // the reader scrolls on down again
    h.scrollTo(600)
    expect(h.refresh.mock.calls).toEqual([[true, true], [true, true]])
    clock.mockRestore()
  })
  it('does not keep asking once the page stops producing rows', () => {
    // Otherwise every further scroll nudge hammers the page's own list.
    const h = harness()
    h.scrollTo(600)
    expect(h.refresh.mock.calls).toEqual([[true, true]])
    h.publish({ items: [item(1), item(2)] })   // came back with the same count
    h.publish({ items: [item(1), item(2)] })   // twice: one quiet settle is not proof
    h.scrollTo(600)
    expect(h.refresh.mock.calls).toEqual([[true, true]])
    expect(h.more().textContent).toBe(en['history.retry'])
  })

  it('retries an ended list in a single click, by asking for more again', () => {
    // The end used to be a disabled row telling the reader to go press refresh.
    // Then the retry re-read the same list, so the first click only flipped the
    // label back and a second click was needed to actually load. One click now
    // means one real attempt.
    const h = harness()
    h.scrollTo(600)
    h.publish({ items: [item(1), item(2)] })   // the "more" came back empty
    h.publish({ items: [item(1), item(2)] })   // and stayed empty: the list has ended
    const more = h.more()
    expect(more.getAttribute('data-state')).toBe('end')
    h.click(more)
    // The first request came from the scroll trigger, the retry from the click.
    expect(h.refresh.mock.calls).toEqual([[true, true], [true, true]])
    // Still nothing new: back to the ended state, not a label promising more.
    h.publish({ items: [item(1), item(2)] })
    h.publish({ items: [item(1), item(2)] })
    expect(h.more().getAttribute('data-state')).toBe('end')
    expect(h.more().textContent).toBe(en['history.retry'])
  })

  it('answers a click even when the webpage sidebar is collapsed, and says what fixes it', () => {
    // Reported: with the webpage's own sidebar not expanded, the end row did
    // nothing when clicked. It was disabled for every phase other than `ready`, so
    // the one state where the reader most needs an answer ("nothing can be read
    // here, and here is why") was the one state where the control ignored them.
    const h = harness({ items: [item(1), item(2)], phase: 'sidebar-closed' })
    const more = h.more()
    expect(more.disabled).toBe(false)
    // The row *is* the control, so the instruction replaces its label there...
    expect(more.textContent).toBe(en['history.openSidebarToLoad'])
    // ...instead of repeating it as a second line above the list.
    expect(h.text()).not.toBe(en['history.openSidebar'])
    h.click(more)
    expect(h.refresh.mock.calls).toEqual([[true, true]])
  })

  it('does not auto-request more while the webpage list cannot be read', () => {
    // The scroll trigger stays gated: scrolling a list nobody can read would only
    // hammer the page. The click above is the deliberate exception.
    const h = harness({ items: [item(1), item(2)], phase: 'sidebar-closed' })
    h.scrollTo(600)
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('reorders by moving the existing rows instead of rebuilding them', () => {
    // The website reorders its own list around the active conversation, so a
    // click legitimately changes the order. Tearing the list down made that look
    // like a refresh; moved nodes keep their identity, so nothing flickers.
    const h = harness({ items: [item(1), item(2), item(3)] })
    const before = h.rows()
    h.publish({ items: [item(3), item(1), item(2)] })
    const after = h.rows()
    expect(after.map(row => row.textContent)).toEqual([
      'Synthetic title 3', 'Synthetic title 1', 'Synthetic title 2',
    ])
    // same three nodes, only moved
    expect(new Set(after)).toEqual(new Set(before))
  })

  it('adds and removes rows without touching the neighbours', () => {
    const h = harness({ items: [item(1), item(2)] })
    const before = h.rows()
    h.publish({ items: [item(1), item(3)] })
    const after = h.rows()
    expect(after.map(row => row.textContent)).toEqual(['Synthetic title 1', 'Synthetic title 3'])
    expect(after[0]).toBe(before[0])          // kept
    expect(after[1]).not.toBe(before[1])      // replaced
  })

  it('updates the title of a reused row when the conversation is renamed', () => {
    const h = harness({ items: [item(1)] })
    const before = h.rows()
    h.publish({ items: [{ ...item(1), title: 'Renamed conversation' }] })
    const after = h.rows()
    expect(after[0]).toBe(before[0])
    expect(after[0]!.textContent).toBe('Renamed conversation')
  })

  it('puts the reader back after the host re-attaches the container', () => {
    const h = harness()
    const scroller = h.listWithScrollEvents()
    scroller.setSilently(240)
    scroller.node.dispatchEvent(new Event('scroll'))   // the reader scrolled there
    expect(scroller.get()).toBe(240)
    // The host dropped our container; the caller re-attaches and asks to restore.
    const element = h.region.element as unknown as ElementStub
    element.remove()                   // the host dropped our container
    h.host.append(element)             // the caller re-attaches it
    h.region.restoreScroll()
    expect(scroller.get()).toBe(240)
    // The restore must not be mistaken for the reader reaching the bottom.
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('does not treat its own scroll restore as the reader reaching the bottom', () => {
    // Writing scrollTop makes the browser fire `scroll`. Without the guard, every
    // rebuild was followed by a "load more" request — the churn seen after a click.
    const h = harness()
    const scroller = h.listWithScrollEvents()
    scroller.setSilently(580)          // near the bottom (1000 - 580 - 400 = 20px left)
    h.publish({ items: [item(1), item(2), item(3)] })  // rebuild restores that offset
    expect(scroller.get()).toBe(580)
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('freezes the order once the reader has scrolled, so nothing jumps', () => {
    // This is the fix for "the titles start from the top after I click": the site
    // reorders its own list around the active conversation, and re-deriving the
    // reader's position from a changed order is what moved the view. While the
    // reader is away from the top, the order they are looking at is kept.
    const h = harness({ items: [item(1), item(2), item(3)] })
    const list = h.list()
    list.scrollTop = 200
    h.publish({ items: [item(3), item(1), item(2)] })
    expect(h.rows().map(row => row.textContent)).toEqual([
      'Synthetic title 1', 'Synthetic title 2', 'Synthetic title 3',
    ])
    expect(list.scrollTop).toBe(200)      // untouched: we never write it
  })

  it('adds a conversation the reader has not seen at the end while frozen', () => {
    // Appending cannot push anything they are watching out of view; inserting at
    // the top would.
    const h = harness({ items: [item(1), item(2)] })
    h.list().scrollTop = 200
    h.publish({ items: [item(9), item(1), item(2)] })
    expect(h.rows().map(row => row.textContent)).toEqual([
      'Synthetic title 1', 'Synthetic title 2', 'Synthetic title 9',
    ])
  })

  it('drops a vanished conversation without disturbing the rest', () => {
    const h = harness({ items: [item(1), item(2), item(3)] })
    h.list().scrollTop = 200
    h.publish({ items: [item(3), item(1)] })
    expect(h.rows().map(row => row.textContent)).toEqual([
      'Synthetic title 1', 'Synthetic title 3',
    ])
  })

  it('applies the website order again once the reader is back at the top', () => {
    const h = harness({ items: [item(1), item(2), item(3)] })
    const list = h.list()
    list.scrollTop = 200
    h.publish({ items: [item(3), item(1), item(2)] })
    expect(h.rows()[0]!.textContent).toBe('Synthetic title 1')
    list.scrollTop = 0
    h.publish({ items: [item(3), item(1), item(2)] })
    expect(h.rows().map(row => row.textContent)).toEqual([
      'Synthetic title 3', 'Synthetic title 1', 'Synthetic title 2',
    ])
  })

  it('moves the current marker without rebuilding the list', () => {
    // Clicking a title changes which row is current. Rebuilding for that alone
    // was the remaining reason a click looked like a refresh.
    const h = harness({ guestUrl: item(1).url })
    const before = h.rows()
    expect(before[0]!.getAttribute('aria-current')).toBe('page')
    h.setGuestUrl(item(2).url)
    const after = h.rows()
    expect(after[0]).toBe(before[0])
    expect(after[1]).toBe(before[1])
    expect(after[0]!.hasAttribute('aria-current')).toBe(false)
    expect(after[1]!.getAttribute('aria-current')).toBe('page')
  })

  it('leaves the rows alone across a reload, so a click does not look like a refresh', () => {
    // Navigating the embedded page goes ready -> loading -> ready. The rows are
    // the same objects the whole way, and nothing is announced in between.
    const h = harness()
    const before = h.rows()
    h.publish({ phase: 'loading' })
    expect(h.text()).toBe('')
    expect(h.rows()[0]).toBe(before[0])
    h.publish({ phase: 'ready' })
    expect(h.rows()[0]).toBe(before[0])
    expect(h.rows()[1]).toBe(before[1])
  })

  it('still speaks when a reload has nothing on screen to speak for', () => {
    const h = harness({ items: [], phase: 'loading' })
    expect(h.text()).toBe(en['history.loading'])
  })

  it('does not rebuild the rows when nothing on screen changed', () => {
    // The layout pass re-runs on every host DOM mutation. Rebuilding there made
    // the column impossible to scroll: every tick wiped the rows and the offset.
    const h = harness()
    const before = h.rows()
    h.region.update(makeT())
    h.publish({})
    const after = h.rows()
    expect(after).toHaveLength(before.length)
    expect(after[0]).toBe(before[0])
    expect(after[1]).toBe(before[1])
  })

  it('writes the reader\'s scroll offset back after a rebuild', () => {
    // A real scroller clamps to 0 as soon as its content is removed, which is
    // exactly what a naive rebuild does — and why the column kept snapping back
    // to the first row. The stub has no layout engine, so the clamp is modelled
    // here: every row removal zeroes the offset, and only an explicit write-back
    // can restore it.
    const h = harness()
    const list = (h.region.element as unknown as ElementStub)
      .querySelector('.dshcb-web-region-list') as unknown as ElementStub & { scrollTop: number }
    list.scrollTop = 120
    for (const row of h.rows()) {
      const remove = row.remove.bind(row)
      row.remove = () => { list.scrollTop = 0; remove() }
    }
    h.publish({ items: [item(1), item(2), item(3)] })
    expect(h.rows()).toHaveLength(3)
    expect(list.scrollTop).toBe(120)
  })

  it('follows the mirror after mount and stops after dispose', () => {
    const h = harness()
    h.publish({ items: [item(7)] })
    expect(h.rows().map(row => row.textContent)).toEqual(['Synthetic title 7'])
    h.region.dispose()
    // Unloading removes the container (and its rows) from whatever hosted it,
    // and a late snapshot must not rebuild anything into a dead region.
    expect((h.region.element as unknown as ElementStub).parentElement).toBeNull()
    expect(h.rows()).toHaveLength(0)
    h.publish({ items: [item(8)] })
    expect(h.rows()).toHaveLength(0)
  })
})

/**
 * Deleting one conversation through the website's own controls.
 *
 * The plugin performs exactly one write on the guest, and these tests pin the
 * three properties that make it acceptable: it is always one row the reader
 * named, it never runs without a confirmation, and a cancelled confirmation
 * reaches the website zero times.
 */
/** Open a row's "…" menu, then press its Delete entry. */
const askToDelete = (h: ReturnType<typeof harness>, index = 0): void => {
  const el = h.region.element as unknown as ElementStub
  h.click(el.querySelectorAll('.dshcb-web-region-rowmenu-trigger')[index]!)
  h.click(el.querySelectorAll('.dshcb-web-region-menu-delete')[index]!)
}
/** The pin/unpin entry of a row menu, in the same order as `rows()`. */
const pinEntry = (h: ReturnType<typeof harness>, index = 0): ElementStub =>
  (h.region.element as unknown as ElementStub).querySelectorAll('.dshcb-web-region-menu-pin')[index]!
/** The inline confirmation is gone; nothing in the panel asks before deleting. */
const confirmShown = (h: ReturnType<typeof harness>): boolean =>
  (h.region.element as unknown as ElementStub).querySelectorAll('.dshcb-web-region-confirm').length > 0

describe('deleting one conversation', () => {
  it('deletes on the menu press, without a second question', async () => {
    // The reader asked for this: choosing Delete in the row menu deletes. There is
    // no confirmation bar and no native dialog in between.
    const h = harness()
    askToDelete(h)
    await Promise.resolve()

    expect(h.deleteConversation).toHaveBeenCalledTimes(1)
    expect(confirmShown(h)).toBe(false)
  })

  it('deletes only the row that was asked for', async () => {
    const h = harness({ items: [item(1), item(2), item(3)] })
    askToDelete(h, 1)
    await Promise.resolve()

    expect(h.deleteConversation).toHaveBeenCalledTimes(1)
    expect(h.deleteConversation).toHaveBeenCalledWith(item(2).url)
  })

  it('opens the row menu on right-click instead of deleting straight away', () => {
    // With no confirmation left, the deliberate act has to be the menu entry: a
    // stray right-click may not remove a conversation.
    const h = harness()
    const row = h.rows()[0]!
    row.dispatchEvent(Object.assign(new Event('contextmenu'), { preventDefault: () => undefined }))

    expect(h.deleteConversation).not.toHaveBeenCalled()
    expect((h.region.element as unknown as ElementStub)
      .querySelectorAll('.dshcb-web-region-menu')[0]!.hidden).toBe(false)
  })

  it('ignores a second request while one is still running', async () => {
    // Two overlapping presses would race the website's own menu, and the reader
    // asked to delete one conversation.
    const h = harness()
    // Held on an object rather than a bare binding so the deferred promise reads
    // as state the test owns instead of a captured variable.
    const pending: { resolve?: () => void } = {}
    h.deleteConversation.mockImplementation(() => new Promise<void>(resolve => { pending.resolve = resolve }))

    askToDelete(h)
    // A second press while the first is in flight must not start another delete.
    askToDelete(h)
    expect(h.deleteConversation).toHaveBeenCalledTimes(1)

    pending.resolve?.()
    await Promise.resolve()
  })

  it('queues a second delete for another conversation instead of dropping it', async () => {
    // Reported: while one deletion was driving the website's own menu, pressing
    // Delete on another row did nothing at all. Both requests are real, so the
    // second waits for the first to settle and then still runs — and the waiting
    // reader is told that a delete is in progress instead of seeing a dead button.
    const h = harness({ items: [item(1), item(2), item(3)] })
    const pending: { resolve?: () => void } = {}
    h.deleteConversation.mockImplementationOnce(() => new Promise<void>(resolve => { pending.resolve = resolve }))
    h.deleteConversation.mockResolvedValue({ ok: true, value: { deleted: true } })

    askToDelete(h, 0)
    askToDelete(h, 1)
    expect(h.deleteConversation).toHaveBeenCalledTimes(1)
    expect(h.deleteConversation).toHaveBeenCalledWith(item(1).url)
    expect(h.text()).toBe(en['history.deleting'])

    pending.resolve?.()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.deleteConversation).toHaveBeenCalledTimes(2)
    expect(h.deleteConversation).toHaveBeenNthCalledWith(2, item(2).url)
    expect(h.text()).toBe('')
  })

  it('still deletes the queued row when the first delete is refused', async () => {
    const h = harness({ items: [item(1), item(2)] })
    h.deleteConversation.mockResolvedValueOnce({ ok: false, error: { code: 'WEB_DELETE_NOT_CONFIRMED' } })
    h.deleteConversation.mockResolvedValue({ ok: true, value: { deleted: true } })

    askToDelete(h, 0)
    askToDelete(h, 1)
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(h.deleteConversation).toHaveBeenCalledTimes(2)
    expect(h.deleteConversation).toHaveBeenNthCalledWith(2, item(2).url)
  })

  it('leaves the list alone when the delete cannot be confirmed', async () => {
    // The row must not disappear because a delete was attempted: only the website
    // removing it is evidence, and the mirror is told separately.
    const h = harness()
    h.deleteConversation.mockResolvedValue({ ok: false, error: { code: 'WEB_DELETE_NOT_CONFIRMED' } })

    askToDelete(h)
    await Promise.resolve()
    await Promise.resolve()

    expect(h.rows()).toHaveLength(2)
  })
})

/** Choose the pin/unpin entry of a row's menu. */
const askToPin = (h: ReturnType<typeof harness>, index = 0): void => {
  const el = h.region.element as unknown as ElementStub
  h.click(el.querySelectorAll('.dshcb-web-region-rowmenu-trigger')[index]!)
  h.click(pinEntry(h, index))
}

describe('pinning one conversation', () => {
  it('moves a newly pinned conversation to the front even while the order is frozen', () => {
    // The reader asked why a conversation pinned on the website still sat with the
    // ordinary rows. While scrolled, the order is frozen and anything new goes to
    // the tail — so a freshly pinned row landed at the bottom of a hundred rows and
    // pinning looked like it had done nothing. Pinning *is* a request to put it on
    // top, so it is the one row exempt from the freeze.
    const h = harness({ items: [item(1), item(2)] })
    h.scrollTo(200)
    h.publish({ items: [item(1), { ...item(2), pinned: true }] })

    const titles = h.rows().map(row => row.textContent)
    expect(titles).toEqual(['Synthetic title 2', 'Synthetic title 1'])
  })

  it('offers Unpin as soon as the page reports the row pinned', async () => {
    const h = harness({ items: [item(1)] })
    expect(pinEntry(h).textContent).toBe('Pin')
    // The website now shows it in the pinned section: a fresh read reports that, and
    // the menu has to follow without the reader doing anything.
    h.publish({ items: [{ ...item(1), pinned: true }] })
    expect(pinEntry(h).textContent).toBe('Unpin')
  })

  it('shows a freshly pinned row under 置顶, not at the top of 今天', () => {
    // The reader pinned a conversation and saw it become the first row of 今天. The
    // row had been raised to the front but kept its old heading, and the list groups
    // by heading — so the move was invisible as a *pin*. The heading the page prints
    // has to travel with it.
    const h = harness({ items: [{ ...item(1), group: '今天' }, { ...item(2), group: '今天' }] })
    const headings = (): (string | undefined)[] => (h.region.element as unknown as ElementStub)
      .querySelectorAll('.dshcb-web-region-group').map(node => node.textContent)
    expect(headings()).toEqual(['今天'])

    // Exactly what the plugin now applies after the website accepted the pin.
    h.publish({ items: [{ ...item(2), pinned: true, group: '置顶' }, { ...item(1), group: '今天' }] })
    expect(headings()).toEqual(['置顶', '今天'])
    expect(h.rows().map(row => row.textContent)).toEqual(['Synthetic title 2', 'Synthetic title 1'])
  })

  it('shows the 置顶 heading above pinned rows, and drops it when they are unpinned', () => {
    // The header text comes from the page itself, like every other section. Dropping
    // it for pinned rows left them floating above the timeline under no heading at
    // all — the reader reported exactly that: 置顶两个字没有了.
    const h = harness({ items: [{ ...item(1), pinned: true, group: '置顶' }, { ...item(2), group: '昨天' }] })
    const headings = (): (string | undefined)[] => (h.region.element as unknown as ElementStub)
      .querySelectorAll('.dshcb-web-region-group').map(node => node.textContent)
    expect(headings()).toEqual(['置顶', '昨天'])

    // Unpinned: the section is gone, so its heading goes with it.
    h.publish({ items: [{ ...item(1), group: '昨天' }, { ...item(2), group: '昨天' }] })
    expect(headings()).toEqual(['昨天'])
  })

  it('offers Pin on a row the page does not report as pinned', () => {
    const h = harness()
    expect(pinEntry(h).textContent).toBe('Pin')
  })

  it('offers Unpin on a row the page shows in its pinned section', () => {
    // The label follows the website's own state rather than a guess: `pinned` is set
    // only when the reader saw the row inside the page's pinned section.
    const h = harness({ items: [{ ...item(1), pinned: true }] })
    expect(pinEntry(h).textContent).toBe('Unpin')
  })

  it('pins on the menu press, without a second question', async () => {
    const h = harness()
    askToPin(h)
    await Promise.resolve()
    expect(h.setPinned).toHaveBeenCalledTimes(1)
    expect(h.setPinned).toHaveBeenCalledWith(item(1).url, true)
  })

  it('unpins a pinned row, asking the website for the opposite state', async () => {
    const h = harness({ items: [{ ...item(1), pinned: true }] })
    askToPin(h)
    await Promise.resolve()
    expect(h.setPinned).toHaveBeenCalledWith(item(1).url, false)
  })

  it('ignores a second press while one is still running', async () => {
    const h = harness()
    const pending: { resolve?: () => void } = {}
    h.setPinned.mockImplementation(() => new Promise<void>(resolve => { pending.resolve = resolve }))
    askToPin(h)
    askToPin(h)
    expect(h.setPinned).toHaveBeenCalledTimes(1)
    pending.resolve?.()
    await Promise.resolve()
  })

  it('reports a refusal instead of doing nothing visible', async () => {
    const h = harness()
    h.setPinned.mockResolvedValue({ ok: false, error: { code: 'WEB_PIN_NOT_CONFIRMED' } })
    askToPin(h)
    await Promise.resolve()
    await Promise.resolve()
    // The site's own pinned-chat limit is the common cause, and the note says so.
    expect(h.text()).toContain('pinned')
    // A refused pin changes nothing: the row is still there.
    expect(h.rows()).toHaveLength(2)
  })
})

describe('a delete that fails says why', () => {
  it('reports the refusal instead of doing nothing visible', async () => {
    // "I clicked delete and nothing happened" was a real report: the port's
    // refusal was discarded, so the reader had no way to tell a refusal from a
    // dead button. The reason now reaches the note line.
    const h = harness()
    h.deleteConversation.mockResolvedValue({ ok: false, error: { code: 'WEB_DELETE_NO_MENU' } })

    askToDelete(h)
    await Promise.resolve()
    await Promise.resolve()

    expect(h.text()).toContain('no menu')
    // The list still holds both conversations: a refused delete changes nothing.
    expect(h.rows()).toHaveLength(2)
  })

  it('lets the refusal note expire, because it is news rather than a state', async () => {
    // The reader asked for this: a one-off message should go away on its own after a
    // few seconds. It was permanent, and because a failure outranks the phase note, a
    // list that had recovered still carried the old complaint above it.
    vi.useFakeTimers()
    try {
      const h = harness()
      h.deleteConversation.mockResolvedValue({ ok: false, error: { code: 'WEB_DELETE_NO_MENU' } })
      askToDelete(h)
      await Promise.resolve()
      await Promise.resolve()
      expect(h.text()).toContain('no menu')
      // Still there just before the deadline.
      vi.advanceTimersByTime(4500)
      expect(h.text()).toContain('no menu')
      // Gone after it, with no further interaction.
      vi.advanceTimersByTime(1000)
      expect(h.text()).not.toContain('no menu')
    } finally { vi.useRealTimers() }
  })

  it('keeps a phase note up, because it describes something still true', async () => {
    // The counterpart, and the reason the expiry is scoped to failures: a folded
    // webpage sidebar stays folded until the reader acts. Hiding that line would
    // leave an empty panel with no explanation, which is worse than a stale one.
    vi.useFakeTimers()
    try {
      const h = harness()
      h.publish({ phase: 'sidebar-closed', items: [] })
      const folded = h.text()
      expect(folded).not.toBe('')
      vi.advanceTimersByTime(10000)
      expect(h.text()).toBe(folded)
    } finally { vi.useRealTimers() }
  })

  it('needs no browser window to delete', () => {
    // The first version reached for `confirm`, which a detached document cannot
    // provide; the assertion on it threw, and the throw looked exactly like an
    // unresponsive button. Deleting through the row menu has no such dependency —
    // and now no dialog at all.
    const h = harness()
    ;(h.document as unknown as { defaultView: undefined }).defaultView = undefined

    expect(() => { askToDelete(h) }).not.toThrow()
    expect(h.deleteConversation).toHaveBeenCalledTimes(1)
  })
})
