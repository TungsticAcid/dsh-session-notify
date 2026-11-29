# dsh-session-notify（中文）

[English](README.md) | 中文

一个 DeepSeek Harness **宿主插件**：让一个根会话（root Session）唤醒另一个根会话。

它注册两个模型工具：

| 工具 | 作用 |
| --- | --- |
| `notify_session(target, text, reason?)` | 把 `text` 作为一条用户消息投递进 `target` 会话，让空闲的它开始新一轮。普通会话 id 形如 `session-<uuid>`；子会话是裸 UUID。 |
| `notify_owner(text, reason?)` | 同上，投给 `<DSH_HOME>/state/notify/owner.json` 里记录的会话（`{"sessionId":"session-<uuid>"}`）。文件缺失或格式错误时报错并给出创建方法，同时记审计。 |

投递走宿主自己的会话 API（`sessionController.prompt`），也就是 Web 输入框用的同一条路径，因此目标 Agent 会按需冷恢复，消息进入它正常的收件箱。具体 inspect 到的签名见 `docs/API-NOTES.md`。

## 安装

### 桌面版（DSH Desktop，推荐）

打开 **插件（Plugins）→ Add plugin（添加插件）**，在输入框里直接粘贴下面任一种，然后点「安装」：

- **GitHub 仓库地址**：`https://github.com/TungsticAcid/dsh-session-notify`（最省事）
- **本地目录路径**：例如 `D:\plugins\dsh-session-notify`（离线或自己改代码时用）
- npm 包名：仅在发布到 npm 之后可用（当前没有）

安装完成后**重启 DSH**——插件只在宿主启动时加载一次；重启后新建会话，工具列表里应出现 `notify_session` / `notify_owner`，插件行应为 `enabled` + `active`。

说明：

- 仓库没有构建步骤（纯 JS，`lib/index.js` 即入口），从 GitHub 安装即可直接用；
- 想固定版本：先给仓库打 tag，再填 `https://github.com/TungsticAcid/dsh-session-notify#v1.0.0`（仓库地址后面接 `#<tag|commit>`）；
- 「安装源」保持默认镜像即可，仓库在 GitHub 上。

> 对比：`dsh-context` 这类 npm 包是在同一入口**输入包名**（如 `dsh-context@0.87.1`）；本插件是 GitHub 仓库或本地目录，所以填地址或路径，不要填包名。

### 命令行 / 无 UI

以本地目录形式装进 profile：

```
plugin_manager(action: "install_bundle", target: "<插件目录绝对路径>")
```

或：

```powershell
dsh plugin --profile desktop add "link:<插件目录绝对路径>"
```

profile 行由 `cordis.patch.yml` 插入：

```yaml
- insert:
    - id: dsh-session-notify
      name: '@local/dsh-session-notify'
```

安装完成后，该 profile 下所有 Agent 都能看到这两个工具，无需额外配置。

### 安装后自检

在本会话直接调用一次（用当前会话 id 替换 `target`）：

```
notify_session(target="session-<当前会话id>", text="自检：收到即表示投递可用", reason="self-test")
```

返回 `delivered` 后，审计文件应新增一行；再对任意子会话 id 调一次，应得到 `rejected-delegated`。

### 更新

- 从 GitHub 安装得到的是**快照**（默认分支，或你指定的 tag/commit）。插件页**不会**提示新版本：DSH 的「更新」只对 npm 包（registry 规格）提供，Git 安装会被标成不可更新（`not-updatable`），也不会去查 GitHub 上的版本。
- 更新方式：插件页**卸载** → 重新粘贴地址安装 → 重启 DSH。想固定版本，用 `#v1.0.0` 或 `#<40 位 commit>`。
- 想拥有「版本可检测」：把包发布到 npm（或私有 registry），改成用包名安装。

## 安全边界

以下规则全部在**投递之前**执行，且每次调用都追加一行审计：

1. **只允许根调用者。** 调用方会话头里若有 `parentSession`、`origin: 'subagent'` 或 `delegationDepth > 0`，拒绝（`rejected-not-root`）。子智能体应向上级回报，而不是唤醒无关会话。
2. **只允许根目标。** 目标若有 `parentSession`、`origin: 'subagent'` 或 `delegationDepth > 0`，拒绝（`rejected-delegated`）。子会话归其父会话所有，直接唤醒会绕过这层归属。
3. **目标必须存在。** 未知 id 拒绝（`session-not-found`）。
4. **目标不能已归档。** 归档会话拒绝（`rejected-archived`）——宿主归档门本来也会吞掉消息，提前拒绝让失败可见。
5. **限流。** 同一调用者滑动 1 分钟内最多 **5 次**，超出报错（`rate-limited`）。插件自身不重试，避免自激唤醒循环。
6. **审计。** 一行一个 JSON，追加到 `<DSH_HOME>/state/notify/audit.jsonl`：

```json
{"ts":"2026-11-29T02:20:00.000Z","callerSessionId":"session-…","callerDepth":0,"targetSessionId":"session-…","reason":"plugin-e2e-test","textLen":142,"outcome":"delivered"}
```

`outcome` 取值：`delivered`、`session-not-found`、`rejected-delegated`、`rejected-archived`、`rejected-not-root`、`rejected-no-caller`、`owner-not-configured`、`rate-limited`、`invalid-arguments`、`delivery-failed`。

Windows 上 `DSH_HOME` 默认 `%USERPROFILE%\.dsh`，即审计默认在 `C:\Users\<user>\.dsh\state\notify\audit.jsonl`。

## 配置 owner 会话

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.dsh\state\notify" | Out-Null
Set-Content "$env:USERPROFILE\.dsh\state\notify\owner.json" '{"sessionId":"session-<uuid>"}'
```

之后 `notify_owner` 就投给该会话。改文件即改目标，**无需重启**（每次调用都会重新读）。

## 失败模式

| 错误文本 | 含义 | 处理 |
| --- | --- | --- |
| `only a root Session may notify across Sessions …` | 调用方是子会话（审计 `rejected-not-root`） | 从根会话调用，或让子会话向上级回报 |
| `refusing delegated target …` | 目标是子会话（审计 `rejected-delegated`） | 改为投给它的根会话 |
| `refusing archived target …` | 目标已归档（审计 `rejected-archived`） | 先取消归档 |
| `session not found …` | id 不存在（审计 `session-not-found`） | 核对 id；子会话 id 可用 `list_agents` 查 |
| `rate limit exceeded …` | 同一调用者 1 分钟内超过 5 次（审计 `rate-limited`） | 等一会；不要写重试循环 |
| `owner Session is not configured …` | `owner.json` 缺失或不可读（审计 `owner-not-configured`） | 按上面的命令创建 |
| `text is … characters; the limit is 20000` | 正文超长（审计 `invalid-arguments`） | 改为让目标去读文件 |
| `delivery to … failed: …` | 宿主拒绝该 prompt（审计 `delivery-failed`） | 读报错；目标忙碌或被阻塞是正常情况 |

若宿主两种投递通道都没有，插件**激活即失败**（该行报错且不注册任何工具）——绝不静默发布一个坏工具。

## 宿主支持矩阵

| 宿主能力 | Desktop/Web 宿主 | 插件行为 |
| --- | --- | --- |
| `sessionController.prompt(request, signal)` | 有 | 主通道：恢复会话并把消息入队 |
| `agents.resume({resumeSessionId})` + `agent.followup(UserMessage)` | 有 | 没有 `sessionController` 时的回退通道 |
| `sessionQuery.filterSessions` / `listSessions` | 有 | 校验目标是否存在、读会话头 |
| `workspaceRegistry.archivedSessionIds` | 有 | 归档拒绝 |
| `sessions.get` | 有 | 回退读取调用方自己的会话头 |
| 两者都没有 | 极简 headless 宿主可能出现 | `apply()` 抛错，不注册工具 |

## 注意事项

- 回退通道会**保留**被唤醒的 Agent（不能 dispose，否则会拆掉刚拥有消息的 Agent），因此会留下一个常驻 live Agent。
- 归档状态是 Workspace registry 的属性，不是 Remote 方法，通过 `ctx.get('workspaceRegistry')` 读取；没有该服务的宿主会退化成“视为未归档”。
- 插件与 Agent preset 无关：任何能看到全局工具的 preset 都可用。

## 实测验证

在 desktop profile 上验证：安装后 `enabled=true`、`fiberPhase=active`；对真实子会话做负向测试 → 被拒并审计为 `rejected-delegated`；对根会话做正向测试 → 投递成功并审计为 `delivered`。

插件卡片（标题/描述/图标）在浏览器里的实际渲染未在安装会话中核对；资源已导出并通过格式校验。

## License

MIT，见 [LICENSE](LICENSE)。
