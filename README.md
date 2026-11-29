# Codex Responses 本地代理

一个零依赖的 Node.js 本地反向代理脚本，用于转发 Codex 的 `/responses` 与 `/models` 请求，并将 **JetBrains 插件（Air Plugin / Codex 插件）** 发出的请求头规范化为 **Codex App（Codex Desktop）** 的请求头。

---

## 解决什么问题

### 常见报错

在 JetBrains IDE（PyCharm、WebStorm、IntelliJ IDEA 等）中使用 Codex 插件接入第三方中转站时，可能会遇到如下错误，而同一个账号/API Key 在 **Codex App** 中却能正常返回 `200 OK`：

```text
HTTP 403 Forbidden
error: This account only allows Codex official clients
```

### 原因说明

1. JetBrains 插件底层同样调用官方的 `codex app-server` 二进制，并与本机 Codex 共用 `~/.codex/config.toml`、`auth.json` 等配置。
2. 但在 JSON-RPC `initialize` 握手阶段，不同客户端上报的 `client_name` 不同，并会被 `codex app-server` 带入 HTTP 请求头：
   - **Codex App**：`originator: Codex Desktop`、`User-Agent: Codex Desktop/...`
   - **JetBrains 插件**：`originator: air-plugin:pycharm`（或 `air-plugin:webstorm`、`jetbrains.*`）、`User-Agent: air-plugin:pycharm/...`
3. 部分上游中转站开启了“仅允许 Codex 官方客户端”的校验，白名单通常只包含 `Codex Desktop`、`codex_cli_rs`、`codex_vscode` 等常见客户端标识，未收录 JetBrains 的 `air-plugin:*`，因此会误判并返回 `403`。
4. 这些客户端标识头是在插件握手时写入的，无法直接通过 `~/.codex/config.toml` 覆盖。

### 解决方式

让本机所有 Codex 客户端（Codex App、JetBrains 插件、CLI 等）统一把 `base_url` 指向本本地代理（默认 `http://127.0.0.1:8787`）：

- **JetBrains 请求**：自动识别 `air-plugin` / `air-plugin:*` / `jetbrains*`，仅改写客户端身份请求头（`originator`、`user-agent`、`version`，以及缺失时的 `openai-beta`）为 Codex App 风格后转发；认证头与会话头保持原样。
- **Codex App 请求**：原样透传，同时自动捕获其真实的非敏感客户端标识头并缓存到本地 `.codex-app-profile.json`（已被 `.gitignore` 忽略），后续 JetBrains 请求会完全复用真实 Codex App 请求头，即使 Codex App 升级也无需手动维护。
- **其他客户端请求**：（如 `codex_cli_rs`）不做改写，直接透传到上游。
- **可选模型覆盖**：支持通过环境变量只对 JetBrains 请求单独替换 `model` 字段。

---

## 环境要求

- Node.js `>= 18`（仅使用内置模块，无需 `npm install`）

---

## 快速开始

### 1. 创建 `.env` 配置

复制 `.env.example` 为 `.env`，并填入你的上游中转站地址：

```bash
cp .env.example .env
```

Windows PowerShell：

```powershell
Copy-Item .env.example .env
```

编辑 `.env`：

```env
CODEX_RELAY_HOST=127.0.0.1
CODEX_RELAY_PORT=8787
CODEX_RELAY_UPSTREAM=https://example.com
```

> `.env` 与 `.codex-app-profile.json` 均已加入 `.gitignore`，不会被提交到 Git。

### 2. 启动本地代理

命令行启动：

```bash
npm start
```

Windows 也可直接双击运行 `start-proxy.cmd`。

启动后会输出类似日志：

```text
Codex relay listening on http://127.0.0.1:8787 → https://example.com
JetBrains client profile: built-in Codex Desktop default (originator="Codex Desktop", auto-updates on first Codex App request)
```

### 3. 配置 Codex 使用本地代理

在 `~/.codex/config.toml` 中，将当前使用的 `model_provider` 的 `base_url` 指向本地代理：

```toml
model_provider = "your_provider"

[model_providers.your_provider]
base_url = "http://127.0.0.1:8787"
```

> 建议启动代理后先在 **Codex App** 发送一条消息，让代理自动捕获你本机 Codex App 的真实请求头（日志中会出现 `[Codex App] captured client headers`），再在 JetBrains 中使用；即便不先发，代理也会使用内置的 Codex Desktop 默认请求头。

---

## 环境变量说明

所有配置均可写在 `.env` 中，也可在启动命令前通过系统环境变量覆盖（外部环境变量优先级高于 `.env`）：

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `CODEX_RELAY_UPSTREAM` | 是 | 无 | 上游中转站基础 URL（需为 `https://` 或本机 `http://`，不含 query/hash；兼容旧变量 `UPSTREAM_BASE_URL`） |
| `CODEX_RELAY_HOST` | 否 | `127.0.0.1` | 本地监听地址（兼容旧变量 `LISTEN_HOST`） |
| `CODEX_RELAY_PORT` | 否 | `8787` | 本地监听端口（兼容 `PORT` / `LISTEN_PORT`） |
| `CODEX_RELAY_JETBRAINS_MODEL` | 否 | 空 | 仅针对 JetBrains 的 `/responses` 与 `/responses/compact` 请求改写 `model`；留空则保持原模型 |
| `CODEX_RELAY_APP_ORIGINATOR` | 否 | `Codex Desktop` | 显式覆盖 JetBrains 转发时使用的 `originator` 请求头 |
| `CODEX_RELAY_APP_USER_AGENT` | 否 | 自动捕获/内置生成 | 显式覆盖 JetBrains 转发时使用的 `User-Agent` 请求头 |
| `CODEX_RELAY_APP_VERSION` | 否 | `0.171.0-alpha.13.2` | 显式覆盖 JetBrains 转发时使用的 `version` 请求头 |
| `CODEX_RELAY_APP_CLIENT_VERSION` | 否 | `26.1120.50957` | 尚未捕获到真实 Codex App 请求时，用于拼接默认 `User-Agent` 的客户端版本号 |
| `CODEX_RELAY_DEBUG` | 否 | `0` | 设为 `1` 时打印脱敏后的转发请求头（自动隐藏 `authorization` 等敏感字段） |

---

## 常用命令与排查

- **语法检查**：

  ```bash
  npm run check
  ```

- **确认请求是否命中改写**：正常转发时控制台会输出：

  ```text
  [JetBrains -> Codex App] POST /responses -> 200 request_id=...
  ```

- **端口冲突**：如果提示 `Cannot listen on 127.0.0.1:8787 (EADDRINUSE)`，说明已有旧的代理进程占用 `8787` 端口，先停止旧进程或修改 `.env` 中的 `CODEX_RELAY_PORT`。
- **进一步排查上游拦截**：将 `.env` 中的 `CODEX_RELAY_DEBUG=1` 打开并重启代理，对比 `[Codex App]` 与 `[JetBrains -> Codex App]` 两次转发的请求头即可定位差异。
