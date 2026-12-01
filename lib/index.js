/**
 * dsh-session-notify — Host half.
 *
 * Registers two model tools that deliver one user message into another Session so an idle
 * Session starts a new turn:
 *
 * - `notify_session(target, text, reason?)` — deliver to an explicit root Session id.
 * - `notify_owner(text, reason?)` — deliver to the owner Session recorded in
 *   `<DSH_HOME>/state/notify/owner.json`.
 *
 * Every delivered message is attributed to the calling Session, so the receiver can judge
 * where it came from and answer it:
 *
 * - the model-visible text opens with a `[session-notify]` envelope that names the sending
 *   Session and the exact `notify_session` call that replies to it;
 * - the durable `source` is `{kind: 'session-notify', form: 'relay', senderSessionId}` — the
 *   same merge-extensible shape the harness uses for agent-to-agent messages — so the Web UI
 *   presents the message as "from Session <id>" instead of as the local user's own input.
 *
 * Hard boundaries (all enforced before delivery): root callers only, root targets only,
 * the target must exist and not be archived, one minute holds at most five calls per caller,
 * and every call appends one JSON line to `<DSH_HOME>/state/notify/audit.jsonl`.
 *
 * Delivery prefers `sessionController.resolveAgent(...)` plus `agent.followup(...)`, the only
 * path that can carry the relay source; `agents.resume(...)` plus `agent.followup(...)` is the
 * fallback, and `sessionController.prompt(...)` the last resort (it always records the host's
 * own `user-rpc` source). If none exists the plugin refuses to activate instead of
 * registering a tool that cannot work. See `docs/API-NOTES.md`.
 */

import { randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Cordis plugin name. */
export const name = 'session-notify'

/** Services required for registration itself; delivery services are resolved optionally. */
export const inject = ['tools']

const DSH_HOME = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? homedir(), '.dsh')
const STATE_DIR = join(DSH_HOME, 'state', 'notify')
const AUDIT_FILE = join(STATE_DIR, 'audit.jsonl')
const OWNER_FILE = join(STATE_DIR, 'owner.json')

const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_MAX_CALLS = 5
const MAX_TEXT_LENGTH = 20_000

/** Per-caller call timestamps inside the sliding rate-limit window. */
const callHistory = new Map()

/**
 * Test whether one caller may make another call now, recording the attempt when it may.
 * @param {string} callerSessionId - exact caller Session id.
 * @returns {boolean} whether the call is inside the rate limit.
 */
function admitCall(callerSessionId) {
  const now = Date.now()
  const recent = (callHistory.get(callerSessionId) ?? [])
    .filter(time => now - time < RATE_LIMIT_WINDOW_MS)
  if (recent.length >= RATE_LIMIT_MAX_CALLS) {
    callHistory.set(callerSessionId, recent)
    return false
  }
  recent.push(now)
  callHistory.set(callerSessionId, recent)
  return true
}

/**
 * Append one audit line; audit failures never replace the tool's real outcome.
 * @param {object} entry - the seven audit fields.
 * @returns {Promise<void>} resolution after the append attempt.
 */
async function writeAudit(entry) {
  try {
    await fsp.mkdir(STATE_DIR, { recursive: true })
    await fsp.appendFile(AUDIT_FILE, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    // The audit sink must not break delivery; the tool result still reports the outcome.
  }
}

/**
 * Read the caller's live Session header from the Agent, falling back to the Session store.
 * @param {object} ctx - plugin context.
 * @param {object} agent - executing Agent.
 * @returns {object|undefined} the caller's SessionHeader.
 */
function callerHeader(ctx, agent) {
  const header = agent?.session?.header
  if (header !== undefined) return header
  const sessions = ctx.get('sessions')
  return sessions?.get?.(agent.id)?.header
}

/**
 * Resolve one Session record (header plus liveness) without resuming it.
 * @param {object} ctx - plugin context.
 * @param {string} sessionId - target Session id.
 * @param {AbortSignal|undefined} signal - caller cancellation.
 * @returns {Promise<object|undefined>} the record, or undefined when the Session is unknown.
 */
async function findSessionRecord(ctx, sessionId, signal) {
  const query = ctx.get('sessionQuery')
  if (query?.filterSessions !== undefined) {
    const records = await query.filterSessions([{ kind: 'id', values: [sessionId] }], signal)
    return records[0]
  }
  if (query?.listSessions !== undefined) {
    const records = await query.listSessions(signal)
    return records.find(record => record.header.id === sessionId)
  }
  const sessions = ctx.get('sessions')
  const live = sessions?.get?.(sessionId)
  if (live !== undefined) return { header: live.header, live: true, persisted: false }
  return undefined
}

/**
 * Read the registry-global archive set.
 * @param {object} ctx - plugin context.
 * @returns {readonly string[]} archived Session ids.
 */
function archivedSessionIds(ctx) {
  try {
    return ctx.get('workspaceRegistry')?.archivedSessionIds ?? []
  } catch {
    return []
  }
}

/**
 * Report which delivery transport this Host supports.
 * @param {object} ctx - plugin context.
 * @returns {'sessionController.resolveAgent+followup'|'agents.resume+followup'|'sessionController.prompt'|undefined} transport name.
 */
function detectTransport(ctx) {
  if (typeof ctx.get('sessionController')?.resolveAgent === 'function') {
    return 'sessionController.resolveAgent+followup'
  }
  if (typeof ctx.get('agents')?.resume === 'function') return 'agents.resume+followup'
  if (typeof ctx.get('sessionController')?.prompt === 'function') return 'sessionController.prompt'
  return undefined
}

/**
 * Describe the sending Session inside the delivered envelope.
 * @param {string} callerSessionId - sending root Session id.
 * @param {object|undefined} header - the sender's SessionHeader.
 * @returns {string} `from <id> (facts…)`.
 */
function senderDescription(callerSessionId, header) {
  const facts = ['peer root Session', 'not your user']
  if (typeof header?.cwd === 'string' && header.cwd.length > 0) facts.push(`cwd=${header.cwd}`)
  if (typeof header?.agentPreset === 'string' && header.agentPreset.length > 0) {
    facts.push(`preset=${header.agentPreset}`)
  }
  return `from ${callerSessionId} (${facts.join('; ')})`
}

/**
 * Compose the model-visible text: one attribution envelope, then the sender's exact text.
 * @param {string} callerSessionId - sending root Session id.
 * @param {object|undefined} header - the sender's SessionHeader.
 * @param {string} text - the caller's message text.
 * @returns {string} the delivered text.
 */
function composeEnvelope(callerSessionId, header, text) {
  return [
    `[session-notify] ${senderDescription(callerSessionId, header)}`,
    `Reply: notify_session(target="${callerSessionId}", text="...")`,
    '---',
    text,
  ].join('\n')
}

/**
 * Build the inbox message: the attributed envelope plus the harness's relay source.
 * @param {string} callerSessionId - sending root Session id.
 * @param {object|undefined} header - the sender's SessionHeader.
 * @param {string} text - the caller's message text.
 * @returns {{id: string, role: 'user', content: Array<{type: 'text', text: string}>, source: object}} the UserMessage value.
 */
function composeMessage(callerSessionId, header, text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: composeEnvelope(callerSessionId, header, text) }],
    source: {
      kind: 'session-notify',
      form: 'relay',
      senderSessionId: callerSessionId,
    },
  }
}

/**
 * Deliver one attributed message into a Session, waking an idle Agent.
 * @param {object} ctx - plugin context.
 * @param {string} targetSessionId - target root Session id.
 * @param {object} message - the attributed UserMessage value.
 * @param {AbortSignal|undefined} signal - caller cancellation.
 * @returns {Promise<{transport: string, requestId?: string}>} the transport actually used.
 */
async function deliver(ctx, targetSessionId, message, signal) {
  const controller = ctx.get('sessionController')
  if (typeof controller?.resolveAgent === 'function') {
    const resolved = await controller.resolveAgent(targetSessionId)
    if (resolved?.agent === undefined) {
      const error = resolved?.error
      const detail = error === undefined
        ? 'the session controller returned no Agent'
        : `${error.code ?? 'session/agent-unavailable'}: ${error.message ?? String(error)}`
      throw new Error(detail)
    }
    resolved.agent.followup(message)
    return { transport: 'sessionController.resolveAgent+followup' }
  }
  const agents = ctx.get('agents')
  if (typeof agents?.resume === 'function') {
    const handle = await agents.resume({
      resumeSessionId: targetSessionId,
      ...(signal === undefined ? {} : { signal }),
    })
    // Kept live on purpose: disposing the handle would tear down the Agent that now owns the message.
    handle.agent.followup(message)
    return { transport: 'agents.resume+followup' }
  }
  if (typeof controller?.prompt === 'function') {
    const requestId = randomUUID()
    const abort = signal ?? new AbortController().signal
    await controller.prompt(
      {
        requestId,
        sessionId: targetSessionId,
        mode: 'queue',
        content: message.content,
      },
      abort,
    )
    return { transport: 'sessionController.prompt', requestId }
  }
  throw new Error('this Host supports none of sessionController.resolveAgent, agents.resume, or sessionController.prompt')
}

/**
 * Read the owner Session id from `owner.json`.
 * @returns {Promise<string>} the configured owner Session id.
 * @throws {Error} when the file is missing, unreadable, or holds no Session id.
 */
async function readOwnerSessionId() {
  let raw
  try {
    raw = await fsp.readFile(OWNER_FILE, 'utf8')
  } catch {
    throw new Error(
      `owner Session is not configured: create ${OWNER_FILE} containing {"sessionId":"session-<uuid>"} (the root Session that should receive owner notifications), then retry.`,
    )
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`${OWNER_FILE} is not valid JSON; expected {"sessionId":"session-<uuid>"}.`)
  }
  const owner = parsed?.sessionId
  if (typeof owner !== 'string' || owner.length === 0) {
    throw new Error(`${OWNER_FILE} has no "sessionId" string; expected {"sessionId":"session-<uuid>"}.`)
  }
  return owner
}

/**
 * Shared boundary checks and delivery for both tools.
 * @param {object} ctx - plugin context.
 * @param {object} exec - ToolRunContext.
 * @param {{tool: string, target?: string, text: string, reason?: string}} request - validated call.
 * @returns {Promise<object>} the canonical tool value.
 */
async function runNotification(ctx, exec, request) {
  const agent = exec.agent
  const callerSessionId = agent?.id ?? null
  const header = agent === undefined ? undefined : callerHeader(ctx, agent)
  const callerDepth = header?.delegationDepth ?? 0
  const reason = request.reason ?? null

  /**
   * Audit one outcome for this call.
   * @param {string} outcome - stable outcome tag.
   * @param {string|null} targetSessionId - target actually addressed.
   * @returns {Promise<void>} resolution after the append attempt.
   */
  const record = (outcome, targetSessionId) => writeAudit({
    ts: new Date().toISOString(),
    callerSessionId,
    callerDepth,
    targetSessionId,
    reason,
    textLen: request.text.length,
    outcome,
  })

  if (agent === undefined) {
    await record('rejected-no-caller', request.target ?? null)
    throw new Error('notify_session/notify_owner require an agent Session; no caller Agent was attached to this tool call.')
  }

  const callerIsDelegated = header?.parentSession !== undefined
    || header?.origin === 'subagent'
    || callerDepth > 0
  if (callerIsDelegated) {
    const detail = `parentSession=${header?.parentSession ?? 'none'}, delegationDepth=${callerDepth}, origin=${header?.origin ?? 'none'}`
    await record('rejected-not-root', request.target ?? null)
    throw new Error(
      `only a root Session may notify across Sessions: this caller is a delegated agent (${detail}). `
      + 'A subagent must return its finding to its parent instead of waking another Session.',
    )
  }

  let target = request.target
  if (target === undefined) {
    try {
      target = await readOwnerSessionId()
    } catch (error) {
      await record('owner-not-configured', null)
      throw error
    }
  }

  if (!admitCall(callerSessionId)) {
    await record('rate-limited', target)
    throw new Error(
      `rate limit exceeded: caller ${callerSessionId} may make at most ${RATE_LIMIT_MAX_CALLS} notify calls per minute. `
      + 'Wait for the window to pass; automatic retry loops are refused by design.',
    )
  }

  const sessionRecord = await findSessionRecord(ctx, target, exec.signal)
  if (sessionRecord === undefined) {
    await record('session-not-found', target)
    throw new Error(`session not found: ${target} does not exist in the live or persisted Session corpus.`)
  }

  const targetHeader = sessionRecord.header
  const targetDepth = targetHeader.delegationDepth ?? 0
  if (targetHeader.parentSession !== undefined || targetHeader.origin === 'subagent' || targetDepth > 0) {
    const detail = `parentSession=${targetHeader.parentSession ?? 'none'}, delegationDepth=${targetDepth}, origin=${targetHeader.origin ?? 'none'}`
    await record('rejected-delegated', target)
    throw new Error(
      `refusing delegated target: ${target} is a subagent Session (${detail}). `
      + 'Only root Sessions can be notified; address its root Session instead.',
    )
  }

  if (archivedSessionIds(ctx).includes(target)) {
    await record('rejected-archived', target)
    throw new Error(`refusing archived target: ${target} is archived; unarchive it before notifying.`)
  }

  const message = composeMessage(callerSessionId, header, request.text)
  try {
    const delivered = await deliver(ctx, target, message, exec.signal)
    await record('delivered', target)
    return {
      delivered: true,
      targetSessionId: target,
      outcome: 'delivered',
      transport: delivered.transport,
      requestId: delivered.requestId ?? '',
    }
  } catch (error) {
    await record('delivery-failed', target)
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`delivery to ${target} failed: ${detail}`)
  }
}

/**
 * Validate the model-facing arguments that both tools share.
 * @param {unknown} target - raw `target` argument.
 * @param {unknown} text - raw `text` argument.
 * @param {unknown} reason - raw `reason` argument.
 * @returns {{target?: string, text: string, reason?: string}} validated arguments.
 * @throws {Error} when an argument is unusable.
 */
function validateArguments(target, text, reason) {
  if (target !== undefined) {
    if (typeof target !== 'string' || target.trim().length === 0) {
      throw new Error('target must be a non-empty Session id such as "session-<uuid>".')
    }
    if (/\s/.test(target)) {
      throw new Error(`target must be one Session id without whitespace; got ${JSON.stringify(target)}.`)
    }
  }
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('text must contain non-whitespace text; an empty notification cannot wake a Session.')
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw new Error(`text is ${text.length} characters; the limit is ${MAX_TEXT_LENGTH}. Point the target at a file instead.`)
  }
  if (reason !== undefined && typeof reason !== 'string') {
    throw new Error('reason must be a string when provided.')
  }
  return {
    ...(target === undefined ? {} : { target }),
    text,
    ...(reason === undefined ? {} : { reason }),
  }
}

/** Shared output declaration for both tools. */
const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['delivered', 'targetSessionId', 'outcome', 'transport'],
    properties: {
      delivered: { type: 'boolean', description: 'Whether the target Session accepted the message.' },
      targetSessionId: { type: 'string', description: 'Session that received the message.' },
      outcome: { type: 'string', description: 'Audit outcome tag for this call.' },
      transport: { type: 'string', description: 'Host service path that performed the delivery.' },
      requestId: { type: 'string', description: 'Host prompt request identity; empty unless the prompt fallback performed the delivery.' },
    },
  },
  /**
   * Render the canonical value for the conversation.
   * @param {unknown} _args - accepted arguments.
   * @param {object} value - canonical tool value.
   * @returns {Array<{type: 'text', text: string}>} rendered content.
   */
  render(_args, value) {
    return [{
      type: 'text',
      text: `delivered to ${value.targetSessionId} via ${value.transport} (outcome: ${value.outcome})`,
    }]
  },
}

/**
 * Register the cross-Session notification tools for this composition.
 * @param {object} ctx - Host plugin context.
 * @throws {Error} when the Host cannot deliver messages, so no non-functional tool is registered.
 */
export function apply(ctx) {
  const transport = detectTransport(ctx)
  if (transport === undefined) {
    throw new Error(
      'dsh-session-notify cannot activate: this Host exposes none of sessionController.resolveAgent, agents.resume, '
      + 'or sessionController.prompt, so a tool that wakes another Session cannot work. '
      + 'Register no tools instead of a broken one.',
    )
  }

  const registration = ctx.tools.register({
    name: 'notify_session',
    description: 'Deliver one user message into another root Session so an idle Session starts a new turn. The message is attributed to this Session: its text opens with a [session-notify] envelope naming this Session and the notify_session call that replies to it, and its durable source is tagged as a relay from this Session. Only root Sessions may call this and only root Sessions may be targeted; every call is audited and rate limited.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['target', 'text'],
      properties: {
        target: {
          type: 'string',
          description: 'Target Session id, for example "session-<uuid>" (a subagent Session may be a bare UUID). It must exist, must not be archived, and must be a root Session (no parentSession, delegationDepth 0).',
        },
        text: {
          type: 'string',
          description: 'User message text delivered into the target Session. Must contain non-whitespace text. Do not restate your own Session id or the reply instruction: the plugin prepends them.',
        },
        reason: {
          type: 'string',
          description: 'Short reason recorded in the audit log. Omit when the call speaks for itself.',
        },
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      let validated
      try {
        const raw = args ?? {}
        validated = validateArguments(raw.target, raw.text, raw.reason)
      } catch (error) {
        await writeAudit({
          ts: new Date().toISOString(),
          callerSessionId: exec.agent?.id ?? null,
          callerDepth: exec.agent === undefined ? null : (callerHeader(ctx, exec.agent)?.delegationDepth ?? 0),
          targetSessionId: typeof args?.target === 'string' ? args.target : null,
          reason: typeof args?.reason === 'string' ? args.reason : null,
          textLen: typeof args?.text === 'string' ? args.text.length : 0,
          outcome: 'invalid-arguments',
        })
        throw error
      }
      return runNotification(ctx, exec, { tool: 'notify_session', ...validated })
    },
  })
  ctx.effect(() => registration, 'session-notify.notify_session')

  const ownerRegistration = ctx.tools.register({
    name: 'notify_owner',
    description: 'Deliver one user message to the owner Session recorded in the notify state file, so that Session starts a new turn. The message is attributed to this Session: its text opens with a [session-notify] envelope naming this Session and the notify_session call that replies to it, and its durable source is tagged as a relay from this Session. Only root Sessions may call this; every call is audited and rate limited.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: {
          type: 'string',
          description: 'User message text delivered into the owner Session. Must contain non-whitespace text. Do not restate your own Session id or the reply instruction: the plugin prepends them.',
        },
        reason: {
          type: 'string',
          description: 'Short reason recorded in the audit log. Omit when the call speaks for itself.',
        },
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      let validated
      try {
        const raw = args ?? {}
        validated = validateArguments(undefined, raw.text, raw.reason)
      } catch (error) {
        await writeAudit({
          ts: new Date().toISOString(),
          callerSessionId: exec.agent?.id ?? null,
          callerDepth: exec.agent === undefined ? null : (callerHeader(ctx, exec.agent)?.delegationDepth ?? 0),
          targetSessionId: null,
          reason: typeof args?.reason === 'string' ? args.reason : null,
          textLen: typeof args?.text === 'string' ? args.text.length : 0,
          outcome: 'invalid-arguments',
        })
        throw error
      }
      return runNotification(ctx, exec, { tool: 'notify_owner', ...validated })
    },
  })
  ctx.effect(() => ownerRegistration, 'session-notify.notify_owner')
}
