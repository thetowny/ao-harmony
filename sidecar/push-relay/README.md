# AO 鸿蒙客户端本地推送中继服务（`sidecar/push-relay`）

零侵入、零多余外部依赖（纯 Node.js 22+ 原生 ESM）的 PC 本地推送中继 Sidecar：订阅本机 Orchestrator 移动监听的实时通知与事件流，经**匿名身份预核验 + 桌前防打扰宽限 + 会话合并防抖 + 有界 LRU 去重 + 待投递持久化恢复**后，通过 **华为 Push Kit REST API v3（PS256 JWT）** 直推鸿蒙真机，并预留可选 **飞书 / 企业微信 / 钉钉 / 通用 HTTPS Webhook** 副通道。

---

## 1. 架构与安全红线

```text
Orchestrator 移动监听 (如 http://192.168.1.100:3011，或公网 HTTPS 端点，需专属 aod_* 令牌)
  ├── GET /api/v1/identity                       (匿名预核验 apiVersion===1 与 hostId)
  ├── GET /api/v1/notifications/stream           (SSE 实时通知流，校验 text/event-stream)
  ├── GET /api/v1/events?after=<cursor>          (SSE 主事件流 + Last-Event-ID + X-AO-Event-After)
  └── GET /api/v1/notifications?status=unresolved (分页 nextCursor 断线/宽限复查补偿)
        │
        ▼
  ao-push-sidecar (sidecar/push-relay，纯 Node.js 22+)
  ├── [security.mjs]       Fail-closed 拦截全部回环/通配/映射 IPv6 及任意域名的 :3001；
  │                        公网 IP/域名强制 HTTPS；Push Kit 仅放行 https://push-api.cloud.huawei.com/；
  │                        全日志严格脱敏（Webhook 仅记 provider/origin，机密 URL 整串替换）
  ├── [relay.mjs]          匿名身份预检 + 401/403/421 停流 + 429 Retry-After 共享冷却 +
  │                        事件白名单 + 3 秒宽限版本化复查 + 10 秒会话合并 + 分通道持久去重重试 +
  │                        2 MiB 帧上限/跨块 CRLF 解析 + 单飞合并落盘
  ├── [huaweiPush.mjs]     主通道：PS256 (RSA-PSS + SHA-256, saltLength=32) 固定官方 aud 与 1h 有效期 +
  │                        50 分钟缓存 + 80200005/80200003 过期自动重签重试 1 次 + 三态分批汇总 + setPushTokens 热更新
  ├── [tokenSyncServer.mjs] 局域网无感 Token 同步口（默认 0.0.0.0:3019，严禁 :3001）：
  │                        私网/回环源 IP 门禁 + IP 限流 (15/min) + 4096 B 上限 + hostId 精确匹配 +
  │                        零额外口令（调用本机 Orchestrator Bearer 鉴权）+ 原子落盘与华为通道热激活
  └── [webhookNotifier.mjs] 可选副通道：飞书 / 企微 / 钉钉（严格 JSON+业务码）/ 通用 HTTPS（默认关闭）
        │
        ▼
  华为 Push Cloud -> HarmonyOS NEXT 手机
    点击通知 -> clickAction (ao://sessions/<id>?hostId=... 或 ao://prs/<num>?hostId=...&sessionId=...&prUrl=...)
             -> EntryAbility -> App.tsx 按来源 hostId 校验后直达对应会话/PR/审批页
```

### 硬性安全约束

1. **绝不触碰 `127.0.0.1:3001`（零 DNS 间隙）**：`src/security.mjs` 在所有出站入口直接 fail-closed 拦截全部回环/通配/IPv4 映射 IPv6 地址及**全部非 IP 域名**的 `3001` 端口（不依赖拨号前 DNS 预查放行），且所有 HTTP 请求禁用自动 3xx 重定向。
2. **公网默认强制 HTTPS**：公网 IP 与非 `localhost` 域名在承载配对码/Bearer 令牌的所有入口均要求 HTTPS；仅可信局域网私有 IP（RFC1918、Tailscale `100.64.0.0/10`、链路本地、IPv6 ULA）与非 3001 本机回环允许明文 HTTP。
3. **凭据发送前匿名核验主机身份**：`pair`、`start` 及每次重连发送 `Bearer` 前均先执行匿名 `GET /api/v1/identity`，校验 `apiVersion === 1` 与持久化 `hostId` 一致，不匹配立即停发凭据并告警（拦截 DHCP 换机与端点错绑）。
4. **仅允许官方 HTTPS 推送域名与固定 JWT 契约**：`HuaweiPushClient` 强制校验目标 URL 为 `https://push-api.cloud.huawei.com/v3/<projectId>/messages:send`（443 端口），签发固定官方 `aud = https://oauth-login.cloud.huawei.com/oauth2/v3/token` 与 3600 秒有效期，拒绝非官方 `token_uri` 覆盖。
5. **私有目录隔离与日志严格脱敏**：
   - 真实配置默认保存在当前用户私有目录：Windows 为 `%LOCALAPPDATA%\ao-harmony-push-relay\config.local.json`，POSIX 为 `~/.config/ao-harmony-push-relay/config.local.json`（可用 `AO_PUSH_RELAY_HOME` 或 `--config .local/config.local.json` 自定义）；模板文件位于 `sidecar/push-relay/config.example.json`，CLI 严禁向示例模板、已跟踪文件或仓库内未被 `.gitignore` 忽略的路径写入真实凭据。
   - 写入配置采用同目录独占受限临时文件 + 原子 `rename`（POSIX 强制 `chmod 0600`；Windows 先建立并收紧独占私有暂存目录与空文件 DACL，通过 `icacls /save` 读回核验有效 DACL 仅允许当前用户/SYSTEM/Administrators、拒绝 Users/Everyone/Authenticated Users 等宽泛主体后才写入明文并原子替换，任一步失败均中止并保留旧配置）。
   - 全量日志绝不输出 `aod_*` 设备令牌、`private_key`、JWT 原文、完整 Push Token 或 Webhook 路径/查询凭据；Webhook 日志仅输出 `provider` 与 `origin`，已登记机密 URL 整串替换为 `[REDACTED_WEBHOOK_URL]`。
   - `.local/`、`config.local.json`、`state.local.json`、`*.local.json`、`service-account*.json`、`*.pem`、`*.key`、`*.p8` 均已在两级 `.gitignore` 中忽略。

---

## 2. 从 AGC 开通到真机联调完整步骤

### 前置条件

- Node.js **22.0.0+**（使用内置 `node:crypto`、`fetch`、`node --test`，无需 `npm install`）
- 本机 Orchestrator 已启用移动监听（如 `http://192.168.1.100:3011`）
- 已实名认证的华为开发者账号（AGC 个人调试签名即可，无需上架 AppGallery）

### Step 1：在 AGC 开通 Push Kit 并下载服务账号密钥 JSON

1. 登录 [AppGallery Connect (AGC)](https://developer.huawei.com/consumer/cn/service/josp/agc/index.html)，创建或进入你的私有包名 HarmonyOS 应用（记录 `Project ID` 与 `Client ID`）。
2. 在「项目设置 → API 管理」和「增长 → 推送服务」中开启 **Push Kit**，确保手动调试证书公钥 SHA-256 指纹已登记并生效（约需 10 分钟；更换签名后需递增 `harmony/AppScope/app.json5` 中的 `versionCode` 重装）。
3. 前往「华为开发者联盟 / AGC → 凭据 → 服务账号密钥」，创建服务账号并下载 JSON 密钥文件（必须包含 `project_id`、`key_id`、`private_key`、`sub_account` 四个字段）。
4. 将下载的 JSON 保存到用户私有目录 `%LOCALAPPDATA%\ao-harmony-push-relay\service-account.local.json`（或仓库内被忽略的 `sidecar/push-relay/.local/service-account.local.json`）。

### Step 2：局域网无感自动同步手机 Push Token（免手动复制）

1. 在 HarmonyOS NEXT 手机上打开 `ao-harmony`，只需保持手机与 PC 在同一局域网并开启系统通知权限。
2. Sidecar 通过 `node src/cli.mjs start` 启动后，默认自动开启局域网 Token 同步口 `http://0.0.0.0:3019`（可通过 `tokenSync` 配置节、CLI `--token-sync-port <PORT>` 覆盖，或 `--no-token-sync` 关闭；**硬拦截严禁配置为 `3001`**）：
   - `GET /api/v1/push-relay/health`：轻量健康探测，仅返回 `{ ok: true, hostId }`；
   - `POST /api/v1/push-relay/register`：手机端连接主机就绪后自动静默上报 `hostId` 与 `pushToken`，也可在「设置 → 离线推送（Huawei Push Kit）」点击「获取 Push Token / 刷新状态」立即强制重同步。
3. **四重安全门禁（零额外密码）**：
   - **私网来源限制**：仅允许 RFC1918 / IPv6 ULA / `fe80::/10` / 链路本地 / CGNAT / 回环来源（含 `::ffff:` 映射），公网来源直接 `403`；
   - **请求边界与限流**：固定精确路径匹配、请求体严格 `<= 4096 B`、按来源 IP 限流每分钟最多 `15` 次（超限 `429`）；
   - **载荷强校验**：`hostId` 必须与本机 Sidecar 绑定的 `hostId` 精确一致，`pushToken` 须为 `20~512` 位可打印无空白 ASCII；
   - **零额外口令强鉴权**：提取客户端已配对的 `Authorization: Bearer <deviceToken>`，由 Sidecar 向本机已验证的 Orchestrator 移动监听（`GET /api/v1/notifications?limit=1`，3 秒超时、禁止重定向、绝不碰 `:3001`）校验，仅当返回 `200 OK` 时才放行；验证通过后自动去重合并（上限 20 条）、沿用写前 Windows ACL 核验原子写入 `config.local.json`，并立即热更新/热激活内存中的华为 Push 通道（无需重启 Sidecar），响应绝不回显完整 Token。
4. 若手机当前通过外网公网隧道连接，客户端绝不通过明文 HTTP 发送 Bearer，将自动跳过并保留设置页「复制 Push Token」手动兜底。

### Step 3：配对签发专属 `aod_*` 设备令牌

在 Orchestrator 桌面端「Connect Mobile」生成一个一次性配对码，在 `sidecar/push-relay` 目录运行：

```powershell
cd sidecar/push-relay

# 推荐：写入默认用户私有目录 %LOCALAPPDATA%\ao-harmony-push-relay\config.local.json
# 支持环境变量 $env:AO_PAIRING_CODE 避免配对码进入命令历史
node src/cli.mjs pair --base-url http://192.168.1.100:3011 --code <一次性配对码>

# 如需放在仓库内隔离目录（整目录 .local/ 已被 .gitignore 忽略）：
node src/cli.mjs pair --base-url http://192.168.1.100:3011 --code <一次性配对码> --config .local\config.local.json
```

命令会自动完成：
1. Fail-closed 校验 `--base-url` 不命中 `:3001` 红线且符合公网 HTTPS 策略；
2. **先预检并解析本地配置文件与可写目录**（拒绝模板文件、损坏 JSON 直接中止，绝不白白消耗一次性配对码）；
3. 匿名请求 `GET /api/v1/identity` 核验 `apiVersion === 1` 与 `hostId`；
4. 调用 `POST /api/v1/remote-host/devices`（设备名默认 `ao-push-sidecar`）换取专属 `aod_*` 令牌并核对回包 `hostId` 一致；
5. 原子写入用户私有配置文件（脱敏打印摘要；模板见 `config.example.json`，切勿直接向模板写入凭据）。

随后打开私有 `config.local.json`，填入：
- `huaweiPush.serviceAccountPath`：指向 `"./service-account.local.json"`（相对当前配置文件目录）
- `huaweiPush.pushTokens`：填入 Step 2 复制的手机 Push Token 数组
- `huaweiPush.category`：默认 `"MARKETING"`（若后续获批自分类权益，可改为 `"IM"` / `"WORK"` / `"DEVICE_REMINDER"`）
- `huaweiPush.testMessage`：个人调试阶段保持 `true`（每项目每日 1000 条免费测试配额，免受正式营销消息 2~5 条/日频控）

### Step 4：发送测试通知直达手机

```powershell
node src/cli.mjs test-push
# 或指定会话深链：
node src/cli.mjs test-push --session ao-harmony-28 --title "[ao-harmony] 审批测试" --body "点击应直达会话页面"
```

回执保留三态（`success` / `partial_success` / `failed`）：部分设备失败时不会洗白为成功，CLI 会输出失败数与脱敏设备标识并返回非零退出码 `1`。

#### 常见华为 Push Kit v3 回执码诊断

| 回执码 | 含义 | 排查建议 |
|---|---|---|
| `80000000` | 推送全部投递成功 | 检查手机系统通知栏；若为静默折叠，说明当前 `category=MARKETING` 且未获批自分类权益（可同时开启下方可选 Webhook 副通道强响铃） |
| `80100000` | 部分成功（部分 Token 非法/失效） | 查看回执中的 `failedCount` 与 `failedMaskedTokens`，替换失效手机 Token；不会重试已成功设备 |
| `80300007` | 全部 Push Token 无效/失效 | 重新在手机端设置页获取最新 Push Token 并更新配置文件 |
| `80300010` | 单次请求 Token 数量超限 | 缩小单批目标 Token 数量（非每日配额问题） |
| `80300029` | 测试消息请求过于频繁（流控限频） | 服务自动保留待投递任务并按流控退避稍后重试；可适当调大 `sessionDebounceMs` 降低推送频次 |
| `256` / `80300015` | 测试消息当日配额超限 | 次日自动恢复，或调大 `sessionDebounceMs` 减少频次，或申请正式自分类权益 |
| `80300030` | 测试消息单次 Token 数超限（>10） | 服务在 `testMessage=true` 下已自动按 10 个分批，请确认请求参数未被篡改 |
| `80200001` | JWT 鉴权失败 | 核对服务账号 JSON 的 `key_id`、`sub_account`、`private_key` 与项目一致（本服务强制使用 `PS256` 与官方 `aud`） |
| `80200005`（兼容 `80200003`） | Bearer JWT 已过期 | 检查 PC 本机系统时间是否同步（服务会自动清空 50 分钟 JWT 缓存并重签重试 1 次） |
| `80300002` | 缺少推送权限 | 检查 AGC 中 Push Kit 与服务账号权限是否已开通 |
| 端侧 `1000900010` / `1000900012` | 端侧身份/权益未激活 | 核对 `module.json5` 硬编码 `client_id`、AGC 公钥 SHA-256 指纹生效时间及递增 `versionCode` 重装 |

### Step 5：启动中继服务（前台运行 / Windows 无黑窗登录自启）

前台运行（提前注册 `Ctrl+C` / `SIGTERM` 优雅退出，立即中断退避并排空在途任务后落盘；支持 `--log-file <PATH>` 将脱敏日志写入私有日志文件）：

```powershell
node src/cli.mjs start
```

如需配置 Windows 登录无黑窗隐藏后台自动启动（默认使用 `wscript.exe` + `scripts/run-hidden.vbs` 启动并将脱敏日志写入 `%LOCALAPPDATA%\ao-harmony-push-relay\relay.log`，支持 `-Visible` 切换控制台窗口），可先预览命令（默认 Dry-Run，不修改系统）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-startup-task.ps1
```

确认无误后再显式加 `-Register` 注册（立即后台拉起：`Start-ScheduledTask -TaskName "AO-Harmony-Push-Relay"`；如需卸载加 `-Unregister`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-startup-task.ps1 -Register
Start-ScheduledTask -TaskName "AO-Harmony-Push-Relay"
```

### Step 6（可选）：开启飞书 / 企业微信 / 钉钉 / 通用 HTTPS 强响铃副通道

若个人未上架包在华为侧表现为 `MARKETING` 静默通知，希望获得 100% 锁屏响铃/振动提醒，只需在私有 `config.local.json` 中开启 `webhook` 并填入一行 HTTPS 机器人地址即可双通道并行：

```json
"webhook": {
  "enabled": true,
  "provider": "auto",
  "url": "https://open.feishu.cn/open-apis/bot/v2/hook/<YOUR_HOOK_ID>",
  "secret": "",
  "openBridgeBaseUrl": ""
}
```

- `provider: "auto"` 会根据域名自动识别飞书（`open.feishu.cn`）、企业微信（`qyapi.weixin.qq.com`）或钉钉（`oapi.dingtalk.com`），其他 HTTPS 地址归为 `generic`。
- 已知服务商（飞书/企微/钉钉）严格要求响应为合法 JSON 且返回明确业务成功码（`code===0`/`StatusCode===0`/`errcode===0`）；`generic` 保留 HTTP 2xx 语义。
- 日志仅记录 `provider` 与 `origin`，绝不输出路径、查询参数或片段。
- 可用 `node src/cli.mjs test-push --webhook` 同时测试主副通道。

---

## 3. 事件过滤、每轮回复完成推送、防打扰与可靠性机制

配置位于私有 `config.local.json` 的 `filter` 与 `relay` 节（模板见 `config.example.json`）：

- **事件白名单（`filter.events` / 兼容旧版 `relay.eventWhitelist`）**：默认 `["needs_input", "ready_to_merge", "review_changes_requested"]`，可按需追加 `turn_completed`、`review_completed`、`pr_merged`、`pr_closed_unmerged`。
- **AI 每轮回复完成推送（`filter.notifyOnTurnComplete`，示例模板默认 `false`，按需设为 `true` 或在 `filter.events` 中加入 `"turn_completed"`）**：
  - 订阅 `/api/v1/events` 的 `session_updated`（及明确回合完成事件），在有界 LRU 会话状态表（默认上限 `500`，`relay.sessionStateMaxEntries`）中精确追踪各会话活跃状态。
  - **仅当真实观测到活跃/工作中（`active` / `working` / `running` / `streaming`）→ 完成/空闲（`idle` / `waiting` / `completed`）**或明确回合完成事件时，才生成 `type: "turn_completed"`（中文标签「回复已完成」）通知：
    - 标题：`[<projectId 或 AO>] <会话名> 回复已完成`
    - 内容：固定简洁安全文案 `Agent 已完成本轮回复，点击查看详情`（绝不将敏感或超长原文塞入锁屏通知）
    - 路由：`ao://sessions/<sessionId>?hostId=<hostId>`（直达该会话对话页）
  - **严格防误触与防刷屏**：启动初始快照、原本处于 `idle` 的会话、`exited` / `isTerminated` 终止状态绝不误推；若同一会话短时间（`sessionDebounceMs`）内已有更高优 `needs_input` 通知入队或已推，自动抑制重复打扰；完整复用持久化队列、去重、`quietHours`、Huawei Push Kit v3 主通道与可选 Webhook 副通道。
- **3 秒桌前宽限与并发有序复查（`graceMs: 3000`）**：复查期间保留带版本与状态的条目，解决事件按 `notificationId` → `requestId` → `sessionId+type`（仅前两者均缺失时）严格匹配并留下取消墓碑，避免同会话并发审批误杀与过期回包复活；同时到期项共享一次单飞未解决分页快照。
- **分页未解决补偿（`nextCursor`）**：按 `nextCursor` 翻页拉取完整未解决列表（默认上限 20 页）；分页未完整或请求失败时保持未知状态，绝不因缺失而撤销待处理项。
- **10 秒会话合并防抖（`sessionDebounceMs: 10000`）**：同一会话 10 秒内连续触发多条动态时合并为 1 条摘要通知。
- **待投递持久化与分通道去重重试**：收到事件先与游标同批原子写入 `pendingDeliveries`，仅在目标通道真实投递成功后才写入对应通道去重与全局去重并移除待投递项；可重试失败按指数退避重试，重启后自动恢复且绝不向已成功通道重复发送。
- **单飞合并状态落盘**：同一时刻仅 1 个写盘在途，高频游标变更合并为最新一致快照，`stop()` 等待最终落盘。
- **鉴权停流、429 冷却与协议边界**：遇 `401`/`403`/`421` 或匿名身份不匹配立即同时停止双流与补偿并提示重新配对；遇 `429` 按 `Retry-After`（秒或 HTTP-date）在双流与补偿间共享冷却；SSE 严格校验 `text/event-stream`、`X-AO-Event-After` 游标头、2 MiB 单帧/未解析缓冲上限及跨块 CRLF。

---

## 4. 单元测试

全部单元测试基于 Node.js 内置 `node --test` 运行，零外网调用、零多余依赖：

```powershell
cd sidecar/push-relay
npm test
# 或
node --test test/*.test.mjs
```
