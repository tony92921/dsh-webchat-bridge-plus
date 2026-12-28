/** Version-scoped additions for native chrome holes that do not expose a Slot. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PresentedWebCarrier } from '../adapters/desktop-web-carrier'
import { DEEPSEEK_WEB_URL } from '../adapters/desktop-web-carrier'
import type { ChatBridgeController } from './state/controller'
import { NS } from './locales'
import { PANEL_ID } from './panel-id'
import { createModePicker, type ModePicker } from './mode-picker'
import type { DshSidebarPreferenceStore } from '../storage/sidebar-preference'
import {
  createSidebarWebRegion, regionAction, REGION_REPLACED_ATTRIBUTE, type SidebarWebRegion,
} from './sidebar-region'

/**
 * The sidebar's workspace/session browsing area, by partial class name.
 *
 * The host uses CSS modules, so the prefix changes with every host build while
 * the exported name (`regionArea`) survives; matching the suffix is the only
 * anchor that survives an upgrade. Same technique as the host-generation
 * selectors the mobile layer uses.
 */
const REGION_SELECTOR = '[class*="regionArea"]'

/**
 * The row the host wraps its New Session button in, and the slot it publishes
 * there (`sidebar.session.action`, added in 0.2.2).
 *
 * The slot attribute is the anchor rather than the CSS-module class because the
 * class prefix changes with every host build while a published slot name is
 * part of the host's public surface.
 */
const NEW_SESSION_ROW = '[data-slot="sidebar.session.action"]'

/**
 * The sidebar column itself, matched by CSS-module suffix.
 *
 * The host stopped publishing `data-sidebar-collapsed` on the frame in 0.2.2.
 * The remaining signal is the `collapsed` class on the root column, whose
 * prefix changes every build — hence a suffix match, scoped to the column that
 * contains the region anchor rather than to the whole document.
 */
const COLLAPSED_RAIL_CLASS = 'collapsed'

/**
 * Smallest height the conversation list is given inside the sidebar column.
 *
 * The column's grid row is auto-sized, so the height has to be computed rather
 * than inherited. This floor keeps the list usable even when the sidebar is
 * short; below it the header and a row or two would not fit.
 */
const WEB_REGION_MIN_HEIGHT_PX = 160

/**
 * Space left below the list so it stops short of the viewport's bottom edge.
 *
 * The list is sized in pixels against the viewport now (the column it lives in is
 * content-height in 0.2.2, so it cannot bound anything). This gap keeps the last
 * row off the very edge — the sidebar's account row sits there — and gives the
 * scrollbar an end that is visibly on screen.
 */
const WEB_REGION_BOTTOM_GAP_PX = 24

/**
 * Whether the sidebar column holding `anchor` is currently the collapsed rail.
 *
 * Only the *immediate* column is considered, and only as an addition to the
 * attribute the host used to publish. A wider climb was tried and reverted: any
 * ancestor whose generated class happened to end in "collapsed" made an expanded
 * sidebar look folded, and the consequence of that mistake is severe — the
 * host's workspace area is marked hidden and our replacement is hidden too, so
 * the reading column goes blank with no list and no host content.
 *
 * @param anchor - the region anchor inside the sidebar column, when one exists.
 * @returns true only when the anchor's own parent column carries that class.
 */
export function isInCollapsedRail(anchor: HTMLElement | undefined): boolean {
  const column = anchor?.parentElement
  if (column == null) return false
  const classes = column.className
  if (typeof classes !== 'string') return false
  // The generated prefix varies per build; the stable part is the suffix.
  return classes.split(/\s+/).some(name => name.endsWith(`_${COLLAPSED_RAIL_CLASS}`))
}

/** One candidate button, described by facts the caller can observe. */
export interface NewSessionCandidate {
  /** Whether the button carries the visible New Session text (not just the aria-label). */
  labelled: boolean
  /** Whether the button sits inside the host's New Session row. */
  inNewSessionRow: boolean
  /** Measured width, used only for hosts that predate the row marker. */
  width: number
}

/**
 * Choose which button the mode switch sits beside, from structure alone.
 *
 * The important property is what is *not* consulted: nothing about the switch's
 * own presence. An earlier version decided by measured width, which the switch
 * itself changed once inserted into the host's flex row — the switch narrowed
 * the button, the narrower button said the switch did not belong, removing it
 * restored the width, and the two states alternated forever ("the left sidebar
 * shakes"). Structure is stable under our own insertions, so this cannot loop.
 *
 * @param candidates - every button carrying the New Session aria-label.
 * @returns the one to attach beside, or `undefined` when no single one is meant.
 */
export function chooseNewSession<T extends NewSessionCandidate>(candidates: readonly T[]): T | undefined {
  const labelled = candidates.filter(candidate => candidate.labelled)
  // 0.2.2+: the row marker identifies it exactly, and the brand mark — which
  // shares the aria-label — is never inside that row.
  const inRow = labelled.filter(candidate => candidate.inNewSessionRow)
  if (inRow.length === 1) return inRow[0]
  if (inRow.length > 1) return undefined
  // Hosts without the marker: the wide labelled button is the New Session one and
  // the brand mark is the narrow one. Both carry the label, so "the only match"
  // is never true here — width is the discriminator, and it is safe to consult
  // because no control of ours is inside either button.
  const wide = labelled.filter(candidate => candidate.width >= 100)
  return wide.length === 1 ? wide[0] : undefined
}

/** Owns only added nodes and capture listeners; never replaces a host component. */
export function installDesktopLayout(
  ctx: Context,
  controller: ChatBridgeController,
  carrier: PresentedWebCarrier,
  sidebarPreference: DshSidebarPreferenceStore,
): () => void {
  const t = ctx.locale.bind(NS)
  const sidebarText = ctx.locale.bind('sidebar')
  const buttons = new Map<HTMLButtonElement, () => void>()
  let selector: ModePicker | undefined
  let selectorTarget: HTMLButtonElement | undefined
  let webRegion: SidebarWebRegion | undefined
  let regionAnchor: HTMLElement | undefined
  let queued = false
  let frame = 0
  let active = true
const isChat = (): boolean => ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL_ID
  const chat = (): void => { controller.openChatPanel() }
  const newChat = (): void => { carrier.open({ url: DEEPSEEK_WEB_URL }); chat() }

  /**
   * Hand the sidebar slot back to the host.
   *
   * The marker attribute must go even when our container was already removed:
   * leaving it behind would hide the host's workspace area with nothing in its
   * place, which is the one failure mode this module must never produce.
   */
  const releaseRegion = (): void => {
    webRegion?.dispose()
    webRegion = undefined
    regionAnchor?.removeAttribute(REGION_REPLACED_ATTRIBUTE)
    regionAnchor = undefined
  }


  const schedule = (): void => {
    if (!active || queued) return
    queued = true
    frame = requestAnimationFrame(sync)
  }

  const sync = (): void => {
    queued = false
    if (!active) return
    // The carrier reports itself unavailable while the guest is between documents
    // — which is every time the reader opens a conversation. Releasing the region
    // there destroyed the list and rebuilt it at scroll 0 on exactly the
    // interaction this feature exists for, so a transient state must change
    // nothing. A host that genuinely has no bridge never reaches the mount path,
    // and leaving chat mode still releases.
    if (carrier.capability.state !== 'available') return
    const label = sidebarText('session.new.label')
    const matches = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label]')]
      .filter(button => button.getAttribute('aria-label') === label && button.closest('.dshcb-root') === null)
    // Ambiguous/unrecognized chrome gets no interception; public Chat entry still works.
    if (matches.length > 2) {
      // Transient here too (the host re-renders the sidebar on a click), so the
      // list is left alone; only the interception is dropped.
      for (const off of buttons.values()) off()
      buttons.clear()
      selector?.dispose()
      selector = undefined
      selectorTarget = undefined
      return
    }
    for (const [button, off] of buttons) {
      if (!matches.includes(button)) { off(); buttons.delete(button) }
    }
    for (const button of matches) {
      if (buttons.has(button)) continue
      const click = (event: MouseEvent): void => {
        if (!isChat()) return
        event.preventDefault()
        event.stopImmediatePropagation()
        newChat()
      }
      button.addEventListener('click', click, true)
      buttons.set(button, () => { button.removeEventListener('click', click, true) })
    }
    // The brand button carries the same aria-label, so require the visible New Session text.
    //
    // Width was the only thing that told the two apart, and measuring it made the
    // switch depend on the layout it was itself changing: in 0.2.2 the host wraps
    // this button in `newSessionRow`, a `display:flex` row, so inserting a
    // full-width control beside it pushed the button under 100px, the next pass
    // concluded the switch did not belong, removed it, the width came back, and
    // the sidebar flickered on a loop. The brand mark lives in the logo row and
    // never in the New Session row, so structure identifies the button instead of
    // geometry — nothing here can change what it is reading.
    const visibleLabel = sidebarText('session.new')
    const wide = chooseNewSession(matches.map(button => ({
      button,
      labelled: button.textContent?.includes(visibleLabel) === true,
      inNewSessionRow: button.closest(NEW_SESSION_ROW) !== null,
      width: button.getBoundingClientRect().width,
    })))?.button
    if (selectorTarget !== wide || selector?.element.isConnected === false) {
      selector?.dispose()
      selector = undefined
      selectorTarget = wide
      // The switch sits *above* the host's New Session row (the reader asked for
      // the two to swap places). Inserting before that row rather than after it
      // keeps the switch out of the flex strip either way, which is the property
      // that matters: inside the strip it would compete with the flex:auto button
      // for the row's width.
      const slot = wide?.closest(NEW_SESSION_ROW) as HTMLElement | null
      const row = slot?.parentElement ?? null
      const reference = row ?? slot ?? wide
      const host = reference?.parentElement ?? null
      if (reference !== undefined && host != null) {
        selector = createModePicker(mode => {
          if (mode === 'chat') chat()
          else controller.returnToWork()
        })
        host.insertBefore(selector.element, reference)
      }
    }
    if (selector !== undefined) {
      selector.update(isChat() ? 'chat' : 'work', t)
    }

    // Chat mode replaces the workspace/session browsing area with the website's
    // loaded conversation titles. The decision lives in `regionAction` so it can
    // be tested without a host; here we only carry it out.
    const regions = [...document.querySelectorAll<HTMLElement>(REGION_SELECTOR)]
    // The host marks the collapsed rail on the frame. Measuring the New Session
    // button instead — as the mode switch does — is not stable enough to decide
    // whether to *release* the region: during a host re-render that measurement
    // can momentarily fail, and disposing here threw away the list and the
    // reader's scroll position on an ordinary click.
    //
    // 0.2.2 stopped setting `data-sidebar-collapsed` on the frame: the attribute
    // now only appears inside the host's own stylesheet, so reading it returned
    // "expanded" forever and the region stayed visible on a collapsed rail. The
    // root column carries a CSS-module `collapsed` class instead, so match that
    // by suffix (the prefix changes per build) and keep the old attribute as a
    // fallback for hosts that still publish it.
    const collapsed = document.querySelector('[data-sidebar-collapsed="true"]') !== null
      || isInCollapsedRail(regions[0])
    const decision = regionAction(isChat(), collapsed, regions.length, sidebarPreference.getSnapshot())
    if (decision === 'release') {
      releaseRegion()
      return
    }
    // A transient absence (the host is mid-re-render) must change nothing: the
    // list, its rows and its scroll offset all survive to be re-attached below.
    if (decision === 'idle') return
    const anchor = regions[0]
    // Unreachable in practice (zero or many anchors returned 'idle' above), and
    // still not a reason to destroy the list.
    if (anchor === undefined) return
    // The host can replace this element when it re-renders the sidebar, and it
    // does so on ordinary interactions. Keying on the anchor's identity would
    // then throw away a perfectly good list — rows and scroll position — and
    // build a new one, which reads as "the sidebar refreshed when I clicked".
    // Our own container usually survives such a render, so only the marker moves.
    if (regionAnchor !== undefined && regionAnchor !== anchor) {
      regionAnchor.removeAttribute(REGION_REPLACED_ATTRIBUTE)
    }
    regionAnchor = anchor
    anchor.setAttribute(REGION_REPLACED_ATTRIBUTE, '')
    if (webRegion === undefined) {
      webRegion = createSidebarWebRegion({
        history: carrier.history,
        guestUrl: () => carrier.getSnapshot().url,
        probe: () => carrier.getSnapshot().probe,
        subscribeGuest: listener => carrier.subscribe(listener),
        open: url => { controller.openWebConversation(url) },
        onOpened: listener => carrier.onOpened(listener),
        refresh: (more, expand) => { controller.openChatPanel(); void carrier.history.refresh(more, expand) },
        deleteConversation: async url => {
          const removed = await carrier.deleteConversation(url)
          // Only a confirmed deletion may drop the row; the mirror forgets it and
          // re-reads so the rest of the list stays in step with the website.
          if (removed.ok) carrier.history.forget(url)
          return removed
        },
        setPinned: async (url, pinned) => {
          const changed = await carrier.setPinned(url, pinned)
          // The list is updated locally, exactly like a delete — no re-read at all.
          //
          // The reader compared the two and asked why pinning flipped the website's
          // sidebar open and shut while deleting was quiet. The difference was ours:
          // a delete applies its one known fact to the mirror (`forget`) and stops,
          // while this re-read the whole page — and that read is allowed to open and
          // fold the sidebar, so an ordinary pin made the reader watch their page flip
          // twice for a change the plugin had just made itself.
          //
          // The plugin already knows the outcome: it drove the website's own menu and
          // the site accepted it. So it applies that one fact, and lets the ordinary
          // idle watch pick up the section headings in its own time.
          //
          // Applied on a refusal too, deliberately: the website can change while the
          // plugin's verification disagrees (it did — the row was redrawn into another
          // section, which the old check could not see), and suppressing the local
          // update then would freeze the sidebar on the case that needs it most.
          // The heading travels with the result because only the page knows it, and it
          // is the difference between "the pinned conversation" and "the first row of
          // 今天" — the reader saw the latter and said so.
          const group = changed.ok ? (changed.value as { group?: string }).group : undefined
          carrier.history.setPinned(url, pinned, group)
          return changed
        },
      })
    }
    const holder = anchor.parentElement
    // An anchor that is currently detached has no parent: that is the middle of a
    // re-render, not the end of the feature. Wait for the next tick instead of
    // disposing — disposing here is what silently rebuilt the list at scroll 0.
    if (holder == null) return
    // Re-attach only when the host has actually detached or re-parented us, and
    // put the reader back afterwards: re-inserting resets a scroller. Adjacency is
    // not required — the stylesheet matches the marker as a following sibling.
    if (!webRegion.element.isConnected || webRegion.element.parentElement !== holder) {
      holder.insertBefore(webRegion.element, anchor)
      webRegion.restoreScroll()
    }
    // 0.2.2 lays the scroll column out as a CSS **grid**, and every host child
    // carries an explicit `grid-area`. An element without a placement is auto-
    // placed into whatever cell is free — measured live, ours landed in the
    // `4px` column of an `8px` row, so a correctly populated list of 100
    // conversations rendered at 4x8 pixels and the sidebar looked empty.
    //
    // Copying the anchor's own area puts the list where the host's session list
    // would have been. The area is a generated value, so it has to be read at
    // runtime rather than written in the stylesheet.
    const anchorArea = getComputedStyle(anchor).gridArea
    if (anchorArea !== '' && anchorArea !== 'auto' && webRegion.element.style.gridArea !== anchorArea) {
      webRegion.element.style.gridArea = anchorArea
    }
    // That row is `auto`-sized, so the box cannot inherit a height from it —
    // `height:100%` resolves against an auto row and does nothing. Sizing it to
    // the visible remainder of the scroll column keeps the list inside the
    // sidebar: without this the full 100-row list grew the grid to 3398px and
    // pushed the whole column into page-level scrolling. The list inside then
    // scrolls on its own, which is the behaviour a reader expects.
    //
    // It must also be clamped to the space actually on screen, and that clamp is
    // the fix for the reader's report that **the wheel did nothing over this
    // list**. `holder` is the scroll column, and in 0.2.2 its height is its
    // *content* height — 100 rows made it ~3400px tall — so `columnRect.height -
    // above` sized our box to the whole content. The inner list then had nothing to
    // overflow, produced no scrollbar, and the only thing clipping it was an
    // ancestor with `overflow: hidden` that does not accept a wheel: the rows below
    // the fold were unreachable by any gesture. The row is auto-sized, so its own
    // height is not a limit either — the viewport is the one honest bound.
    const columnRect = holder.getBoundingClientRect()
    const selfRect = webRegion.element.getBoundingClientRect()
    const above = Math.max(0, selfRect.top - columnRect.top)
    const roomBelowTop = Math.max(0, window.innerHeight - selfRect.top - WEB_REGION_BOTTOM_GAP_PX)
    const available = Math.max(
      WEB_REGION_MIN_HEIGHT_PX,
      Math.min(columnRect.height - above, roomBelowTop),
    )
    const height = `${Math.round(available)}px`
    if (webRegion.element.style.height !== height) {
      webRegion.element.style.height = height
      webRegion.element.style.maxHeight = height
      webRegion.element.style.flex = 'none'
    }
    // Marking the host area hidden and hiding our own container must never
    // happen separately: if our list is not on screen, the host's content has to
    // come back, or the reading column is blank with neither. Keeping the marker
    // tied to our visibility makes that impossible by construction, instead of
    // relying on the collapsed decision being right — the one guess that has now
    // been wrong once (a wrong "collapsed" blanked the whole column).
    const shown = decision === 'visible'
    if (shown) anchor.setAttribute(REGION_REPLACED_ATTRIBUTE, '')
    else anchor.removeAttribute(REGION_REPLACED_ATTRIBUTE)
    webRegion.setVisible(shown)
    webRegion.update(t)
  }
  const observer = new MutationObserver(schedule)
  observer.observe(document.body, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['aria-label', 'data-content-phase', 'data-phase'] })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-platform', 'data-fullscreen'] })
  const offLocale = ctx.locale.subscribe(schedule)
  const offPanel = ctx.layout.panelInfo.subscribe(schedule)
  const offSidebarPreference = sidebarPreference.subscribe(schedule)
  window.addEventListener('resize', schedule)
  sync()
  return () => {
    active = false
    cancelAnimationFrame(frame)
    observer.disconnect()
    offLocale()
    offPanel()
    offSidebarPreference()
    window.removeEventListener('resize', schedule)
    for (const off of buttons.values()) off()
    buttons.clear()
    selector?.dispose()
    // Unloading must never leave the host's workspace area hidden.
    releaseRegion()
  }
}
