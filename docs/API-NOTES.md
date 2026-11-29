# API notes — inspected Host contracts

Everything below was read from the **running installation**, not from memory:

- Installation: `D:\Software\dsh\resources\app.asar\dsh\` (Desktop `app.asar`, `DSH_PROFILE=desktop`).
- Discovery tool: `cordis_inspect_list` → host `Service` provider → `listService`
  (catalog first, then one exact contract per service), plus bounded source reads of the
  installed packages with the running Electron in `ELECTRON_RUN_AS_NODE=1` mode.
- Inspected at: 2026-11-29, DSH desktop profile.

## 1. Chosen delivery service: `sessionController`

`ctx.sessionController` — "Host service backing the generated `ctx.remote.session` namespace."

```
@Remote('prompt') async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue>
resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult>
@Remote('list') async list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue>
```

Parameter shapes (from the Inspect contract's `referencedTypes`):

```ts
export interface SessionPromptRequest {
  readonly requestId: SessionRequestId
  readonly sessionId: SessionId
  readonly mode: 'queue' | 'steer'
  readonly content: readonly PromptContentPart[]
  readonly clientTimeZone?: string
}

export type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mediaType: ImageMediaType; readonly data: string; readonly name?: string }
  | { readonly type: 'file'; readonly receiptId: Branded<'file-upload-receipt-id'> }

export interface SessionPromptValue {
  readonly accepted: true
}

export type SessionRequestId = Branded<'session-request-id'>
export type ApiSessionAgentResult = { readonly agent: Agent } | { readonly error: ApiSessionAgentError }
```

Behaviour confirmed in installed source (`@deepseek-ai/dsh-api-session-controller`, `src/index.ts:468`,
`src/commands.ts:321`): `prompt` resumes the Session via `resolveAgent`, then
`agent.followup(createUserMessage({...}))` (or `agent.steer` for `mode: 'steer'`); an idle Session
therefore starts a new turn. Content of only whitespace is rejected with `gateway/bad-request`.
`SessionRequestId` is a branded `string` in practice (`brandString<SessionRequestId>(randomUUID())`),
so a plain UUID is accepted.

Direct (non-Remote) invocation is safe: `@Remote` only marks metadata, and
`provideInvocationAccessor` (`@deepseek-ai/dsh-typert-protocol/src/index.ts:262`) makes
`ctx.invocation` read `undefined` outside a Remote call, so `principalOf(ctx.invocation)` returns
`undefined` and no caller principal is recorded for plugin-initiated prompts.

## 2. Fallback delivery: `agents.resume` + inbox

`ctx.agents`:

```
async resume(options: ResumeAgentOptions): Promise<AgentHandle>
get(id: SessionId): Agent | undefined
```

```ts
export interface ResumeAgentOptions {
  readonly resumeSessionId: SessionId
  readonly agentOptions?: AgentOptions
  readonly signal?: AbortSignal
  readonly setup?: AgentSetup
}
export interface AgentHandle { agent: Agent; dispose(): Promise<void> }
```

The concrete Agent (`@deepseek-ai/dsh-agent-loop/src/agent.ts:139-184`) exposes
`readonly session: Session` and `followup(input: UserMessage): void`.
`UserMessage` (`@deepseek-ai/dsh-llm/src/message.ts:139`) is
`{ id: MessageId, role: 'user', content: readonly ContentBlock[], source: MessageSource }`, and
`createUserMessage` only adds a fresh `randomUUID()` id plus deep-freeze — so a plain object with
`{ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }`
is a valid inbox message. This path is only used when `sessionController` is absent.

## 3. Existence / delegation data: `sessionQuery`

`ctx.sessionQuery` (concrete service, `dsh-session-query`):

```
filterSessions(filters: readonly SessionResultFilter[], signal?: AbortSignal): Promise<SessionRecord[]>
listSessions(signal?: AbortSignal): Promise<SessionRecord[]>
```

```ts
export interface SessionRecord {
  header: SessionHeader
  live: boolean
  persisted: boolean
  formatStatus?: 'current' | 'migration-required'
}

export type SessionResultFilter =
  | { kind: 'id'; values: readonly SessionId[] }
  | { kind: 'cwd'; values: readonly (string | null)[] }
  | ({ kind: 'created-at' } & SessionResultRange)
  | { kind: 'parent'; values: readonly (SessionId | null)[] }
  | { kind: 'availability'; values: readonly SessionAvailability[] }

export interface SessionHeader {
  readonly version: typeof SESSION_FORMAT_VERSION
  readonly id: SessionId
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: SessionId
  readonly isSeeded: boolean
  readonly origin?: 'subagent'
  readonly delegationDepth?: number
  readonly agentPreset?: string
}
```

Delegated-target predicate used by the plugin:
`header.parentSession !== undefined || header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0`.

## 4. Archive state: `workspaceRegistry`

`ctx.workspaceRegistry` — the durable workspace registry. Archive is a registry-global set:

```
archiveSession(sessionId: SessionId, options?: ArchiveSessionOptions): Promise<void>
unarchiveSession(sessionId: SessionId): Promise<void>
```

Property used for the archived check (documented in the installed source at
`dsh-workspace/src/index.ts:354-362`, and already consumed that way inside
`dsh-api-session-controller/src/commands.ts:140`):

```ts
get archivedSessionIds(): readonly SessionId[]
```

Note: this getter is a Service **property**, not a Remote method, so Inspect's method catalog does
not list it; it was verified in the installed source and is read through `ctx.get('workspaceRegistry')`.

## 5. Caller identity and the live Session header

- `ToolRunContext extends ToolExecution` carries `readonly agent?: Agent` plus `readonly signal: AbortSignal`.
- The concrete Agent exposes `session` (`Session.header: SessionHeader`), so the caller's own
  `delegationDepth` and `parentSession` are read without an extra service call.
- Fallback for the caller header: `ctx.sessions.get(id)` — `sessions` is the in-memory
  `Session` store (`get(id): Session | undefined`).

## 6. Tool registration surface

`ctx.tools.register(definition: ToolDefinition, options: ToolRegistrationOptions = {}): () => void`

```ts
export interface ToolDefinition extends ToolSchema {
  readonly output: ToolOutputDefinition
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  projectContent?(...): ContentBlock[] | undefined
  ...
}
export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>   // model-facing JSON Schema
  deferLoading?: true
}
export interface ToolOutputDefinition {
  readonly schema: JsonSchemaNode
  render(args: unknown, value: JsonValue): ContentBlock[]
  presentationMeta?(args: unknown, value: JsonValue): JsonValue
}
```

The bundle registers plain objects (no `defineTool` import) so it needs **no dependency on any
`@deepseek-ai/*` package**: a profile-installed plugin cannot resolve packages that ship with the
DSH installation.

## 7. Measured identity facts (not inferable from the type contracts)

Session ids are **not** uniformly prefixed. A normal Session id is `session-<uuid>`, while a
subagent Session id is a **bare UUID**. Measured on this host by decompressing the child log:

```json
{"type":"session","version":4,"id":"<subagent-uuid>","createdAt":1795889914966,
 "cwd":"C:\\work\\my-project","parentSession":"session-<parent-uuid>",
 "isSeeded":false,"origin":"subagent","delegationDepth":1,"agentPreset":"cordis"}
```

Consequence for the plugin: `target` accepts any non-empty, whitespace-free Session id, and
delegation is decided **only** by the Session header (`parentSession`, `origin`,
`delegationDepth`). Rejecting on an id prefix would make a delegated target fail as a bad argument
instead of the intended `rejected-delegated`.

Codes edited after installation are not hot-reloaded (the HMR module roots did not cover the linked
package directory). Measured workaround: `plugin_manager` `set_plugin` on
`include:dsh-session-notify` first `enabled: false`, then `enabled: true` — the fiber is recreated
and the fresh module generation is imported.

## 8. Host support matrix (inspection result)

| Host capability | Present on this Desktop/Web host | Plugin behaviour |
| --- | --- | --- |
| `sessionController.prompt` | yes (`@Remote('prompt')`) | primary transport |
| `agents.resume` | yes (`AgentFactory` registered by `dsh-agent-loop`) | fallback transport |
| `sessionQuery.filterSessions` | yes | target existence + header |
| `workspaceRegistry.archivedSessionIds` | yes | archived rejection |
| neither transport | — | `apply()` throws, no tools registered |
