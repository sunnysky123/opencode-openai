# opencode2api（Node.js，零依赖，纯 API，OpenCode Zen 密钥通道）

一个零依赖的 Node.js 网关，面向 **OpenCode Zen 密钥通道**。客户端使用 OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages 协议；网关将请求转换为上游原生协议并转换回响应。纯 API 服务，没有 WebUI。

本项目是 [jasonxu114514/opencode2api](https://github.com/jasonxu114514/opencode2api)（Go 版）的从零重写，只使用 Node.js 内置模块：无需 `npm install`、无构建步骤、无数据库。

> **匿名免费通道已移除。** 匿名流量在上游被大量拦截（直接 429），与上游建议一致，本网关只使用 Zen API Key 调用。请在 [opencode.ai](https://opencode.ai) 控制台获取 Zen API Key 并配置 `OPENCODE2API_ZEN_KEYS`。
>
> **注意：免费模型（`*-free`）的额度按账号/IP 限制，与是否携带 key 无关。** 上游对免费模型统一执行 `FreeUsageLimitError`（429）；额度用尽时携带 key 也无法继续，需要在控制台充值使用付费模型、订阅 OpenCode Go，或等待免费额度恢复。付费模型不受此限制。

## 已实现功能

| 功能 | 状态 |
|---|---|
| `/v1/chat/completions`、`/v1/responses`、`/v1/messages`（JSON + SSE） | ✅ 三协议任意方向互转 |
| `/v1/systemone` 原生决策 | ✅ 直接透传 |
| `/v1/models`，支持别名、`strip_free_suffix`、`free_only` | ✅ |
| `/healthz` 健康检查（目录状态、密钥冷却状态） | ✅ |
| Zen 密钥通道：多 key 轮询、失败冷却、429/401/403 自动切换下一个 key | ✅ 唯一上游 |
| 免费模型请求整形（官方 prompt 注入、工具改名、强制流式、流转 JSON）——上游对所有通道的免费模型都要求 agent 形态 | ✅ 仅免费模型；付费模型原样透传 |
| 模型发现：Zen lane `/v1/models` 为主源（协议/价格/限制直读），能力目录可选补充 | ✅ |
| 思考档位映射与运维强制覆盖 | ✅ |
| 流续传：Chat 纯文本流中断后的尽力续写 | ✅ |
| JSON 结构化日志（仅 stdout） | ✅ |

配置**只来自环境变量**：没有配置文件。修改设置请编辑 `OPENCODE2API_*` 变量（或 `.env`）后重启。

**云函数友好**：不写任何文件、没有后台定时器。所有运行时状态（模型目录、用量计数、密钥冷却）都保存在内存中，随实例销毁而消失；模型发现在首个请求时按需执行（每个刷新窗口一次）。

未移植（见「与 Go 版的差异」）：WebUI、匿名免费通道、Go 密钥通道、OAuth 登录、WARP、TLS 指纹伪装、SOCKS5/HTTP 代理池。

## 环境要求

- Node.js 20 或更新（使用全局 `fetch`、`crypto`、`node:test`）。

## 快速开始（环境变量）

配置来自 `OPENCODE2API_*` 环境变量。工作目录下的 `.env` 文件会先被读取（真实环境变量优先）；全部变量见 [.env.example](.env.example)。

```bash
cp .env.example .env
# 编辑 .env：设置 OPENCODE2API_SERVER_KEYS（本地 API 密钥）
# 和 OPENCODE2API_ZEN_KEYS（OpenCode Zen API Key）
node server.mjs
```

或直接设置变量（PowerShell）：

```powershell
$env:OPENCODE2API_SERVER_KEYS = "my-local-key"
$env:OPENCODE2API_ZEN_KEYS = "sk-your-zen-key"
node server.mjs
```

命令行参数：`-env-file <路径>`（默认 `.env`）、`-listen host:port`。

### 主要变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `OPENCODE2API_SERVER_KEYS` | —（必填） | 本地 API 密钥，逗号分隔 |
| `OPENCODE2API_ZEN_KEYS` | —（必填） | OpenCode Zen API Key，逗号分隔；多 key 轮询与故障切换 |
| `OPENCODE2API_LISTEN` | `127.0.0.1:8080` | API 监听地址 |
| `OPENCODE2API_UPSTREAM_ZEN` | `https://opencode.ai/zen` | Zen 上游地址 |
| `OPENCODE2API_PROMPT_ENVIRONMENT` | `{}` | 免费模型整形时注入的 `<env>` 环境描述（JSON：`working_directory`/`workspace_root`/`platform`/`is_git_repo`） |
| `OPENCODE2API_MODELS_ALIASES` / `_PROTOCOLS` | `{}` | JSON 对象 |
| `OPENCODE2API_MODELS_FREE_ONLY` / `_STRIP_FREE_SUFFIX` / `_REFRESH_SECONDS` | `false` / `false` / `300` | 模型过滤与发现 |
| `OPENCODE2API_REASONING_EFFORT` / `_EFFORT_BY_MODEL` | 未设置 | 运维思考档位覆盖（按模型为 JSON 映射） |
| `OPENCODE2API_RETRY_STREAM_RESUME_ENABLED` / `_MAX_ATTEMPTS` / `_TIMEOUT` | `false` / `1` / `60` | Chat 文本流续传 |
| `OPENCODE2API_MODELS_CATALOG` | `false` | 可选下载 7.5MB 能力目录补充 deprecated 标记；默认仅用 lane 模型列表 |
| `OPENCODE2API_LOG_LEVEL` | `info` | 日志（仅 stdout，无文件输出） |

布尔值接受 `true/false/1/0/yes/no/on/off`；列表用逗号分隔；结构化字段为 JSON 对象。

API 监听 `OPENCODE2API_LISTEN`；OpenAI 兼容客户端指向 `http://127.0.0.1:8080/v1`，携带 `Authorization: Bearer <server_key>`。

```bash
curl http://127.0.0.1:8080/v1/models -H 'Authorization: Bearer YOUR_LOCAL_KEY'
curl http://127.0.0.1:8080/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_LOCAL_KEY' -H 'Content-Type: application/json' \
  -d '{"model":"MODEL_ID","messages":[{"role":"user","content":"Hello"}]}'
```

## 测试

```bash
node --test test/
```

## 与 Go 版的差异

- **纯 API，没有 WebUI。** 管理控制台、登录会话、请求测试台、模型列表页全部移除；只保留 `/v1/*` 推理接口与 `/healthz`。
- **只有 Zen 密钥通道。** 匿名公共凭证（`public`）通道已移除——匿名流量在上游被大量拦截（429），改用 Zen API Key。免费模型在密钥通道上仍要求 agent 形态请求（官方 prompt、工具改名、强制流式），该整形逻辑保留并只作用于免费模型；付费模型原样透传。Go 密钥通道、OAuth 登录（设备码流程与连接注入）和 `prefer` 优先级未移植。多个 Zen key 轮询使用，429/401/403/5xx 失败的 key 进入 15 秒冷却并自动切换下一个 key。
- **没有 WARP、TLS 指纹伪装和代理池。** Node 版使用 Node 标准 TLS 栈直连。
- **没有轮换分组、额度面板和主动探测。** 模型别名（`OPENCODE2API_MODELS_ALIASES`）仍可用于自定义名称。
- **没有配置文件。** Go 版持久化配置文件并从控制台编辑；本移植版只通过环境变量配置，不产生任何磁盘文件。

## 许可证

GPL-3.0-or-later，与上游项目一致。见 [LICENSE](LICENSE)。
