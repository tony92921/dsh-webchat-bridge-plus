/**
 * Minimal Markdown renderer for archived message bodies.
 *
 * The archive stores plain text: capture strips the website's highlight markup
 * and keeps only fenced code with its language tag, so nothing here can restore
 * the original DOM. What it can do is render the same *source* the website
 * rendered, which is how a conversation looks like itself again.
 *
 * Two rules make this safe to point at untrusted user content:
 *
 *  - every node is a React element, so text is text and can never become markup
 *    (no `dangerouslySetInnerHTML` anywhere in this file);
 *  - the emitted element set is fixed and small — block code, inline code,
 *    emphasis, headings, list items, quotes. Anything unrecognised stays literal.
 *
 * Syntax colouring is a per-language token table rather than a real parser: the
 * goal is that code reads like code, and a wrong guess must only ever mis-colour
 * a token, never drop or reorder a character.
 *
 * @module dsh-webchat-bridge-plus/client/markdown
 */

import { createElement, Fragment, type ReactNode } from 'react'
import { highlight } from './highlight'

/** One fenced block found while scanning. */
interface Fence {
  /** 0-based line index of the opening fence. */
  start: number
  /** 0-based line index of the closing fence, or the last line when unclosed. */
  end: number
  language: string
  body: readonly string[]
}

/**
 * Find fenced code blocks without interpreting anything inside them.
 *
 * An unclosed fence runs to the end of the text, which is what the writer meant
 * and what the website shows while streaming.
 */
function scanFences(lines: readonly string[]): Fence[] {
  const fences: Fence[] = []
  let open: { start: number; marker: string; language: string } | undefined
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const match = /^(\s{0,3})(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(line)
    if (match === null) continue
    const marker = match[2] ?? ''
    if (open === undefined) {
      open = { start: index, marker: marker[0] === '~' ? '~' : '`', language: match[3] ?? '' }
      continue
    }
    if ((marker[0] === '~' ? '~' : '`') !== open.marker || marker.length < open.marker.length) continue
    fences.push({ start: open.start, end: index, language: open.language, body: lines.slice(open.start + 1, index) })
    open = undefined
  }
  if (open !== undefined) {
    fences.push({ start: open.start, end: lines.length - 1, language: open.language, body: lines.slice(open.start + 1) })
  }
  return fences
}

/**
 * Colour inline spans without touching the text.
 *
 * Splitting on a regex with one capture group keeps the delimiters, so joining
 * the parts always reproduces the input exactly.
 */
function inline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  const pattern = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)/g
  let last = 0
  let match: RegExpExecArray | null
  let counter = 0
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index))
    const token = match[0]
    const key = `${keyPrefix}-${String(counter)}`
    counter += 1
    if (match[1] !== undefined) {
      nodes.push(createElement('code', { key, className: 'dshcb-md-code' }, token.slice(1, -1)))
    } else if (match[2] !== undefined) {
      nodes.push(createElement('strong', { key }, token.slice(2, -2)))
    } else {
      nodes.push(createElement('em', { key }, token.slice(1, -1)))
    }
    last = match.index + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

/** Render the lines between two fences as ordinary prose. */
function prose(lines: readonly string[], keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let paragraph: string[] = []
  let counter = 0
  const flush = (): void => {
    if (paragraph.length === 0) return
    const key = `${keyPrefix}-p${String(counter)}`
    counter += 1
    nodes.push(createElement('p', { key, className: 'dshcb-md-p' }, inline(paragraph.join('\n'), key)))
    paragraph = []
  }
  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading !== null) {
      flush()
      const level = (heading[1] ?? '#').length
      const key = `${keyPrefix}-h${String(counter)}`
      counter += 1
      // Heading levels are clamped to h3..h6: an archive panel never needs an h1.
      nodes.push(createElement(`h${String(Math.min(6, level + 2))}`, { key, className: 'dshcb-md-h' }, inline(heading[2] ?? '', key)))
      continue
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (item !== null) {
      flush()
      const key = `${keyPrefix}-li${String(counter)}`
      counter += 1
      const ordered = /\d/.test(item[2] ?? '-')
      nodes.push(createElement('div', { key, className: `dshcb-md-li${(item[1] ?? '').length >= 2 ? ' dshcb-md-li-nested' : ''}` },
        createElement('span', { className: 'dshcb-md-bullet' }, ordered ? (item[2] ?? '') : '•'),
        createElement('span', null, inline(item[3] ?? '', key))))
      continue
    }
    const quote = /^>\s?(.*)$/.exec(line)
    if (quote !== null) {
      flush()
      const key = `${keyPrefix}-q${String(counter)}`
      counter += 1
      nodes.push(createElement('blockquote', { key, className: 'dshcb-md-quote' }, inline(quote[1] ?? '', key)))
      continue
    }
    if (line.trim() === '') { flush(); continue }
    paragraph.push(line)
  }
  flush()
  return nodes
}

/**
 * Render one archived message body as Markdown.
 *
 * @param props.text - the stored plain-text body.
 * @returns React nodes; code blocks keep their language but not the website's colours.
 */
export function renderMarkdown(text: string): ReactNode {
  const lines = text.split('\n')
  const fences = scanFences(lines)
  const nodes: ReactNode[] = []
  let cursor = 0
  for (const [index, fence] of fences.entries()) {
    if (fence.start > cursor) nodes.push(...prose(lines.slice(cursor, fence.start), `s${String(index)}`))
    const key = `f${String(index)}`
    const language = fence.language.toLowerCase()
    const code = fence.body.join('\n')
    nodes.push(createElement('div', { key, className: 'dshcb-md-block' },
      createElement('div', { className: 'dshcb-md-block-head' },
        createElement('span', { className: 'dshcb-md-lang' }, language === '' ? 'text' : language)),
      createElement('pre', { className: 'dshcb-md-pre' },
        createElement('code', null, highlight(code, language)))))
    cursor = fence.end + 1
  }
  if (cursor < lines.length) nodes.push(...prose(lines.slice(cursor), 'tail'))
  return createElement(Fragment, null, ...nodes)
}
