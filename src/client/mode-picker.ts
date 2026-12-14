/**
 * Plugin-owned two-button mode switch, inserted into the sidebar next to the
 * New Session button.
 *
 * This was a listbox trigger plus a portaled popover. A dropdown hides the
 * inactive mode behind a click, which is the wrong shape for a two-state
 * switch that is always visible: the sidebar row now carries both segments
 * directly, and the active one is marked with `aria-pressed`.
 *
 * The element is deliberately small and flat — it sits in a sidebar row
 * alongside the host's own button, so it inherits the surrounding chrome
 * rather than competing with it.
 *
 * @module dsh-webchat-bridge-plus/client/mode-picker
 */
import { createBridgeIcon } from './icons'
import type { Translate } from './presentation'

export type ChatBridgeMode = 'work' | 'chat'
export interface ModePicker {
  readonly element: HTMLDivElement
  update(mode: ChatBridgeMode, t: Translate): void
  dispose(): void
}

/** Both segments, in visual order. */
const MODES = ['work', 'chat'] as const

let nextPickerId = 0

export function createModePicker(onSelect: (mode: ChatBridgeMode) => void): ModePicker {
  const element = document.createElement('div')
  element.className = 'dshcb-mode-picker'
  element.id = `dshcb-mode-picker-${++nextPickerId}`
  element.setAttribute('role', 'group')
  let selected: ChatBridgeMode = 'work'
  let disposed = false

  const segments = MODES.map(mode => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'dshcb-mode-segment'
    button.dataset.mode = mode
    button.setAttribute('aria-pressed', 'false')
    const glyph = document.createElement('span')
    glyph.className = 'dshcb-mode-glyph'
    glyph.append(createBridgeIcon(mode))
    const label = document.createElement('span')
    label.className = 'dshcb-mode-label'
    button.append(glyph, label)
    button.addEventListener('click', () => {
      if (disposed || mode === selected) return
      onSelect(mode)
    })
    element.append(button)
    return { mode, button, label }
  })

  return {
    element,
    update(mode, t) {
      if (disposed) return
      selected = mode
      const group = t('mode.group')
      if (element.getAttribute('aria-label') !== group) element.setAttribute('aria-label', group)
      for (const segment of segments) {
        const active = segment.mode === mode
        segment.button.setAttribute('aria-pressed', String(active))
        const text = t(segment.mode === 'chat' ? 'mode.chatArea' : 'mode.workspace')
        if (segment.label.textContent !== text) segment.label.textContent = text
        const name = t(segment.mode === 'chat' ? 'mode.chatDescription' : 'mode.workDescription')
        if (segment.button.title !== name) segment.button.title = name
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      element.remove()
    },
  }
}
