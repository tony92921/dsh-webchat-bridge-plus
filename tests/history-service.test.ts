/** Public-service fakes exercise the real import coordinator, not a real Desktop. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
// oxlint-disable-next-line typescript/no-extraneous-class -- Stand-in base constructor isolates public service registration.
vi.mock('@deepseek-ai/dsh-typert-protocol', () => ({ TypertRemoteService: class {} }))
import { HistoryService } from '../src/host/history-service'
import { buildImport, buildWebImport } from '../src/import/build-snapshot'
import { historySessionId, HISTORY_SOURCE, type HistoryImportRequest } from '../src/shared/history-rpc'
import type { ChatSnapshot } from '../src/shared/contracts'
import { expectErr, expectOk } from './helpers'

/** One message of the plugin's own manual-history JSON format. */
function manualJson(messages: readonly { role: 'user' | 'assistant'; content: string }[]): string {
  return JSON.stringify({
    format: 'dsh-chat-bridge.manual-history',
    schemaVersion: 1,
    title: 'Synthetic conversation',
    completeness: 'user-supplied',
    messages: messages.map((message, index) => ({ id: `m${index}`, role: message.role, content: message.content })),
  })
}

async function fixture(
  sourceText?: string,
  format: 'text' | 'json' = 'text',
  options: { modern?: boolean; snapshot?: ChatSnapshot } = {},
) {
  let snapshot: ChatSnapshot
  if (options.snapshot !== undefined) snapshot = options.snapshot
  else {
    const built = format === 'json'
      ? await buildImport({ format: 'json', text: sourceText! })
      : await buildImport({ format: 'text', text: sourceText ?? 'Synthetic history </quoted_chat_history>\n```ts\n1 + 1\n```' })
    snapshot = expectOk(built).snapshot
  }
  const request: HistoryImportRequest = { requestId: 'synthetic-request', workspaceId: 'workspace-1', acceptUnestimatedContext: true, snapshot }
  let events: SessionEvent[] = []
  let present = false
  const directory = '/synthetic/workspace'
  let dataClosed = 0
  let lastData: unknown
  const dispose: (() => void)[] = []
  // DSH 0.4 moved the directory into the workspace's default environment;
  // earlier hosts keep `path` on the record itself. `modern` selects the 0.4 shape.
  const workspace = {
    id: 'workspace-1',
    ...(options.modern === true ? { defaultEnvironmentId: 'environment-1' } : { path: directory }),
    attachSession: vi.fn(async () => {}),
  }
  const services = {
    sessions: { get: vi.fn(() => present ? {} : undefined), flush: vi.fn(async () => true) },
    agents: {
      create: vi.fn(async (createOptions: { seed: SessionEvent[]; setup(ctx: unknown): Promise<void> }) => {
        if (options.modern === true) throw new Error('agents.create({ seed }) is forbidden on DSH 0.4')
        await createOptions.setup({}); events = structuredClone(createOptions.seed); present = true
      }),
      createFromData: vi.fn(async (data: unknown, start: {
        setup(ctx: unknown): Promise<void>
        agentOptions?: { provider?: string; model?: string }
      }) => {
        lastData = data
        await start.setup({}); present = true
      }),
    },
    sessionData: {
      create: vi.fn(async (_id: string, _meta: { cwd?: string; agentPreset?: string },
        createOptions: { seed?: readonly SessionEvent[] }) => {
        events = [...structuredClone(createOptions.seed ?? [])]
        return { close: async () => { dataClosed += 1 }, header: { cwd: directory } }
      }),
    },
    workspaceRegistry: {
      get: vi.fn(() => workspace),
      ...(options.modern === true
        ? { environments: { mainDirectory: vi.fn(() => directory) } }
        : {}),
    },
    sessionController: {
      resolveAgent: vi.fn(async () => ({ agent: { session: {} } })),
      rename: vi.fn(async (input: { title: string }) => ({ title: input.title })),
    },
    // `sessionQuery.observeSession` replaced `sessionController.inspect` in DSH
    // 0.2.2-rc.5. The fake keeps the same contract the Host code relies on: one
    // immutable cut with a header and an async event read, released on dispose.
    sessionQuery: {
      observeSession: vi.fn(async () => ({
        header: { cwd: directory },
        data: { readEvents: vi.fn(async () => structuredClone(events)) },
        [Symbol.dispose]: () => {},
      })),
    },
    agentPresets: { resolve: vi.fn(async () => ({ id: 'standard' })), mount: vi.fn(async () => {}) },
    agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'synthetic', model: 'synthetic' })) },
    sessionPersistence: {
      stat: vi.fn(async () => present ? {} : undefined),
      open: vi.fn(async () => ({ header: { cwd: directory },
        read: vi.fn(async () => ({ events: structuredClone(events) })), [Symbol.asyncDispose]: async () => {} })),
    },
  }
  const context = { get: (key: keyof typeof services) => key === 'sessionData' && options.modern !== true ? undefined : services[key],
    sessionQuery: services.sessionQuery,
    effect: (fn: () => () => void) => { dispose.push(fn()) } } as unknown as Context
  const service = new HistoryService(context)
  const run = (value = request, signal = new AbortController().signal) => service.importHistory(value, signal)
  return { service, request, run, services, dispose, getEvents: () => events,
    directory, getLastData: () => lastData, getDataClosed: () => dataClosed }
}

/**
 * Relational session-log invariants, mirroring `@deepseek-ai/dsh-session`'s own
 * companion validator (its `invariant.js` trace).
 *
 * The package ships that validator as a Cordis plugin rather than a callable,
 * so the trace is reproduced here. It is not decoration: `nextStep` resets to 1
 * at every `turn/start` and increments at every `step/end`, which means a step
 * number may not be reused inside one turn. Emitting the reply of a pair as a
 * second `step: 1` in the same turn produced a log the write path accepted and
 * the read path refused with `SessionPersistenceCorruptionError` — the exact
 * failure a user saw surfaced as "读回并核对已保存的历史".
 *
 * @param events - the seeded log in seq order.
 * @returns one message per violation; empty means the log is well-formed.
 */
function sessionInvariantViolations(events: readonly SessionEvent[]): string[] {
  const failures: string[] = []
  let openTurn: number | null = null
  let openStep: number | null = null
  let nextTurn = 1
  let nextStep = 1
  let lastSeq = -1
  for (const event of events) {
    if (event.seq <= lastSeq) failures.push(`seq must strictly increase: ${event.seq} after ${lastSeq}`)
    lastSeq = event.seq
    switch (event.type) {
      case 'turn/start':
        if (openTurn !== null) failures.push(`turn/start ${event.data.turn} while turn ${openTurn} is still open`)
        if (event.data.turn !== nextTurn) failures.push(`turn/start expected turn ${nextTurn}, got ${event.data.turn}`)
        openTurn = event.data.turn
        nextStep = 1
        break
      case 'turn/end':
        if (openTurn !== event.data.turn) failures.push(`turn/end ${event.data.turn} does not match open turn ${openTurn}`)
        if (openStep !== null) failures.push(`turn/end ${event.data.turn} while step ${openStep} is still open`)
        openTurn = null
        nextTurn += 1
        break
      case 'step/start':
        if (openTurn !== event.data.turn) failures.push(`step/start in turn ${event.data.turn} but open turn is ${openTurn}`)
        if (openStep !== null) failures.push(`step/start ${event.data.step} while step ${openStep} is still open`)
        if (event.data.step !== nextStep) failures.push(`step/start expected step ${nextStep} in turn ${event.data.turn}, got ${event.data.step}`)
        openStep = event.data.step
        break
      case 'step/end':
        if (openTurn !== event.data.turn || openStep !== event.data.step) {
          failures.push(`step/end names turn ${event.data.turn}/step ${event.data.step} but open is turn ${openTurn}/step ${openStep}`)
        }
        openStep = null
        nextStep += 1
        break
      case 'system/message':
      case 'assistant/message':
        if (openTurn !== event.data.turn || openStep !== event.data.step) {
          failures.push(`${event.type} names turn ${event.data.turn}/step ${event.data.step} but open is turn ${openTurn}/step ${openStep}`)
        }
        break
      default:
        break
    }
  }
  if (openTurn !== null) failures.push(`log ended with turn ${openTurn} still open`)
  return failures
}

describe('native history publication', () => {
  /**
   * The session id shape is an interop contract, not a cosmetic choice.
   *
   * Peer plugins that address a session by id (dsh-delete-turn, dsh-edit-turn)
   * validate it against `^(session-)?<uuid>$` and reject anything else with a
   * bare `invalid`. The earlier branded form
   * `session-dsh-chat-bridge-history-<requestId>` failed that check, so every
   * delete request on an imported conversation came back "请求无效，请刷新后重试"
   * while the session itself was healthy. This pins the contract so a future
   * rename cannot silently re-break it.
   */
  it('builds a session id a peer plugin can address', () => {
    const requestId = '186fd220-36e2-4b95-b1ce-5076b3fc571b'
    expect(historySessionId(requestId)).toBe(`session-${requestId}`)
    // The exact rule dsh-delete-turn's SESSION_ID_RE applies.
    expect(historySessionId(requestId)).toMatch(/^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  })

  /**
   * A captured conversation must import as MANY turns, not one.
   *
   * A whole-turn delete refuses the turn holding the system prompt head, and
   * surface node 0 is that head. Folding every captured pair into turn 1 put
   * that single refusal over the whole import, so `dsh-delete-turn`'s
   * `turnableSeqs()` returned empty, the "delete this turn" action never
   * appeared, and the user could only delete row by row. This walks the real
   * seeded log and asserts the property directly: a turn exists per captured
   * pair, every turn bracket is balanced, and no captured turn holds the head.
   */
  it('seeds one deletable turn per captured question/answer pair', async () => {
    const { run, getEvents } = await fixture(manualJson([
      { role: 'user', content: 'Q1' }, { role: 'assistant', content: 'A1' },
      { role: 'user', content: 'Q2' }, { role: 'assistant', content: 'A2' },
      { role: 'user', content: 'Q3' }, { role: 'assistant', content: 'A3' },
    ]), 'json')
    expectOk(await run())
    const events = getEvents()

    // Contiguity, plus the SDK's own relational invariant: every bracket is
    // balanced AND each `step/start` carries the step number the session's
    // `nextStep` cursor expects. The cursor resets to 1 per turn and
    // increments on every `step/end`, so a reply answering a question inside
    // the SAME turn must use step 2 — reusing step 1 made the persisted log
    // fail validation on readback (`SessionPersistenceCorruptionError`) even
    // though the write itself appeared to succeed.
    events.forEach((event, index) => expect(event.seq).toBe(index))
    expect(sessionInvariantViolations(events)).toEqual([])

    // Turn 1 is the un-deletable scaffolding; each pair gets its own turn after it.
    expect([...new Set(events.filter(e => e.type === 'turn/start').map(e => e.data.turn))]).toEqual([1, 2, 3, 4])

    // The head sits in turn 1 — the one turn a whole-turn delete always refuses.
    const systemHead = events.find(event => event.type === 'system/message')
    if (systemHead?.type !== 'system/message') throw new Error('missing system head')
    expect(systemHead.data.turn).toBe(1)

    // Every captured human prompt sits in a turn of its own, never in the
    // head's turn — that is the whole point of the split.
    const turnOfSeq = new Map<number, number>()
    let bracket: number | null = null
    for (const event of events) {
      if (event.type === 'turn/start') bracket = event.data.turn
      else if (event.type === 'turn/end') bracket = null
      else if (bracket !== null) turnOfSeq.set(event.seq, bracket)
    }
    const prompts = events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')
    expect(prompts).toHaveLength(3)
    const promptTurns = prompts.map(prompt => turnOfSeq.get(prompt.seq))
    expect(promptTurns).toEqual([2, 3, 4])
  })

  it('closes an unanswered trailing question instead of leaving its turn open', async () => {
    const { run, getEvents } = await fixture(manualJson([
      { role: 'user', content: 'Q1' }, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'Q2' },
    ]), 'json')
    expectOk(await run())
    const events = getEvents()
    // Every opened turn is closed: an open tail turn would make the session
    // look busy forever and block peer deletions behind an `isBusy` guard.
    const opened = events.filter(e => e.type === 'turn/start').map(e => e.data.turn)
    const closed = events.filter(e => e.type === 'turn/end').map(e => e.data.turn)
    expect(closed).toEqual(opened)
    // The pair's question and answer share a turn, so this is exactly the shape
    // that reused step 1 twice and failed persistence validation on readback.
    expect(sessionInvariantViolations(events)).toEqual([])
  })

  it('starts a DSH 0.4 import from seeded SessionData instead of agents.create({ seed })', async () => {
    const { run, request, services, getEvents, directory, getLastData } = await fixture(undefined, 'text', { modern: true })
    const receipt = expectOk(await run())
    expect(services.agents.create).not.toHaveBeenCalled()
    expect(services.sessionData.create).toHaveBeenCalledOnce()
    const [id, meta, creation] = services.sessionData.create.mock.calls[0]!
    expect(id).toBe(historySessionId(request.requestId))
    expect(meta).toEqual({ cwd: directory, agentPreset: 'standard' })
    expect(creation.seed?.length).toBeGreaterThan(0)
    expect(services.agents.createFromData).toHaveBeenCalledOnce()
    const [data, start] = services.agents.createFromData.mock.calls[0]!
    expect(data).toBe(getLastData())
    expect(start.agentOptions).toEqual({ provider: 'synthetic', model: 'synthetic' })
    expect(getEvents().map(event => event.type))
      .toEqual(['turn/start', 'step/start', 'system/message', 'user/message', 'step/end', 'turn/end'])
    expect(services.agentPresets.mount).toHaveBeenCalledOnce()
    expect(receipt.nativeSessionId).toBe(historySessionId(request.requestId))
  })

  it('reads the workspace directory from its default environment and tolerates later directory edits on retry', async () => {
    const { run, services } = await fixture(undefined, 'text', { modern: true })
    const first = expectOk(await run())
    const environments = services.workspaceRegistry.environments
    if (environments === undefined) throw new Error('modern workspace fixture lacks environments')
    expect(environments.mainDirectory).toHaveBeenCalledWith('environment-1')
    // The workspace can change its default environment's directory after import.
    environments.mainDirectory.mockReturnValue('/synthetic/moved')
    expect(expectOk(await run())).toEqual(first)
    expect(services.sessionData.create).toHaveBeenCalledOnce()
    expect(services.agents.createFromData).toHaveBeenCalledOnce()
  })

  it('closes the created SessionData when starting the imported Agent fails', async () => {
    const { run, services, getDataClosed } = await fixture(undefined, 'text', { modern: true })
    services.agents.createFromData.mockRejectedValueOnce(new Error('synthetic startup failure'))
    expectErr(await run(), 'WORK_IMPORT_FAILED')
    expect(getDataClosed()).toBe(1)
  })

  it('seeds closed boundaries with exact source content and confirms persistence before success', async () => {
    const { run, request, services, getEvents } = await fixture()
    const receipt = expectOk(await run())
    expect(receipt.nativeSessionId).toBe(historySessionId(request.requestId))
    expect(getEvents().map(event => event.type)).toEqual(['turn/start', 'step/start', 'system/message', 'user/message', 'step/end', 'turn/end'])
    const imported = getEvents().find(event => event.type === 'user/message')!
    if (imported.type !== 'user/message' || imported.data.source.kind !== HISTORY_SOURCE) throw new Error('missing source')
    expect(imported.data.source.snapshot).toEqual(request.snapshot)
    expect(imported.data.content).toHaveLength(1)
    const body = imported.data.content[0]
    if (body?.type !== 'text') throw new Error('missing quoted context')
    expect(body.text).toContain('\\u003c/quoted_chat_history\\u003e')
    expect(services.sessions.flush).toHaveBeenCalledOnce()
    expect(services.sessionPersistence.open).toHaveBeenCalledWith(receipt.nativeSessionId, 'read', expect.anything())
    expect(services.workspaceRegistry.get).toHaveBeenCalledWith(request.workspaceId)
    expect(services.agentPresets.mount).toHaveBeenCalledOnce()
  })
  it('writes each thinking fragment as a separate reasoning block before the final answer', async () => {
    const captured = expectOk(await buildWebImport({
      adapter: 'deepseek-dom-2026-10-01',
      url: 'https://chat.deepseek.com/a/chat/s/synthetic',
      title: 'Synthetic web conversation',
      scope: 'rendered-current-branch',
      completeness: 'partial',
      reasoning: { status: 'captured', messages: 1, steps: 2 },
      messages: [
        { id: 'u1', role: 'user', content: 'Synthetic question' },
        { id: 'a1', role: 'assistant', content: 'Final answer',
          reasoningSteps: ['First thought', 'Second thought'] },
      ],
    }))
    const { run, getEvents } = await fixture(undefined, 'text', { snapshot: captured.snapshot })
    expectOk(await run())
    const events = getEvents()
    expect(sessionInvariantViolations(events)).toEqual([])
    const assistant = events.find(event => event.type === 'assistant/message')
    if (assistant?.type !== 'assistant/message') throw new Error('missing assistant message')
    expect(assistant.data.message.content).toEqual([
      { type: 'reasoning', text: 'First thought' },
      { type: 'reasoning', text: 'Second thought' },
      { type: 'text', text: 'Final answer' },
    ])
    const imported = events.find(event => event.type === 'user/message' && event.data.source.kind === HISTORY_SOURCE)
    if (imported?.type !== 'user/message' || imported.data.source.kind !== HISTORY_SOURCE) {
      throw new Error('missing imported context')
    }
    const body = imported.data.content[0]
    if (body?.type !== 'text') throw new Error('missing quoted context')
    expect(body.text).toContain('reasoningSteps')
    expect(body.text).toContain('First thought')
  })
  it('coalesces concurrent requests and retries without appending history or creating a second agent', async () => {
    const { run, services } = await fixture()
    const [first, second] = await Promise.all([run(), run()])
    expect(first).toEqual(second)
    expectOk(first)
    expectOk(await run())
    expect(services.agents.create).toHaveBeenCalledOnce()
    expect(services.sessionQuery.observeSession).toHaveBeenCalledOnce()
  })
  it('rejects reuse of a request id with a different source snapshot', async () => {
    const { run, request, services } = await fixture()
    expectOk(await run())
    expectErr(await run({ ...request, snapshot: { ...request.snapshot, title: 'Different title' } }), 'ARCHIVE_CORRUPTED')
    expect(services.agents.create).toHaveBeenCalledOnce()
  })
  it('stops before creation for canceled requests and fingerprint tampering', async () => {
    const { run, request, services } = await fixture()
    const aborted = new AbortController(); aborted.abort()
    expectErr(await run(request, aborted.signal), 'WORK_IMPORT_CANCELED')
    expectErr(await run({ ...request, snapshot: { ...request.snapshot, fingerprint: '0'.repeat(64) } }), 'ARCHIVE_CORRUPTED')
    expect(services.agents.create).not.toHaveBeenCalled()
  })
  it('does not report success without a durability barrier, and retries the existing session', async () => {
    const { run, services } = await fixture()
    services.sessions.flush.mockResolvedValueOnce(false)
    expectErr(await run(), 'WORK_HISTORY_NOT_SAVED')
    expect(services.sessionPersistence.open).not.toHaveBeenCalled()
    expectOk(await run())
    expect(services.agents.create).toHaveBeenCalledOnce()
  })
  it('rejects mismatched actual storage readback', async () => {
    const { run, services } = await fixture()
    services.sessionPersistence.open.mockResolvedValueOnce({ header: { cwd: '/synthetic/workspace' },
      read: vi.fn(async () => ({ events: [] })), [Symbol.asyncDispose]: async () => {} })
    expectErr(await run(), 'WORK_HISTORY_NOT_SAVED')
  })
  it('retains the session on cancellation after publication and adopts it on retry', async () => {
    const { run, request, services } = await fixture()
    const abort = new AbortController()
    services.agentPresets.mount.mockImplementationOnce(async () => { abort.abort() })
    expectErr(await run(request, abort.signal), 'WORK_IMPORT_CANCELED')
    expectOk(await run())
    expect(services.agents.create).toHaveBeenCalledOnce()
  })
  it('sanitizes thrown errors and records the failing stage', async () => {
    const { run, services } = await fixture()
    services.agentPresets.mount.mockRejectedValueOnce(new Error('PRIVATE-CONTENT-DO-NOT-EXPOSE'))
    const result = await run()
    expectErr(result, 'WORK_PRESET_UNAVAILABLE')
    expect(JSON.stringify(result)).toContain('host.mount')
    expect(JSON.stringify(result)).not.toContain('PRIVATE-CONTENT')
  })
  it('cancels future work after plugin teardown', async () => {
    const { run, dispose, services } = await fixture()
    dispose.forEach(fn => fn())
    expectErr(await run(), 'WORK_IMPORT_CANCELED')
    expect(services.agents.create).not.toHaveBeenCalled()
  })
})
