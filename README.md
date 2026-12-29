# GenPiChong AI Platform v2

<p align="center">
  <strong>Zero-Dependency Multi-Agent Orchestration Workbench</strong><br/>
  Run Claude Code, Codex, Grok, Antigravity, Gemini, DeepSeek &amp; MiniMax together in one subscription-first workspace.
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/dlyuanyang1975-png/genpichong-ai-platform/actions/workflows/ci.yml"><img src="https://github.com/dlyuanyang1975-png/genpichong-ai-platform/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white" alt="Node.js 24+">
  <img src="https://img.shields.io/badge/Dependencies-0-brightgreen" alt="Zero Dependencies">
  <img src="https://img.shields.io/badge/Languages-12-orange" alt="12 Languages">
</p>

---

## Live Preview & Screenshots

<p align="center">
  <img src="./docs/media/demo.gif" alt="GenPiChong AI Platform live demo: multi-agent switching, direct handoff, and mascot easter egg" width="900" />
  <br/>
  <em>Live Demo: Switching between Codex, Grok, Antigravity &amp; Claude Code · Direct Handoff · Built-in GenPiChong Web Mascot</em>
</p>

| Multi-Agent Workbench (Official Vendor Logos &amp; Quotas) | Step-Level DAG &amp; Partial Rerun |
| :---: | :---: |
| ![Workbench](./docs/media/workbench-en.png) | ![Steps & Partial Rerun](./docs/media/steps-partial-rerun.png) |

<details>
<summary>🐛 Click to preview Claude Code workspace &amp; GenPiChong mascot crawling out of its border</summary>
<p align="center">
  <img src="./docs/media/zh-workbench-and-pet.png" alt="Claude Code workspace and GenPiChong web pet mascot" width="900" />
</p>
</details>

---

## Why GenPiChong?

Most AI power users already pay for multiple subscriptions (**Claude Pro/Max**, **ChatGPT Plus / Codex**, **SuperGrok**, **Google AI Pro / Antigravity**, **DeepSeek**, **MiniMax**), yet end up copy-pasting prompts across five different tabs with zero shared memory and zero handoff discipline.

**GenPiChong AI Platform** is a lightweight, **zero-dependency** Node.js 24 (`node:sqlite` WAL + native HTTP/SSE + PWA) control plane that unifies your agents into a single chat-first workspace:

- **Subscription-First (Zero Extra API Fees)**: Dispatches directly to local subscription CLIs (`claude`, `codex`, `grok`, `agy`, `gemini`, `mmx`) or generates 1-click Context Packs for web subscriptions—no mandatory API keys.
- **No Hardcoded Org Chart**: Never locks one agent as permanent manager or reviewer. Assign `lead`, `collaborator`, or `reviewer` per task and switch leads anytime in one click.
- **Direct Agent-to-Agent Handoffs**: Pass task goals, structured artifacts, and 3-layer shared memory (`canon` / `decision` / `fact`) directly to the next agent—no manual copy-paste logs.
- **Server-Enforced Review Separation**: The backend tracks every artifact author and strictly blocks an agent from approving its own output (`403 REVIEW_SEPARATION_VIOLATION`). Humans always keep final authority.
- **Step-Level Partial Rerun & Single-Agent Steering**:
  - **Stall Visibility & Single-Step Retry**: See the current step, last activity timestamp, and stall reason (`timeout`, `quota_exhausted`, `permission_blocked`, `manual_stopped`), and retry only the stuck step with updated instructions.
  - **Dependency-Aware Partial Rerun**: Change direction on step 2 without wasting quota redoing completed unaffected steps.
  - **Scoped Single-Agent Steer / Stop**: Interrupt or redirect one agent on `(taskId, agentId)` while parallel agents keep working undisturbed.
- **12-Language UI & Localized `/` Slash Commands**: English, Simplified/Traditional Chinese, Japanese, Korean, French, German, Spanish, Portuguese, Russian, Arabic (RTL), and Latin—plus model version switching, dark/light themes, quota countdowns, and an optional desktop-style web mascot easter egg.
- **Pluggable Adapter Architecture**: Supports Local CLI, MCP JSON-RPC 2.0 (`/mcp`), Local Bridge, OpenAI-Compatible APIs, Webhook, Subscription Web, and Generic REST Inbox. Add a new agent with a single adapter or config—zero core changes.
- **Built-in WeChat Official iLink Bridge (Phone Zero-VPN)**: Open **⚙️ Settings → WeChat Official iLink**, scan the QR code once, and command every AI from your phone's WeChat (`@claude`, `@codex`, `@grok`, `/switch`, `/handoff`, `/status`)—plus an optional 1-click **Anti-Sleep Guard** so your desktop stays online while you're away.

---

## Quick Start

### Prerequisites

- **Node.js 24+** (uses built-in `node:sqlite`, zero `npm install` required)
- *(Optional)* Any local subscription CLIs you already use, e.g.:
  - **Claude Code**: `npm i -g @anthropic-ai/claude-code` then `claude` to sign in
  - **Codex CLI**: `npm i -g @openai/codex` then `codex login`
  - **Grok CLI**: `npm i -g @xai-official/grok` then `grok login`
  - **Antigravity CLI**: `agy login`

### 1. First-Time Initialization

Set a strong initial admin password (at least 8 characters; weak/placeholder passwords are rejected by the server) in the **same terminal session** and start the server:

**macOS / Linux (bash/zsh):**
```bash
git clone https://github.com/dlyuanyang1975-png/genpichong-ai-platform.git
cd genpichong-ai-platform
ADMIN_USER="admin" ADMIN_PASSWORD="<REPLACE_WITH_YOUR_STRONG_PASSWORD>" node src/server.mjs
```

**Windows (PowerShell):**
```powershell
git clone https://github.com/dlyuanyang1975-png/genpichong-ai-platform.git
cd genpichong-ai-platform
$env:ADMIN_USER="admin"
$env:ADMIN_PASSWORD="<REPLACE_WITH_YOUR_STRONG_PASSWORD>"
node src/server.mjs
```

Open `http://127.0.0.1:3080` in your browser. On your first login, you will be prompted to set a permanent password (old sessions are automatically revoked and session/CSRF tokens rotated). After initial setup, subsequent runs only need `node src/server.mjs` (or `start-local.bat` on Windows).

### 2. Run the Full Test Suite

```bash
node --test test/platform.test.mjs
```

### 3. Docker Deployment (Optional)

```bash
cp .env.example .env
# Edit .env and set a strong ADMIN_PASSWORD for first-time initialization
docker compose up -d
```

---

## Local Bridge (Optional)

Connect a remote or local CLI worker with a least-privilege scoped token (`gpc_ag_*`):

```bash
# 1. Issue a least-privilege token for an agent
node src/server.mjs token codex

# 2. Start Local Bridge
PLATFORM_URL="http://127.0.0.1:3080" AGENT_TOKEN="gpc_ag_..." LOCAL_CMD="codex" node bridge/local-bridge.mjs
```

---

## Security & Guardrails (Read Before Use)

- **Unsafe Auto-Approve Disabled by Default**: Headless permission-skip flags (`approval_policy="never"` for `codex`, `--dangerously-skip-permissions` for `claude` and `agy`) are **OFF by default**. To opt in inside an isolated local sandbox only:
  - Set environment variable `LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE=1`, **or**
  - Set `{ "allowUnsafeAutoApprove": true }` on a specific agent's `adapterConfig` (`false` always overrides the env var).
- **Subprocess Environment Isolation**: Child CLI processes receive only a strict allowlist of OS basics, optional proxy variables, and that CLI's own auth variables—never `ADMIN_PASSWORD`, `AGENT_TOKEN`, or cross-provider keys.
- **Workspace Guardrails**: Blocks binding system directories, `.ssh`, or secret directories as project workspaces.
- **Local-Only Binding by Default**: Listens on `127.0.0.1:3080` by default. See [SECURITY.md](./SECURITY.md) for full details.

---

## License & Third-Party Notices

- Source code is licensed under the [MIT License](./LICENSE) (`Copyright (c) 2026 Yuanyang`).
- Vendor SVG icons in `public/logos/` are sourced from `@lobehub/icons` (MIT). All third-party product names, logos, and trademarks belong to their respective owners and are used solely for adapter identification with no implied affiliation or endorsement. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
