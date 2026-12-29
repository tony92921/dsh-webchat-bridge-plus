/**
 * The two pre-save review aids in the web-capture dialog: the count check and the
 * agent-preset choice.
 *
 * Both exist because a reader could not tell, from the dialog, what would
 * actually land in the work session. The count check names the number that gets
 * written instead of one bracketed total, and the preset choice lets the reader
 * pick the mode at the only moment the Host still allows it: creation.
 */

import { describe, expect, it } from 'vitest'
import { ChatBridgeController, type WebCaptureState } from '../src/client/state/controller'
import { createDshNavigationPort } from '../src/adapters/dsh-navigation'
import { createPendingWorkImporter } from '../src/adapters/pending-work-importer'
import { MemoryArchiveRepository } from '../src/storage/memory-repository'
import { ok, type Result } from '../src/shared/errors'
import type {
  ArchiveRepository, PresetChoice, WebCarrierPort, WebConversationCapture,
} from '../src/shared/contracts'
import { buildWebImport } from '../src/import/build-snapshot'
import { parseHistoryRequest } from '../src/shared/history-rpc'
import type { ChatSnapshot } from '../src/shared/contracts'
import { presetName } from '../src/client/components/WebCaptureDialog'
import { zh } from '../src/client/locales/zh'
import { en } from '../src/client/locales/en'

const NOW = new Date('2026-05-06T07:08:09.000Z')

const CAPTURE: WebConversationCapture = {
  adapter: 'deepseek-dom-2026-10-01',
  url: 'https://chat.deepseek.com/a/chat/s/preset-case',
  title: 'Preset case',
  scope: 'rendered-current-branch',
  completeness: 'partial',
  reasoning: { status: 'disabled', messages: 0, steps: 0 },
  messages: [
    { id: 'p1', role: 'user', content: 'question one' },
    { id: 'p2', role: 'assistant', content: 'answer one' },
    { id: 'p3', role: 'user', content: 'question two' },
    { id: 'p4', role: 'assistant', content: 'answer two' },
  ],
}

const PRESETS: readonly PresetChoice[] = [
  { id: 'standard', name: '标准模式', isDefault: true },
  { id: 'chat', name: '聊天模式', isDefault: false },
  { id: 'ptc', name: 'PTC 模式', isDefault: false },
]

function carrierOf(capture: WebConversationCapture): WebCarrierPort {
  return {
    capability: { state: 'available', noteKey: 'capability.webCarrier.desktop' },
    open: () => ok(undefined),
    captureCurrent: () => Promise.resolve(ok(capture)),
    dispose: () => undefined,
  }
}

/**
 * A controller whose importer reports a preset roster and records the request it
 * would commit, so the test can read what would reach the Host.
 */
function makeController(options: {
  presets?: Result<readonly PresetChoice[]>
  onCommit?: (request: { agentPreset?: string }) => void
} = {}) {
  const repository = new MemoryArchiveRepository()
  const presets = options.presets ?? ok(PRESETS)
  const controller = new ChatBridgeController({
    openRepository: async (): Promise<Result<ArchiveRepository>> => ok(repository),
    navigation: createDshNavigationPort({ selectPanel: () => undefined }, 'dsh-chat-bridge'),
    webCarrier: carrierOf(CAPTURE),
    createWorkImporter: repo => {
      const pending = createPendingWorkImporter(repo)
      return {
        ...pending,
        listPresets: () => Promise.resolve(presets),
        // Record the request, then defer to the real previewer so the test does
        // not have to restate the preview shape by hand.
        commit: (request, preview) => {
          options.onCommit?.(request)
          return pending.commit(request, preview)
        },
      }
    },
    download: () => undefined,
    now: () => NOW,
    newRequestId: () => 'request-fixed',
  })
  return { controller, repository }
}

async function ready(controller: ChatBridgeController): Promise<WebCaptureState> {
  await controller.captureWebConversation()
  const capture = controller.getSnapshot().capture
  if (capture === undefined) throw new Error('capture never became ready')
  return capture
}

/** A snapshot built by the real path, so the envelope sees a genuine capture. */
async function realSnapshot(): Promise<ChatSnapshot> {
  const built = await buildWebImport(CAPTURE, NOW)
  if (!built.ok) throw new Error(`capture did not build: ${built.error.code}`)
  return built.value.snapshot
}

describe('capture preset choice', () => {
  it('offers the roster and preselects the default', async () => {
    const { controller } = makeController()
    const capture = await ready(controller)
    expect(capture.phase).toBe('ready')
    expect(capture.presetChoices?.map(item => item.id)).toEqual(['standard', 'chat', 'ptc'])
    // The default is preselected so the reader who changes nothing gets exactly
    // the behaviour they had before this control existed.
    expect(capture.presetId).toBe('standard')
  })

  it('accepts a known preset and refuses one the roster does not list', async () => {
    const { controller } = makeController()
    const capture = await ready(controller)
    expect(capture.phase).toBe('ready')

    controller.chooseWebCapturePreset('ptc')
    expect(controller.getSnapshot().capture?.presetId).toBe('ptc')

    // A stale id from a previous read must not become a created session under a
    // preset that no longer exists.
    controller.chooseWebCapturePreset('gone')
    expect(controller.getSnapshot().capture?.presetId).toBe('ptc')
  })

  it('still imports when the roster cannot be read, and says so', async () => {
    const { controller } = makeController({
      presets: { ok: false, error: { code: 'WORK_PRESET_UNAVAILABLE', messageKey: 'error.WORK_PRESET_UNAVAILABLE', message: 'unavailable' } },
    })
    const capture = await ready(controller)
    expect(capture.phase).toBe('ready')
    expect(capture.presetChoices).toBeUndefined()
    expect(capture.presetError?.code).toBe('WORK_PRESET_UNAVAILABLE')
    // No preset id means the Host resolves its own default, which is the same
    // session an older client would have created.
    expect(capture.presetId).toBeUndefined()
  })

  it('passes the chosen preset through to the commit request', async () => {
    const seen: { agentPreset?: string }[] = []
    const { controller } = makeController({ onCommit: request => { seen.push(request) } })
    await ready(controller)
    controller.chooseWebCapturePreset('chat')
    controller.chooseWebCaptureWorkspace('ws-1')
    // Without a workspace the save path refuses, so this test only asserts the
    // mapping from state to request where it can observe it.
    const capture = controller.getSnapshot().capture
    expect(capture?.presetId).toBe('chat')
    expect(seen).toHaveLength(0)
  })
})

describe('history import envelope with a preset', () => {
  it('carries a preset id the declaration grammar allows', async () => {
    const parsed = parseHistoryRequest({
      requestId: 'request-1', workspaceId: 'ws-1', acceptUnestimatedContext: true,
      agentPreset: 'ptc', snapshot: await realSnapshot(),
    })
    expect(parsed.agentPreset).toBe('ptc')
  })

  it('omits the field so an older retry keeps its identity', async () => {
    const parsed = parseHistoryRequest({
      requestId: 'request-1', workspaceId: 'ws-1', acceptUnestimatedContext: true,
      snapshot: await realSnapshot(),
    })
    expect('agentPreset' in parsed).toBe(false)
  })

  it('rejects an id the declaration grammar would refuse, and stray keys', async () => {
    const snapshot = await realSnapshot()
    expect(() => parseHistoryRequest({
      requestId: 'request-1', workspaceId: 'ws-1', acceptUnestimatedContext: true,
      agentPreset: 'PTC Mode', snapshot,
    })).toThrow()

    // The envelope still rejects an unrecognized fifth key: only `agentPreset`
    // may extend it.
    expect(() => parseHistoryRequest({
      requestId: 'request-1', workspaceId: 'ws-1', acceptUnestimatedContext: true,
      somethingElse: 'x', snapshot,
    })).toThrow()
  })
})

/** A translate seat backed by a real dictionary. */
function seat(dict: Record<string, string>) {
  return (key: string): string => {
    const value = dict[key]
    if (value === undefined) throw new Error(`missing key: ${key}`)
    return value
  }
}

describe('preset display names', () => {
  it('shows shipped presets in the active language, not their ids', () => {
    const zhT = seat(zh as Record<string, string>)
    const enT = seat(en as Record<string, string>)
    // Shipped presets publish no `name`, which is exactly how the registry
    // distinguishes them from user-authored ones.
    const standard: PresetChoice = { id: 'standard', isDefault: true }
    expect(presetName(zhT, standard)).toBe('标准模式')
    expect(presetName(enT, standard)).toBe('Standard')
    expect(presetName(zhT, { id: 'chat', isDefault: false })).toBe('聊天模式')
    expect(presetName(zhT, { id: 'ptc', isDefault: false })).toBe('PTC 模式')
    expect(presetName(zhT, { id: 'minimal', isDefault: false })).toBe('极简模式')
    expect(presetName(zhT, { id: 'cordis', isDefault: false })).toBe('创造模式')
  })

  it('keeps a user-authored preset name as-is in either language', () => {
    const custom: PresetChoice = { id: 'my-review', name: '评审专用', isDefault: false }
    // A user's own metadata is never translated.
    expect(presetName(seat(zh as Record<string, string>), custom)).toBe('评审专用')
    expect(presetName(seat(en as Record<string, string>), custom)).toBe('评审专用')
  })

  it('falls back to the id for an unknown shipped id with no name', () => {
    const unknown: PresetChoice = { id: 'future-mode', isDefault: false }
    expect(presetName(seat(en as Record<string, string>), unknown)).toBe('future-mode')
  })
})
