/**
 * Static render checks for the panel and the sidebar entry.
 *
 * `renderToStaticMarkup` runs no effects, so this is not an interaction test and
 * is **not** a substitute for loading the plugin in the official desktop. What it
 * does prove is worth having anyway: the components render without throwing for
 * every list/detail state, the copy comes from the English dictionary (a missing
 * key throws here instead of reaching a user), the empty production state shows
 * no fixture data, and there is no sendable chat input anywhere.
 *
 * @module dsh-webchat-bridge-plus/tests/panel-render
 */

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

// The sidebar glyph comes from the host's shared module table at runtime. The
// published package's own production dependencies are not installed in this
// project (and must not be, since the shell provides the module), so the test
// stubs the single icon the way the shell would supply it.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconPaperPlaneOutlineRegular: () => null,
}))
import { buildImport, buildWebImport } from '../src/import/build-snapshot'
import { createDshNavigationPort } from '../src/adapters/dsh-navigation'
import { createPendingWebCarrier } from '../src/adapters/pending-web-carrier'
import { createPendingWorkImporter } from '../src/adapters/pending-work-importer'
import type { PresentedWebCarrier } from '../src/adapters/desktop-web-carrier'
import { ChatBridgePanel, type ChatBridgePanelProps } from '../src/client/components/ChatBridgePanel'
import { PluginSettings } from '../src/client/components/PluginSettings'
import { ArchiveDetail } from '../src/client/components/ArchiveDetail'
import { MessagesView } from '../src/client/components/MessagesView'
import { WebCaptureDialog } from '../src/client/components/WebCaptureDialog'
import { WebChatActions } from '../src/client/components/WebChat'
import { en } from '../src/client/locales/en'
import { zh } from '../src/client/locales/zh'
import { ChatBridgeController } from '../src/client/state/controller'
import { BRIDGE_BUILD } from '../src/shared/import-diagnostics'
import type { ArchiveRepository, WebConversationCapture } from '../src/shared/contracts'
import { ok, type Result } from '../src/shared/errors'
import { MemoryArchiveRepository } from '../src/storage/memory-repository'
import type { DshSidebarPreferenceStore } from '../src/storage/sidebar-preference'
import type { CaptureReasoningStore } from '../src/storage/capture-reasoning'
import { expectOk, readFixture } from './helpers'

/**
 * A translate seat backed by the real English dictionary, so every key the
 * components ask for must exist and placeholders are actually substituted.
 *
 * The key parameter is deliberately wider than the plugin's own key union: the
 * framework-injected seat also accepts the shared common vocabulary, so the fake
 * must too in order to be assignable to the component props.
 * @returns the translate function.
 */
function makeT(): (key: string, params?: Record<string, unknown>) => string {
  return (key, params) => {
    const template = (en as Record<string, string>)[key]
    if (template === undefined) throw new Error(`missing locale key: ${key}`)
    return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? `{${name}}`))
  }
}

/**
 * Build a controller over a memory repository.
 * @param repository - repository to use.
 * @returns the controller.
 */
function makeController(repository: ArchiveRepository = new MemoryArchiveRepository()): ChatBridgeController {
  return new ChatBridgeController({
    openRepository: async (): Promise<Result<ArchiveRepository>> => ok(repository),
    navigation: createDshNavigationPort({ selectPanel: () => {} }, 'dsh-chat-bridge'),
    webCarrier: createPendingWebCarrier(),
    createWorkImporter: repo => createPendingWorkImporter(repo),
    download: () => {},
    now: () => new Date('2026-04-05T06:07:08.000Z'),
    newRequestId: () => 'request-1',
  })
}

/**
 * The framework-injected seats the renderer normally supplies. The components
 * under test never call them (they are the shell's panel-metadata selectors and
 * the renderer's document hooks), so stubs satisfy the props contract without a
 * live slot renderer. The workspace seats are deliberately absent: the panel type
 * omits them, and stubbing one here would hide a real dependency if one appeared.
 *
 * The document seats are required since DSH 0.2.3-alpha.2, where they joined the
 * standard props; the static renderer has no document to portal into, which is
 * exactly the "no portal, no viewport" answer these return.
 */
const frameworkSeats = {
  usePanelInfo: () => ({ activePanelId: null }),
  useDocumentPortal: () => null,
  useDocumentViewport: () => ({ width: 1024, height: 768 }),
} as unknown as Pick<ChatBridgePanelProps, 'usePanelInfo' | 'useDocumentPortal' | 'useDocumentViewport'>

/**
 * Render the panel to static HTML. Hooks require a real render pass, so the
 * component goes through the reconciler rather than being called directly.
 * @param controller - the controller to render.
 * @returns the HTML.
 */
function renderPanel(controller: ChatBridgeController): string {
  return renderToStaticMarkup(<ChatBridgePanel t={makeT()} controller={controller} {...frameworkSeats} />)
}

describe('ChatBridgePanel', () => {
  it('shows the build version in the header badge instead of a hardcoded label', () => {
    expect(en['panel.versionBadge']).toBe('v{version}')
    expect(zh['panel.versionBadge']).toBe('v{version}')
    const html = renderPanel(makeController())
    expect(html).toContain(`class="dshcb-badge">v${BRIDGE_BUILD}<`)
  })

  it('reserves a seat for the resident switch and keeps archives out of the web canvas', () => {
    const html = renderPanel(makeController())
    expect(html).toContain('Chat area')
    expect(html).toContain('dshcb-mode-seat')
    expect(html).not.toContain('Imported history')
    expect(html).not.toContain('role="dialog"')
  })

  it('never renders a sendable chat input or a fabricated assistant reply', () => {
    const html = renderPanel(makeController())
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('Send')
    expect(html).not.toContain('type="submit"')
    expect(html).not.toContain('Connected')
    expect(html).not.toContain('Synced')
  })

  it('shows no fixture or sample conversation in the production default state', () => {
    const html = renderPanel(makeController())
    for (const marker of ['\u793a\u4f8b\u804a\u5929', 'fixture', 'sample', 'demo']) {
      expect(html.toLowerCase()).not.toContain(marker.toLowerCase())
    }
  })

  it('lists a stored archive and renders its detail with the pagination totals', async () => {
    const repository = new MemoryArchiveRepository()
    const snapshot = expectOk(await buildImport({
      format: 'json',
      text: readFixture('manual-history.v1.json'),
      fileName: 'history.json',
    })).snapshot
    expect(expectOk(await repository.save(snapshot)).duplicate).toBe(false)

    const controller = makeController(repository)
    await controller.refresh()
    controller.openArchive(snapshot.archiveId)
    await controller.selectArchive(snapshot.archiveId)
    const html = renderPanel(controller)

    expect(html).toContain(snapshot.title)
    expect(html).toContain('Messages 1–5 of 5')
    expect(html).toContain('最后一条消息（必须保留）。✅')
    expect(html).toContain('Turn into work')
    // Provenance is stated, and missing facts stay stated as missing.
    expect(html).toContain('Supplied by you. This does not prove it is the full web history.')
    expect(html).toContain('Metadata only (2 item(s), 1 unavailable). No file content was read.')
    expect(html).toContain('Links stay as source text.')
  })

  it('renders a corrupted record as an explicit error instead of a blank pane', async () => {
    const repository = new MemoryArchiveRepository()
    repository.plantCorruptedRecord({ archiveId: 'broken', title: 'Broken' })
    const controller = makeController(repository)
    await controller.refresh()
    controller.openArchive('broken')
    await controller.selectArchive('broken')
    const html = renderPanel(controller)
    expect(html).toContain('The archive or document is inconsistent and was not used.')
    controller.openArchiveManager()
    await controller.refresh()
    expect(renderPanel(controller)).toContain('This record cannot be read')
  })

  it('renders a storage failure as an alert instead of an empty list', async () => {
    const failing: ArchiveRepository = {
      list: async () => ({ ok: false, error: { code: 'STORAGE_UNAVAILABLE', messageKey: 'error.STORAGE_UNAVAILABLE', message: 'down' } }),
      get: async () => ({ ok: false, error: { code: 'STORAGE_UNAVAILABLE', messageKey: 'error.STORAGE_UNAVAILABLE', message: 'down' } }),
      save: async () => ({ ok: false, error: { code: 'STORAGE_UNAVAILABLE', messageKey: 'error.STORAGE_UNAVAILABLE', message: 'down' } }),
      rename: async () => ({ ok: false, error: { code: 'STORAGE_UNAVAILABLE', messageKey: 'error.STORAGE_UNAVAILABLE', message: 'down' } }),
      remove: async () => ({ ok: false, error: { code: 'STORAGE_UNAVAILABLE', messageKey: 'error.STORAGE_UNAVAILABLE', message: 'down' } }),
      dispose: () => {},
    }
    const controller = makeController(failing)
    controller.openArchiveManager()
    await controller.refresh()
    const html = renderPanel(controller)
    expect(html).toContain('role="alert"')
    expect(html).toContain('Local archive storage is unavailable. Nothing was saved.')
  })

  it('renders the import wizard with the paste modes and the standing caveats', () => {
    const controller = makeController()
    controller.openImport()
    controller.setImportOrigin('paste')
    controller.setPasteText('hello')
    const html = renderPanel(controller)
    expect(html).toContain('Choose a file')
    expect(html).toContain('Paste text')
    expect(html).toContain('Plain text')
    expect(html).toContain('Markdown')
    expect(html).toContain('Plugin JSON')
  })

  it('renders the handoff preview with the two unimplemented facts', async () => {
    const repository = new MemoryArchiveRepository()
    const snapshot = expectOk(await buildImport({ format: 'text', text: 'hello' })).snapshot
    expect(expectOk(await repository.save(snapshot)).duplicate).toBe(false)
    const controller = makeController(repository)
    await controller.refresh()
    await controller.prepareWork(snapshot.archiveId)
    const html = renderPanel(controller)
    expect(html).toContain('Turn into work')
    expect(html).toContain('Not selected — workspace picking is not wired up yet.')
    expect(html).toContain('Not estimated. This build does not compute token counts.')
    expect(html).toContain('Create work session (not wired up)')
    // The button must be disabled, not a live control that only shows a toast.
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Create work session/)
  })
})

/**
 * A carrier stub for rendering the login consent surfaces without a guest.
 * @param loginConsent - value the snapshot reports.
 * @returns the stub carrier.
 */
function makeLoginCarrier(loginConsent: boolean): PresentedWebCarrier {
  const snapshot = () => ({
    phase: 'ready', url: 'https://chat.deepseek.com/', rawUrl: 'https://chat.deepseek.com/',
    restoredEntries: 0, restoreFailed: false, loginConsent,
  })
  const carrier = {
    capability: { state: 'available', noteKey: 'capability.webCarrier.desktop' },
    subscribe: () => () => {},
    getSnapshot: snapshot,
    setLoginConsent: () => {},
  } as unknown as PresentedWebCarrier
  return carrier
}

/**
 * A sidebar preference stub for rendering the settings page without a browser.
 * @param enabled - stored value the settings page should display.
 * @returns the stub store.
 */
function makeSidebarPreference(enabled: boolean): DshSidebarPreferenceStore {
  return {
    getSnapshot: () => enabled,
    subscribe: () => () => {},
    setEnabled: () => ok(undefined),
  }
}

/** A reasoning-capture preference stub for rendering the settings page. */
function makeCaptureReasoning(enabled: boolean): CaptureReasoningStore {
  return {
    getSnapshot: () => enabled,
    subscribe: () => () => {},
    setEnabled: () => ok(undefined),
  }
}

describe('plugin settings placement', () => {
  it('keeps all plugin switches in the settings tab, not the chat panel header', () => {
    const carrier = makeLoginCarrier(false)
    const header = renderToStaticMarkup(<WebChatActions t={makeT()} carrier={carrier} />)
    expect(header).not.toContain('type="checkbox"')
    expect(header).not.toContain('Save login')
    expect(header).not.toContain('Use the DSH sidebar for web conversations')

    const settings = renderToStaticMarkup(<PluginSettings t={makeT()} view="page" carrier={carrier}
      sidebarPreference={makeSidebarPreference(false)} captureReasoning={makeCaptureReasoning(false)} />)
    expect(settings).toContain('data-dsh-chat-bridge="plugin-settings"')
    expect(settings).toContain('data-setting="save-login"')
    expect(settings).toContain('data-setting="use-dsh-sidebar"')
    expect(settings).toContain('data-setting="capture-reasoning"')
    expect(settings).toContain('Save login')
    expect(settings).toContain('Keep the website login on this device')
    expect(settings).toContain('Use the DSH sidebar for web conversations')
    expect(settings).toContain('in place of the website sidebar')
    expect(settings).toContain('Capture deep-thinking content')
    expect(settings).toContain('clicks only recognized thinking-area headers')
    expect(settings).not.toMatch(/<input[^>]*checked/)
  })

  it('shows all three stored choices as checked and renders nothing for the summary view', () => {
    const carrier = makeLoginCarrier(true)
    const sidebarPreference = makeSidebarPreference(true)
    const captureReasoning = makeCaptureReasoning(true)
    const settings = renderToStaticMarkup(<PluginSettings t={makeT()} view="page" carrier={carrier}
      sidebarPreference={sidebarPreference} captureReasoning={captureReasoning} />)
    expect(settings.match(/<input[^>]*checked=""/g)).toHaveLength(3)
    expect(renderToStaticMarkup(<PluginSettings t={makeT()} view="summary" carrier={carrier}
      sidebarPreference={sidebarPreference} captureReasoning={captureReasoning} />)).toBe('')
  })
})

describe('deep-thinking display', () => {
  const capture: WebConversationCapture = {
    adapter: 'deepseek-dom-2026-10-01',
    url: 'https://chat.deepseek.com/a/chat/s/synthetic',
    title: 'Synthetic reasoning',
    scope: 'rendered-current-branch',
    completeness: 'partial',
    reasoning: { status: 'captured', messages: 1, steps: 2 },
    messages: [
      { id: 'u1', role: 'user', content: 'Question' },
      { id: 'a1', role: 'assistant', content: 'Final answer text',
        reasoningSteps: ['First thinking fragment', 'Second thinking fragment'] },
    ],
  }

  it('renders each thinking fragment separately before the final answer', () => {
    const html = renderToStaticMarkup(<MessagesView t={makeT()} page={1} pageSize={50}
      onPage={() => undefined} messages={capture.messages} />)
    expect(html.match(/<details/g)).toHaveLength(2)
    expect(html).toContain('Deep thinking')
    expect(html).toContain('Thinking fragment 1')
    expect(html).toContain('First thinking fragment')
    expect(html).toContain('Thinking fragment 2')
    expect(html).toContain('Second thinking fragment')
    expect(html.indexOf('Thinking fragment 1')).toBeLessThan(html.indexOf('Final answer'))
    expect(html.indexOf('Final answer')).toBeLessThan(html.indexOf('Final answer text'))
  })

  it('shows capture status and per-message thinking in the capture review', async () => {
    const built = expectOk(await buildWebImport(capture))
    const html = renderToStaticMarkup(<WebCaptureDialog t={makeT()}
      controller={{} as ChatBridgeController}
      capture={{
        id: 'capture-1', phase: 'ready', title: capture.title, acceptedScope: true,
        acceptContext: true, workspaceId: 'w1', workspaces: [{ id: 'w1', title: 'Synthetic', path: '/synthetic' }],
        built, source: capture, removedIds: [],
      }} />)
    expect(html).toContain('Captured 2 thinking fragment(s) from 1 assistant reply')
    expect(html).toContain('Thinking fragment 1')
    expect(html).toContain('First thinking fragment')
    expect(html).toContain('Final answer text')
  })

  it('shows the reasoning report and reasoning rows in archive detail', async () => {
    const snapshot = expectOk(await buildWebImport(capture)).snapshot
    const html = renderToStaticMarkup(<ArchiveDetail t={makeT()}
      detail={{ phase: 'ready', snapshot, page: 1 }}
      onRename={() => undefined} onDelete={() => undefined} onExportOriginal={() => undefined}
      onExportDocument={() => undefined} onToWork={() => undefined} onPage={() => undefined} />)
    expect(html).toContain('Deep thinking')
    expect(html).toContain('Captured 2 thinking fragment(s) from 1 assistant reply')
    expect(html).toContain('First thinking fragment')
  })

  it('shows the live thinking count and omits the intermediate gap warning while loading', () => {
    const html = renderToStaticMarkup(<WebCaptureDialog t={makeT()}
      controller={{} as ChatBridgeController}
      capture={{
        id: 'loading-1', phase: 'loading', title: '', acceptedScope: false,
        progress: {
          collected: 13, seen: 19, blank: 6, reasoningSteps: 4, step: 37,
          height: 0, atBottom: false, elapsedMs: 5600,
        },
      }} />)
    expect(html).toContain('13 captured (including 4 deep-thinking item(s))')
    expect(html).not.toContain('missing in between')
    expect(html).not.toContain('progressGap')
  })
})
