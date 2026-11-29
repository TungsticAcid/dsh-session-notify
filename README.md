# dsh-session-notify

English | [中文](README.zh-CN.md)

A DeepSeek Harness **Host** bundle that lets one root Session wake another root Session.

It registers two model tools:

| Tool | Purpose |
| --- | --- |
| `notify_session(target, text, reason?)` | Deliver `text` as one user message into the Session `target` so an idle Session starts a new turn. Target ids are usually `session-<uuid>`; a subagent Session id is a bare UUID. |
| `notify_owner(text, reason?)` | Same delivery, to the owner Session recorded in `<DSH_HOME>/state/notify/owner.json` (`{"sessionId":"session-<uuid>"}`). A missing or malformed file fails with instructions and is audited. |

Delivery goes through the Host's own Session API (`sessionController.prompt`, i.e. the same path the
Web composer uses), so the target's Agent is resumed when cold and the message enters its normal
inbox. See `docs/API-NOTES.md` for the exact inspected signatures.

## Install

### Desktop (DSH Desktop, recommended)

Open **Plugins → Add plugin** and paste one of these into the input, then click Install:

- **GitHub repository URL**: `https://github.com/TungsticAcid/dsh-session-notify` (easiest)
- **Local directory path**: e.g. `D:\plugins\dsh-session-notify` (offline, or while editing the code)
- npm package name: only once it is published to npm (currently not)

**Restart DSH** afterwards — plugins load once at host startup. In a new session, `notify_session` / `notify_owner` should appear in the tool list and the plugin row should read `enabled` + `active`.

Notes:

- The repo has no build step (plain JS; `lib/index.js` is the entry), so installing straight from GitHub works.
- To pin a version, tag the repo and use `https://github.com/TungsticAcid/dsh-session-notify#v1.0.0` (append `#<tag|commit>`).
- Leave the install source at its default mirror; the repo itself lives on GitHub.

> Compare: npm packages such as `dsh-context` are installed from the same entry point by **typing their package name** (e.g. `dsh-context@0.87.1`). This plugin is a GitHub repo or a local directory, so paste the URL or path, not a package name.

### CLI / no UI

The bundle is installed into a profile as a local directory:

```
plugin_manager(action: "install_bundle", target: "<absolute package directory>")
```

or:

```powershell
dsh plugin --profile desktop add "link:<absolute package directory>"
```

The profile row is inserted by `cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-session-notify
      name: '@local/dsh-session-notify'
```

After installation the tools appear for every Agent in the profile. No configuration is required.

### Self-test after installing

From the current session (replace `target` with its own id):

```
notify_session(target="session-<current-session-id>", text="self-test: delivery works", reason="self-test")
```

A `delivered` result adds one audit line. Calling it again with any subagent id must return `rejected-delegated`.

### Updating

- Installing from GitHub is a **snapshot** (the default branch, or the tag/commit you name). The Plugins page will **not** offer a newer version: DSH's update path exists only for registry (npm) specs; a Git install is marked `not-updatable` and never queries GitHub for versions.
- To update: **Remove** on the Plugins page → paste the URL again → restart DSH. Pin a version with `#v1.0.0` or `#<40-char commit>`.
- To get detection, publish the package to npm (or a private registry) and install by package name.

## Safety boundaries

Every rule below is enforced **before** delivery, and every call appends one audit line:

1. **Root callers only.** A caller whose Session header has `parentSession`, `origin: 'subagent'`,
   or `delegationDepth > 0` is refused with `rejected-not-root`. Subagents must report to their
   parent instead of waking an unrelated Session.
2. **Root targets only.** A target with `parentSession`, `origin: 'subagent'`, or
   `delegationDepth > 0` is refused with `rejected-delegated`. Delegated Sessions are owned by
   their parent's activation; waking them directly bypasses that ownership.
3. **The target must exist.** Unknown ids are refused with `session-not-found`.
4. **The target must not be archived.** Archived Sessions are refused with `rejected-archived`.
   (The `agent/pre-step` archive gate would swallow the message anyway; refusing up front makes
   the failure visible.)
5. **Rate limit.** At most **5 calls per caller per sliding minute**; further calls fail with
   `rate-limited`. Nothing in the plugin retries, so a wake loop cannot be self-sustaining.
6. **Audit.** One JSON object per line, appended to `<DSH_HOME>/state/notify/audit.jsonl`:

```json
{"ts":"2026-11-29T02:20:00.000Z","callerSessionId":"session-…","callerDepth":0,"targetSessionId":"session-…","reason":"plugin-e2e-test","textLen":142,"outcome":"delivered"}
```

`outcome` is one of `delivered`, `session-not-found`, `rejected-delegated`, `rejected-archived`,
`rejected-not-root`, `rejected-no-caller`, `owner-not-configured`, `rate-limited`,
`invalid-arguments`, `delivery-failed`.

`DSH_HOME` defaults to `%USERPROFILE%\.dsh` on Windows, so the default audit path is
`C:\Users\<user>\.dsh\state\notify\audit.jsonl`.

## Owner configuration

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.dsh\state\notify" | Out-Null
Set-Content "$env:USERPROFILE\.dsh\state\notify\owner.json" '{"sessionId":"session-<uuid>"}'
```

`notify_owner` then delivers to that Session. Change the file to change the destination; no restart
is needed, the file is read on every call.

## Failure modes

| Error text | Meaning | Fix |
| --- | --- | --- |
| `only a root Session may notify across Sessions …` | caller is a subagent (audit `rejected-not-root`) | call from the root Session, or have the subagent return to its parent |
| `refusing delegated target …` | target is a subagent Session (audit `rejected-delegated`) | address the target's root Session |
| `refusing archived target …` | target is archived (audit `rejected-archived`) | unarchive the Session first |
| `session not found …` | id is unknown live and in persistence (audit `session-not-found`) | check the id; use `list_agents` for subagent ids |
| `rate limit exceeded …` | more than 5 calls in one minute from one caller (audit `rate-limited`) | wait; do not build retry loops |
| `owner Session is not configured …` | `owner.json` missing/unreadable (audit `owner-not-configured`) | create the file as shown above |
| `text is … characters; the limit is 20000` | message too long (audit `invalid-arguments`) | point the target at a file instead |
| `delivery to … failed: …` | the Host rejected the prompt (audit `delivery-failed`) | read the message; a busy/blocked target is normal |

Activation itself fails (the plugin row reports a failure and **no tool is registered**) when the
Host exposes neither delivery transport — a broken tool is never silently published.

## Host support matrix

| Host capability | Desktop/Web host | Plugin behaviour |
| --- | --- | --- |
| `sessionController.prompt(request, signal)` | present | primary transport — resumes the Session and enqueues the message |
| `agents.resume({resumeSessionId})` + `agent.followup(UserMessage)` | present | fallback transport when no `sessionController` exists |
| `sessionQuery.filterSessions` / `listSessions` | present | target existence + header (`parentSession`, `origin`, `delegationDepth`) |
| `workspaceRegistry.archivedSessionIds` | present | archived rejection |
| `sessions.get` | present | fallback for the caller's own header |
| Neither `sessionController` nor `agents` | expected on a minimal headless Host | `apply()` throws; nothing is registered |

Caveats observed in the installed source and worth remembering:

- The fallback transport resumes the target and **keeps** the resumed Agent alive (disposing the
  handle would tear down the Agent that now owns the message); it therefore leaves one resident
  live Agent behind.
- The archived state is a Workspace-registry property, not a Remote method, so it is read through
  `ctx.get('workspaceRegistry')`; a Host without `workspaceRegistry` cannot evaluate that rule and
  the check degrades to "not archived" (the transport still refuses a blocked wake per its own
  archive gate).
- The plugin is agent-agnostic: it works for any preset that can see global tools.

## Verification

Verified on the desktop profile (`DSH_PROFILE=desktop`): install → `enabled=true`,
`fiberPhase=active`; negative test against a live subagent id → refused and audited as
`rejected-delegated`; positive test against a root Session → delivered and audited as `delivered`.
The visual plugin-row rendering (title/description/icon) was not inspected in a browser from the
installing Session; the resources are valid and exported, but the rendered row remains unverified.
