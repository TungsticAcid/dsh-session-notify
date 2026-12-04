# dsh-session-notify（中文）

[English](README.md) | 中文

一个 DeepSeek Harness 宿主插件：让一个根会话唤醒另一个根会话。

## 功能

| 工具 | 作用 |
| --- | --- |
| `notify_session(target, text, reason?)` | 把 `text` 作为一条用户消息投递进 `target` 会话，空闲会话会开始新一轮。普通会话 id 形如 `session-<uuid>`，子会话是裸 UUID。 |
| `notify_owner(text, reason?)` | 投给 `<DSH_HOME>/state/notify/owner.json` 中记录的会话（`{"sessionId":"session-<uuid>"}`）。文件缺失或格式错误时返回错误并给出创建方法。 |

投递通过 `sessionController.resolveAgent` 恢复目标会话，再把带身份标注的消息交给 `agent.followup`，与 Web 输入框走同一条收件箱路径；`sessionController.prompt` 仅作回退，因为它总是把消息记成宿主自己的 `user-rpc` 来源。

每条投递都标注发送方，接收方据此判断来源并回信：

- 正文开头是一个信封，写明发送会话与回信调用：

  ```
  [session-notify] from session-<发送方> (peer root Session; not your user; cwd=…; preset=…)
  Reply: notify_session(target="session-<发送方>", text="...")
  ---
  <你的原文>
  ```

- 消息的持久化 `source` 为 `{kind: 'session-notify', form: 'relay', senderSessionId}`，Web 界面因此把它显示为“来自会话 …”，而不是本地用户自己输入的消息。

调用方不要在 `text` 里重复自己的会话 id 或回信方式，信封已经带上。

## 身份与回信

接收方从信封读到发送方 id，按信封给出的调用回信即可：`notify_session(target="<发送方 id>", text="...")`。双方都是根会话，同样受安全边界与限流约束（每调用方每分钟 5 次），问答往返要节制。

`reason` 不随消息投递，只写入审计日志。

## 安装

### 桌面端

打开 **插件 → 添加插件**，在输入框中填写以下任一项，然后安装：

- npm 包名：`@tungstic_acid/dsh-session-notify`
- GitHub 地址：`https://github.com/TungsticAcid/dsh-session-notify`
- 本地目录：例如 `D:\plugins\dsh-session-notify`（手动下载或克隆后使用）

安装完成后重启 DSH。插件在宿主启动时加载；重启后新建会话，工具列表中应有 `notify_session` 与 `notify_owner`。

固定版本时在地址后追加 `#<tag|commit>`，例如 `https://github.com/TungsticAcid/dsh-session-notify#v1.0.0`。

### 命令行

```powershell
dsh plugin --profile desktop add @tungstic_acid/dsh-session-notify
```

本地目录用 `link:` 前缀；也可以调用 `plugin_manager`：

```
plugin_manager(action: "install_bundle", target: "<插件目录绝对路径>")
```

### 验证安装

用当前会话 id 调用一次：

```
notify_session(target="session-<当前会话id>", text="安装验证", reason="self-test")
```

返回 `delivered` 即投递可用，审计文件会新增一行；对任意子会话 id 调用应返回 `rejected-delegated`。

## 配置 owner 会话

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.dsh\state\notify" | Out-Null
Set-Content "$env:USERPROFILE\.dsh\state\notify\owner.json" '{"sessionId":"session-<uuid>"}'
```

配置后 `notify_owner` 投给该会话。修改文件立即生效，无需重启。

## 安全边界

以下规则在投递前执行，每次调用都写入审计：

1. 只允许根会话调用；子会话调用返回 `rejected-not-root`。
2. 只允许根会话作为目标；子会话目标返回 `rejected-delegated`。
3. 目标必须存在，否则返回 `session-not-found`。
4. 目标不能已归档，否则返回 `rejected-archived`。
5. 同一调用者 1 分钟内最多 5 次，超出返回 `rate-limited`；插件不自动重试。
6. 每次调用向 `<DSH_HOME>/state/notify/audit.jsonl` 追加一行 JSON：

```json
{"ts":"2026-11-29T02:20:00.000Z","callerSessionId":"session-…","callerDepth":0,"targetSessionId":"session-…","reason":"self-test","textLen":142,"outcome":"delivered"}
```

`outcome` 取值：`delivered`、`session-not-found`、`rejected-delegated`、`rejected-archived`、`rejected-not-root`、`rejected-no-caller`、`owner-not-configured`、`rate-limited`、`invalid-arguments`、`delivery-failed`。`textLen` 是调用方原文长度，不含身份信封。

## 故障排查

| 错误文本 | 含义 | 处理 |
| --- | --- | --- |
| `only a root Session may notify across Sessions …` | 调用方是子会话 | 从根会话调用，或让子会话向上级回报 |
| `refusing delegated target …` | 目标是子会话 | 改为投给它的根会话 |
| `refusing archived target …` | 目标已归档 | 先取消归档 |
| `session not found …` | 会话 id 不存在 | 核对 id；子会话 id 可用 `list_agents` 查询 |
| `rate limit exceeded …` | 1 分钟内超过 5 次 | 等待后重试；不要写重试循环 |
| `owner Session is not configured …` | `owner.json` 缺失或不可读 | 按上文创建配置文件 |
| `text is … characters; the limit is 20000` | 正文超长 | 让目标会话读取文件 |
| `delivery to … failed: …` | 宿主拒绝解析或唤醒目标 | 查看目标会话状态；写入方独占、模型不可用或会话被阻塞时会出现 |

宿主可能在本插件之后才挂载投递服务，因此工具始终注册，启动顺序不会导致激活失败；宿主没有任何投递通道时，调用会返回明确错误。

## 兼容性

| 宿主能力 | 插件行为 |
| --- | --- |
| `sessionController.resolveAgent` + `agent.followup` | 主通道：携带 relay source，界面能显示消息来自哪个会话 |
| `agents.resume` + `agent.followup` | 控制器无法解析时的回退；会保留被唤醒的 Agent |
| `sessionController.prompt` | 最后回退：信封仍写明发送方，但宿主把消息记成本地用户输入 |
| 都没有 | 工具仍注册；每次调用返回明确错误 |

插件与 Agent preset 无关，任何能看到全局工具的 preset 均可使用。

## License

MIT，见 [LICENSE](LICENSE)。
