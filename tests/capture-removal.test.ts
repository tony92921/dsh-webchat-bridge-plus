/**
 * Message removal in the capture preview.
 *
 * The two preview surfaces (manual import and web capture) share one rule:
 * removal narrows what gets saved without touching what was captured, and it is
 * always reversible. These tests pin that rule on the capture path, which had no
 * removal at all until now.
 */

import { describe, expect, it } from 'vitest'
import { ChatBridgeController, type WebCaptureState } from '../src/client/state/controller'
import { createDshNavigationPort } from '../src/adapters/dsh-navigation'
import { createPendingWorkImporter } from '../src/adapters/pending-work-importer'
import { MemoryArchiveRepository } from '../src/storage/memory-repository'
import { buildWebImport, verifyHistoryConsistency, verifySnapshotFingerprint } from '../src/import/build-snapshot'
import { validateSnapshot } from '../src/import/validate-snapshot'
import { ok, type Result } from '../src/shared/errors'
import type { ArchiveRepository, WebCarrierPort, WebConversationCapture } from '../src/shared/contracts'

const NOW = new Date('2026-03-04T05:06:07.000Z')

const CAPTURE: WebConversationCapture = {
  adapter: 'deepseek-dom-2026-10-01',
  url: 'https://chat.deepseek.com/a/chat/s/abc',
  title: 'Captured conversation',
  scope: 'rendered-current-branch',
  completeness: 'partial',
  reasoning: { status: 'disabled', messages: 0, steps: 0 },
  messages: [
    { id: 'm1', role: 'user', content: 'first' },
    { id: 'm2', role: 'assistant', content: 'second' },
    { id: 'm3', role: 'user', content: 'third' },
  ],
}

/** A carrier whose only job is to hand back one fixed capture. */
function carrierOf(capture: WebConversationCapture): WebCarrierPort {
  return {
    capability: { state: 'available', noteKey: 'capability.webCarrier.desktop' },
    open: () => ok(undefined),
    captureCurrent: () => Promise.resolve(ok(capture)),
    dispose: () => undefined,
  }
}

async function readyCapture() {
  const repository = new MemoryArchiveRepository()
  const controller = new ChatBridgeController({
    openRepository: async (): Promise<Result<ArchiveRepository>> => ok(repository),
    navigation: createDshNavigationPort({ selectPanel: () => undefined }, 'dsh-chat-bridge'),
    webCarrier: carrierOf(CAPTURE),
    createWorkImporter: repo => createPendingWorkImporter(repo),
    download: () => undefined,
    now: () => NOW,
    newRequestId: () => 'request-fixed',
  })
  const state = (): WebCaptureState => {
    const current = controller.getSnapshot().capture
    if (current === undefined) throw new Error('capture never became ready')
    return current
  }
  await controller.captureWebConversation()
  expect(state().phase).toBe('ready')
  return { controller, state }
}

/** Ids of the messages the preview would save. */
function savedIds(state: WebCaptureState): string[] {
  const history = state.built?.snapshot.history
  if (history?.kind !== 'messages') throw new Error('unreachable')
  return history.messages.map(message => message.id)
}

describe('capture preview removal', () => {
  it('leaves a message out of the snapshot and says so', async () => {
    const { controller, state } = await readyCapture()
    expect(savedIds(state())).toEqual(['m1', 'm2', 'm3'])
    const textBefore = state().built?.snapshot.original.text

    await controller.removeCaptureMessage('m2')

    expect(savedIds(state())).toEqual(['m1', 'm3'])
    // Reported, so the archive cannot pass an edit off as a complete capture.
    expect(state().built?.preview.removedMessages).toBe(1)
    // The capture's completeness describes the page, not the edit.
    expect(state().built?.preview.completeness).toBe('partial')
    // The stored text changes too: an archive whose text still held m2 while its
    // history did not would be rejected on read as ARCHIVE_CORRUPTED.
    expect(state().built?.snapshot.original.text).not.toBe(textBefore)
    // The original read survives, which is what makes the edit reversible.
    expect(state().source).toBeDefined()
  })

  it('restores everything', async () => {
    const { controller, state } = await readyCapture()
    const originalText = state().built?.snapshot.original.text
    await controller.removeCaptureMessage('m1')
    await controller.removeCaptureMessage('m3')
    expect(savedIds(state())).toEqual(['m2'])
    await controller.restoreCaptureMessages()
    expect(savedIds(state())).toEqual(['m1', 'm2', 'm3'])
    expect(state().built?.preview.removedMessages).toBeUndefined()
    expect(state().built?.snapshot.original.text).toBe(originalText)
  })

  it('puts back one message without undoing the other removals', async () => {
    // The per-row "put back" used to call restore-all, so a reader who removed
    // three messages and changed their mind about one lost the whole edit.
    const { controller, state } = await readyCapture()
    await controller.removeCaptureMessage('m1')
    await controller.removeCaptureMessage('m3')
    expect(savedIds(state())).toEqual(['m2'])

    await controller.restoreCaptureMessage('m1')

    expect(savedIds(state())).toEqual(['m1', 'm2'])
    expect(state().built?.preview.removedMessages).toBe(1)
  })

  it('removes and restores the same row repeatedly', async () => {
    // Remove → put back → remove again must return to the one-removal state, not
    // to an empty edit and not to two removals.
    const { controller, state } = await readyCapture()
    await controller.removeCaptureMessage('m2')
    await controller.restoreCaptureMessage('m2')
    expect(savedIds(state())).toEqual(['m1', 'm2', 'm3'])
    expect(state().built?.preview.removedMessages).toBeUndefined()

    await controller.removeCaptureMessage('m2')
    expect(savedIds(state())).toEqual(['m1', 'm3'])
    expect(state().built?.preview.removedMessages).toBe(1)
  })

  it('ignores putting back a message that was never removed', async () => {
    const { controller, state } = await readyCapture()
    await controller.removeCaptureMessage('m1')
    await controller.restoreCaptureMessage('m3')
    expect(savedIds(state())).toEqual(['m2', 'm3'])
    expect(state().built?.preview.removedMessages).toBe(1)
  })

  it('ignores a repeated removal of the same message', async () => {
    const { controller, state } = await readyCapture()
    await controller.removeCaptureMessage('m2')
    await controller.removeCaptureMessage('m2')
    expect(state().built?.preview.removedMessages).toBe(1)
  })

  it('refuses to leave nothing behind', async () => {
    const { controller, state } = await readyCapture()
    await controller.removeCaptureMessage('m1')
    await controller.removeCaptureMessage('m2')
    await controller.removeCaptureMessage('m3')
    // The refusal is surfaced and the previous edit kept, so the preview never
    // shows a count that disagrees with the list beside it.
    expect(state().error?.code).toBe('INVALID_HISTORY')
    expect(state().built?.preview.removedMessages).toBe(2)
  })

  it('leaves an archive that still validates and verifies', async () => {
    const { controller, state } = await readyCapture()
    await controller.removeCaptureMessage('m1')
    const snapshot = state().built?.snapshot
    if (snapshot === undefined) throw new Error('unreachable')
    // This is the case that used to fail on save with ARCHIVE_CORRUPTED.
    expect(validateSnapshot(snapshot).ok).toBe(true)
    expect(verifyHistoryConsistency(snapshot).ok).toBe(true)
    expect((await verifySnapshotFingerprint(snapshot)).ok).toBe(true)
  })
})

describe('capture fixture', () => {
  it('builds', async () => {
    const built = await buildWebImport(CAPTURE, NOW)
    expect(built.ok).toBe(true)
  })
})

describe('the two acknowledgements became standing statements', () => {
  it('opens a capture already cleared to save', async () => {
    // They used to be checkboxes. The reader asked not to affirm them every
    // time, so the dialog states them instead and the model treats them as given.
    const { state } = await readyCapture()
    expect(state().acceptedScope).toBe(true)
    expect(state().acceptContext).toBe(true)
  })

  it('no longer exposes per-capture acknowledgement setters', async () => {
    const { controller } = await readyCapture()
    const surface = controller as unknown as Record<string, unknown>
    expect(surface.acceptWebCaptureScope).toBeUndefined()
    expect(surface.acceptWebCaptureContext).toBeUndefined()
  })
})
