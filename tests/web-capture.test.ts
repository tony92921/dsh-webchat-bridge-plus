import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { currentConversationScript } from '../src/adapters/deepseek-page-reader'
import { captureProgressScript } from '../src/adapters/deepseek-page-reader'
import { buildWebImport } from '../src/import/build-snapshot'
import { parseArchiveDocument, serializeArchiveDocument } from '../src/import/export-archive'
import { fingerprintOf } from '../src/import/fingerprint'
import { validateSnapshot } from '../src/import/validate-snapshot'
import { verifyHistoryConsistency } from '../src/import/build-snapshot'
import {
  parseWebCapture, validateWebCapture, WEB_CAPTURE_ADAPTER, WEB_CAPTURE_CANCEL_KEY, WEB_CAPTURE_FORMAT,
} from '../src/import/web-capture'
import { readFileSync } from 'node:fs'
import { expectErr, expectOk } from './helpers'
import type { ChatSnapshot, WebConversationCapture } from '../src/shared/contracts'

const capture = { adapter: WEB_CAPTURE_ADAPTER, url: 'https://chat.deepseek.com/a/synthetic', title: 'Synthetic capture',
  scope: 'rendered-current-branch', completeness: 'partial',
  reasoning: { status: 'captured' as const, messages: 1, steps: 2 },
  messages: [{ id: 'u1', role: 'user', content: 'Keep the code and whitespace' },
    { id: 'a1', role: 'assistant', content: '```ts\n  const n = 1\n```\n中文 🦀',
      reasoningSteps: ['First, inspect the input.', 'Then **write** the answer.'] }] }

describe('web provenance and archive roundtrip', () => {
  it('roundtrips v3 without promoting partial coverage or changing bytes', async () => {
    const first = expectOk(await buildWebImport(expectOk(validateWebCapture(capture))))
    const second = expectOk(await parseArchiveDocument(serializeArchiveDocument(first.snapshot)))
    expect(second.snapshot.schemaVersion).toBe(3)
    expect(second.snapshot.source.kind).toBe('web-dom')
    expect(second.snapshot.history).toEqual(first.snapshot.history)
    expect(second.snapshot.original).toEqual(first.snapshot.original)
    expect(second.snapshot.history.completeness).toBe('partial')
  })
  it('deduplicates unchanged captures despite local capture timestamps', async () => {
    const value = expectOk(validateWebCapture(capture))
    const first = expectOk(await buildWebImport(value, new Date('2026-10-01T01:00:00Z')))
    const second = expectOk(await buildWebImport(value, new Date('2026-10-01T02:00:00Z')))
    expect(first.snapshot.fingerprint).toBe(second.snapshot.fingerprint)
  })
  it('rejects claims of full coverage, foreign origins and unknown fields', () => {
    expectErr(validateWebCapture({ ...capture, completeness: 'full' }), 'INVALID_HISTORY')
    expect(validateWebCapture({ ...capture, url: 'https://example.com' }).ok).toBe(false)
    expect(validateWebCapture({ ...capture, token: 'synthetic' }).ok).toBe(false)
  })
  it('keeps legacy v2 archives readable without fabricating a reasoning report', async () => {
    const legacyCapture: WebConversationCapture = {
      adapter: WEB_CAPTURE_ADAPTER, url: 'https://chat.deepseek.com/a/synthetic', title: 'Legacy capture',
      scope: 'rendered-current-branch', completeness: 'partial',
      messages: [{ id: 'u1', role: 'user', content: 'Question' },
        { id: 'a1', role: 'assistant', content: 'Answer' }],
    }
    const text = JSON.stringify({ format: WEB_CAPTURE_FORMAT, schemaVersion: 1, capture: legacyCapture })
    const parsed = expectOk(parseWebCapture(text))
    expect(parsed.reasoning).toBeUndefined()
    const snapshot: ChatSnapshot = {
      schemaVersion: 2,
      archiveId: '11111111-1111-4111-8111-111111111111',
      fingerprint: expectOk(await fingerprintOf('json', text)),
      title: 'Legacy capture',
      importedAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
      source: { kind: 'web-dom' as const, url: legacyCapture.url,
        capture: { adapter: WEB_CAPTURE_ADAPTER, scope: 'rendered-current-branch' as const,
          capturedAt: '2026-10-01T00:00:00.000Z' } },
      original: { format: 'json' as const, text },
      history: { kind: 'messages' as const, completeness: 'partial' as const, messages: legacyCapture.messages },
    }
    expect(validateSnapshot(snapshot).ok).toBe(true)
    expect(verifyHistoryConsistency(snapshot).ok).toBe(true)
  })
  it('validates ordered reasoning steps and their capture report', () => {
    expect(validateWebCapture(capture).ok).toBe(true)
    expectErr(validateWebCapture({ ...capture, reasoning: { status: 'captured', messages: 0, steps: 0 } }), 'INVALID_HISTORY')
    expectErr(validateWebCapture({ ...capture, reasoning: { status: 'disabled', messages: 1, steps: 1 } }), 'INVALID_HISTORY')
    expectErr(validateWebCapture({ ...capture, reasoning: undefined }), 'INVALID_HISTORY')
    expectErr(validateWebCapture({
      ...capture,
      reasoning: { status: 'captured', messages: 1, steps: 1 },
      messages: [{ id: 'u1', role: 'user', content: 'Question', reasoningSteps: ['Not allowed on user'] }],
    }), 'INVALID_HISTORY')
    expectErr(validateWebCapture({
      ...capture,
      reasoning: { status: 'captured', messages: 1, steps: 1 },
      messages: [{ id: 'a1', role: 'assistant', content: 'Answer', reasoningSteps: [] }],
    }), 'INVALID_HISTORY')
    expectErr(validateWebCapture({
      ...capture,
      reasoning: { status: 'captured', messages: 1, steps: 65 },
      messages: [{ id: 'a1', role: 'assistant', content: 'Answer',
        reasoningSteps: Array.from({ length: 65 }, (_, index) => `step ${index}`) }],
    }), 'INPUT_TOO_LARGE')
  })
})

/** Fake element whose instances are real `HTMLElement` members inside the vm. */
class FakeElement {
  tagName = 'DIV'
  children: FakeElement[] = []
  // A real element's children include text nodes, which the reader walks by
  // `nodeType`. The element side is `FakeElement`; a text node is the minimal
  // `{ nodeType: 3, textContent: string }` the reader checks for first.
  childNodes: Array<FakeElement | { nodeType: number; textContent: string }> = []
  parentElement: FakeElement | null = null
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  className = ''
  value = ''
  nodeType = 1
  clientHeight = 0
  scrollHeight = 0
  scrollTop = 0
  clickHandler?: () => void
  constructor(tagName = 'DIV') { this.tagName = tagName }
  /** Real elements expose this; the reader uses it to reach a code block's banner cell. */
  get firstElementChild(): FakeElement | null { return this.children[0] ?? null }
  get classList(): { contains(name: string): boolean } {
    return { contains: name => this.className.split(' ').includes(name) }
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value
  }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
  hasAttribute(name: string): boolean { return this.attributes.has(name) }
  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.remove(); node.parentElement = this; this.children.push(node)
      // A real element exposes appended children through childNodes as well, and the
      // reader walks childNodes when it renders a row to markdown.
      if (!this.childNodes.includes(node)) this.childNodes.push(node)
    }
  }
  appendChild(node: FakeElement): FakeElement { this.append(node); return node }
  click(): void { this.clickHandler?.() }
  remove(): void {
    if (this.parentElement !== null) this.parentElement.children = this.parentElement.children.filter(child => child !== this)
    this.parentElement = null
  }
  matches(selector: string): boolean {
    if (selector.startsWith('.')) {
      const name = /^\.([\w-]+)/.exec(selector)?.[1] ?? ''
      if (!this.classList.contains(name)) return false
      selector = selector.slice(name.length + 1)
    }
    const tag = /^[a-z]+/i.exec(selector)?.[0]
    if (tag !== undefined && this.tagName !== tag.toUpperCase()) return false
    for (const match of selector.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      const name = match[1]!
      if (!this.hasAttribute(name) || (match[2] !== undefined && this.getAttribute(name) !== match[2])) return false
    }
    return true
  }
  closest(selector: string): FakeElement | null {
    const find = (node: FakeElement | null): FakeElement | null => node === null ? null
      : node.matches(selector) ? node : find(node.parentElement)
    return find(this)
  }
  querySelectorAll(selector: string): FakeElement[] {
    if (selector === '.ds-collapsible-text > div > span') {
      const box = this.children.find(child => child.classList.contains('ds-collapsible-text'))
      return box === undefined ? [] : box.children.flatMap(inner => inner.children.filter(leaf => leaf.tagName === 'SPAN'))
    }
    if (selector === '.ds-assistant-message-main-content') {
      return this.children.filter(child => child.classList.contains('ds-assistant-message-main-content'))
    }
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)])
  }
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null }
  /** A real element reports its descendants' text too, which attachment cards rely on. */
  get textContent(): string {
    const own = this.ownText ?? ''
    return own + this.childNodes.map(child => child.textContent).join('')
  }
  set textContent(value: string) {
    // A real element turns `el.textContent = 'x'` into a single text child and
    // no other content, which is what the reader's `read()` walks. Storing the
    // string on a private field AND leaving the child list untouched would make
    // prose invisible to a `childNodes` walk; storing it twice would duplicate
    // it. So the value lives exactly once, as a text node.
    this.ownText = ''
    this.childNodes = [{ nodeType: 3, textContent: value }]
  }
  private ownText = ''
}

/** Gate-only mock: never reaches the message rows. */
function gate(options: { known?: boolean; draft?: string; streaming?: boolean; origin?: string } = {}): Promise<unknown> {
  return vm.runInNewContext(currentConversationScript(), {
    location: { origin: options.origin ?? 'https://chat.deepseek.com' }, URL,
    document: {
      scripts: [{ src: 'https://fe-static.deepseek.com/chat/main.' + (options.known === false ? 'unknown' : '6fca03582d') + '.js' }],
      querySelectorAll: (selector: string) => selector === '.ds-message' ? [{}]
        : selector === 'textarea' ? [{ value: options.draft ?? '' }]
        : selector === '._52c986b' && options.streaming === true
          ? [{ querySelector: () => ({}), querySelectorAll: () => [] }] : [],
      querySelector: () => null,
    },
  })
}

describe('self-contained page read gates', () => {
  it('stops before reading messages on unknown frontend versions', async () => {
    expect(await gate({ known: false })).toEqual({ ok: false, code: 'WEB_CAPTURE_UNSUPPORTED' })
  })
  it('stops for an unsent draft or active generation', async () => {
    expect(await gate({ draft: 'Unsent synthetic task' })).toEqual({ ok: false, code: 'WEB_CAPTURE_DRAFT_PRESENT' })
    expect(await gate({ streaming: true })).toEqual({ ok: false, code: 'WEB_CAPTURE_BUSY' })
  })
  it('stops on unsupported origins before looking at document contents', async () => {
    expect(await gate({ origin: 'https://example.com' })).toEqual({ ok: false, code: 'WEB_NAVIGATION_BLOCKED' })
  })
})

interface PageFixture { setup: string; document: string; container: string }

/**
 * Builds a virtual-list page inside the vm (all nodes are vm-realm
 * `HTMLElement` instances, so the reader's `instanceof` checks hold). The
 * scroll container renders a sliding window of messages from `scrollTop`.
 */
function scrolledPage(messages: Array<{
  id: string; role: 'user' | 'assistant'; content: string; reasoning?: string[]; expanded?: boolean
}>,
  windowSize = 4, step = 120, clientHeight = 600): PageFixture {
  const rows = messages.map(m => `{ id: ${JSON.stringify(m.id)}, role: ${JSON.stringify(m.role)}, content: ${JSON.stringify(m.content)}, reasoning: ${JSON.stringify(m.reasoning ?? null)}, expanded: ${m.expanded === true} }`).join(',\n    ')
  return {
    setup: `(() => {
      const messages = [${rows}];
      const container = new HTMLElement('DIV');
      container.clientHeight = ${clientHeight};
      container.scrollHeight = messages.length * ${step} + ${clientHeight} - 50;
      container.scrollTop = 0;
      const rows = new Map();
      for (const m of messages) {
        const wrapper = new HTMLElement('DIV');
        wrapper.className = m.role === 'user' ? '_9663006' : '_4f9bf79';
        const row = new HTMLElement('DIV');
        row.className = 'ds-message';
        row.setAttribute('data-virtual-list-item-key', m.id);
        if (m.role === 'user') {
          const imgMarker = '[IMG:]';
          if (m.content === '[SKELETON]') {
            // The page mounts a not-yet-hydrated virtual-list item as an empty
            // shimmer: a fixed-size placeholder div with no text, no image and no
            // message body. Measured live as a cc804671 _4037039 node sized
            // 240x60 inside the user wrapper.
            const shimmer = new HTMLElement('DIV'); shimmer.className = 'cc804671 _4037039';
            row.appendChild(shimmer);
          } else if (m.content.startsWith('[FILE:')) {
            // An uploaded file: an attachment card whose text is the name and size,
            // with no collapsible body at all.
            const card = new HTMLElement('DIV'); card.className = '_25c7358 dafb6286';
            card.textContent = m.content.slice(6, -1);
            row.appendChild(card);
          } else if (m.content === imgMarker) {
            const shell = new HTMLElement('DIV'); shell.className = 'cc804671';
            shell.appendChild(new HTMLElement('IMG'));
            row.appendChild(shell);
          } else {
            const box = new HTMLElement('DIV'); box.className = 'ds-collapsible-text';
            const inner = new HTMLElement('DIV');
            const span = new HTMLElement('SPAN'); span.textContent = m.content;
            inner.appendChild(span); box.appendChild(inner); row.appendChild(box);
          }
        } else {
          const steps = Array.isArray(m.reasoning) ? m.reasoning : [];
          let header = null;
          let thinkNodes = [];
          let expanded = m.expanded === true;
          const renderThink = () => {
            if (header === null) return;
            for (const node of thinkNodes) node.remove();
            thinkNodes = [];
            if (!expanded) {
              header.className = '_245c867 _34a54ec';
              return;
            }
            header.className = '_245c867';
            for (const step of steps) {
              const think = new HTMLElement('DIV');
              think.className = 'ds-think-content';
              think.textContent = step;
              row.appendChild(think);
              thinkNodes.push(think);
            }
          };
          if (steps.length > 0) {
            header = new HTMLElement('DIV');
            header.className = '_245c867 _34a54ec';
            header.textContent = '已思考（用时 2 秒）';
            header.clickHandler = () => {
              expanded = !expanded;
              if (globalThis.__thinkClicks) globalThis.__thinkClicks.push(m.id + ':' + (expanded ? 'open' : 'closed'));
              renderThink();
            };
            row.appendChild(header);
            if (globalThis.__thinkHeaders) globalThis.__thinkHeaders.push({ id: m.id, header });
          }
          const body = new HTMLElement('DIV'); body.className = 'ds-assistant-message-main-content';
          const marker = '[IMG:';
          const at = m.content.indexOf(marker);
          if (at !== -1) {
            const end = m.content.indexOf(']', at);
            const img = new HTMLElement('IMG');
            const alt = m.content.slice(at + marker.length, end);
            if (alt.length > 0) img.setAttribute('alt', alt);
            body.childNodes = [
              { nodeType: 3, textContent: m.content.slice(0, at) },
              img,
              { nodeType: 3, textContent: m.content.slice(end + 1) },
            ];
            body.children = [img];
          } else {
            body.childNodes = [{ nodeType: 3, textContent: m.content }];
          }
          row.appendChild(body);
          renderThink();
        }
        wrapper.appendChild(row); container.appendChild(wrapper);
        rows.set(m.id, row);
      }
      const rendered = () => {
        const start = Math.min(Math.floor(container.scrollTop / ${step}), messages.length);
        return messages.slice(start, start + ${windowSize}).map(m => rows.get(m.id));
      };
      document = {
        scripts: [{ src: 'https://fe-static.deepseek.com/chat/main.6fca03582d.js' }],
        title: 'Virtual list test',
        querySelectorAll: (sel) => sel === '.ds-message' || sel === '[data-virtual-list-item-key]' ? rendered()
          : sel === 'textarea' ? [] : sel === '._52c986b' ? [] : [],
        querySelector: () => null,
      };
    })();`,
    document: 'document',
    container: 'globalThis',
  }
}

function runReader(
  fixture: PageFixture,
  maxWalkMs?: number,
  captureReasoning = false,
  extraContext: Record<string, unknown> = {},
): Promise<unknown> {
  return vm.runInNewContext(fixture.setup + '\n' + currentConversationScript(false, maxWalkMs, captureReasoning), {
    location: { origin: 'https://chat.deepseek.com', pathname: '/a/test' }, URL, TextEncoder, Node: { TEXT_NODE: 3 },
    setTimeout, HTMLElement: FakeElement, ...extraContext,
  })
}

/**
 * Run the reader in a document whose animation frames never fire.
 *
 * This is what a hidden guest looks like: `display: none` suspends
 * `requestAnimationFrame` entirely. Waiting on a frame alone would hang the
 * walk until the transport gave up and lost the whole capture, which is exactly
 * how a long conversation failed with a timeout even though the page was fine.
 * @param fixture - the page fixture.
 * @returns the reader's result.
 */
function runReaderWithPausedFrames(fixture: PageFixture): Promise<unknown> {
  return vm.runInNewContext(fixture.setup + '\n' + currentConversationScript(), {
    location: { origin: 'https://chat.deepseek.com', pathname: '/a/test' }, URL, TextEncoder, Node: { TEXT_NODE: 3 },
    setTimeout,
    HTMLElement: FakeElement,
    // Never invokes its callback, exactly like a non-rendered document.
    requestAnimationFrame: () => 0,
  })
}

describe('scrolled virtual-list capture', () => {
  describe('progress channel', () => {
    it('reports null when no reader holds the slot', () => {
      expect(vm.runInNewContext(captureProgressScript('__probe'), {})).toBeNull()
    })

    it('reports the counts a running reader published', () => {
      const slot = { canceled: false, collected: 128, seen: 132, blank: 1, reasoningSteps: 9,
        step: 64, height: 99000, atBottom: false, elapsedMs: 42300 }
      expect(vm.runInNewContext(captureProgressScript('__probe'), { __probe: slot }))
        .toEqual({ collected: 128, seen: 132, blank: 1, reasoningSteps: 9, step: 64, height: 99000,
          atBottom: false, elapsedMs: 42300 })
    })

    it('normalizes a slot written by an older build', () => {
      // A reader from a build before progress reporting publishes only `canceled`;
      // the panel must show zeros rather than `undefined` as a count.
      expect(vm.runInNewContext(captureProgressScript('__probe'), { __probe: { canceled: false } }))
        .toEqual({ collected: 0, seen: 0, blank: 0, reasoningSteps: 0, step: 0, height: 0,
          atBottom: false, elapsedMs: 0 })
    })

    it('never reports a non-numeric count as NaN', () => {
      const slot = { canceled: false, collected: 'nope', seen: null, step: Number.NaN }
      expect(vm.runInNewContext(captureProgressScript('__probe'), { __probe: slot }))
        .toEqual({ collected: 0, seen: 0, blank: 0, reasoningSteps: 0, step: 0, height: 0,
          atBottom: false, elapsedMs: 0 })
    })
  })

  it('settles on the swapped window instead of sleeping a fixed time per step', () => {
    // The walk used to sleep 180 ms on every step whether or not the list had
    // drawn, which is why a very long conversation ran out of its budget before
    // the scroll reached the bottom. It now waits for the first row's list key
    // to change, which is the swap itself. This guards the shape: a fixed sleep
    // reintroduced into the walk would silently bring the timeout back.
    const source = readFileSync('src/adapters/deepseek-page-reader.ts', 'utf8')
    const start = source.indexOf('for (let guard = 0')
    const end = source.indexOf('Hold at the bottom', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const walk = source.slice(start, end)
    expect(walk).toContain('settle(')
    expect(walk).not.toContain('pause(180)')
  })

  it('walks the virtual list and collects every message in order', async () => {
    const messages = [
      { id: '1', role: 'user' as const, content: 'one' },
      { id: '2', role: 'assistant' as const, content: 'two' },
      { id: '3', role: 'user' as const, content: 'three' },
      { id: '4', role: 'assistant' as const, content: 'four' },
      { id: '5', role: 'user' as const, content: 'five' },
      { id: '6', role: 'assistant' as const, content: 'six' },
      { id: '7', role: 'user' as const, content: 'seven' },
      { id: '8', role: 'assistant' as const, content: 'eight' },
      { id: '9', role: 'user' as const, content: 'nine' },
      { id: '10', role: 'assistant' as const, content: 'ten' },
      { id: '11', role: 'user' as const, content: 'eleven' },
      { id: '12', role: 'assistant' as const, content: 'twelve' },
      { id: '13', role: 'user' as const, content: 'thirteen' },
      { id: '14', role: 'assistant' as const, content: 'fourteen' },
    ]
    const result = await runReader(scrolledPage(messages))
    expect(result).toEqual({ ok: true, value: expect.objectContaining({
      adapter: WEB_CAPTURE_ADAPTER, url: 'https://chat.deepseek.com/a/test', title: 'Virtual list test',
      scope: 'rendered-current-branch', completeness: 'partial',
    }) })
    const value = (result as { ok: true; value: { messages: Array<{ id: string; role: string; content: string }> } }).value
    expect(value.messages.map(m => m.id)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14'])
    expect(value.messages.map(m => m.content)).toEqual(messages.map(m => m.content))
    expect(value.messages[0]?.role).toBe('user')
  })

  it('finishes the walk even when animation frames never fire', async () => {
    // A hidden guest (the review dialog keeps the page `display: none`) pauses
    // `requestAnimationFrame`. Waiting on a frame alone would hang the walk for
    // the whole transport budget and lose the capture; the wait races the frame
    // with a timer so it always completes.
    const messages = [
      { id: '1', role: 'user' as const, content: 'one' },
      { id: '2', role: 'assistant' as const, content: 'two' },
      { id: '3', role: 'user' as const, content: 'three' },
      { id: '4', role: 'assistant' as const, content: 'four' },
      { id: '5', role: 'user' as const, content: 'five' },
      { id: '6', role: 'assistant' as const, content: 'six' },
    ]
    const result = await runReaderWithPausedFrames(scrolledPage(messages))
    const value = (result as { ok: true; value: { messages: Array<{ id: string }> } }).value
    expect(value.messages.map(message => message.id)).toEqual(['1', '2', '3', '4', '5', '6'])
  })

  it('stops at its own deadline and keeps what it collected', async () => {
    // A virtual list grows as it loads, so a very long conversation can keep
    // revealing rows past any step count. The walk must stop itself and return
    // the messages it has — the envelope is `partial` either way — rather than
    // being killed by the transport, which loses the entire capture.
    const messages = [
      { id: '1', role: 'user' as const, content: 'one' },
      { id: '2', role: 'assistant' as const, content: 'two' },
      { id: '3', role: 'user' as const, content: 'three' },
      { id: '4', role: 'assistant' as const, content: 'four' },
      { id: '5', role: 'user' as const, content: 'five' },
      { id: '6', role: 'assistant' as const, content: 'six' },
    ]
    // A zero budget expires before the first step, so the walk takes the
    // deadline path deterministically instead of depending on wall-clock timing.
    const result = await runReader(scrolledPage(messages), 0)
    expect((result as { ok: boolean }).ok).toBe(true)
    const envelope = result as { ok: true; value: { messages: unknown[]; completeness: string }; probe?: string }
    expect(envelope.value.completeness).toBe('partial')
    expect(envelope.probe).toContain('walk-deadline')
  })


  it('keeps the legacy single-pass read when no virtual list exists', async () => {
    const fixture = scrolledPage([
      { id: 'k1', role: 'user' as const, content: 'legacy question' },
      { id: 'k2', role: 'assistant' as const, content: 'legacy answer' },
    ])
    // Remove virtualization: every row renders at once and rows carry no keys.
    const legacySetup = fixture.setup.replace("row.setAttribute('data-virtual-list-item-key', m.id);", '')
      .replace(/const rendered = \(\) => \{[\s\S]*?\};/, 'const rendered = () => messages.map(m => rows.get(m.id));')
    const result = await runReader({ ...fixture, setup: legacySetup })
    const value = (result as { ok: true; value: { messages: Array<{ id: string; role: string; content: string }> } }).value
    expect(value.messages.map(m => m.id)).toEqual(['rendered-1', 'rendered-2'])
    expect(value.messages.map(m => m.content)).toEqual(['legacy question', 'legacy answer'])
  })

  it('captures an uploaded-file message instead of failing the whole conversation', async () => {
    // Measured live: a user message carrying `cordis.patch.yml` renders as an
    // attachment card with the name and size as text and no `.ds-collapsible-text`,
    // so the body selector matched nothing and the whole conversation failed to
    // capture — after the image fix, this was the remaining cause.
    const fixture = scrolledPage([
      { id: 'f1', role: 'user' as const, content: 'here is the file' },
      { id: 'f2', role: 'user' as const, content: '[FILE:cordis.patch.yml YML 14.89KB]' },
      { id: 'f3', role: 'assistant' as const, content: 'thanks' },
    ])
    const result = await runReader(fixture)
    const failed = result as { ok: boolean; code?: string }
    expect(failed.ok ? 'ok' : failed.code).toBe('ok')
    const value = (result as { ok: true; value: { messages: Array<{ id: string; role: string; content: string }> } }).value
    expect(value.messages.map((m) => m.id)).toEqual(['f1', 'f2', 'f3'])
    // The attachment is recorded by what the card itself says.
    expect(value.messages[1]?.content).toContain('cordis.patch.yml')
  })
  it('captures a bare image message instead of failing the whole conversation', async () => {
    // Measured on a live conversation: a user message that was only an image renders
    // as a bare <img> with no `.ds-collapsible-text`, so the body selector matched
    // nothing and the entire capture failed with "structure unsupported". One image
    // made every other message in that conversation unimportable.
    const fixture = scrolledPage([
      { id: 'b1', role: 'user' as const, content: 'before the picture' },
      { id: 'b2', role: 'user' as const, content: '[IMG:]' },
      { id: 'b3', role: 'assistant' as const, content: 'after it' },
    ])
    const result = await runReader(fixture)
    expect((result as { ok: boolean }).ok).toBe(true)
    const value = (result as { ok: true; value: { messages: Array<{ id: string; role: string; content: string }> } }).value
    expect(value.messages.map((m) => m.id)).toEqual(['b1', 'b2', 'b3'])
    expect(value.messages[1]?.role).toBe('user')
    // The image is recorded as a placeholder: text-only capture cannot transfer it.
    expect(value.messages[1]?.content).toBe('[图片]')
    expect(value.messages[2]?.content).toContain('after it')
  })
  it('captures image messages with a placeholder instead of failing', async () => {
    const fixture = scrolledPage([
      { id: 'i1', role: 'user' as const, content: 'look at the picture' },
      { id: 'i2', role: 'assistant' as const, content: 'sure[IMG:chart.png]here it is' },
      { id: 'i3', role: 'assistant' as const, content: 'bare image[IMG:]end' },
    ])
    const result = await runReader(fixture)
    expect((result as { ok: true } | { ok: false }).ok).toBe(true)
    const value = (result as { ok: true; value: { messages: Array<{ id: string; role: string; content: string }> } }).value
    expect(value.messages[1]?.content).toContain('sure[图片: chart.png]here it is')
    expect(value.messages[2]?.content).toContain('bare image[图片]end')
  })
})

describe('deep-thinking capture', () => {
  type CapturedMessage = { id: string; role: string; content: string; reasoningSteps?: string[] }
  type CapturedEnvelope = { reasoning: { status: string; messages: number; steps: number }; messages: CapturedMessage[] }
  type ThinkHeader = { id: string; header: FakeElement }

  const conversation = [
    { id: '1', role: 'user' as const, content: 'Question one' },
    { id: '2', role: 'assistant' as const, content: 'Answer one', reasoning: ['First thought', 'Second thought'] },
    { id: '3', role: 'user' as const, content: 'Question two' },
    { id: '4', role: 'assistant' as const, content: 'Answer two', reasoning: ['Already visible thought'], expanded: true },
    { id: '5', role: 'user' as const, content: 'Question three' },
    { id: '6', role: 'assistant' as const, content: 'Answer three', reasoning: ['Third thought'] },
  ]

  it('does not click or read thinking areas when the setting is off', async () => {
    const clicks: string[] = []
    const headers: ThinkHeader[] = []
    const result = await runReader(scrolledPage(conversation), undefined, false, {
      __thinkClicks: clicks, __thinkHeaders: headers,
    })
    const value = (result as { ok: true; value: CapturedEnvelope }).value
    expect(value.reasoning).toEqual({ status: 'disabled', messages: 0, steps: 0 })
    expect(value.messages.every(message => message.reasoningSteps === undefined)).toBe(true)
    expect(clicks).toEqual([])
    // Collapsed rows stay collapsed and the originally expanded row stays open.
    expect(headers.find(item => item.id === '2')?.header.classList.contains('_34a54ec')).toBe(true)
    expect(headers.find(item => item.id === '4')?.header.classList.contains('_34a54ec')).toBe(false)
    expect(headers.find(item => item.id === '4')?.header.parentElement?.querySelectorAll('.ds-think-content')).toHaveLength(1)
  })

  it('expands collapsed areas, reads every fragment in order, and restores each row', async () => {
    const clicks: string[] = []
    const headers: ThinkHeader[] = []
    const result = await runReader(scrolledPage(conversation), undefined, true, {
      __thinkClicks: clicks, __thinkHeaders: headers,
    })
    expect((result as { ok: boolean }).ok).toBe(true)
    const value = (result as { ok: true; value: CapturedEnvelope }).value
    const byId = new Map(value.messages.map(message => [message.id, message]))
    expect(byId.get('2')).toMatchObject({
      content: 'Answer one', reasoningSteps: ['First thought', 'Second thought'],
    })
    expect(byId.get('4')).toMatchObject({
      content: 'Answer two', reasoningSteps: ['Already visible thought'],
    })
    expect(byId.get('6')).toMatchObject({ content: 'Answer three', reasoningSteps: ['Third thought'] })
    for (const message of value.messages) {
      expect(message.content).not.toContain('thought')
    }
    expect(value.reasoning).toEqual({ status: 'captured', messages: 3, steps: 4 })
    expect(clicks).toEqual(['2:open', '2:closed', '6:open', '6:closed'])
    const headerById = new Map(headers.map(item => [item.id, item.header]))
    expect(headerById.get('2')?.classList.contains('_34a54ec')).toBe(true)
    expect(headerById.get('2')?.parentElement?.querySelectorAll('.ds-think-content')).toHaveLength(0)
    expect(headerById.get('6')?.classList.contains('_34a54ec')).toBe(true)
    expect(headerById.get('6')?.parentElement?.querySelectorAll('.ds-think-content')).toHaveLength(0)
    // A row the reader found expanded is not toggled at all.
    expect(headerById.get('4')?.classList.contains('_34a54ec')).toBe(false)
    expect(headerById.get('4')?.parentElement?.querySelectorAll('.ds-think-content')).toHaveLength(1)
  })

  it('reports a thinking title without a recognized header as unsupported and clicks nothing', async () => {
    const clicks: string[] = []
    const fixture: PageFixture = {
      setup: `(() => {
        const container = new HTMLElement('DIV');
        const wrapper = new HTMLElement('DIV'); wrapper.className = '_4f9bf79';
        const row = new HTMLElement('DIV'); row.className = 'ds-message';
        row.setAttribute('data-virtual-list-item-key', 'a1');
        const title = new HTMLElement('DIV'); title.textContent = '已思考（用时 5 秒）';
        row.appendChild(title);
        const body = new HTMLElement('DIV'); body.className = 'ds-assistant-message-main-content';
        body.textContent = 'Final answer';
        row.appendChild(body);
        wrapper.appendChild(row); container.appendChild(wrapper);
        document = {
          scripts: [{ src: 'https://fe-static.deepseek.com/chat/static/main.6fca03582d.js' }],
          title: 'Unsupported thinking layout',
          querySelectorAll: (sel) => sel === '.ds-message' || sel === '[data-virtual-list-item-key]' ? [row]
            : sel === 'textarea' ? [] : sel === '._52c986b' ? [] : [],
          querySelector: () => null,
        };
      })();`,
      document: 'document', container: 'globalThis',
    }
    const result = await runReader(fixture, undefined, true, { __thinkClicks: clicks })
    const value = (result as { ok: true; value: CapturedEnvelope }).value
    expect(value.reasoning).toEqual({ status: 'unsupported', messages: 0, steps: 0 })
    expect(value.messages).toEqual([{ id: 'a1', role: 'assistant', content: 'Final answer' }])
    expect(clicks).toEqual([])
  })

  it('publishes the captured thinking fragment count while the walk is still running', async () => {
    const fixture = scrolledPage([
      { id: '1', role: 'user', content: 'Question one' },
      { id: '2', role: 'assistant', content: 'Answer one', reasoning: ['First thought', 'Second thought'] },
      { id: '3', role: 'user', content: 'Question two' },
      { id: '4', role: 'assistant', content: 'Answer two', reasoning: ['Third thought'] },
    ])
    const context: Record<string, unknown> = {
      location: { origin: 'https://chat.deepseek.com', pathname: '/a/test' }, URL, TextEncoder,
      Node: { TEXT_NODE: 3 }, setTimeout, HTMLElement: FakeElement,
    }
    const promise = vm.runInNewContext(
      fixture.setup + '\n' + currentConversationScript(false, undefined, true), context,
    )
    let observed = 0
    const timer = setInterval(() => {
      const slot = context[WEB_CAPTURE_CANCEL_KEY] as { reasoningSteps?: number } | undefined
      if (typeof slot?.reasoningSteps === 'number') observed = Math.max(observed, slot.reasoningSteps)
    }, 10)
    try {
      const result = await promise
      expect((result as { ok: boolean }).ok).toBe(true)
      expect(observed).toBe(3)
    } finally {
      clearInterval(timer)
    }
  })
})

describe('a message the page never renders', () => {
  it('marks the row instead of failing the capture or dropping it', async () => {
    // One row stays an unhydrated shimmer for the entire walk, which is what a
    // live conversation with a stuck attachment card does. It must not abort the
    // export (that made capture impossible) and must not vanish from it either.
    const result = await runReader(scrolledPage([
      { id: '1', role: 'user', content: 'first' },
      { id: '2', role: 'assistant', content: 'second' },
      { id: '3', role: 'user', content: '[SKELETON]' },
      { id: '4', role: 'assistant', content: 'fourth' },
    ]))
    expect((result as { ok: boolean }).ok).toBe(true)
    const value = (result as { ok: true; value: { completeness: string; messages: Array<{ id: string; role: string; content: string }> } }).value
    // Still declared partial: one message was recorded by marker, not read.
    expect(value.completeness).toBe('partial')
    expect(value.messages.map(m => m.id)).toEqual(['1', '2', '3', '4'])
    expect(value.messages.map(m => m.content)).toEqual(['first', 'second', '[内容未渲染]', 'fourth'])
    expect(value.messages[2]?.role).toBe('user')
  })
})

describe('an image message carries the page URL, not just a placeholder', () => {
  const SRC = 'https://files.deepseeksvc.com/api/file?file_id=abc&state=xyz'
  function imageWithSource(): PageFixture {
    const setup = `(() => {
      const container = new HTMLElement('DIV');
      const wrapper = new HTMLElement('DIV');
      wrapper.className = '_9663006';
      const row = new HTMLElement('DIV');
      row.className = 'ds-message';
      row.setAttribute('data-virtual-list-item-key', '1');
      const img = new HTMLElement('IMG');
      img.setAttribute('alt', 'image.png');
      img.setAttribute('src', ${JSON.stringify(SRC)});
      row.appendChild(img);
      wrapper.appendChild(row); container.appendChild(wrapper);
      document = {
        scripts: [{ src: 'https://fe-static.deepseek.com/chat/main.6fca03582d.js' }],
        title: 'Image with source',
        querySelectorAll: (sel) => sel === '.ds-message' || sel === '[data-virtual-list-item-key]' ? [row]
          : sel === 'textarea' ? [] : sel === '._52c986b' ? [] : [],
        querySelector: () => null,
      };
    })();`
    return { setup, document: 'document', container: 'globalThis' }
  }

  it('records the absolute URL as a link, and keeps the placeholder for a blob', async () => {
    const result = await runReader(imageWithSource())
    expect((result as { ok: boolean }).ok).toBe(true)
    const value = (result as { ok: true; value: { messages: Array<{ content: string }> } }).value
    expect(value.messages[0]?.content).toBe('[图片: image.png](<' + SRC + '>)')
  })
})

/**
 * A code block in the shape measured on the live page: the label is the first
 * cell of the block's banner and the copy/download buttons occupy the second,
 * so the banner's whole text reads "matlab复制下载". That build has no
 * `.md-code-block-infostring` at all.
 */
function blockWithBanner(): PageFixture {
  const setup = `(() => {
    const container = new HTMLElement('DIV');
    const wrapper = new HTMLElement('DIV');
    wrapper.className = '_4f9bf79';
    const row = new HTMLElement('DIV');
    row.className = 'ds-message';
    row.setAttribute('data-virtual-list-item-key', '1');
    const body = new HTMLElement('DIV');
    body.className = 'ds-assistant-message-main-content';

    const cb = new HTMLElement('DIV');
    cb.className = 'md-code-block md-code-block-light';
    const wrap = new HTMLElement('DIV'); wrap.className = 'md-code-block-banner-wrap';
    const banner = new HTMLElement('DIV'); banner.className = 'md-code-block-banner md-code-block-banner-lite';
    const cells = new HTMLElement('DIV'); cells.className = '_121d384';
    const labelCell = new HTMLElement('DIV'); labelCell.className = 'd2a24f03';
    const label = new HTMLElement('SPAN'); label.className = 'd813de27'; label.textContent = 'matlab';
    labelCell.appendChild(label); cells.appendChild(labelCell);
    const buttonCell = new HTMLElement('DIV'); buttonCell.className = 'd2a24f03 _246a029';
    const copy = new HTMLElement('DIV'); copy.textContent = '复制';
    buttonCell.appendChild(copy); cells.appendChild(buttonCell);
    banner.appendChild(cells); wrap.appendChild(banner); cb.appendChild(wrap);

    const pre = new HTMLElement('PRE');
    const codeText = new HTMLElement('SPAN'); codeText.textContent = 'x = 1;';
    pre.appendChild(codeText); cb.appendChild(pre);
    body.appendChild(cb);

    row.appendChild(body); wrapper.appendChild(row); container.appendChild(wrapper);
    document = {
      scripts: [{ src: 'https://fe-static.deepseek.com/chat/main.6fca03582d.js' }],
      title: 'Code language',
      querySelectorAll: (sel) => sel === '.ds-message' || sel === '[data-virtual-list-item-key]' ? [row]
        : sel === 'textarea' ? [] : sel === '._52c986b' ? [] : [],
      querySelector: () => null,
    };
  })();`
  return { setup, document: 'document', container: 'globalThis' }
}

describe('a code block keeps its language', () => {

  it('takes the label from the banner cell, not from the button row', async () => {
    const result = await runReader(blockWithBanner())
    expect((result as { ok: boolean }).ok).toBe(true)
    const value = (result as { ok: true; value: { messages: Array<{ content: string }> } }).value
    const content = value.messages[0]?.content ?? ''
    // The fence carries the language, which is what gives the reading side its
    // label and its colouring; a bare fence renders as a generic "code block".
    expect(content).toContain('```matlab\n')
    expect(content).toContain('x = 1;')
    // The button row must never be mistaken for the language.
    expect(content).not.toContain('复制')
  })
})

/**
 * Builds one assistant message whose body mirrors the real page: a
 * `.ds-assistant-message-main-content` holding a prose paragraph (with inline
 * code), a heading, and a `.md-code-block` wrapper around a `<pre>`.
 *
 * This is the shape that regressed: a `querySelector('pre')` that recursed
 * into every ancestor treated the whole message as one code block and dropped
 * the prose. The regression is what the reader sees as "the text is missing,
 * only the code survived".
 */
function proseWithCodeBlock(): PageFixture {
  const setup = `(() => {
    const container = new HTMLElement('DIV');
    container.clientHeight = 600;
    container.scrollHeight = 2000;
    container.scrollTop = 0;
    const wrapper = new HTMLElement('DIV');
    wrapper.className = '_4f9bf79';
    const row = new HTMLElement('DIV');
    row.className = 'ds-message';
    row.setAttribute('data-virtual-list-item-key', 'a1');
    const body = new HTMLElement('DIV');
    body.className = 'ds-assistant-message-main-content';

    // Prose paragraph with inline code, exactly like the page renders it.
    const p1 = new HTMLElement('P');
    p1.className = 'ds-markdown-paragraph';
    const lead = new HTMLElement('SPAN'); lead.textContent = '文件的位置取决于';
    const code = new HTMLElement('CODE'); code.textContent = 'profiles/<profile名>/';
    const tail = new HTMLElement('SPAN'); tail.textContent = '文件夹里。';
    p1.appendChild(lead); p1.appendChild(code); p1.appendChild(tail);
    body.appendChild(p1);

    // Heading.
    const h = new HTMLElement('H3');
    const hs = new HTMLElement('SPAN'); hs.textContent = '标准位置';
    h.appendChild(hs); body.appendChild(h);

    // Code block wrapper: the site's own .md-code-block around a <pre>.
    const cb = new HTMLElement('DIV');
    cb.className = 'md-code-block md-code-block-light';
    const pre = new HTMLElement('PRE');
    const preSpan = new HTMLElement('SPAN'); preSpan.textContent = '~/.dsh/profiles/<profile名>/cordis.patch.yml';
    pre.appendChild(preSpan); cb.appendChild(pre);
    body.appendChild(cb);

    // Trailing prose.
    const p2 = new HTMLElement('P');
    p2.className = 'ds-markdown-paragraph';
    const p2s = new HTMLElement('SPAN'); p2s.textContent = '~ 代表用户主目录。';
    p2.appendChild(p2s); body.appendChild(p2);

    row.appendChild(body); wrapper.appendChild(row); container.appendChild(wrapper);
    document = {
      scripts: [{ src: 'https://fe-static.deepseek.com/chat/main.6fca03582d.js' }],
      title: 'Prose with code block',
      querySelectorAll: (sel) => sel === '.ds-message' || sel === '[data-virtual-list-item-key]' ? [row]
        : sel === 'textarea' ? [] : sel === '._52c986b' ? [] : [],
      querySelector: () => null,
    };
  })();`
  return { setup, document: 'document', container: 'globalThis' }
}

describe('assistant message with prose around a code block', () => {
  it('keeps the prose and the code block, instead of swallowing prose into the fence', async () => {
    const result = await runReader(proseWithCodeBlock())
    expect((result as { ok: boolean }).ok).toBe(true)
    const value = (result as { ok: true; value: { messages: Array<{ id: string; role: string; content: string }> } }).value
    const content = value.messages[0]?.content ?? ''
    // The prose must survive — this is the exact regression that dropped it.
    expect(content).toContain('文件的位置取决于')
    expect(content).toContain('文件夹里。')
    expect(content).toContain('标准位置')
    expect(content).toContain('~ 代表用户主目录。')
    // The code block is fenced with its language, not flattened into the prose.
    expect(content).toContain('```')
    expect(content).toContain('~/.dsh/profiles/<profile名>/cordis.patch.yml')
  })
})

/**
 * Trips the in-page flag from outside the reader, exactly as the carrier's
 * abort listener does with a second `executeJavaScript` call. The reader and
 * this tripper share one vm context, which is what a guest page is.
 */
async function runReaderCanceledMidScroll(messages: Array<{ id: string; role: 'user' | 'assistant'; content: string }>,
  tripAfterMs: number): Promise<{ result: unknown; scrollTops: number[] }> {
  const fixture = scrolledPage(messages)
  const scrollTops: number[] = []
  // Record every scrollTop write so the assertion can prove the walk stopped
  // early rather than running to the bottom and merely reporting canceled.
  const instrumented = fixture.setup.replace('container.scrollTop = 0;',
    'const __tops = []; Object.defineProperty(container, "scrollTop", {'
    + ' get() { return this.__top ?? 0 },'
    + ' set(v) { this.__top = v; __tops.push(v) }, configurable: true });')
  const context: Record<string, unknown> = {
    location: { origin: 'https://chat.deepseek.com', pathname: '/a/test' }, URL, TextEncoder,
    Node: { TEXT_NODE: 3 }, setTimeout, HTMLElement: FakeElement, __tops: scrollTops,
  }
  const promise = vm.runInNewContext(instrumented + '\n' + currentConversationScript(), context)
  const timer = setTimeout(() => {
    const slot = context[WEB_CAPTURE_CANCEL_KEY] as { canceled: boolean } | undefined
    if (slot !== undefined) slot.canceled = true
  }, tripAfterMs)
  try { return { result: await promise, scrollTops } } finally { clearTimeout(timer) }
}

describe('cancelable scroll walk', () => {
  it('stops the scroll walk as soon as the in-page flag is tripped', async () => {
    const messages = Array.from({ length: 400 }, (_, i) => ({
      id: String(i + 1), role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: 'message ' + String(i + 1),
    }))
    const { result, scrollTops } = await runReaderCanceledMidScroll(messages, 200)
    expect(result).toEqual({ ok: false, code: 'WEB_CAPTURE_CANCELED' })
    // The un-canceled walk covers all 400 messages at 0.8*600=480px per step,
    // so it needs ~100 scroll writes; a cancel after 200ms must land far short
    // of that. Compare against the total the walk would otherwise perform.
    expect(scrollTops.length).toBeLessThan(60)
  })

  it('leaves no cancel slot behind and never inherits one', async () => {
    const fixture = scrolledPage([
      { id: 'c1', role: 'user' as const, content: 'question' },
      { id: 'c2', role: 'assistant' as const, content: 'answer' },
    ])
    const context: Record<string, unknown> = {
      location: { origin: 'https://chat.deepseek.com', pathname: '/a/test' }, URL, TextEncoder,
      Node: { TEXT_NODE: 3 }, setTimeout, HTMLElement: FakeElement,
    }
    // A stale `true` from a previous, already-abandoned capture must not cancel
    // a fresh one: the reader registers its own object before the first await.
    context[WEB_CAPTURE_CANCEL_KEY] = { canceled: true }
    const result = await vm.runInNewContext(fixture.setup + '\n' + currentConversationScript(), context)
    expect((result as { ok: boolean }).ok).toBe(true)
    expect(context[WEB_CAPTURE_CANCEL_KEY]).toBeUndefined()
  })
})
