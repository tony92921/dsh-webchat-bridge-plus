/**
 * Token colouring for fenced code in archived messages.
 *
 * The website colours code with a highlighter whose markup capture strips, so
 * the archive holds only the source. This module rebuilds the colours from that
 * source: each language is a token table applied in one left-to-right pass.
 *
 * The contract that makes a hand-written tokeniser safe here is that it must be
 * **lossless and ordered**: every emitted character comes from the input, in
 * input order, so a wrong keyword never deletes or reorders code. A token that
 * matches nothing is emitted as plain text. Nothing is ever dropped.
 *
 * @module dsh-webchat-bridge-plus/client/highlight
 */

import { createElement, Fragment, type ReactNode } from 'react'

/** One colouring rule: what to match, and which class paints it. */
interface Rule {
  pattern: string
  className: string
}

/**
 * Rules for C-like languages (JS/TS/Python/Go/Rust/Java/C/…).
 *
 * Order matters: comments and strings are matched before identifiers so that
 * `// it's` inside a string is not cut in half, and the engine is sticky
 * (`y`) so every rule is tried at the exact cursor position.
 */
const CLike: readonly Rule[] = [
  { pattern: '\\/\\/[^\\n]*|#[^\\n]*', className: 'dshcb-hl-comment' },
  { pattern: '\\/\\*[\\s\\S]*?\\*\\/', className: 'dshcb-hl-comment' },
  { pattern: '`(?:\\\\.|[^`\\\\])*`', className: 'dshcb-hl-string' },
  { pattern: '"(?:\\\\.|[^"\\\\\\n])*"', className: 'dshcb-hl-string' },
  { pattern: "'(?:\\\\.|[^'\\\\\\n])*'", className: 'dshcb-hl-string' },
  { pattern: '\\b(?:0[xX][0-9a-fA-F]+|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b', className: 'dshcb-hl-number' },
  { pattern: '\\b(?:true|false|null|undefined|None|True|False|nil|NaN)\\b', className: 'dshcb-hl-constant' },
  { pattern: '\\b(?:const|let|var|function|class|interface|type|enum|import|export|from|default|return|if|else|for|while|do|switch|case|break|continue|try|catch|finally|throw|new|this|super|extends|implements|async|await|yield|static|public|private|protected|readonly|void|in|of|typeof|instanceof|delete|def|elif|lambda|pass|raise|with|as|assert|global|nonlocal|print|fn|mut|impl|trait|match|loop|struct|pub|use|mod|where|go|defer|chan|select|func|range|package|foreach|using|namespace|int|float|double|char|bool|string|byte|long|short|unsigned|signed|sizeof|extern|typedef)\\b', className: 'dshcb-hl-keyword' },
]

/**
 * CSS/SCSS: the C table mis-reads hex colours as comments, so CSS gets its own
 * table with selectors, at-rules and properties distinguished instead.
 */
const CSS: readonly Rule[] = [
  { pattern: '\\/\\*[\\s\\S]*?\\*\\/', className: 'dshcb-hl-comment' },
  { pattern: '"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'', className: 'dshcb-hl-string' },
  { pattern: '#[0-9a-fA-F]{3,8}\\b', className: 'dshcb-hl-number' },
  { pattern: '\\b\\d+(?:\\.\\d+)?(?:px|em|rem|vh|vw|%|s|ms|deg|fr)?\\b', className: 'dshcb-hl-number' },
  { pattern: '[.#][\\w-]+(?:\\s*[>+~]\\s*[.#]?[\\w-]+)*', className: 'dshcb-hl-keyword' },
  { pattern: '@[\\w-]+', className: 'dshcb-hl-constant' },
  { pattern: '\\b[a-zA-Z-]+(?=\\s*:)', className: 'dshcb-hl-property' },
]

/**
 * Shell/serialized data: `#` is a comment for shell and YAML but a plain
 * character in JSON, so JSON reuses the C table minus the `#` rule.
 */
const SHELL: readonly Rule[] = [
  { pattern: '#[^\\n]*', className: 'dshcb-hl-comment' },
  { pattern: '"(?:\\\\.|[^"\\\\\\n])*"|\'[^\'\\n]*\'', className: 'dshcb-hl-string' },
  { pattern: '\\$\\{[^}]*\\}|\\$[A-Za-z_][\\w]*', className: 'dshcb-hl-constant' },
  { pattern: '\\b(?:if|then|else|elif|fi|for|while|do|done|case|esac|function|return|export|local|echo|cd|exit)\\b', className: 'dshcb-hl-keyword' },
]

const JSON_RULES: readonly Rule[] = [
  { pattern: '"(?:\\\\.|[^"\\\\\\n])*"\\s*(?=:)', className: 'dshcb-hl-property' },
  { pattern: '"(?:\\\\.|[^"\\\\\\n])*"', className: 'dshcb-hl-string' },
  { pattern: '\\b(?:true|false|null)\\b', className: 'dshcb-hl-constant' },
  { pattern: '-?\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b', className: 'dshcb-hl-number' },
]

/** Languages whose source should be left as one uncoloured run. */
const PLAIN = new Set(['text', 'txt', 'plain', 'plaintext', 'log', 'output', ''])

/** Pick the token table for one fence language. */
function rulesFor(language: string): readonly Rule[] {
  if (PLAIN.has(language)) return []
  if (['css', 'scss', 'less', 'sass'].includes(language)) return CSS
  if (['json', 'jsonc'].includes(language)) return JSON_RULES
  if (['sh', 'bash', 'shell', 'zsh', 'console', 'yaml', 'yml', 'toml', 'ini', 'conf', 'dockerfile', 'makefile'].includes(language)) return SHELL
  return CLike
}

/**
 * Compile each rule on its own, sticky, so it can only ever match at the cursor.
 *
 * One combined alternation was the obvious approach and the wrong one: a rule
 * that matched a *shorter* prefix in an earlier branch swallowed the cursor
 * position that a later branch needed, so `1 // hi` coloured the comment but not
 * the digit. Trying the rules in order at a fixed cursor gives the same
 * precedence without the interference.
 */
interface Compiled { matcher: RegExp; className: string }

const compiled = new Map<string, readonly Compiled[]>()

function matcherFor(language: string): readonly Compiled[] {
  const cached = compiled.get(language)
  if (cached !== undefined) return cached
  const built = rulesFor(language).map(rule => ({ matcher: new RegExp(rule.pattern, 'my'), className: rule.className }))
  compiled.set(language, built)
  return built
}

/**
 * Colour one code block.
 *
 * @param code - the exact source, already dedented by the page.
 * @param language - the fence info string, lower-cased by the caller.
 * @returns nodes that concatenate back to `code`.
 */
export function highlight(code: string, language: string): ReactNode {
  const rules = matcherFor(language)
  if (rules.length === 0 || code === '') return code
  const nodes: ReactNode[] = []
  let cursor = 0
  let counter = 0
  // Left-to-right only: each match consumes input, so the output is the input
  // with colour wrapped around parts of it and nothing else changed.
  while (cursor < code.length) {
    let painted: { text: string; className: string } | undefined
    for (const rule of rules) {
      rule.matcher.lastIndex = cursor
      const match = rule.matcher.exec(code)
      if (match === null || match[0] === '') continue
      painted = { text: match[0], className: rule.className }
      break
    }
    if (painted === undefined) { nodes.push(code.charAt(cursor)); cursor += 1; continue }
    nodes.push(createElement('span', { key: `t${String(counter)}`, className: painted.className }, painted.text))
    counter += 1
    cursor += painted.text.length
  }
  return createElement(Fragment, null, ...nodes)
}
