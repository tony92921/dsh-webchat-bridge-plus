/** Validation for the capture-level thinking report shared by web and stored formats. */
import type { WebReasoningCapture, WebReasoningStatus } from '../shared/contracts'
import { errCode, ok, type ErrorCode, type Result } from '../shared/errors'
import { LIMITS } from '../shared/limits'
import { isPlainObject, rejectUnknownKeys } from './guard'

/** Statuses a current capture may report. */
const STATUSES: ReadonlySet<string> = new Set<WebReasoningStatus>([
  'captured', 'partial', 'none', 'unsupported', 'disabled',
])

/**
 * Validate the structured report describing how a capture handled thinking.
 * @param value - candidate report.
 * @param code - error code to report on failure.
 * @param path - field path for the error.
 * @returns the normalized report, or a precise failure.
 */
export function validateReasoningReport(
  value: unknown,
  code: ErrorCode = 'INVALID_HISTORY',
  path = 'reasoning',
): Result<WebReasoningCapture> {
  if (!isPlainObject(value)) return errCode(code, 'reasoning report must be an object', { path })
  const known = rejectUnknownKeys(value, ['status', 'messages', 'steps'], path)
  if (!known.ok) {
    return errCode(code, 'reasoning report contains an unsupported field',
      known.error.path === undefined ? {} : { path: known.error.path })
  }
  if (typeof value.status !== 'string' || !STATUSES.has(value.status)) {
    return errCode(code, 'reasoning report status is unsupported', { path: `${path}.status` })
  }
  const messages = value.messages
  const steps = value.steps
  if (typeof messages !== 'number' || !Number.isInteger(messages) || messages < 0
    || typeof steps !== 'number' || !Number.isInteger(steps) || steps < 0) {
    return errCode(code, 'reasoning report counts must be non-negative integers', { path })
  }
  if (messages > LIMITS.maxMessages || steps > LIMITS.maxMessages * LIMITS.maxReasoningStepsPerMessage) {
    return errCode(code, 'reasoning report counts exceed the configured limits', { path })
  }
  const status = value.status as WebReasoningStatus
  if (status === 'captured' || status === 'partial') {
    if (messages === 0 || steps === 0 || steps < messages) {
      return errCode(code, 'reasoning report counts do not match its captured status', { path })
    }
  } else if (messages !== 0 || steps !== 0) {
    return errCode(code, 'a non-captured reasoning report must carry zero counts', { path })
  }
  return ok({ status, messages, steps })
}
