# opencode2api（Node.js，零依赖，仅匿名免费模型）

一个零依赖的 Node.js 网关，面向 **OpenCode 匿名免费通道**。客户端使用 OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages 协议；网关将请求转换为上游原生协议并转换回响应，只路由免费模型，并提供管理 WebUI。

本项目是 [jasonxu114514/opencode2api](https://github.com/jasonxu114514/opencode2api)（Go 版）的从零重写，只使用 Node.js 内置模块：无需 `npm install`、无构建步骤、无数据库。

## 已实现功能

| 功能 | 状态 |
|---|---|
| `/v1/chat/completions`、`/v1/responses`、`/v1/messages`（JSON + SSE） | ✅ 三协议任意方向互转 |
| `/v1/systemone` 原生决策 | ✅ 直接透传 |
| `/v1/models`，支持别名、`strip_free_suffix`、`free_only` | ✅ |
| 匿名免费通道：官方 prompt 注入、工具改名、流转 JSON | ✅ 唯一上游 |
| 模型发现：lane `/v1/models` 为主源（协议/价格/限制直读），能力目录可选补充 | ✅ |
| 思考档位映射与运维强制覆盖 | ✅ |
| 流续传：匿名 Chat 纯文本流中断后的尽力续写 | ✅ |
| 主动探测：免费模型合成请求检查（按需触发，内存状态） | ✅ |
| 管理 WebUI：登录、诊断（三协议请求测试）、模型列表（路由/匿名资格/判断来源） | ✅ |
| JSON 结构化日志（仅 stdout） | ✅ |

配置**只来自环境变量**：没有配置文件，WebUI 不能修改设置。修改设置请编辑 `OPENCODE2API_*` 变量（或 `.env`）后重启。

**云函数友好**：不写任何文件、没有后台定时器。所有运行时状态（模型目录、可用性记录、用量计数）都保存在内存中，随实例销毁而消失；模型发现在首个请求时按需执行（每个刷新窗口一次），探测只通过 API 手动触发。

未移植（见「与 Go 版的差异」）：Zen/Go 密钥通道、OAuth 登录、WARP、TLS 指纹伪装、SOCKS5/HTTP 代理池。

## 环境要求

- Node.js 20 或更新（使用全局 `fetch`、`crypto`、`node:test`）。

## 快速开始（环境变量）

配置来自 `OPENCODE2API_*` 环境变量。工作目录下的 `.env` 文件会先被读取（真实环境变量优先）；全部变量见 [.env.example](.env.example)。

```bash
cp .env.example .env
# 编辑 .env：设置 OPENCODE2API_SERVER_KEYS（本地密钥，也用于 WebUI 登录）
node server.mjs
```

或直接设置变量（PowerShell）：

```powershell
$env:OPENCODE2API_SERVER_KEYS = "my-local-key"
node server.mjs
```

命令行参数：`-env-file <路径>`（默认 `.env`）、`-listen host:port`。

**单端口提供全部服务**：API（`/v1/*`、`/healthz`）和 WebUI 控制台共用 `OPENCODE2API_LISTEN`。浏览器打开 `http://127.0.0.1:8080/` 进入控制台，客户端 Base URL 设为 `http://127.0.0.1:8080/v1`。

**没有配置文件，WebUI 不能改设置**。控制台只有两个页面：**诊断**（三协议请求测试）和**模型列表**（可路由模型、协议、路由、匿名资格、判断来源、上下文与价格）。所有设置写入接口返回 `403 read_only` 并提示应修改的变量。**WebUI 登录使用任一启用的 `OPENCODE2API_SERVER_KEYS` 密钥**——没有单独的管理员账号密码。不产生任何磁盘文件。

### 主要变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `OPENCODE2API_SERVER_KEYS` | —（必填） | 本地 API 密钥，逗号分隔；也用于 WebUI 登录 |
| `OPENCODE2API_ANONYMOUS` | `true` | 匿名免费通道（唯一上游，不可关闭） |
| `OPENCODE2API_LISTEN` | `127.0.0.1:8080` | API 与 WebUI 共用监听地址 |
| `OPENCODE2API_WEBUI_ENABLED` / `_SESSION_TTL_MINUTES` | `true` / `720` | 同端口管理控制台；登录用 server key |
| `OPENCODE2API_MODELS_ALIASES` / `_PROTOCOLS` | `{}` | JSON 对象 |
| `OPENCODE2API_MODELS_FREE_ONLY` / `_STRIP_FREE_SUFFIX` / `_REFRESH_SECONDS` | `false` / `false` / `300` | 模型过滤与发现 |
| `OPENCODE2API_REASONING_EFFORT` / `_EFFORT_BY_MODEL` | 未设置 | 运维思考档位覆盖（按模型为 JSON 映射） |
| `OPENCODE2API_RETRY_STREAM_RESUME_ENABLED` / `_MAX_ATTEMPTS` / `_TIMEOUT` | `false` / `1` / `60` | 匿名 Chat 文本流续传 |
| `OPENCODE2API_MODELS_ACTIVE_PROBES` | `false` | 免费模型合成探测（消耗额度） |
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

- **只有匿名免费通道。** Zen/Go 密钥通道、OAuth 登录（设备码流程与连接注入）、`prefer` 优先级和按 key 冷却全部移除；付费模型返回 410。免费通道按公网 IP 限额，429 后本实例会临时熔断匿名通道。
- **没有 WARP、TLS 指纹伪装和代理池。** Node 版使用 Node 标准 TLS 栈直连。对真实上游的验证表明匿名通道接受普通 Node `fetch` 握手。
- **没有轮换分组、额度面板、API Key 管理页和接入指南页。** 控制台精简为诊断与模型列表两页；模型别名（`OPENCODE2API_MODELS_ALIASES`）仍可用于自定义名称。
- **没有配置文件，WebUI 不能改设置。** Go 版持久化配置文件并从控制台编辑；本移植版只通过环境变量配置。模型可用性控制（恢复/手动/探测）保留为 JSON API，请求测试在诊断页可交互，因为它们管理的是运行时状态而非配置。

## 许可证

GPL-3.0-or-later，与上游项目一致。见 [LICENSE](LICENSE)。
