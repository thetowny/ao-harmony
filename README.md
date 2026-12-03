# AO Harmony (`ao-harmony`)

**A self-hosted HarmonyOS NEXT & Web mobile client for [Agent Orchestrator](https://github.com/OrchestratorInc/agent-orchestrator), complete with a native ArkUI shell and a zero-dependency Huawei Push Kit v3 offline push relay.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Web Stack](https://img.shields.io/badge/Web-React%2019%20%2B%20TypeScript%20%2B%20Vite-61dafb)](web/)
[![HarmonyOS NEXT](https://img.shields.io/badge/HarmonyOS%20NEXT-ArkTS%20%2F%20API%2012--26-0a59f7)](harmony/)
[![Push Relay](https://img.shields.io/badge/Sidecar-Node.js%2022%2B%20Zero--Deps-339933)](sidecar/push-relay/)

Repository: [https://github.com/thetowny/ao-harmony](https://github.com/thetowny/ao-harmony)

> **Zero server modification**: `ao-harmony` connects exclusively to the official Orchestrator **Connect Mobile** listener (LAN `:3011`, Tailscale, Cloudflare Tunnel, or custom HTTPS reverse proxy) using the documented mobile pairing protocol and device bearer tokens (`aod_*`).

---

## 中文导读 / Chinese Quick Guide

`ao-harmony` 是面向 **Agent Orchestrator（AO）自托管本地守护进程**的 **HarmonyOS NEXT 鸿蒙原生壳 + Web 客户端 + PC 本地离线推送中继（Sidecar）** 完整开源实现：

- **零重写双端架构**：`web/` 业务层通过统一的 `PlatformBridge` 屏蔽运行环境差异——在手机/桌面浏览器里经同源反代运行，在 HarmonyOS NEXT 真机 `.hap` 壳内通过 ArkTS `javaScriptProxy + WebMessagePort` 直连原生网络、HUKS/AssetStore 安全存储、ScanKit 扫码、系统选图/文件、语音识别与 Huawei Push Kit，**免代理零 CORS 直连局域网 HTTP 与任意自定义 HTTPS 外网域名**。
- **零侵入离线推送（`sidecar/push-relay`）**：纯 Node.js 22+ 零外部依赖的本地中继服务，订阅本机 Orchestrator 移动监听的实时通知流与事件流，支持 **华为 Push Kit REST API v3（PS256 JWT）**、局域网零口令无感 Push Token 自动同步（`:3019`）、AI 每轮回复完成推送（`turn_completed`，内置历史回放防误推）、可选飞书/企微/钉钉/通用 HTTPS Webhook 副通道，以及 Windows 无黑窗登录自启脚本。
- **硬性安全护栏**：Web、ArkTS 与 Sidecar 三层独立 fail-closed 硬拦截未鉴权桌面主监听（`127.0.0.1:3001` / `localhost:3001` / `[::1]:3001`）；公网 IP/域名强制 HTTPS；所有个人签名材料（`harmony/.sign/`）与推送凭据（`*.local.json`）严格由 `.gitignore` 隔离。
- **快速导航**：[功能矩阵](#core-feature-matrix) · [总体架构](#architecture) · [安全护栏](#security-guardrails) · [Web & 鸿蒙打包](#quick-start) · [华为 AGC Push Kit 配置](#3-huawei-agc-push-kit-configuration-harmonyos-next) · [PC Push Relay 与自启](#4-pc-local-push-relay-sidecar-sidecarpush-relay) · [测试验证](#testing--verification) · [详细中文设计文档](#documentation--repository-layout)

---

## Why `ao-harmony`?

The official Orchestrator mobile app is built on Expo SDK 57 + React Native 0.86 with ~30 native Expo/RN modules that do not have drop-in equivalents on HarmonyOS NEXT (which does not run Android APKs). Instead of maintaining a fragile RNOH fork, `ao-harmony` implements the full self-hosted mobile workflow against Orchestrator's HTTP, SSE, and `/mux` WebSocket contracts on a single `PlatformBridge` abstraction:

- **Use immediately in any browser** (`web/`) via the built-in same-origin proxy.
- **Package as a native HarmonyOS NEXT `.hap`** (`harmony/`) with direct native transport (no proxy needed), hardware-backed credential storage, QR scanning, voice input, and Push Kit integration — with **zero business-logic rewrite**.
- **Receive lock-screen push alerts when the app is killed** (`sidecar/push-relay/`) without patching the Orchestrator daemon.

---

## Core Feature Matrix

| Domain | Capabilities | Web Mode | HarmonyOS NEXT `.hap` |
|---|---|---|---|
| **Multi-Host Pairing & Failover** | v2 pairing link / QR code / manual pairing (`POST /api/v1/remote-host/devices`), multi-endpoint racing (`LAN → Tailscale → Custom HTTPS → Tunnel → Relay`), automatic endpoint refresh (`GET /api/v1/endpoints`), Wi-Fi ↔ 5G failover | Paste code / manual entry + same-origin proxy | Native ScanKit QR scanner + zero-proxy ArkTS direct transport |
| **Workers & Projects Board** | Multi-host Kanban board (`building` / `validating` / `needs_review` / `ready` / `archive`), search & filter, pin/rename/kill/restore, project details, spawn Worker / delegate Orchestrator | Full support | Full support + native haptics |
| **Real-Time Chat & Approvals** | Streaming SSE conversation timeline (`GET /api/v1/events`), Cloudflare Quick Tunnel 2s polling fallback, Markdown / code highlighting, tool call cards, steer / interrupt / retry, inline tool approval (`.../approvals/{id}/resolve`) & structured user input (`.../inputs/{id}/resolve`), image & file attachments | Full support | Full support + system Photo/Document pickers, CoreSpeechKit voice input, keyboard height avoidance |
| **Interactive Terminal** | Full `@xterm/xterm` PTY over WebSocket `/mux` (session TUI + standalone shell terminals), mobile shortcut bar (`Esc`, `Tab`, `Ctrl`, arrows, `^C`, `^D`, paste) | Via `/__ao_ws__` same-origin WS proxy | Direct native `@ohos.net.webSocket` with `Authorization` header |
| **Workspace Files & Git Diff** | Changed files manifest (committed/staged/unstaged/untracked), directory browser, branch/commit comparison, Unified Diff viewer, inline code review annotations sent directly to the Worker | Full support | Full support |
| **PRs & AO Reviewer** | Cross-host Open/Draft/Merged/Closed PR board, CI status, diff stats, review threads, Squash Merge (with `expectedHeadSha`), trigger/cancel/switch/chat with AO Reviewer | Full support | Full support + system browser links |
| **Artifacts, Usage & Settings** | Multi-format artifact preview (HTML sandbox, Markdown, images/SVG, CSV, code) + version history/restore, usage & limit-window charts, in-app notifications center, light/dark/system theme | Full support | Full support + native ShareKit export & system bar theme sync |
| **Background Offline Push** | Huawei Push Kit v3 (`PS256` JWT) lock-screen notifications with click-to-open deep links (`ao://sessions/<id>?hostId=...`), LAN zero-password Push Token auto-sync, optional `turn_completed` alerts, optional Feishu / WeCom / DingTalk / Generic HTTPS Webhook secondary channel | In-app SSE notifications | Native Push Kit + local NotificationKit + deep-link routing |

> **Scope note**: `ao-harmony` focuses on **local / self-hosted** Orchestrator daemons (LAN HTTP, Tailscale, Cloudflare Tunnel, custom HTTPS reverse proxies). Commercial AO Cloud SaaS-only routes are intentionally out of scope.

---

## Architecture

```text
+-----------------------------------------------------------------------------+
|  web/  (React 19 + TypeScript + Vite 6 + Zustand + TanStack Query + xterm)  |
|  - Single UI & protocol adapter codebase (base: './', HashRouter)           |
|  - All I/O isolated behind src/bridge/types.ts (PlatformBridge)             |
+------------------------------------+----------------------------------------+
                                     |
          +--------------------------+--------------------------+
          | Browser runtime                                     | HarmonyOS NEXT .hap runtime
          v                                                     v
+-----------------------------+                    +-----------------------------------------+
| WebPlatformBridge           |                    | harmony/ (ArkUI Web Native Shell)       |
| - Same-origin proxy         |                    | - Control plane: javaScriptProxy        |
|   (/__ao_proxy__, /__ao_ws__)                    | - Data plane: WebMessagePort (SSE/WS)   |
|   strips Origin/Sec-Fetch-* |                    | - Native HTTP/SSE/WS (no CORS proxy)    |
| - WebCrypto / LocalStorage  |                    | - AssetStore / HUKS secure storage      |
+--------------+--------------+                    | - ScanKit / Pickers / Speech / PushKit  |
               |                                   +--------------------+--------------------+
               |                                                        |
               +---------------------------+----------------------------+
                                           | LAN HTTP (:3011) or Public HTTPS
                                           v
               +--------------------------------------------------------+
               |  Orchestrator Daemon — Connect Mobile Listener (:3011) |
               |  (Authenticated aod_* Bearer; never 127.0.0.1:3001)    |
               +---------------------------+----------------------------+
                                           | SSE (/api/v1/notifications/stream & /api/v1/events)
                                           v
               +--------------------------------------------------------+
               |  sidecar/push-relay/  (Zero-Dependency Node.js 22+)    |
               |  - security.mjs        Fail-closed :3001 & HTTPS guard |
               |  - relay.mjs           Grace window, debounce, dedup,  |
               |                        turn_completed w/ replay guard  |
               |  - huaweiPush.mjs      Huawei Push Kit v3 (PS256 JWT)  |
               |  - tokenSyncServer.mjs LAN token auto-sync (:3019)     |
               |  - webhookNotifier.mjs Optional Feishu/WeCom/DingTalk  |
               +---------------------------+----------------------------+
                                           | HTTPS (push-api.cloud.huawei.com)
                                           v
                            HarmonyOS NEXT Lock-Screen Push
                         (tap -> ao://sessions/<id>?hostId=...)
```

---

## Security Guardrails

1. **Unauthenticated primary listener is hard-blocked everywhere**:
   - `127.0.0.1:3001`, `localhost:3001`, `[::1]:3001`, `127.x.x.x:3001`, `0.0.0.0:3001`, IPv4-mapped IPv6 variants, and non-IP hostnames targeting port `3001` are fail-closed blocked across **all three layers**: Web (`web/src/api/security.ts` & `aoProxyCore.mjs`), HarmonyOS ArkTS (`harmony/entry/src/main/ets/bridge/SecurityGuard.ets`), and Sidecar (`sidecar/push-relay/src/security.mjs`), with automatic 3xx redirects disabled.
2. **Public endpoints require HTTPS/WSS**:
   - Plaintext HTTP/WS is permitted only for trusted private networks (RFC1918 LAN, Tailscale/CGNAT `100.64.0.0/10`, link-local, IPv6 ULA) and non-3001 loopback. Public IPs and domains fail closed unless TLS is enabled.
3. **Anonymous identity verification & host drift protection**:
   - Before sending any pairing code or `aod_*` Bearer token, clients call unauthenticated `GET /api/v1/identity` to verify `apiVersion === 1` and `hostId`. All authenticated requests attach `X-AO-Expected-Host-ID` so DHCP IP reassignment immediately aborts (`421`) rather than leaking tokens.
4. **Strict credential isolation & log redaction**:
   - Signing material (`harmony/.sign/`, `*.p12`, `*.cer`, `*.p7b`, `*.csr`) and local sidecar secrets (`*.local.json`, `service-account*.json`, `*.pem`, `*.key`) are gitignored at both root and module levels.
   - Sidecar writes credentials atomically into user-private directories (`%LOCALAPPDATA%\ao-harmony-push-relay\` on Windows with verified `icacls` DACL lockdown; `~/.config/ao-harmony-push-relay/` with `0600` on POSIX) and redacts all `aod_*` tokens, private keys, JWTs, Push Tokens, and Webhook URLs from logs.
5. **4-gate zero-extra-password LAN Token Sync**:
   - `tokenSyncServer.mjs` (`0.0.0.0:3019`, hard-blocks `:3001`) enforces private-IP source filtering, per-IP rate limiting (15 req/min), a 4096 B body cap, exact `hostId` matching, and live Bearer verification against the local Orchestrator mobile listener before atomically persisting a phone's Push Token.

---

## Quick Start

### Prerequisites

- **Orchestrator Desktop / Daemon** with **Connect Mobile** enabled (default LAN listener port `:3011`, e.g. `http://192.168.1.100:3011`, or a public HTTPS tunnel/reverse proxy).
- **Node.js 22+** (required for `sidecar/push-relay/` built-in `fetch` / `node:crypto` / `node --test`, and recommended for `web/`).
- **DevEco Studio** (tested with `26.0.1.450`, HarmonyOS SDK API 12–26) for building and signing the `.hap`.

### 1. Run or Build the Web Client (`web/`)

```bash
cd web
npm ci

# Local development server (includes same-origin /__ao_proxy__ and /__ao_ws__)
npm run dev

# Production static build (outputs web/dist/ with relative ./assets/ paths)
npm run build

# Optional standalone production preview with same-origin proxy
npm run preview
```

Open the URL in a desktop or mobile browser on the same network, enter your Orchestrator mobile listener address (e.g. `http://192.168.1.100:3011` or `https://ao.example.com`), and pair using a one-time pairing code from Orchestrator's **Connect Mobile** panel.

### 2. Build the HarmonyOS NEXT `.hap` Shell (`harmony/`)

1. **Build and sync the static Web bundle into HarmonyOS `rawfile`**:
   ```bash
   cd web && npm ci && npm run build && cd ..
   node scripts/sync-web-to-harmony.mjs
   ```
   This cleanly populates `harmony/entry/src/main/resources/rawfile/web/` (gitignored).

2. **Open `harmony/` in DevEco Studio** (do not open the repository root):
   - For quick personal installation without Push Kit: sign in with your Huawei Developer account, go to **File → Project Structure → Project → Signing Configs**, enable **Automatically generate signature**, connect your HarmonyOS NEXT device with USB debugging enabled, and click **Run**.
   - Or build from the command line (see [`docs/08-M3环境与打包指引.md`](docs/08-M3环境与打包指引.md)):
     ```bash
     cd harmony
     ohpm install --all
     hvigorw assembleHap --mode module -p product=default -p buildMode=debug --no-daemon
     ```
   - Install a signed `.hap` via `hdc`:
     ```bash
     hdc install -r harmony/entry/build/default/outputs/default/entry-default-signed.hap
     ```

### 3. Huawei AGC Push Kit Configuration (HarmonyOS NEXT)

The open-source repository ships with the generic bundle name `com.ao.harmony` (`versionCode: 1000000`) and **no hardcoded personal `client_id`**. When Push Kit is unconfigured, the app runs normally and shows a structured setup guide in **Settings → Offline Push (Huawei Push Kit)**.

To enable real lock-screen Huawei Push Kit delivery on your own device:

1. **Generate manual debug signing material (PowerShell helper on Windows)**:
   ```powershell
   # Preview detected DevEco Studio toolchain, connected device UDID, and AGC checklist (zero writes)
   powershell -ExecutionPolicy Bypass -File .\scripts\prepare-agc-signing.ps1 -DryRun

   # Generate ECDSA P-256 .p12 keystore and .csr in gitignored harmony/.sign/
   powershell -ExecutionPolicy Bypass -File .\scripts\prepare-agc-signing.ps1
   ```
   After downloading your debug certificate `.cer` from AppGallery Connect into `harmony/.sign/`, verify its public key matches your `.p12` and print the authoritative SHA-256 fingerprint:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\prepare-agc-signing.ps1 -DryRun -CertPath .\harmony\.sign\debug.cer
   ```

2. **Configure your private bundle name in [`harmony/AppScope/app.json5`](harmony/AppScope/app.json5)**:
   - Register a unique HarmonyOS app in [AppGallery Connect (AGC)](https://developer.huawei.com/consumer/cn/service/josp/agc/index.html) with your own private reverse-domain bundle name (e.g. `com.<your-namespace>.aoharmony`), enable **Push Kit**, upload your debug certificate SHA-256 fingerprint, and bind your device UDID in a Debug Profile (`.p7b`).
   - Update `app.bundleName` in `harmony/AppScope/app.json5` locally (do **not** commit personal identifiers):
     ```json5
     {
       "app": {
         "bundleName": "com.<your-namespace>.aoharmony",
         "vendor": "ao",
         "versionCode": 1000001, // Increment versionCode whenever you change signing certificates
         "versionName": "0.1.0"
       }
     }
     ```

3. **Add your literal AGC `client_id` in [`harmony/entry/src/main/module.json5`](harmony/entry/src/main/module.json5)**:
   - Inside `module.metadata` (lines 18–31, right after `network_security_config`), add your numeric AGC **Client ID** as a **literal string** (Huawei Push Kit rejects `$string:` resource references):
     ```json5
     "metadata": [
       {
         "name": "network_security_config",
         "resource": "$profile:network_config"
       },
       {
         "name": "client_id",
         "value": "<YOUR_AGC_CLIENT_ID>"
       }
     ],
     ```
   - Configure manual signing in DevEco Studio (**Project Structure → Signing Configs**) with your `.p12`, `.cer`, and `.p7b`, rebuild, and reinstall with `hdc install -r`.

### 4. PC Local Push Relay Sidecar (`sidecar/push-relay/`)

The push relay requires **Node.js 22+** and **zero `npm install`**. See [`sidecar/push-relay/README.md`](sidecar/push-relay/README.md) for the complete reference.

1. **Download your AGC Service Account Key JSON**:
   - In AGC / Huawei Developer Console → **Credentials → Service Account Keys**, create a service account key JSON containing `project_id`, `key_id`, `private_key`, and `sub_account`.
   - Save it to `%LOCALAPPDATA%\ao-harmony-push-relay\service-account.local.json` (Windows) or `~/.config/ao-harmony-push-relay/service-account.local.json` (macOS/Linux).

2. **Pair the sidecar with your local Orchestrator mobile listener**:
   ```bash
   cd sidecar/push-relay
   node src/cli.mjs pair --base-url http://192.168.1.100:3011 --code <ONE_TIME_PAIRING_CODE>
   ```
   This verifies `GET /api/v1/identity`, exchanges the pairing code for a dedicated `aod_*` token, and atomically writes `config.local.json` into your user-private config directory (template: [`sidecar/push-relay/config.example.json`](sidecar/push-relay/config.example.json)).

3. **Start the relay & auto-sync your phone's Push Token**:
   ```bash
   node src/cli.mjs start
   ```
   - By default, the sidecar starts a LAN-only Token Sync endpoint on `http://0.0.0.0:3019` (`--token-sync-port` to customize, `--no-token-sync` to disable; port `3001` is hard-blocked).
   - Simply open `ao-harmony` on your HarmonyOS NEXT phone on the same LAN: once connected to the host, the app automatically registers its Huawei Push Token with the sidecar using its existing paired Bearer token (zero manual copy, hot-activated immediately). When connected over an external tunnel, manual copy remains available in **Settings**.
   - Optional: enable `"notifyOnTurnComplete": true` under `filter` in `config.local.json` to receive alerts whenever an agent finishes a reply turn, or enable `webhook` for parallel Feishu / WeCom / DingTalk / Generic HTTPS alerting.

4. **Send an end-to-end test notification**:
   ```bash
   node src/cli.mjs test-push --title "[ao-harmony] Test Push" --body "Tap to open AO Harmony"
   ```

5. **Windows hidden-window logon auto-start**:
   ```powershell
   cd sidecar/push-relay

   # Preview the Scheduled Task configuration (Dry-Run by default; modifies nothing)
   powershell -ExecutionPolicy Bypass -File .\scripts\install-startup-task.ps1

   # Register the hidden-window logon task (uses wscript.exe + scripts/run-hidden.vbs)
   powershell -ExecutionPolicy Bypass -File .\scripts\install-startup-task.ps1 -Register
   Start-ScheduledTask -TaskName "AO-Harmony-Push-Relay"

   # Remove the task later if desired
   powershell -ExecutionPolicy Bypass -File .\scripts\install-startup-task.ps1 -Unregister
   ```

---

## Testing & Verification

All automated tests run locally with zero external network calls:

```bash
# 1. Push Relay Sidecar tests (Node.js 22+ built-in test runner, zero deps)
cd sidecar/push-relay
node --test test/*.test.mjs

# 2. Web client unit/integration tests, TypeScript check & production build
cd ../../web
npm ci
npm test
npm run typecheck
npm run build
```

You can also validate live Orchestrator mobile listener contract compatibility (read-only by default, with built-in `:3001` hard-blocking):

```bash
node scripts/verify-m0-contract.mjs --base-url http://192.168.1.100:3011 --probe
```

---

## Documentation & Repository Layout

```text
ao-harmony/
├── web/                        # React 19 + TypeScript + Vite static mobile web client
├── harmony/                    # HarmonyOS NEXT ArkUI Web shell & native ArkTS bridges
├── sidecar/push-relay/         # Zero-dependency Node.js 22+ Huawei Push Kit v3 & Webhook relay
├── scripts/
│   ├── sync-web-to-harmony.mjs # Sync web/dist/ -> harmony rawfile with integrity checks
│   ├── prepare-agc-signing.ps1 # Windows helper for AGC ECDSA P-256 keystore/CSR/UDID/.cer check
│   └── verify-m0-contract.mjs  # Read-only Orchestrator mobile listener contract probe
└── docs/                       # Architecture, API parity & packaging documentation (Chinese)
    ├── 01-可行性调研.md
    ├── 02-接口清单.md
    ├── 03-路线对比.md
    ├── 04-风险与待定.md
    ├── 05-官方功能全量对标清单.md
    ├── 06-前端与桥接架构设计.md
    ├── 07-M0接口实测报告.md
    ├── 08-M3环境与打包指引.md
    └── openapi-2026-11.yaml    # Reference OpenAPI 3.1.0 snapshot (346 paths)
```

---

## Acknowledgments & License

- Built for [Agent Orchestrator](https://github.com/OrchestratorInc/agent-orchestrator) (`OrchestratorInc/agent-orchestrator`) using its Connect Mobile HTTP, SSE, and `/mux` WebSocket interfaces.
- Licensed under the [MIT License](LICENSE).
