/** Canonical, bounded webpage capture format. Contains no raw HTML or page storage. */
import type {
  CurrentWebConversationCapture,
  WebConversationCapture,
  WebReasoningCapture,
} from '../shared/contracts'
import { errCode, ok, type Result } from '../shared/errors'
import { LIMITS, utf8ByteLength } from '../shared/limits'
import { isPlainObject, rejectUnknownKeys } from './guard'
import { MANUAL_HISTORY_FORMAT, parseManualHistoryJson } from './parse-manual-json'
import { validateReasoningReport } from './reasoning-capture'
import { normalizeTitle } from './title'

export const WEB_CAPTURE_FORMAT = 'dsh-webchat-bridge-plus.web-capture'
/** Capture documents written before the rename; still readable. */
export const LEGACY_WEB_CAPTURE_FORMATS = ['dsh-chat-bridge.web-capture'] as const
export const WEB_CAPTURE_ADAPTER = 'deepseek-dom-2026-10-01'
/** Current capture document schema; legacy v1 remains readable. */
export const WEB_CAPTURE_SCHEMA_VERSION = 2

/**
 * Page-global slot the injected reader publishes itself under so a running
 * capture can be canceled. It exists because `executeJavaScript` cannot
 * interrupt a script already running in the guest: the reader polls this slot
 * at every scroll step and the renderer trips it from a second script.
 * Namespaced with the plugin id so it cannot collide with page state.
 */
export const WEB_CAPTURE_CANCEL_KEY = '__dshWebchatBridgePlusCaptureCancel'
/** Cancel slot this plugin published before the rename, still honoured. */
export const LEGACY_WEB_CAPTURE_CANCEL_KEYS = ['__dshChatBridgeCaptureCancel'] as const

/**
 * Whether a `format` value names a web-capture document.
 * @param format - the document's `format` field.
 * @returns true for either the current or a legacy name.
 */
export function acceptsWebCaptureFormat(format: unknown): boolean {
  return format === WEB_CAPTURE_FORMAT
    || (typeof format === 'string' && (LEGACY_WEB_CAPTURE_FORMATS as readonly string[]).includes(format))
}

/**
 * Validate an untrusted page result using the same message/attachment limits as manual imports.
 * @param value - raw capture envelope.
 * @returns the current capture, including its required reasoning report.
 */
export function validateWebCapture(value: unknown): Result<CurrentWebConversationCapture>
/**
 * Validate a legacy webpage capture that predates thinking-content capture.
 * @param value - raw legacy capture envelope.
 * @param version - format version; only 1 is accepted in this overload.
 */
export function validateWebCapture(value: unknown, version: 1): Result<WebConversationCapture>
export function validateWebCapture(value: unknown, version: 1 | 2 = WEB_CAPTURE_SCHEMA_VERSION): Result<WebConversationCapture> {
  if (!isPlainObject(value)) return errCode('INVALID_HISTORY', 'web capture must be an object')
  const keys = rejectUnknownKeys(value, version === 1
    ? ['adapter', 'url', 'title', 'scope', 'completeness', 'messages']
    : ['adapter', 'url', 'title', 'scope', 'completeness', 'messages', 'reasoning'], 'capture')
  if (!keys.ok) return keys
  if (value.adapter !== WEB_CAPTURE_ADAPTER || value.scope !== 'rendered-current-branch'
    || value.completeness !== 'partial' || typeof value.url !== 'string' || typeof value.title !== 'string') {
    return errCode('INVALID_HISTORY', 'web capture metadata is unsupported')
  }
  const title = normalizeTitle(value.title)
  if (!title.ok) return title
  let reasoning: WebReasoningCapture | undefined
  if (version === 1) {
    if (value.reasoning !== undefined) {
      return errCode('INVALID_HISTORY', 'legacy web capture cannot carry a reasoning report', { path: 'capture.reasoning' })
    }
  } else {
    const report = validateReasoningReport(value.reasoning, 'INVALID_HISTORY', 'capture.reasoning')
    if (!report.ok) return report
    reasoning = report.value
  }
  if (!Array.isArray(value.messages)) return errCode('INVALID_HISTORY', 'web capture messages must be an array')
  if (value.messages.length > LIMITS.maxMessages) return errCode('INPUT_TOO_LARGE', 'web capture message count exceeds the limit')
  let contentBytes = 0
  for (const message of value.messages) {
    if (!isPlainObject(message) || typeof message.content !== 'string') return errCode('INVALID_HISTORY', 'web message content is invalid')
    contentBytes += utf8ByteLength(message.content)
    if (contentBytes > LIMITS.manualInputBytes) return errCode('INPUT_TOO_LARGE', 'web capture text exceeds the input limit')
  }
  const parsed = parseManualHistoryJson(JSON.stringify({ format: MANUAL_HISTORY_FORMAT, schemaVersion: 1,
    title: title.value, source: { url: value.url }, completeness: 'partial', messages: value.messages }),
  { allowReasoningSteps: version === 2 })
  if (!parsed.ok) return parsed
  if (parsed.value.messages.length === 0) return errCode('WEB_CAPTURE_EMPTY', 'web capture contains no messages')
  if (parsed.value.source.url === undefined) return errCode('UNSAFE_SOURCE_URL', 'web capture source is required')
  const capture: WebConversationCapture = { adapter: WEB_CAPTURE_ADAPTER, url: parsed.value.source.url, title: title.value,
    scope: 'rendered-current-branch', completeness: 'partial', messages: parsed.value.messages }
  if (reasoning !== undefined) capture.reasoning = reasoning
  return ok(capture)
}

/** Stable bytes exclude the local capture clock, so reading unchanged content deduplicates. */
export function serializeWebCapture(capture: CurrentWebConversationCapture): string {
  return JSON.stringify({ format: WEB_CAPTURE_FORMAT, schemaVersion: WEB_CAPTURE_SCHEMA_VERSION, capture })
}

export function parseWebCapture(text: string): Result<WebConversationCapture> {
  if (utf8ByteLength(text) > LIMITS.manualInputBytes) return errCode('INPUT_TOO_LARGE', 'web capture exceeds the input limit')
  let value: unknown
  try { value = JSON.parse(text) as unknown } catch { return errCode('INVALID_JSON', 'web capture JSON is invalid') }
  if (!isPlainObject(value) || !acceptsWebCaptureFormat(value.format)
    || (value.schemaVersion !== 1 && value.schemaVersion !== WEB_CAPTURE_SCHEMA_VERSION)) {
    return errCode('UNSUPPORTED_FORMAT', 'web capture format is unsupported')
  }
  const keys = rejectUnknownKeys(value, ['format', 'schemaVersion', 'capture'], 'webCapture')
  if (!keys.ok) return keys
  return value.schemaVersion === 1 ? validateWebCapture(value.capture, 1) : validateWebCapture(value.capture)
}
