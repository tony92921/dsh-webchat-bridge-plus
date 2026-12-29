import type { ReactNode } from 'react'
import type { CaptureProgress, PresetChoice } from '../../shared/contracts'
import { reasoningStatusText, type Translate } from '../presentation'
import type { ChatBridgeController, WebCaptureState } from '../state/controller'
import { Modal } from './Modal'
import { ErrorBanner } from './Notices'

/**
 * Locale key for a shipped preset's own copy, mirroring the id→key table the
 * preset registry uses. Shipped presets publish no `name`, so their display text
 * must come from a dictionary; a user-authored preset carries its own `name` and
 * is deliberately not translated here.
 */
const BUILT_IN_PRESET_KEYS: Readonly<Record<string, Parameters<Translate>[0]>> = {
  standard: 'preset.standard',
  chat: 'preset.chat',
  ptc: 'preset.ptc',
  minimal: 'preset.minimal',
  cordis: 'preset.cordis',
}

/** Display name of one preset choice: shipped copy in the active language, or its own name. */
export function presetName(t: Translate, preset: PresetChoice): string {
  const key = preset.name === undefined ? BUILT_IN_PRESET_KEYS[preset.id] : undefined
  return key === undefined ? (preset.name ?? preset.id) : t(key)
}

/**
 * Live counts under the "loading" note.
 *
 * A long conversation takes minutes, and a spinner says nothing about whether
 * the walk is advancing or stuck. These are the page's own numbers: `seen` is
 * one past the highest list position the walk reached, so when it is larger than
 * `collected` a position in between was skipped — the one thing worth knowing
 * before saving a capture the reader will rely on.
 * @param props - the translator and the latest counts, absent until the first poll.
 * @returns the progress line, or null before any count has arrived.
 */
function CaptureProgressLine({ t, progress }: { t: Translate; progress: CaptureProgress | undefined }): ReactNode {
  if (progress === undefined) return null
  const seconds = Math.round(progress.elapsedMs / 100) / 10
  return (
    <p className="dshcb-card-hint dshcb-capture-progress">
      {t('capture.progress', {
        collected: progress.collected,
        reasoning: progress.reasoningSteps,
        seen: progress.seen,
        step: progress.step,
        seconds,
      })}
      {progress.atBottom ? ` ${t('capture.progressAtBottom')}` : ''}
    </p>
  )
}

/**
 * The pre-save count check.
 *
 * Three numbers describe one capture and they are not interchangeable:
 * `captured` is what the page yielded, `kept` is what will actually be written
 * into the work session after preview removals, and `seen` is how far down the
 * list the walk reached. The dialog used to print them as one bracketed total,
 * which reads like a single authoritative figure and hides the one number a
 * reader needs before saving — `kept`. Each line below names its own number, and
 * a shortfall says so instead of leaving the reader to do the subtraction.
 *
 * Only counts are compared here. The message text is verified separately by
 * `verifyHistoryConsistency` when the archive is written, and by the Host's
 * readback after seed; a mismatch found there fails the import rather than
 * showing a warning, so a warning here is about the size of the transfer only.
 *
 * @param props - translate seat and the counts for the capture under review.
 * @returns the check line, or null when the capture holds no messages.
 */
function CaptureCountCheck({ t, capture }: { t: Translate; capture: WebCaptureState }): ReactNode {
  const built = capture.built
  const source = capture.source
  if (built === undefined || source === undefined) return null
  if (built.snapshot.history.kind !== 'messages') return null
  const captured = source.messages.length
  const kept = built.snapshot.history.messages.length
  const removed = Math.max(0, captured - kept)
  const seen = capture.progress?.seen ?? 0
  const missing = seen > 0 ? Math.max(0, seen - captured) : 0
  // `kept` above `captured` cannot happen through removal; if it ever does, the
  // rebuild is broken and saying "500 kept of 480 captured" would be nonsense.
  if (kept > captured) {
    return <p className="dshcb-warnings dshcb-capture-check">{t('capture.verifyUnwritten', {
      captured, kept, dropped: kept - captured,
    })}</p>
  }
  return (
    <div className="dshcb-capture-check">
      <p className="dshcb-card-hint">
        {t(removed > 0 ? 'capture.verifyRemoved' : 'capture.verifyMatch', { captured, kept, removed })}
      </p>
      {missing > 0 ? (
        <p className="dshcb-card-hint">
          {t('capture.verifyGap', { captured, seen, missing })}
        </p>
      ) : null}
    </div>
  )
}

/** Page text is rendered as text nodes; website HTML never enters the host DOM. */
export function WebCaptureDialog({ t, controller, capture }: {
  t: Translate; controller: ChatBridgeController; capture: WebCaptureState
}): ReactNode {
  const snapshot = capture.built?.snapshot
  const saving = capture.phase === 'saving'
  return <Modal title={t('capture.title')} closeLabel={t('dialog.close')} className="dshcb-archive-dialog"
    onClose={() => { controller.closeWebCapture() }}
    actions={<>
      <button type="button" className="dshcb-button" disabled={saving}
        onClick={() => { controller.closeWebCapture() }}>{t('dialog.cancel')}</button>
      {capture.phase === 'error' || (capture.phase === 'ready' && capture.workspaces === undefined) ? <>
        <button type="button" className="dshcb-button" onClick={() => { void controller.captureWebConversation() }}>{t('common.retry')}</button>
        <button type="button" className="dshcb-button" onClick={() => { controller.closeWebCapture(); controller.openImport() }}>{t('capture.manual')}</button>
      </> : null}
      {snapshot === undefined ? null : <button type="button" className="dshcb-button dshcb-button-primary"
        disabled={saving || !capture.acceptedScope || capture.acceptContext !== true || capture.workspaceId === undefined}
        onClick={() => { void controller.saveWebCaptureToWork() }}>{t(saving ? 'capture.saving' : 'quick.create')}</button>}
    </>}>
    {capture.phase === 'loading' ? (
      <div role="status">
        <p>{t('capture.loading')}</p>
        <CaptureProgressLine t={t} progress={capture.progress} />
      </div>
    ) : null}
    {saving ? <p role="status">{t('quick.progress')}</p> : null}
    {capture.error === undefined ? null : <ErrorBanner t={t} error={capture.error} />}
    {capture.noticeKey === undefined ? null : <p className="dshcb-warnings">{t(capture.noticeKey)}</p>}
    {snapshot === undefined ? null : <>
      <div className="dshcb-field">
        <label className="dshcb-label" htmlFor="dshcb-capture-title">{t('import.titleField')}</label>
        <input id="dshcb-capture-title" className="dshcb-input" value={capture.title} disabled={saving}
          onChange={event => { controller.setWebCaptureTitle(event.target.value) }} />
      </div>
      <p className="dshcb-card-hint">{snapshot.source.url}</p>
      <ul className="dshcb-warnings"><li>{t('capture.scopeNote')}</li><li>{t('capture.exclusions')}</li></ul>
      <p className="dshcb-card-hint dshcb-reasoning-notice">
        {reasoningStatusText(t, capture.source?.reasoning)}
      </p>
      <label className="dshcb-label" htmlFor="dshcb-capture-workspace">{t('work.chooseWorkspace')}</label>
      <select id="dshcb-capture-workspace" className="dshcb-input" value={capture.workspaceId ?? ''} disabled={saving}
        onChange={event => { controller.chooseWebCaptureWorkspace(event.target.value) }}>
        <option value="">{t('work.chooseWorkspace')}</option>
        {capture.workspaces?.map(item => <option key={item.id} value={item.id}>{item.title} — {item.path}</option>)}
      </select>
      {capture.workspaces?.length === 0 ? <p className="dshcb-card-hint">{t('work.noWorkspace')}</p> : null}
      {/* The scope and context acknowledgements used to be checkboxes, then a
          standing paragraph. The reader asked for the paragraph to go: the two
          statements above already say what the scope is and what is missing, and
          what actually records that a capture is incomplete is the archive's own
          `completeness: partial`, not a line of prose repeated on every save. */}
      {capture.presetChoices === undefined || capture.presetChoices.length === 0 ? (
        // A deployment with no roster still imports; saying nothing about the
        // mode would be more confusing than one line explaining why there is no
        // choice here.
        capture.presetError === undefined
          ? null
          : <p className="dshcb-card-hint">{t('capture.presetUnavailable')}</p>
      ) : <>
        <label className="dshcb-label" htmlFor="dshcb-capture-preset">{t('capture.presetLabel')}</label>
        <select id="dshcb-capture-preset" className="dshcb-input" value={capture.presetId ?? ''} disabled={saving}
          onChange={event => { controller.chooseWebCapturePreset(event.target.value) }}>
          {capture.presetChoices.map(item => (
            <option key={item.id} value={item.id}>
              {presetName(t, item)}{item.isDefault ? ` ${t('capture.presetDefault')}` : ''}
            </option>
          ))}
        </select>
        {capture.presetChoices.length > 1 ? <p className="dshcb-card-hint">{t('capture.presetHint')}</p> : null}
      </>}
      {snapshot.history.kind !== 'messages' ? null : (
        <>
          <CaptureCountCheck t={t} capture={capture} />
          <CaptureMessages t={t} controller={controller} capture={capture} />
        </>
      )}
    </>}
  </Modal>
}

/**
 * The captured message list with removal.
 *
 * A captured conversation is often longer than the work session needs, and the
 * one thing a reader can be certain about is which lines they do not want. Only
 * the snapshot passed to the repository narrows: the page is not re-read and
 * nothing is written until the reader saves, so leaving a message out is a
 * reversible preview edit rather than a destructive one.
 *
 * @param props - translate seat, controller, and the capture being reviewed.
 * @returns the list plus its removal controls.
 */
function CaptureMessages({ t, controller, capture }: {
  t: Translate; controller: ChatBridgeController; capture: WebCaptureState
}): ReactNode {
  const source = capture.source
  const built = capture.built
  if (source === undefined || built === undefined) return null
  if (built.snapshot.history.kind !== 'messages') return null
  const removed = new Set(capture.removedIds ?? [])
  const kept = built.snapshot.history.messages
  return (
    <div className="dshcb-preview-messages">
      <div className="dshcb-preview-head">
        <span className="dshcb-label">
          {t('import.previewMessages')}
          {/* The walk's own totals, kept visible after it finishes: the count is
              what a reader checks against the page before saving, and the walk
              reached `seen` list positions to produce it. */}
          {capture.progress === undefined ? null : (
            <span className="dshcb-capture-total">
              {' '}
              {t('capture.total', {
                kept: kept.length,
                captured: source.messages.length,
                seen: capture.progress.seen,
              })}
            </span>
          )}
        </span>
        {removed.size === 0 ? null : (
          <button type="button" className="dshcb-button" onClick={() => { controller.restoreCaptureMessages() }}>
            {t('import.restoreAll')}
          </button>
        )}
      </div>
      <ul className="dshcb-preview-list">
        {source.messages.map(message => {
          const gone = removed.has(message.id)
          const shown = kept.find(item => item.id === message.id)
          return (
            <li key={message.id} className={gone ? 'dshcb-preview-row dshcb-preview-row-gone' : 'dshcb-preview-row'}>
              <span className="dshcb-preview-role">
                {message.role === 'user' ? t('detail.role.user') : t('detail.role.assistant')}
              </span>
              <div className="dshcb-preview-content">
                <span className="dshcb-preview-text">{shown?.content ?? message.content}</span>
                {(message.reasoningSteps ?? []).map((step, index) => (
                  <details className="dshcb-reasoning" key={`reasoning-${index}`}>
                    <summary>{t('capture.previewReasoning', { index: index + 1 })}</summary>
                    <div className="dshcb-text">{step}</div>
                  </details>
                ))}
              </div>
              <button
                type="button"
                className="dshcb-button"
                onClick={() => {
                  // Per row, so this undoes that row only. "Restore all" above is
                  // the one that resets the whole edit — using that here made a
                  // single mis-click throw away every other removal.
                  if (gone) void controller.restoreCaptureMessage(message.id)
                  else void controller.removeCaptureMessage(message.id)
                }}
              >
                {gone ? t('import.keepMessage') : t('import.removeMessage')}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
