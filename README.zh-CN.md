# 跟屁虫 AI 综合平台 v2（GenPiChong AI Platform）

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

> **GROK BOT 式多智能体共享任务工作台** — 先本地自用（全走现有订阅服务，零 API 费），随时可一键上云与开源（MIT）。

## 实机演示与界面预览

<p align="center">
  <img src="./docs/media/demo.gif" alt="跟屁虫 AI 综合平台实机演示：多 BOT 切换、直接交接、跟屁虫小精灵" width="900" />
  <br/>
  <em>实机演示：多 BOT 独立工作区秒切换 · 一键直接交接 · 跟屁虫小精灵咬破边框出来溜达</em>
</p>

| 多智能体统一工作台（大厂原装图标 + 额度倒计时） | 步骤级依赖与局部重跑（改方向不整单重来） |
| :---: | :---: |
| ![工作台主界面](./docs/media/workbench-en.png) | ![步骤级局部重跑](./docs/media/steps-partial-rerun.png) |

<details>
<summary>🐛 点击查看 Claude Code 工作区与跟屁虫小精灵破框爬行实拍</summary>
<p align="center">
  <img src="./docs/media/zh-workbench-and-pet.png" alt="Claude Code 工作区与跟屁虫小精灵" width="900" />
</p>
</details>

## 核心特性

- **零外部依赖**：基于 Node.js 24 原生 `node:sqlite`（WAL 模式）+ 原生 HTTP/SSE + PWA，无需繁重构建。
- **优先走现有订阅服务（零 API 费）**：
  - 预置 **Claude Code、Codex、ChatGPT、GROK BOT、Antigravity、Gemini、DeepSeek、MiniMax、Muse、DOT** 等通道，支持本地 CLI / 订阅直达 / MCP / Local Bridge / OpenAI 兼容 / 通用收件箱模式，**不要求填写任何 API Key**。
  - 派活或交接时自动生成含**项目共享记忆 + 上游产物 + 目标**的完整 Context Pack，支持一键复制或自动唤醒。
- **分工不写死**：平台不预设固定总指挥或固定程序员；主导/配合由使用者按任务临时指派，随时一键换主导。
- **GROK BOT 式专属工作台 + 12 国语言**：左侧大厂原装矢量图标列表（带额度灯与重置倒计时），点哪个 BOT 就切到哪个专属界面；支持 12 种语言与原生本地化 `/` 斜杠快捷命令。
- **BOT 间直接交接**：调用 `handoff` 或界面点击「直接转交」，上下文、共享记忆与产物随任务自动流转，**不写交接日志、不人工传话**。
- **步骤级局部重跑与单 BOT 转向**（借鉴 AgentTeams 机制）：
  - **停滞可视 + 带新指令单步重试**：自动展示当前步、上次活动时间与卡住原因（超时/额度不足/权限拦截/人工叫停），支持仅重试卡住的那一步。
  - **步骤级依赖与局部重跑**：修改方向后仅重跑目标步及下游依赖步，已完成且不受影响的步骤与产物全部保留。
  - **单 BOT 转向 / 叫停不影响并行**：按 `(taskId, agentId)` 隔离执行句柄，单点叫停或转向时并行中的其他 BOT 继续运行。
- **服务端评审分离硬校验**：自动追踪每轮产物提交方，**产出方智能体严禁验收自己**（服务端返回 `403 REVIEW_SEPARATION_VIOLATION`）；人类管理员始终保留最高裁决权。
- **插件式开放通道**：预置豆包、通义、Kimi、智谱、DeepSeek 等国内外主流快捷模板；新增特殊协议智能体只需在 `src/adapters/` 新增 1 个适配器文件，不动核心代码。
- **内置微信官方 iLink 一键扫码接入（手机免 VPN）**：在左下角 **⚙️ 设置** 里点一下生成二维码、手机微信扫一扫，即可在微信里用 `@claude` / `@codex` / `@grok` / `@反重力` / `/切` / `/交接` / `/状态` 随时指挥家里电脑上的全部 AI，并内置 **🔋 一键防休眠保护**（不上云也能在外出时远程派活）。

## 本地快速启动

1. **首次初始化（必须在同一终端中传入自定义强密码）**：
   - 在终端中设置初始管理员密码（至少 8 位，必须替换掉下方占位符，系统会自动拦截常见弱密码、示例密码与占位符），并在**同一个终端**中启动服务完成首次建库：
     ```powershell
     $env:ADMIN_USER="admin"
     $env:ADMIN_PASSWORD="<REPLACE_WITH_YOUR_STRONG_PASSWORD>"
     node src/server.mjs
     ```
     或者在同一终端中通过启动脚本启动并自动打开浏览器：
     ```powershell
     $env:ADMIN_PASSWORD="<REPLACE_WITH_YOUR_STRONG_PASSWORD>"
     node scripts/launch-local.mjs
     ```
   - **重要提示**：在 PowerShell / CMD 中通过 `$env:ADMIN_PASSWORD` 设置的临时环境变量**仅对当前终端会话生效，不会自动传递给通过 Windows 资源管理器双击启动的 `start-local.bat`**。完成首次初始化（管理员密码已加盐哈希入库）后，后续日常使用才可直接双击 `start-local.bat` 启动，无需再提供 `ADMIN_PASSWORD`。
   - **首次登录强制改密与会话轮换**：首次使用初始密码登录后，系统会强制要求修改为独立新密码，修改完成前所有业务 API 均受服务端拦截保护；改密成功后会自动注销该账号的其他全部旧会话，并刷新当前会话凭证。
2. 运行全链路自动化测试：
   ```powershell
   node --test test/platform.test.mjs
   ```

## 本地桥接（可选：把本机 Codex / Claude Code 等接入工作台）

```powershell
# 1. 为 codex 签发最小权限令牌
node src/server.mjs token codex

# 2. 启动 Local Bridge（收到唤醒自动调用本地命令并回写产物）
$env:PLATFORM_URL="http://127.0.0.1:3080"
$env:AGENT_TOKEN="gpc_ag_..."
$env:LOCAL_CMD="codex"
node bridge/local-bridge.mjs
```

## 安全说明与风险提示（必读）

- **默认关闭自动跳过权限参数**：为防止无头调用在未授权目录下自动修改文件或执行命令，开源版本默认**关闭**高危跳过权限参数（不会传 `codex` 的 `approval_policy="never"`，也不会传 `agy` 或 `claude` 的 `--dangerously-skip-permissions`）。
- **显式开启方式（仅限本地隔离测试目录）**：如确需在本地无人值守测试工作区中自动放通，可通过以下任一方式显式启用，并可随时设回关闭（启用时服务端控制台会输出醒目的安全警告）：
  - 环境变量：`LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE=1`（设为 `0` 或删除即可关闭）
  - 单个智能体 `adapterConfig`：`{ "allowUnsafeAutoApprove": true }`（设为 `false` 可覆盖环境变量并强制关闭）
- **使用风险**：启用自动跳过权限后，`codex`、`agy`、`claude` 等本地 CLI 将不再弹出交互确认，可能直接读写已绑定的工作目录或执行工具调用。**严禁**在包含生产数据、密钥（如 `.ssh`、`.env`）或系统目录的环境中启用，也**不要**把该模式暴露到公网多租户服务。
- **子进程环境变量白名单隔离**：启动本地 CLI 子进程时，平台仅透传操作系统基础变量、代理配置及当前 CLI 专属认证变量，严禁继承 `ADMIN_PASSWORD`、`AGENT_TOKEN` 及其他厂商密钥。
- **初始密码与本地监听保护**：本地示例配置 `.env.example` 默认仅监听 `127.0.0.1`（容器部署由 `docker-compose.yml` 单独设置 `HOST=0.0.0.0` 并限制宿主机端口映射到 `127.0.0.1`）；初始化拒绝示例密码和弱密码，且首次登录强制改密。
- **数据与密钥隔离**：`.gitignore` 与 `.dockerignore` 默认排除 `data/`、`.env*`（`.env.example` 除外）、`*.db*`、`*.log`、`*.pid` 与 `.muse-*` 本地令牌文件，上传仓库前请用 `git status` 再次核查。详情请参阅 [SECURITY.md](./SECURITY.md)。

## 后续上云预留

项目已预置 `Dockerfile`、`docker-compose.yml` 与 `.env.example`，将来需要 24×7 在线运行时，部署至独立云服务器并配合 Caddy/Nginx 开启 HTTPS 即可，架构无需重写。

## 开源协议与第三方商标声明

- 本项目源码采用 [MIT License](./LICENSE) 开源（`Copyright (c) 2026 Yuanyang`）。
- `public/logos/` 目录下的厂商矢量图标来自 MIT 协议的 `@lobehub/icons` 项目；所有第三方品牌名称、Logo 与商标均归各自权利人所有，仅用于标识适配通道，不代表官方背书或合作关系。详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
