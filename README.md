# Codex Responses 本地代理

这是一个给 Codex App 使用的本地转发代理。

它主要解决下面这种场景导致的 403 问题：

1. Codex App 使用 OpenAI 账号登录。
2. `config.toml` 里配置了第三方中转站或自定义 API provider。
3. 保留 `requires_openai_auth = true`，让 Codex App 继续使用远程控制、插件、Goal、协作模式等登录态能力。
4. 发送普通文字消息时直接失败：

```text
unexpected status 403 Forbidden: Image generation is not enabled for this group
```

这个错误不一定是因为用户要求生图。Codex 的 `/responses` 请求体里可能带有 image generation 相关能力声明；部分中转站会在模型真正开始回复前先做 group 权限校验，如果当前 key 或 group 没有开启生图权限，就会直接拒绝整个请求。

本项目的作用是放在 Codex App 和中转站之间：Codex App 请求本地代理，本地代理再转发到上游中转站，并在转发 `POST /responses` 的 JSON 请求体前移除 image generation 相关工具声明。

## 可能触发 403 的 Codex 配置

下面这种配置可以让 Codex App 保持 OpenAI 登录态，同时把模型请求转到自定义 provider：

```toml
model_provider = "customapi"

[model_providers.customapi]
name = "customapi"
base_url = "https://api.example.com/v1"
experimental_bearer_token = "sk-your-relay-key"
requires_openai_auth = true
wire_api = "responses"

[features]
collaboration_modes = true
remote_connections = true
remote_control = true
goals = true
image_generation = false
```

即使已经设置了 `image_generation = false`，某些 Codex 版本或 provider 组合仍可能发出会触发上游生图权限检查的 `/responses` 请求。

## 使用本地代理修复

不要让 Codex App 直接请求中转站，而是改为请求本地代理：

```toml
model_provider = "customapi"

[model_providers.customapi]
name = "customapi"
base_url = "http://127.0.0.1:8787"
experimental_bearer_token = "sk-your-relay-key"
requires_openai_auth = true
wire_api = "responses"

[features]
collaboration_modes = true
remote_connections = true
remote_control = true
goals = true
image_generation = false
```

然后用 `UPSTREAM_BASE_URL` 配置本地代理真正要转发到的中转站地址。

## 启动

```powershell
npm start
```

可选环境变量：

```powershell
$env:LISTEN_PORT = "8787"
$env:UPSTREAM_BASE_URL = "https://sg.duboku.top"
npm start
```

当前默认上游地址是：

```text
https://sg.duboku.top
```

## 当前机器的配置示例

把 `C:\Users\Lenovo\.codex\config.toml` 里的直接中转地址：

```toml
[model_providers.ikuncode]
base_url = "https://sg.duboku.top"
wire_api = "responses"
```

改成本地代理：

```toml
[model_providers.ikuncode]
base_url = "http://127.0.0.1:8787"
wire_api = "responses"
```

其它 token、auth 配置保持不变。修改后重启 Codex App。

## 会移除什么

代理会移除 `type` 为下面这些值的对象：

```text
image_generation
image_generation_call
image_generation_preview
```

也会移除 `name` 中包含 `image_generation` 的对象。

除此之外，其它请求数据会尽量保持原样转发。
