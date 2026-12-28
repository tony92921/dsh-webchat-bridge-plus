/**
 * Choosing where the mode switch attaches in the host sidebar.
 *
 * The scope is deliberately narrow: this pins the *decision*, not the plugin's
 * chrome. It exists because the previous decision was made from the width of
 * the button it sat beside — a measurement the switch itself changed once the
 * host wrapped that button in a flex row, so the switch concluded it did not
 * belong, removed itself, restored the width, and re-inserted: the reader saw
 * "the left sidebar shakes". A decision that reads only structure cannot do
 * that, and these tests state that as the property rather than as a behaviour.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { chooseNewSession, isInCollapsedRail, type NewSessionCandidate } from '../src/client/desktop-layout'
/** A candidate with the plain default: labelled, wide, outside the row. */
const candidate = (overrides: Partial<NewSessionCandidate> = {}): NewSessionCandidate => ({
  labelled: true,
  inNewSessionRow: false,
  width: 240,
  ...overrides,
})

describe('choosing the New Session button', () => {
  it('picks the button the host marked as its session action', () => {
    // 0.2.2: the brand mark shares the aria-label but lives in the logo row, so
    // the row marker is what separates them.
    const brand = candidate({ inNewSessionRow: false, width: 240 })
    const real = candidate({ inNewSessionRow: true, width: 240 })
    expect(chooseNewSession([brand, real])).toBe(real)
  })

  it('still finds it when the inserted switch has made the button narrow', () => {
    // The regression itself: structure wins, so a squeezed button is still
    // recognised. Deciding by width here is what oscillated.
    const real = candidate({ inNewSessionRow: true, width: 40 })
    expect(chooseNewSession([candidate({ inNewSessionRow: false }), real])).toBe(real)
  })

  it('gives up rather than guessing when two buttons claim the row', () => {
    // A host that renders two session actions is one we do not understand;
    // attaching beside an arbitrary one is worse than not attaching.
    const first = candidate({ inNewSessionRow: true })
    const second = candidate({ inNewSessionRow: true })
    expect(chooseNewSession([first, second])).toBeUndefined()
  })

  it('ignores a button without the visible New Session text', () => {
    // The aria-label alone is shared with the brand mark, so the visible text is
    // what says "this is the real control".
    const brand = candidate({ labelled: false, inNewSessionRow: true })
    expect(chooseNewSession([brand])).toBeUndefined()
  })

  it('falls back to the wide labelled button on hosts without the row marker', () => {
    // Pre-0.2.2 layouts publish no slot. Only the wide labelled button is the
    // session control there, and nothing of ours is inside it to skew the number.
    const brand = candidate({ width: 28 })
    const real = candidate({ width: 240 })
    expect(chooseNewSession([brand, real])).toBe(real)
  })

  it('declines the fallback when the labelled button is the narrow one', () => {
    // In that layout a narrow labelled button is the brand mark, so there is no
    // session control to attach to.
    expect(chooseNewSession([candidate({ width: 28 })])).toBeUndefined()
  })

  it('does not depend on the number of unlabelled buttons', () => {
    // Only what the returned candidate's own facts say may matter, so adding
    // unrelated buttons (host toolbars, panel rows) cannot change the answer.
    const real = candidate({ inNewSessionRow: true })
    const noise = [candidate({ labelled: false }), candidate({ labelled: false, width: 10 })]
    expect(chooseNewSession([...noise, real])).toBe(real)
  })

  it('returns nothing for an empty sidebar', () => {
    expect(chooseNewSession([])).toBeUndefined()
  })
})

/** A minimal element whose parent chain the helper walks. */
const node = (className: string, parent: HTMLElement | null = null): HTMLElement =>
  ({ className, parentElement: parent }) as unknown as HTMLElement

describe('collapsed rail detection', () => {
  it('reports collapsed only from the anchor\'s own column', () => {
    // The host's generated prefix changes per build; the suffix is what survives.
    const column = node('wtg9ga_root wtg9ga_collapsed')
    const anchor = node('wtg9ga_regionArea', column)
    expect(isInCollapsedRail(anchor)).toBe(true)
  })

  it('does not report collapsed for an expanded column', () => {
    const column = node('wtg9ga_root wtg9ga_wide')
    expect(isInCollapsedRail(node('wtg9ga_regionArea', column))).toBe(false)
  })

  it('ignores a collapsed class further up the tree', () => {
    // The regression: climbing four ancestors matched an unrelated collapsible
    // container, an expanded sidebar was declared folded, and because "hidden"
    // also marks the host area hidden, the whole reading column went blank.
    const outer = node('some_collapsed_group')
    const column = node('wtg9ga_root wtg9ga_wide', outer)
    expect(isInCollapsedRail(node('wtg9ga_regionArea', column))).toBe(false)
  })

  it('treats a detached anchor as expanded', () => {
    // Mid-re-render there is no parent to inspect; assuming collapsed would blank
    // the column for a frame on every host render.
    expect(isInCollapsedRail(node('wtg9ga_regionArea'))).toBe(false)
    expect(isInCollapsedRail(undefined)).toBe(false)
  })
})

describe('sizing the conversation list inside the sidebar column', () => {
  it('bounds the list by the viewport, not by the column content height', () => {
    // The reader's report: the wheel does nothing over the conversation list.
    //
    // In 0.2.2 the sidebar column is a grid row whose height is its *content* —
    // 100 rows made it ~3400px tall. Sizing our box to `column.height - above`
    // therefore gave the inner list no overflow at all: no scrollbar, and the only
    // thing clipping it was an ancestor with `overflow: hidden`, which does not
    // accept a wheel. Every row below the fold was unreachable by any gesture.
    //
    // This is a source-shape check because the arithmetic needs a real layout to
    // mean anything; what it pins is that the viewport is consulted at all, which
    // is the property that was missing.
    const source = readFileSync(new URL('../src/client/desktop-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain('WEB_REGION_BOTTOM_GAP_PX')
    // The viewport clamp is present and combined with the column bound.
    expect(source).toContain('window.innerHeight - selfRect.top')
    expect(source).toMatch(/Math\.min\(\s*columnRect\.height - above,\s*roomBelowTop,?\s*\)/)
    // The floor survives, so a short sidebar still gets a usable list.
    expect(source).toMatch(/Math\.max\(\s*WEB_REGION_MIN_HEIGHT_PX,/)
  })

  it('updates the list locally after a pin, without re-reading the page', () => {
    // The reader compared pinning to deleting and asked why one is quiet while the
    // other flips the website's sidebar open and shut twice. The difference was ours:
    // a delete applies its one known fact to the mirror and stops, while this
    // re-read the page — and a read is allowed to open and fold that sidebar, so an
    // ordinary pin made them watch their page flip for a change the plugin had just
    // made itself. Both gestures now apply one fact locally and stop.
    const source = readFileSync(new URL('../src/client/desktop-layout.ts', import.meta.url), 'utf8')
    const from = source.indexOf('setPinned:')
    expect(from).toBeGreaterThan(-1)
    const pinPort = source.slice(from, source.indexOf('return changed', from))
    expect(pinPort).toContain('carrier.setPinned')
    expect(pinPort).toContain('carrier.history.setPinned')
    // No page read at all, in either the dropping or the expansion form.
    expect(pinPort).not.toContain('history.refresh')
    expect(pinPort).not.toContain('history.resync')
    // Symmetric with the delete port, which is the comparison the reader made.
    const deleteFrom = source.indexOf('deleteConversation:')
    const deletePort = source.slice(deleteFrom, source.indexOf('setPinned:', deleteFrom))
    expect(deletePort).toContain('carrier.history.forget')
    expect(deletePort).not.toContain('history.refresh')
    expect(deletePort).not.toContain('history.resync')
  })
})

describe('DSH sidebar display preference wiring', () => {
  it('subscribes to the live preference, feeds it into the region decision, and releases the slot', () => {
    const source = readFileSync(new URL('../src/client/desktop-layout.ts', import.meta.url), 'utf8')
    expect(source).toContain('sidebarPreference.subscribe(schedule)')
    expect(source).toContain('regionAction(isChat(), collapsed, regions.length, sidebarPreference.getSnapshot())')
    expect(source).toContain('offSidebarPreference()')
  })
})
