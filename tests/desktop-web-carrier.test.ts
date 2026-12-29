import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDesktopWebCarrier } from '../src/adapters/desktop-web-carrier'
import { webHistoryScript } from '../src/adapters/deepseek-history-reader'
import { WEB_HISTORY_RETRY_MS } from '../src/adapters/web-history-monitor'
import { currentConversationScript } from '../src/adapters/deepseek-page-reader'
import { WEB_CAPTURE_ADAPTER } from '../src/import/web-capture'
import { DocumentStub, ElementStub } from './dom-stub'
import { expectErr, expectOk } from './helpers'

const HOME = 'https://chat.deepseek.com/'
const CHAT = 'https://chat.deepseek.com/a/chat'
const SIGN_IN = 'https://chat.deepseek.com/sign_in'
const PARTITION = 'dsh-sidebar-browser-0123456789abcdef'
const LEASE = '11111111-1111-4111-8111-111111111111'
const BOOT = `about:blank#${LEASE}`

/** Page-side replies the guest element hands back, keyed by the reader it ran. */
interface GuestReplies {
  history: unknown
  capture: unknown
  state: unknown
  /**
   * Counts the walking reader publishes, read by the progress poll.
   *
   * A poll is a read of one plain object, so it is answered before the pending
   * gate below: the real guest runs it concurrently with the walk (the reader is
   * async), and queueing it behind a slow capture read would mean the panel never
   * sees a count until the walk is over.
   */
  progress?: unknown
  /** Set to hold every guest read open, the way a busy page would. */
  pending: Promise<unknown> | undefined
}

function defaultPage() {
  return { scope: 'loaded-sidebar', phase: 'ready', pageUrl: CHAT,
    items: [{ url: 'https://chat.deepseek.com/a/chat/s/synthetic', title: 'Synthetic title' }], loadingMore: false }
}

function signedOutPage() {
  return { scope: 'loaded-sidebar', phase: 'signed-out', pageUrl: SIGN_IN, items: [], loadingMore: false }
}

/** A well-formed toggle hint, as the guest reports one. */
function toggleHintAt(x: number): { width: number; height: number; x: number; y: number; label: string } {
  return { width: 1280, height: 900, x, y: 40, label: '收起边栏' }
}

function defaultCapture() {
  return { adapter: WEB_CAPTURE_ADAPTER, url: CHAT, title: 'Synthetic capture',
    scope: 'rendered-current-branch', completeness: 'partial',
    reasoning: { status: 'disabled', messages: 0, steps: 0 },
    messages: [{ id: 'u1', role: 'user', content: 'Synthetic question' }] }
}

/** The webview element surface the guest code drives, as a test double. */
class WebviewStub extends ElementStub {
  loadURL = vi.fn(async (_url: string) => {})
  reload = vi.fn(() => {})
  setUserAgent = vi.fn((_userAgent: string) => {})
  currentUrl = BOOT
  currentTitle = ''
  /** Storage entries the page accepts when the saved login is written back. */
  applied = 2
  /** Cookie pairs the same write accepts; the halves can fail independently. */
  appliedCookies = 0
  /** Set to make the next write-back reject, the way a raced navigation does. */
  rejectWrite = false
  getURL = vi.fn((): string => this.currentUrl)
  getTitle = vi.fn((): string => this.currentTitle)
  isLoading = vi.fn(() => false)
  executeJavaScript = vi.fn(async (code: string): Promise<unknown> => {
    const replies = this.replies
    // The walk script embeds the whole reader, and the reader also mentions
    // `slot.collected` when it publishes progress. Match the capture first so a
    // poll is never mistaken for a walk (or the other way round).
    if (code.includes('readRenderedConversation')) {
      if (replies.pending !== undefined) await replies.pending
      return replies.capture
    }
    // A progress poll is a read of one plain object and answers immediately: the
    // real guest runs it concurrently with the async walk, so queueing it behind
    // a slow capture read would hide every count until the walk had finished.
    if (code.includes('slot.collected')) return replies.progress
    if (replies.pending !== undefined) await replies.pending
    // Each script is recognized by its own call shape, exactly as the guest page
    // receives it: nothing here depends on the carrier's transport. The write
    // answers with its two counts, the snapshot read with the page's storage JSON.
    if (code.includes('localStorage.setItem')) {
      // A write whose document navigated away answers nothing at all.
      if (this.rejectWrite) throw new Error('guest navigated mid-write')
      return { storage: this.applied, cookie: this.appliedCookies }
    }
    if (code.includes('localStorage')) return replies.state
    return replies.history
  })
  constructor(readonly replies: GuestReplies) { super('webview') }
}

/** Every write-back of the saved login the guest page was asked to run. */
function restoreWrites(webview: WebviewStub): string[] {
  return webview.executeJavaScript.mock.calls.map(call => call[0]).filter(code => code.includes('localStorage.setItem'))
}

/** Document fixture whose `webview` tags come back as webview doubles. */
class WebviewDocumentStub extends DocumentStub {
  constructor(private readonly replies: GuestReplies) { super() }
  override createElement(tag: string): ElementStub {
    return tag === 'webview' ? new WebviewStub(this.replies) : super.createElement(tag)
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

/** In-memory stand-in for the host session routes. */
function fakeHost(options: { session?: boolean; storage?: [string, string][]; cookie?: string; rejectBind?: boolean } = {}) {
  const savedStorage = options.storage ?? [['synthetic-token', 'synthetic']]
  const savedCookie = options.cookie ?? 'synthetic=1'
  const calls = {
    sessionBind: [] as Record<string, unknown>[],
    sessionRestore: [] as Record<string, unknown>[],
    sessionSave: [] as Record<string, unknown>[],
    sessionClear: [] as Record<string, unknown>[],
  }
  const handler = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = typeof input === 'string' ? input : String(input)
    const body = typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) as Record<string, unknown> : {}
    switch (path) {
      case '/api/dsh-webchat-bridge-plus/session/bind':
        calls.sessionBind.push(body)
        return options.rejectBind === true
          ? json({ ok: false, error: 'dsh-webchat-bridge-plus: host session cannot be verified' }, 403)
          : json({ ok: true })
      case '/api/dsh-webchat-bridge-plus/session/restore':
        calls.sessionRestore.push(body)
        // The real host answers exactly like this: its process has no Electron
        // session API, so `ok` is false with an error while the storage payload
        // is complete. The carrier must use the payload anyway.
        return options.session === true
          ? json({
            ok: false,
            error: 'dsh-webchat-bridge-plus: this process exposes no Electron session API',
            cookies: 0, storage: savedStorage, cookie: savedCookie, savedAt: '',
          })
          : json({ ok: true, cookies: 0, storage: [], cookie: '', savedAt: '' })
      case '/api/dsh-webchat-bridge-plus/session/clear':
        calls.sessionClear.push(body)
        return json({ ok: true, cleared: true })
      case '/api/dsh-webchat-bridge-plus/session/save':
        calls.sessionSave.push({ partition: body.partition, lease: body.lease, storage: body.storage, cookie: body.cookie, consent: body.consent, origin: body.origin })
        return json({ ok: true, cookies: 0, storage: 0, cookie: false, error: '' })
      default: return json({ ok: false, error: 'missing route' }, 404)
    }
  })
  return { calls, handler }
}

function fixture(options: { withBridge?: boolean; session?: boolean; storage?: [string, string][]; cookie?: string; consent?: boolean; rejectBind?: boolean } = {}) {
  // The saved-login store is the reader's standing consent. A fixture that talks
  // about session restore/save must opt in explicitly, exactly like a reader.
  const store = new Map<string, string>()
  if (options.consent === true) store.set('dsh-webchat-bridge-plus.login-consent.v1', 'true')
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) },
  })
  const replies: GuestReplies = { history: { ok: true, value: defaultPage() },
    capture: { ok: true, value: defaultCapture() },
    state: JSON.stringify({ storage: [['synthetic-token', 'synthetic']], cookie: 'synthetic=1' }), pending: undefined }
  const doc = new WebviewDocumentStub(replies)
  vi.stubGlobal('document', doc)
  // The guest code only subscribes to window events (resize, beforeunload), so
  // a bare EventTarget is the faithful window stand-in in plain Node. `open` is
  // added because the external-link path reads it off `window` at call time.
  const opened: string[] = []
  const windowStub = new EventTarget() as EventTarget & { open: (url: string) => void }
  windowStub.open = (url: string) => { opened.push(url) }
  vi.stubGlobal('window', windowStub)
  // Capture the guest's external-link subscription so a test can deliver the
  // same payload main sends when the site opens a citation in a new window.
  const opener = { listener: undefined as ((url: string) => void) | undefined, off: vi.fn() }
  const bridge = {
    protocolVersion: 1,
    browser: {
      acquire: vi.fn(async () => ({ lease: LEASE, partition: PARTITION })),
      release: vi.fn(),
      onOpenRequested: vi.fn((_lease: string, listener: (url: string) => void) => {
        opener.listener = listener
        return opener.off
      }),
    },
  }
  if (options.withBridge !== false) vi.stubGlobal('dshDesktop', bridge)
  const fake = fakeHost({
    ...(options.session === true ? { session: true } : {}),
    ...(options.storage === undefined ? {} : { storage: options.storage }),
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    ...(options.rejectBind === true ? { rejectBind: true } : {}),
  })
  vi.stubGlobal('fetch', fake.handler)
  const carrier = createDesktopWebCarrier()
  const hostEl = new ElementStub()
  return { doc, fake, carrier, host: hostEl, bridge, replies, opener, opened }
}

/** The webview the carrier's guest mounted, or a throw when it did not. */
function webviewOf(doc: DocumentStub): WebviewStub {
  const container = doc.querySelector('[data-dsh-webchat-bridge-plus="guest"]')
  const element = container?.children[0]
  if (!(element instanceof WebviewStub)) throw new Error('webview guest was not mounted')
  return element
}

function containerOf(doc: DocumentStub): ElementStub | null {
  return doc.querySelector('[data-dsh-webchat-bridge-plus="guest"]')
}

/** Mount the panel and let the guest element attach, as the shell does. */
async function mountReady(carrier: ReturnType<typeof createDesktopWebCarrier>, host: ElementStub, doc: DocumentStub, url = HOME): Promise<WebviewStub> {
  carrier.mount(host as unknown as HTMLElement)
  await setImmediate()
  const webview = webviewOf(doc)
  webview.dispatchEvent(new Event('dom-ready'))
  webview.currentUrl = url
  webview.dispatchEvent(new Event('did-finish-load'))
  // The first history read may be deferred now: a hold keeps its own retry timer, so
  // the read is not necessarily synchronous with the phase change.
  await vi.advanceTimersByTimeAsync(WEB_HISTORY_RETRY_MS)
  await setImmediate()
  return webview
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] }) })
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('managed native-guest lifecycle', () => {
  it('mounts the webview guest, loads the official page at dom-ready and keeps it visible', async () => {
    const { carrier, host, doc, bridge } = fixture()
    carrier.mount(host as unknown as HTMLElement); await setImmediate()
    expect(bridge.browser.acquire).toHaveBeenCalledTimes(1)
    expect(bridge.browser.acquire).toHaveBeenCalledWith('dsh-webchat-bridge-plus')
    const container = containerOf(doc)
    // Placement comes from the stylesheet, which only styles `.dshcb-guest`:
    // without the class the container's inline bounds are inert and the guest
    // renders as an empty block.
    expect(container?.className).toBe('dshcb-guest')
    const webview = webviewOf(doc)
    expect(webview.className).toBe('dshcb-webview')
    expect(webview.dataset.sidebarBrowserFrame).toBe('webview')
    expect(webview.getAttribute('name')).toBe(LEASE)
    expect(webview.getAttribute('partition')).toBe(PARTITION)
    expect(webview.getAttribute('src')).toBe(BOOT)
    const userAgent = webview.getAttribute('useragent')
    // A Chrome UA must never advertise Electron; in plain Node there is no
    // Mozilla UA to derive from, so the attribute is simply left unset.
    expect(userAgent === null || !userAgent.includes('Electron')).toBe(true)
    // The guest boots on about:blank; the official page loads once the guest
    // DOM is ready (the shell approves the attach and rewrites preferences).
    webview.dispatchEvent(new Event('dom-ready'))
    await setImmediate()
    expect(webview.loadURL).toHaveBeenCalledWith(HOME)
    expect(container?.style.display).toBe('block')
    carrier.dispose()
  })

  it('reports where an opened conversation landed, even when the site bounces back', async () => {
    // The website answers an id it does not have by returning to the page the reader
    // came from, so the mirrored state can end up identical to what it was and say
    // nothing. The guest's own commit count is what carries the fact.
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc)
    const seen: string[][] = []
    const off = carrier.onOpened((requested, landed) => { seen.push([requested, landed]) })
    const target = 'https://chat.deepseek.com/a/chat/s/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    carrier.open({ url: target })
    // The site still has it: the same URL comes back.
    webview.currentUrl = target
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    expect(seen).toEqual([[target, target]])
    // The site does not: the guest lands back on the front page it started from.
    const gone = 'https://chat.deepseek.com/a/chat/s/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    carrier.open({ url: gone })
    webview.currentUrl = HOME
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    expect(seen[1]).toEqual([gone, HOME])
    // A navigation the plugin did not request is still reported, with an empty
    // `requested`. This is the reader pressing the site's own New Chat: the
    // conversation exists and the website will title it, but nothing else would
    // wake the list, so the row sat there reading 新对话 until the 30s idle poll.
    carrier.open({ url: HOME })
    webview.currentUrl = HOME
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    expect(seen).toHaveLength(3)
    expect(seen[2]).toEqual(['', HOME])
    off()
    carrier.dispose()
  })

  it('keeps both halves of the remembered toggle, whichever run learned which', async () => {
    // It is one button, so both features must share one memory — and the two states
    // are learned separately: a delete starting with the sidebar open learns the
    // *open* slot, a refresh that uncovers a folded list learns the *folded* one.
    // Replacing the record with whatever the latest run reported threw the other
    // half away, so the opposite feature scanned from scratch every time.
    //
    // Driven through the real path: the guest answers a read with `hints`, and the
    // carrier keeps them. That is how a delete or a refresh teaches it in practice.
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc)
    const stored = (): { open?: { x: number }; folded?: { x: number } } =>
      (carrier as unknown as { toggleHints: { open?: { x: number }; folded?: { x: number } } }).toggleHints
    const page = { scope: 'loaded-sidebar', phase: 'ready', pageUrl: CHAT, items: [], loadingMore: false }
    const hint = toggleHintAt(285)
    // A run that learned the open slot.
    webview.replies.history = { ok: true, value: page, hints: { open: hint } }
    await carrier.history.refresh(false, false)
    expect(stored().open?.x).toBe(285)
    // A later run that learned only the folded slot must not drop the first.
    webview.replies.history = { ok: true, value: page, hints: { folded: toggleHintAt(40) } }
    await carrier.history.refresh(false, false)
    expect(stored().open?.x).toBe(285)
    expect(stored().folded?.x).toBe(40)
    carrier.dispose()
  })

  it('keeps a hint measured in the guest page, not in this window', async () => {
    // The reader reported that the toggle was walked from scratch on every single
    // run. The memory was never empty — it was being thrown away on arrival: the
    // hint carries the *guest page's* viewport (the embedded webview, measured
    // 1280x900 in the reader), while the check here compared it against this
    // window's size. Those are different surfaces and never match, so every hint
    // failed as "measured at another size" and the full scan ran each time.
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc)
    const stored = (): { folded?: { x: number } } =>
      (carrier as unknown as { toggleHints: { folded?: { x: number } } }).toggleHints
    const page = { scope: 'loaded-sidebar', phase: 'ready', pageUrl: CHAT, items: [], loadingMore: false }
    // A size this window does not have: it describes the guest page.
    const away = { ...toggleHintAt(40), width: 811, height: 617 }
    webview.replies.history = { ok: true, value: page, hints: { folded: away } }
    await carrier.history.refresh(false, false)
    expect(stored().folded?.x).toBe(40)
    carrier.dispose()
  })

  it('reads the page once for one reload press, counting the reads themselves', async () => {
    // Pinning `resync` being called once is not the same as pinning one *read*: the
    // reader kept reporting two open-and-closes while that spy said 1. So this counts
    // what actually reaches the page, across the whole sequence a press produces.
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc, CHAT)
    webview.replies.history = { ok: true, value: defaultPage() }
    // Count the scripts that carry the sidebar reader payload: that is one real read,
    // whatever route in the carrier asked for it.
    const reads = (): number => webview.executeJavaScript.mock.calls
      .filter(call => String(call[0]).includes('loaded-sidebar')).length
    const before = reads()
    carrier.reload()
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    await setImmediate()
    expect(reads() - before).toBe(1)
    carrier.dispose()
  })


  it('does not queue background reads behind a reload the reader asked for', async () => {
    // Straight from the live page: pressing refresh produced
    //   reads=#1:navigated #2:navigated #3:navigated #4:navigated #5:navigated
    //   #6:pending | presses=0
    // Five reads on the "the reader navigated themselves" path, and **zero** presses
    // of the sidebar toggle. So the double open-and-close was never this plugin
    // pressing anything — it was the website restoring its own folded-sidebar
    // preference across a reload, with five reads queued behind it. A reload settles
    // more than once, and every settlement was being reported as a navigation.
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc, CHAT)
    webview.replies.history = { ok: true, value: defaultPage() }
    let opened = 0
    const off = carrier.onOpened(() => { opened++ })
    const reads = (): number => webview.executeJavaScript.mock.calls
      .filter(call => String(call[0]).includes('loaded-sidebar')).length
    const before = reads()
    carrier.reload()
    // Every event one reload really produces, in order.
    webview.dispatchEvent(new Event('did-navigate'))
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    await setImmediate()
    // None of them is news: the reader asked for this reload, not a navigation.
    expect(opened).toBe(0)
    // And the list was read exactly once, by the press itself.
    expect(reads() - before).toBe(1)
    off()
    carrier.dispose()
  })

  it('still reports a navigation the reader makes themselves after a reload', async () => {
    // The narrowing must not outlive the reload it belongs to, or clicking a
    // conversation in the webview would stop refreshing the list.
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc, CHAT)
    webview.replies.history = { ok: true, value: defaultPage() }
    const seen: string[] = []
    const off = carrier.onOpened((requested, landed) => { seen.push(`${requested}|${landed}`) })
    carrier.reload()
    webview.dispatchEvent(new Event('did-navigate'))
    await setImmediate()
    // The reload's own settlement consumed the suppression.
    webview.currentUrl = 'https://chat.deepseek.com/a/chat/s/other'
    webview.dispatchEvent(new Event('did-navigate'))
    await setImmediate()
    expect(seen.length).toBeGreaterThan(0)
    off()
    carrier.dispose()
  })

  it('brings the conversation list in step when the reader presses reload', async () => {
    // The button says 刷新 / 重试, so it has to refresh what the reader is looking
    // at — including the list, which is the half that was missing.
    //
    // The read happens **once**, when the guest is `ready` again, and not at press
    // time. The reader reported the sidebar opening and closing *twice* per press:
    // a press-time read hit the document still on screen, expanded, read and folded,
    // and then the reload finished and the same cycle ran again. One press, two
    // cycles — so the press only records the intent now.
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc)
    const resync = vi.spyOn(carrier.history, 'resync')
    carrier.reload()
    expect(webview.reload).toHaveBeenCalledTimes(1)
    // Nothing reads against the outgoing document.
    expect(resync).not.toHaveBeenCalled()
    // The reloaded document is the one that answers, so that is where the one read
    // happens.
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    expect(resync).toHaveBeenCalledTimes(1)
    resync.mockRestore()
    carrier.dispose()
  })

  it('re-reads the list when the page is retitled, because naming is not a navigation', async () => {
    // The reader's report: a conversation they had just started kept reading 新对话.
    // The website titles it *in place* after the first message — same URL, no
    // reload, no navigation event of any kind. The only thing that moves is the
    // page's own title, so that is the signal the mirror watches.
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc)
    const history = carrier.history
    const refresh = vi.spyOn(history, 'refresh')
    // The first title belongs to the load itself, and must not trigger a read.
    webview.currentTitle = 'DeepSeek - 测试'
    webview.dispatchEvent(new Event('page-title-updated'))
    await vi.advanceTimersByTimeAsync(500)
    expect(refresh).not.toHaveBeenCalled()
    // The site naming the conversation is a new title with nothing else changing.
    // The read waits for the burst to settle, then runs once.
    webview.currentTitle = '测试确认回复 - DeepSeek'
    webview.dispatchEvent(new Event('page-title-updated'))
    await vi.advanceTimersByTimeAsync(500)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh.mock.calls[0]?.[0]).toBe(false)
    // A repeat of the same title is not new information.
    webview.dispatchEvent(new Event('page-title-updated'))
    await vi.advanceTimersByTimeAsync(500)
    expect(refresh).toHaveBeenCalledTimes(1)
    refresh.mockRestore()
    carrier.dispose()
  })

  it('collapses a burst of titles into one read', async () => {
    // A mount walks through its own titles, and the live probe showed one read per
    // step: #1:retitle #2:retitle #3:retitle. Only the last title of a burst
    // describes the page, so the read waits for the burst to settle.
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc)
    const history = carrier.history
    webview.replies.history = { ok: true, value: defaultPage() }
    const refresh = vi.spyOn(history, 'refresh')
    for (const title of ['a - DeepSeek', 'ab - DeepSeek', 'abc - DeepSeek']) {
      webview.currentTitle = title
      webview.dispatchEvent(new Event('page-title-updated'))
      // oxlint-disable-next-line eslint/no-await-in-loop -- the burst must straddle the coalescing window on purpose.
      await vi.advanceTimersByTimeAsync(50)
    }
    await vi.advanceTimersByTimeAsync(500)
    // Three titles, one read.
    expect(refresh).toHaveBeenCalledTimes(1)
    refresh.mockRestore()
    carrier.dispose()
  })

  it('keeps the sidebar rows while another conversation is opening', async () => {
    // Opening a conversation swaps the guest's document, so the guest reports
    // phases that are not `ready` on the way. Emptying the mirror there is what
    // made a click look like the sidebar refreshing itself: every row vanished and
    // was rebuilt from the top. The rows still describe the account, so they must
    // survive the transition — only teardown drops them.
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc, CHAT)
    expect(carrier.history.getSnapshot().items).toEqual(defaultPage().items)
    webview.currentUrl = `${CHAT}/s/synthetic-2`
    webview.dispatchEvent(new Event('did-start-navigation'))
    await setImmediate()
    expect(carrier.history.getSnapshot().items).toEqual(defaultPage().items)
    webview.dispatchEvent(new Event('did-navigate'))
    await setImmediate()
    expect(carrier.history.getSnapshot().items).toEqual(defaultPage().items)
    carrier.dispose()
  })

  it('mirrors loaded history and clears items on login navigation', async () => {
    const { carrier, host, doc, replies } = fixture()
    const webview = await mountReady(carrier, host, doc, CHAT)
    expect(carrier.getSnapshot().phase).toBe('ready')
    expect(carrier.getSnapshot().url).toBe(CHAT)
    expect(carrier.history.getSnapshot().items).toEqual(defaultPage().items)
    // The guest keeps the panel's own state machine: the page navigates itself
    // to the sign-in route and reports it through the element's events.
    replies.history = { ok: true, value: signedOutPage() }
    webview.currentUrl = SIGN_IN
    webview.dispatchEvent(new Event('did-start-navigation'))
    webview.dispatchEvent(new Event('did-navigate'))
    await setImmediate()
    expect(carrier.getSnapshot().url).toBe(SIGN_IN)
    expect(carrier.getSnapshot().needsLogin).toBe(true)
    // A committed navigation refreshes the mirrored list at once.
    await vi.advanceTimersByTimeAsync(1100)
    expect(carrier.history.getSnapshot().phase).toBe('signed-out')
    expect(carrier.history.getSnapshot().items).toEqual([])
    carrier.dispose()
  })

  it('discards a late history result after navigation and contains malformed guest replies', async () => {
    const { carrier, host, doc, replies } = fixture()
    let finish!: (value: unknown) => void
    replies.pending = new Promise<unknown>(resolve => { finish = resolve })
    carrier.mount(host as unknown as HTMLElement); await setImmediate()
    const webview = webviewOf(doc)
    webview.dispatchEvent(new Event('dom-ready'))
    webview.currentUrl = CHAT
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    expect(carrier.history.getSnapshot().items).toEqual([])
    // A read that resolves after the guest moved on must not repaint the panel.
    replies.pending = undefined
    webview.currentUrl = HOME
    webview.dispatchEvent(new Event('did-navigate-in-page'))
    finish({ ok: true, value: defaultPage() })
    await setImmediate()
    await vi.advanceTimersByTimeAsync(3100)
    replies.history = { ok: true, value: { token: 'synthetic private data' } }
    // Rows are already loaded, so no timer reads again: the read has to be asked for.
    await carrier.history.refresh()
    await vi.advanceTimersByTimeAsync(3100)
    expect(carrier.history.getSnapshot().error?.code).toBe('WEB_HISTORY_UNSUPPORTED')
    expect(JSON.stringify(carrier.history.getSnapshot())).not.toContain('synthetic private data')
    carrier.dispose()
  })

  it('rejects external origins and credential-bearing URLs without contacting the host', () => {
    const { carrier, fake } = fixture()
    for (const url of ['https://example.com', 'https://user@chat.deepseek.com/', 'javascript:alert(1)']) {
      expectErr(carrier.open({ url }), 'UNSAFE_SOURCE_URL')
    }
    expect(fake.handler).not.toHaveBeenCalled()
    carrier.dispose()
  })

  it('hiding the guest on unmount keeps the session; remount re-establishes it', async () => {
    const { carrier, host, doc } = fixture()
    const unmount = carrier.mount(host as unknown as HTMLElement)
    await setImmediate()
    const container = containerOf(doc)
    expect(container).not.toBeNull()
    expect(container?.style.display).toBe('block')
    expect(container?.children[0]).toBeInstanceOf(WebviewStub)
    unmount()
    expect(container?.style.display).toBe('none')
    // Hidden, never detached: the guest keeps its page and its login.
    expect(container?.children).toHaveLength(1)
    carrier.mount(host as unknown as HTMLElement); await setImmediate()
    expect(container?.style.display).toBe('block')
    carrier.dispose()
  })

  it('reports a load failure when the shell never attaches the guest', async () => {
    const { carrier, host } = fixture()
    carrier.mount(host as unknown as HTMLElement); await setImmediate()
    // No `dom-ready` ever arrives: the shell refused the attach.
    expect(carrier.getSnapshot().phase).toBe('starting')
    await vi.advanceTimersByTimeAsync(15100)
    expect(carrier.getSnapshot().phase).toBe('error')
    expect(carrier.getSnapshot().error?.code).toBe('WEB_LOAD_FAILED')
    carrier.dispose()
  })

  it('reports DESKTOP_REQUIRED when no browser bridge exists', async () => {
    const { carrier, host } = fixture({ withBridge: false })
    carrier.mount(host as unknown as HTMLElement); await setImmediate()
    expect(carrier.capability.state).toBe('unavailable')
    expect(carrier.getSnapshot().phase).toBe('error')
    expect(carrier.getSnapshot().error?.code).toBe('DESKTOP_REQUIRED')
    carrier.dispose()
  })

  it('keeps a stale unmount from hiding a newer mount', async () => {
    const { carrier, host, doc } = fixture()
    const oldUnmount = carrier.mount(host as unknown as HTMLElement)
    await setImmediate()
    carrier.mount(host as unknown as HTMLElement); await setImmediate()
    oldUnmount()
    expect(containerOf(doc)?.style.display).toBe('block')
    carrier.dispose()
  })

  it('refuses streaming capture and reports blocked navigation from the guest', async () => {
    const { carrier, host, doc, replies } = fixture()
    const webview = await mountReady(carrier, host, doc, CHAT)
    replies.capture = { ok: false, code: 'WEB_CAPTURE_BUSY' }
    expectErr(await carrier.captureCurrent!(new AbortController().signal), 'WEB_CAPTURE_BUSY')
    // The guest left the official origin: the element records it and bounces back.
    webview.currentUrl = 'https://example.com/'
    webview.dispatchEvent(new Event('did-navigate'))
    await setImmediate()
    expect(carrier.getSnapshot().error?.code).toBe('WEB_NAVIGATION_BLOCKED')
    expect(webview.loadURL).toHaveBeenCalledWith(CHAT)
    carrier.dispose()
  })

  it('captures a stable rendered conversation through the guest element', async () => {
    const { carrier, host, doc } = fixture()
    await mountReady(carrier, host, doc, CHAT)
    const pending = carrier.captureCurrent!(new AbortController().signal)
    await vi.advanceTimersByTimeAsync(900)
    expect(expectOk(await pending).messages).toEqual(defaultCapture().messages)
    carrier.dispose()
  })

  it('passes the deep-thinking opt-in to both page-reader scripts and defaults it off', async () => {
    const { carrier, host, doc } = fixture()
    await mountReady(carrier, host, doc, CHAT)
    const webview = webviewOf(doc)
    const readerScripts = (): string[] => webview.executeJavaScript.mock.calls
      .map(call => String(call[0]))
      .filter(code => code.includes('readRenderedConversation'))

    const plain = carrier.captureCurrent!(new AbortController().signal)
    await vi.advanceTimersByTimeAsync(900)
    expectOk(await plain)
    expect(readerScripts().length).toBeGreaterThan(0)
    expect(readerScripts().every(code => !code.includes('"captureReasoning":true'))).toBe(true)

    webview.executeJavaScript.mockClear()
    const thinking = carrier.captureCurrent!(new AbortController().signal, undefined, { captureReasoning: true })
    await vi.advanceTimersByTimeAsync(900)
    expectOk(await thinking)
    expect(readerScripts().length).toBeGreaterThan(0)
    expect(readerScripts().every(code => code.includes('"captureReasoning":true'))).toBe(true)
    carrier.dispose()
  })

  it('reports live walk counts while the capture runs', async () => {
    // A long conversation takes minutes; the panel can only show that the walk
    // is advancing if the reader's own counts are polled and passed on.
    const { carrier, host, doc, replies } = fixture()
    await mountReady(carrier, host, doc, CHAT)
    replies.progress = { collected: 12, seen: 14, blank: 0, step: 6, height: 9000, atBottom: false, elapsedMs: 900 }
    const seen: { collected: number; seen: number }[] = []
    const pending = carrier.captureCurrent!(new AbortController().signal, progress => { seen.push(progress) })
    await vi.advanceTimersByTimeAsync(900)
    expect(expectOk(await pending).messages).toEqual(defaultCapture().messages)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen[0]).toMatchObject({ collected: 12, seen: 14 })
    carrier.dispose()
  })

  it('stops polling once the capture ends', async () => {
    // A poll left running would report the finished walk's last counts as if the
    // capture were still going.
    const { carrier, host, doc, replies } = fixture()
    await mountReady(carrier, host, doc, CHAT)
    replies.progress = { collected: 3, seen: 3, blank: 0, step: 1, height: 600, atBottom: true, elapsedMs: 100 }
    const seen: unknown[] = []
    const pending = carrier.captureCurrent!(new AbortController().signal, progress => { seen.push(progress) })
    await vi.advanceTimersByTimeAsync(900)
    expectOk(await pending)
    const settled = seen.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(seen.length).toBe(settled)
    carrier.dispose()
  })

  it('reports a guest read that outran its budget as a timeout, not an unreadable page', async () => {
    // A long conversation's walk can exceed the guest script budget. That is a
    // different problem from an unreadable page, and the reader can only act on
    // it if the timeout is its own code rather than the generic unavailable one.
    const { carrier, host, doc, replies } = fixture()
    await mountReady(carrier, host, doc, CHAT)
    replies.capture = { ok: false, code: 'WEB_CAPTURE_TIMEOUT' }
    const result = await carrier.captureCurrent!(new AbortController().signal)
    expectErr(result, 'WEB_CAPTURE_TIMEOUT')
    carrier.dispose()
  })

  it('keeps the timeout detail when the guest reports one', async () => {
    // The budget and elapsed time are what tell a long conversation apart from
    // a stuck page; they are structural, so they survive the carrier boundary.
    const { carrier, host, doc, replies } = fixture()
    await mountReady(carrier, host, doc, CHAT)
    replies.capture = { ok: false, code: 'WEB_CAPTURE_TIMEOUT', detail: { budgetMs: 540000, elapsedMs: 540100 } }
    const result = await carrier.captureCurrent!(new AbortController().signal)
    expectErr(result, 'WEB_CAPTURE_TIMEOUT')
    if (!result.ok) expect(result.error.detail).toEqual({ budgetMs: 540000, elapsedMs: 540100 })
    carrier.dispose()
  })

  it('cancels a pending guest read on disposal', async () => {
    const { carrier, host, doc, replies } = fixture()
    await mountReady(carrier, host, doc, CHAT)
    replies.pending = new Promise<unknown>(() => {})
    const capture = carrier.captureCurrent!(new AbortController().signal)
    carrier.dispose()
    expectErr(await capture, 'WEB_CAPTURE_CANCELED')
  })

  it('keeps a live page ready when the panel remounts', async () => {
    const { carrier, host, doc } = fixture()
    const unmount = carrier.mount(host as unknown as HTMLElement)
    await setImmediate()
    const webview = webviewOf(doc)
    webview.dispatchEvent(new Event('dom-ready'))
    webview.currentUrl = CHAT
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    expect(carrier.getSnapshot().phase).toBe('ready')
    unmount()
    // Re-showing the guest performs no navigation at all: the panel must keep
    // reporting the page that is really there instead of falling back to the
    // loading note while the guest keeps rendering it.
    carrier.mount(host as unknown as HTMLElement)
    expect(carrier.getSnapshot().phase).toBe('ready')
    expect(carrier.getSnapshot().url).toBe(CHAT)
    await vi.advanceTimersByTimeAsync(1100)
    expect(carrier.getSnapshot().phase).toBe('ready')
    expect(carrier.getSnapshot().rawUrl).toBe(CHAT)
    expect(webview.loadURL).toHaveBeenCalledTimes(1)
    carrier.dispose()
  })

  it('settles the panel from the element when no navigation event arrives', async () => {
    const { carrier, host, doc } = fixture()
    carrier.mount(host as unknown as HTMLElement); await setImmediate()
    const webview = webviewOf(doc)
    webview.dispatchEvent(new Event('dom-ready'))
    await setImmediate()
    expect(carrier.getSnapshot().phase).toBe('loading')
    // The page committed, but the shell delivered no did-navigate/did-finish-load.
    webview.currentUrl = CHAT
    await vi.advanceTimersByTimeAsync(1100)
    expect(carrier.getSnapshot().phase).toBe('ready')
    expect(carrier.getSnapshot().url).toBe(CHAT)
    expect(carrier.getSnapshot().rawUrl).toBe(CHAT)
    carrier.dispose()
  })

  it('never reports the previous page while a requested navigation is in flight', async () => {
    const { carrier, host, doc } = fixture()
    await mountReady(carrier, host, doc, CHAT)
    expectOk(carrier.open({ url: HOME }))
    expect(carrier.getSnapshot().phase).toBe('loading')
    // The element still shows the old page: the panel waits for the move.
    await vi.advanceTimersByTimeAsync(1100)
    expect(carrier.getSnapshot().phase).toBe('loading')
    expect(carrier.getSnapshot().rawUrl).toBe(CHAT)
    carrier.dispose()
  })

  it('restores and saves the guest session through the host', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true, consent: true })
    const webview = await mountReady(carrier, host, doc, CHAT)
    expect(fake.calls.sessionBind).toContainEqual({ partition: PARTITION, lease: LEASE })
    expect(fake.calls.sessionRestore).toContainEqual({ partition: PARTITION, lease: LEASE, consent: true })
    // The host reports `ok: false` (it cannot reach Electron); the storage it
    // ships is still the login, so it must have been written into the page and
    // followed by a reload that boots the page already signed in.
    const writes = restoreWrites(webview)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain('synthetic-token')
    expect(webview.reload).toHaveBeenCalledTimes(1)
    expect(carrier.getSnapshot().restoredEntries).toBe(2)
    expect(carrier.getSnapshot().restoreFailed).toBe(false)
    await vi.advanceTimersByTimeAsync(31000)
    await setImmediate()
    expect(fake.calls.sessionSave.at(-1)?.partition).toBe(PARTITION)
    expect(fake.calls.sessionSave.at(-1)?.storage).toEqual([['synthetic-token', 'synthetic']])
    carrier.dispose()
    await setImmediate()
    expect(fake.calls.sessionSave.at(-1)?.partition).toBe(PARTITION)
  })

  it('snapshots a fresh login on a short timer and on an in-page navigation', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true, consent: true })
    const webview = await mountReady(carrier, host, doc, CHAT)
    // A login typed in and followed by a quick restart must already be recorded:
    // waiting a full interval would lose it.
    const afterLoad = fake.calls.sessionSave.length
    await vi.advanceTimersByTimeAsync(5100)
    await setImmediate()
    expect(fake.calls.sessionSave.length).toBeGreaterThan(afterLoad)
    // A login done in place rewrites storage with no did-finish-load of its own.
    const afterTimer = fake.calls.sessionSave.length
    webview.dispatchEvent(new Event('did-navigate-in-page'))
    await setImmediate()
    expect(fake.calls.sessionSave.length).toBeGreaterThan(afterTimer)
    expect(fake.calls.sessionSave.at(-1)?.storage).toEqual([['synthetic-token', 'synthetic']])
    carrier.dispose()
  })

  it('writes the saved login only on the official origin, then boots again', async () => {
    const { carrier, host, doc } = fixture({ session: true, consent: true })
    carrier.mount(host as unknown as HTMLElement)
    await setImmediate()
    const webview = webviewOf(doc)
    webview.dispatchEvent(new Event('dom-ready'))
    await setImmediate()
    // The guest boots on `about:blank#lease`, whose opaque origin swallows every
    // write: a restore spent there would silently lose the login for the run.
    expect(restoreWrites(webview)).toHaveLength(0)
    expect(webview.reload).not.toHaveBeenCalled()
    // The first committed official-origin document is where it belongs.
    webview.currentUrl = HOME
    webview.dispatchEvent(new Event('did-navigate'))
    await setImmediate()
    expect(restoreWrites(webview)).toHaveLength(1)
    expect(webview.reload).toHaveBeenCalledTimes(1)
    carrier.dispose()
  })

  it('retries a write-back that races a navigation and still restores', async () => {
    const { carrier, host, doc } = fixture({ session: true, consent: true })
    carrier.mount(host as unknown as HTMLElement)
    await setImmediate()
    const webview = webviewOf(doc)
    // The first official document redirects (a signed-out visit bounces to the
    // sign-in route), and a write racing that redirect answers nothing. One such
    // answer must not be final: the run would never record a login again.
    webview.rejectWrite = true
    webview.dispatchEvent(new Event('dom-ready'))
    webview.currentUrl = HOME
    webview.dispatchEvent(new Event('did-navigate'))
    await setImmediate()
    expect(restoreWrites(webview)).toHaveLength(1)
    expect(webview.reload).not.toHaveBeenCalled()
    expect(carrier.getSnapshot().restoreFailed).toBe(false)
    // The document that settles takes the same write, so the run is not blocked.
    webview.rejectWrite = false
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    expect(restoreWrites(webview)).toHaveLength(2)
    expect(webview.reload).toHaveBeenCalledTimes(1)
    expect(carrier.getSnapshot().restoreFailed).toBe(false)
    expect(carrier.getSnapshot().restoredEntries).toBe(2)
    carrier.dispose()
  })

  it('gives up after a bounded number of transient write-back failures', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true, consent: true })
    carrier.mount(host as unknown as HTMLElement)
    await setImmediate()
    const webview = webviewOf(doc)
    webview.rejectWrite = true
    webview.dispatchEvent(new Event('dom-ready'))
    webview.currentUrl = HOME
    for (let attempt = 0; attempt < 3; attempt += 1) {
      webview.dispatchEvent(new Event('did-finish-load'))
      // A retry re-arms on the next committed document; the loop drives those.
      await setImmediate()
    }
    expect(restoreWrites(webview)).toHaveLength(3)
    expect(webview.reload).not.toHaveBeenCalled()
    expect(carrier.getSnapshot().restoreFailed).toBe(true)
    // A settled failure still holds snapshots off, so the login on disk stands.
    await vi.advanceTimersByTimeAsync(20000)
    expect(fake.calls.sessionSave).toHaveLength(0)
    carrier.dispose()
  })

  it('keeps the saved login on disk when the page refuses the write', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true, consent: true })
    carrier.mount(host as unknown as HTMLElement)
    await setImmediate()
    const webview = webviewOf(doc)
    webview.applied = 0
    webview.dispatchEvent(new Event('dom-ready'))
    webview.currentUrl = HOME
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    expect(webview.reload).not.toHaveBeenCalled()
    expect(carrier.getSnapshot().restoreFailed).toBe(true)
    // Nothing this run may be recorded: the page is signed out only because the
    // saved login never made it in, and saving it would destroy the login.
    await vi.advanceTimersByTimeAsync(31000)
    expect(fake.calls.sessionSave).toHaveLength(0)
    carrier.dispose()
    await setImmediate()
    expect(fake.calls.sessionSave).toHaveLength(0)
  })

  it('treats a writable cookie half as no restore when storage is refused', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true, consent: true })
    carrier.mount(host as unknown as HTMLElement)
    await setImmediate()
    const webview = webviewOf(doc)
    // The document takes cookies but rejects every storage entry: the login is
    // not in the page, so this must still count as a refused restore.
    webview.applied = 0
    webview.appliedCookies = 3
    webview.dispatchEvent(new Event('dom-ready'))
    webview.currentUrl = HOME
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    expect(webview.reload).not.toHaveBeenCalled()
    expect(carrier.getSnapshot().restoreFailed).toBe(true)
    await vi.advanceTimersByTimeAsync(31000)
    expect(fake.calls.sessionSave).toHaveLength(0)
    carrier.dispose()
  })

  it('records again after a cookie-only snapshot restores nothing to write', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true, consent: true, storage: [], cookie: 'smidV2=abc; theme=dark' })
    carrier.mount(host as unknown as HTMLElement)
    await setImmediate()
    const webview = webviewOf(doc)
    webview.applied = 0
    webview.appliedCookies = 2
    webview.dispatchEvent(new Event('dom-ready'))
    webview.currentUrl = HOME
    webview.dispatchEvent(new Event('did-finish-load'))
    await setImmediate()
    // Nothing but cookies was saved: there is no login to put back and no reload
    // to spend, but the run must not stay blocked from saving either.
    expect(restoreWrites(webview)).toHaveLength(1)
    expect(webview.reload).not.toHaveBeenCalled()
    expect(carrier.getSnapshot().restoreFailed).toBe(false)
    expect(carrier.getSnapshot().restoredEntries).toBe(2)
    await vi.advanceTimersByTimeAsync(31000)
    await setImmediate()
    expect(fake.calls.sessionSave.at(-1)?.partition).toBe(PARTITION)
    carrier.dispose()
  })

  it('never records the sign-in surface over the saved login', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true, consent: true })
    await mountReady(carrier, host, doc, SIGN_IN)
    expect(carrier.getSnapshot().needsLogin).toBe(true)
    await vi.advanceTimersByTimeAsync(31000)
    expect(fake.calls.sessionSave).toHaveLength(0)
    carrier.dispose()
    await setImmediate()
    expect(fake.calls.sessionSave).toHaveLength(0)
  })

  it('keeps DOM readers off page storage; only a consented login snapshot reads it', async () => {
    const { carrier, host, doc } = fixture({ consent: true })
    const webview = await mountReady(carrier, host, doc, CHAT)
    const executed = webview.executeJavaScript.mock.calls.map(call => call[0])
    // Readers walk the rendered DOM only. The one storage read is the login
    // snapshot the guest hands to its own session route.
    expect(executed).toContain(webHistoryScript())
    expect(webHistoryScript()).not.toContain('localStorage')
    expect(currentConversationScript()).not.toContain('localStorage')
    const storageReads = executed.filter(code => code.includes('localStorage'))
    expect(storageReads).toHaveLength(1)
    expect(storageReads[0]).toContain('Object.keys(localStorage)')
    carrier.dispose()
  })

  it('reads nothing and saves nothing until the reader consents', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true })
    const webview = await mountReady(carrier, host, doc, CHAT)
    // Default is "no consent": the guest binding exists, but neither the restore
    // call nor any snapshot write or storage reader runs.
    expect(fake.calls.sessionBind).toContainEqual({ partition: PARTITION, lease: LEASE })
    expect(fake.calls.sessionRestore).toHaveLength(0)
    expect(fake.calls.sessionSave).toHaveLength(0)
    const executed = webview.executeJavaScript.mock.calls.map(call => call[0])
    expect(executed.filter(code => code.includes('localStorage'))).toHaveLength(0)
    // The DOM readers still work: only login persistence is gated.
    expect(executed).toContain(webHistoryScript())
    await vi.advanceTimersByTimeAsync(31000)
    expect(fake.calls.sessionSave).toHaveLength(0)
    carrier.dispose()
  })

  it('saves immediately when the reader consents, without waiting for a timer', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true })
    await mountReady(carrier, host, doc, CHAT)
    expect(fake.calls.sessionSave).toHaveLength(0)
    carrier.setLoginConsent(true)
    // No timer advanced: the check itself must trigger the save.
    await setImmediate()
    await setImmediate()
    expect(fake.calls.sessionSave.length).toBeGreaterThan(0)
    const saved = fake.calls.sessionSave.at(-1)
    expect(saved?.consent).toBe(true)
    expect(saved?.origin).toBe('https://chat.deepseek.com')
    expect(saved?.lease).toBe(LEASE)
    carrier.dispose()
  })

  it('stops saving and clears what was saved as soon as the reader unchecks', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true, consent: true })
    await mountReady(carrier, host, doc, CHAT)
    await vi.advanceTimersByTimeAsync(5100)
    await setImmediate()
    expect(fake.calls.sessionSave.length).toBeGreaterThan(0)

    carrier.setLoginConsent(false)
    await setImmediate()
    await setImmediate()
    // The snapshot is removed on the spot, and the timer never writes again.
    expect(fake.calls.sessionClear).toHaveLength(1)
    expect(fake.calls.sessionClear[0]).toMatchObject({ partition: PARTITION, lease: LEASE })
    const savesAfterUncheck = fake.calls.sessionSave.length
    await vi.advanceTimersByTimeAsync(31000)
    await setImmediate()
    expect(fake.calls.sessionSave.length).toBe(savesAfterUncheck)
    carrier.dispose()
  })

  it('stays fail-closed when the host refuses the guest binding', async () => {
    const { carrier, fake, host, doc } = fixture({ session: true, consent: true, rejectBind: true })
    const webview = await mountReady(carrier, host, doc, CHAT)
    // The host could not verify the bound guest: no restore, no snapshot read,
    // no save — even though consent is on.
    expect(fake.calls.sessionBind).toHaveLength(1)
    expect(fake.calls.sessionRestore).toHaveLength(0)
    expect(fake.calls.sessionSave).toHaveLength(0)
    const executed = webview.executeJavaScript.mock.calls.map(call => call[0])
    expect(executed.filter(code => code.includes('localStorage'))).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(31000)
    expect(fake.calls.sessionSave).toHaveLength(0)
    expect(fake.calls.sessionClear).toHaveLength(0)
    carrier.dispose()
  })

  it('opens a citation the guest asked for in a new window', async () => {
    const { carrier, host, doc, bridge, opener, opened } = fixture()
    await mountReady(carrier, host, doc, CHAT)
    // Main forwards the URL through this channel; without a subscriber the
    // request is dropped and the click silently does nothing.
    expect(bridge.browser.onOpenRequested).toHaveBeenCalledWith(LEASE, expect.any(Function))
    opener.listener?.('https://theses.hal.science/tel-01234567')
    // `window.open` is deliberate: the desktop app's own window handler turns an
    // http/https open into a system-browser launch.
    expect(opened).toEqual(['https://theses.hal.science/tel-01234567'])
    carrier.dispose()
  })

  it('refuses an open request that is not a plain web address', async () => {
    const { carrier, host, doc, opener, opened } = fixture()
    await mountReady(carrier, host, doc, CHAT)
    // Main screens these already; the renderer re-checks rather than trusting
    // the string, so a regression on either side cannot reach the OS opener.
    for (const url of ['file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)',
      'https://user:secret@example.com/', 'not a url']) opener.listener?.(url)
    expect(opened).toEqual([])
    carrier.dispose()
  })

  it('unsubscribes the open channel when the guest goes away', async () => {
    const { carrier, host, doc, opener } = fixture()
    const webview = await mountReady(carrier, host, doc, CHAT)
    webview.dispatchEvent(new Event('destroyed'))
    expect(opener.off).toHaveBeenCalled()
    carrier.dispose()
  })

  it('waits for an in-flight page load before starting a queued delete', async () => {
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc, HOME)
    const answer = webview.executeJavaScript.getMockImplementation()
    if (answer === undefined) throw new Error('webview stub has no executeJavaScript implementation')
    webview.executeJavaScript.mockImplementation(async (code: string) => {
      if (code.includes('"action":"delete"')) return { ok: true, value: { deleted: true } }
      return await answer(code)
    })
    const target = 'https://chat.deepseek.com/a/chat/s/cccccccccccccccccccccccccccccccc'
    // The previous deletion made the site navigate; the next queued delete starts
    // while that load is still in flight. It must wait for the page to settle
    // instead of refusing the reader's request as "not ready".
    webview.dispatchEvent(new Event('did-start-navigation'))
    const deleting = carrier.deleteConversation(target)
    webview.currentUrl = HOME
    webview.dispatchEvent(new Event('did-finish-load'))
    await vi.advanceTimersByTimeAsync(120)
    expect(webview.loadURL).toHaveBeenCalledWith(target)
    webview.currentUrl = target
    webview.dispatchEvent(new Event('did-finish-load'))
    await vi.advanceTimersByTimeAsync(120)
    const deleted = await deleting
    expectOk(deleted)
    expect(deleted.ok && deleted.value.deleted).toBe(true)
    carrier.dispose()
  })

  it('gives an old row time to be paged back into the website sidebar before the delete refuses', async () => {
    const { carrier, host, doc } = fixture()
    const webview = await mountReady(carrier, host, doc, HOME)
    const answer = webview.executeJavaScript.getMockImplementation()
    if (answer === undefined) throw new Error('webview stub has no executeJavaScript implementation')
    let deleteScript = ''
    webview.executeJavaScript.mockImplementation(async (code: string) => {
      if (code.includes('"action":"delete"')) {
        deleteScript = code
        return { ok: true, value: { deleted: true } }
      }
      return await answer(code)
    })
    const target = 'https://chat.deepseek.com/a/chat/s/dddddddddddddddddddddddddddddddd'
    const deleting = carrier.deleteConversation(target)
    webview.currentUrl = target
    webview.dispatchEvent(new Event('did-finish-load'))
    await vi.advanceTimersByTimeAsync(120)
    expectOk(await deleting)
    // The whole old-row budget must travel with the script: the reader walks the
    // website's own batches (roughly 99 rows every 2.5 s) until the row is drawn.
    expect(deleteScript).toContain('"rowSearchMs":240000')
    expect(deleteScript).toContain('"rowWaitMs":4500')
    expect(deleteScript).toContain('"rowPollMs":200')
    expect(deleteScript).toContain('"quietLoadRounds":2')
    carrier.dispose()
  })
})
