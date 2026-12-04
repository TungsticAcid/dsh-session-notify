# dsh-session-notify

English | [中文](README.zh-CN.md)

A DeepSeek Harness host plugin that lets one root Session wake another root Session.

## Tools

| Tool | Purpose |
| --- | --- |
| `notify_session(target, text, reason?)` | Delivers `text` as one user message into the Session `target`; an idle Session starts a new turn. Root Session ids look like `session-<uuid>`; a subagent Session id is a bare UUID. |
| `notify_owner(text, reason?)` | Delivers to the Session recorded in `<DSH_HOME>/state/notify/owner.json` (`{"sessionId":"session-<uuid>"}`). A missing or malformed file returns an error with the setup command. |

Delivery resumes the target Session through `sessionController.resolveAgent` and hands the attributed message to `agent.followup`, the same inbox path the Web composer uses. `sessionController.prompt` is only a fallback because it always records the host's own `user-rpc` source.

Every delivered message is attributed to the Session that sent it:

- the delivered text opens with an envelope naming the sender and its reply path:

  ```
  [session-notify] from session-<sender> (peer root Session; not your user; cwd=…; preset=…)
  Reply: notify_session(target="session-<sender>", text="...")
  ---
  <your text>
  ```

- the durable message `source` is `{kind: 'session-notify', form: 'relay', senderSessionId}`, so the Web UI presents the message as coming from that Session instead of as the local user's own input.

Do not restate your own Session id or the reply instruction in `text`; the envelope already carries both.

## Identity and replies

The receiving Session reads the sender's id from the envelope and answers with the call printed there: `notify_session(target="<sender id>", text="...")`. Both sides are root Sessions, so the same boundaries and rate limit apply, including the five-calls-per-minute cap — pace question/answer pairs.

`reason` is never delivered; it is recorded in the audit log only.

## Install

### Desktop

Open **Plugins → Add plugin**, enter one of the following, then install:

- npm package: `@tungstic_acid/dsh-session-notify`
- GitHub URL: `https://github.com/TungsticAcid/dsh-session-notify`
- Local directory: e.g. `D:\plugins\dsh-session-notify` (after downloading or cloning the repo)

Restart DSH after installing. Plugins load at host startup; in a new Session the tool list should contain `notify_session` and `notify_owner`.

To pin a version, append `#<tag|commit>` to the URL, for example `https://github.com/TungsticAcid/dsh-session-notify#v1.0.0`.

### CLI

```powershell
dsh plugin --profile desktop add @tungstic_acid/dsh-session-notify
```

For a local directory, prefix the path with `link:`. The `plugin_manager` tool works too:

```
plugin_manager(action: "install_bundle", target: "<absolute package directory>")
```

### Verify the install

Call it once from the current Session, using that Session's own id:

```
notify_session(target="session-<current-session-id>", text="install check", reason="self-test")
```

A `delivered` result means delivery works and adds one audit line; calling it with any subagent id should return `rejected-delegated`.

## Configure the owner Session

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.dsh\state\notify" | Out-Null
Set-Content "$env:USERPROFILE\.dsh\state\notify\owner.json" '{"sessionId":"session-<uuid>"}'
```

`notify_owner` then delivers to that Session. Edits take effect immediately; no restart is required.

## Safety boundaries

Every rule is enforced before delivery, and every call appends one audit line:

1. Only root Sessions may call; a subagent caller gets `rejected-not-root`.
2. Only root Sessions may be targeted; a subagent target gets `rejected-delegated`.
3. The target must exist, otherwise `session-not-found`.
4. The target must not be archived, otherwise `rejected-archived`.
5. At most 5 calls per caller per minute; further calls get `rate-limited`. The plugin never retries.
6. Every call appends one JSON line to `<DSH_HOME>/state/notify/audit.jsonl`:

```json
{"ts":"2026-11-29T02:20:00.000Z","callerSessionId":"session-…","callerDepth":0,"targetSessionId":"session-…","reason":"self-test","textLen":142,"outcome":"delivered"}
```

`outcome` is one of `delivered`, `session-not-found`, `rejected-delegated`, `rejected-archived`, `rejected-not-root`, `rejected-no-caller`, `owner-not-configured`, `rate-limited`, `invalid-arguments`, `delivery-failed`. `textLen` is the length of the caller's original text, without the attribution envelope.

## Troubleshooting

| Error text | Meaning | Fix |
| --- | --- | --- |
| `only a root Session may notify across Sessions …` | Caller is a subagent | Call from the root Session, or have the subagent report to its parent |
| `refusing delegated target …` | Target is a subagent | Address the target's root Session |
| `refusing archived target …` | Target is archived | Unarchive it first |
| `session not found …` | Unknown Session id | Check the id; subagent ids are available from `list_agents` |
| `rate limit exceeded …` | More than 5 calls in one minute | Wait, then retry; do not build retry loops |
| `owner Session is not configured …` | `owner.json` missing or unreadable | Create it as shown above |
| `text is … characters; the limit is 20000` | Message too long | Point the target at a file instead |
| `delivery to … failed: …` | The host refused to resolve or wake the target | Check the target Session; a writer-held, unavailable, or model-less Session produces this |

The tools register even when the host mounts delivery services after the plugin, so boot order cannot fail activation; a call on a host that exposes none of the delivery paths fails with a clear error.

## Compatibility

| Host capability | Behaviour |
| --- | --- |
| `sessionController.resolveAgent` + `agent.followup` | Primary transport: carries the relay source, so the UI shows which Session sent the message |
| `agents.resume` + `agent.followup` | Fallback when the controller cannot resolve; keeps the resumed Agent alive |
| `sessionController.prompt` | Last resort: the envelope still names the sender, but the host records the message as a local user prompt |
| None | Tools still register; each call fails with a clear error |

The plugin is agent-agnostic: any preset that can see global tools can use it.

## License

MIT, see [LICENSE](LICENSE).
