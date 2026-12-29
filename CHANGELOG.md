# Changelog

All notable changes to this project will be documented in this file.

## [2.1.0] - 2026-12-29

### Added
- **Built-in WeChat Official iLink 1-Click QR Bridge (`src/wechat-ilink.mjs`)**: Control all platform agents (`@claude`, `@codex`, `@grok`, `@antigravity`, `@deepseek`, `/switch`, `/handoff`, `/status`, `/new`) directly from personal WeChat with zero VPN needed on mobile.
- **Anti-Sleep Protection Toggle**: Optional keep-awake guard in Settings so your home computer stays awake to execute WeChat-dispatched AI tasks while you are away.
- Automated unit & API tests for WeChat multi-BOT command routing, token redaction, and keep-awake configuration (8/8 tests passing).

## [2.0.0] - 2026-12-25

### Added
- 零外部依赖多智能体共享任务工作台（Node.js 原生 `node:sqlite` WAL 模式 + 原生 HTTP/SSE + PWA）。
- 支持多智能体插件通道（Local CLI / Subscription Web / Local Bridge / OpenAI-Compat / MCP JSON-RPC 2.0）。
- 服务端评审分离强校验（禁止产出方智能体验收自己）与动态换主导、BOT 间直连交接。
- AgentTeams 三机制：步骤级依赖与局部重跑、停滞可视与单步重试、单 BOT 转向/叫停不影响并行。
- 开源安全加固：
  - 初始密码强校验（拒绝示例密码、占位符与常见弱密码）、首次登录强制改密，以及改密后注销全部旧会话并轮换当前会话/CSRF 凭证机制；
  - 本地 CLI 自动跳过权限参数默认关闭，支持环境变量与单智能体细粒度覆盖，开启时输出安全告警；
  - 本地 CLI 子进程环境变量白名单隔离，禁止继承平台敏感变量并按厂商 CLI 隔离认证信息；
  - 补齐 `SECURITY.md`、`CONTRIBUTING.md` 与 GitHub Actions CI 工作流。
