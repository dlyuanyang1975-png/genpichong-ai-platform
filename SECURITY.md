# 安全策略（Security Policy）

## 安全设计默认项

本项目开源版默认遵循最小权限与本地隔离原则：

1. **初始管理员密码保护**：
   - 首次启动必须通过进程环境变量 `ADMIN_PASSWORD` 传入不少于 8 位的非示例强密码，绝不将明文密码写入 `.env.local`。
   - 密码使用随机盐 + `scrypt` 哈希存储于本地 SQLite 数据库。
   - 首次登录后强制修改初始密码，完成修改前业务 API 均由服务端返回 `403 PASSWORD_CHANGE_REQUIRED`；任意改密成功后立即注销该账号的其他全部旧会话并轮换当前会话与 CSRF 凭证。
2. **默认本地监听**：
   - 本地示例配置（`.env.example`）默认监听 `127.0.0.1`。
   - 如需部署至公网或局域网，务必通过反向代理（Caddy / Nginx）启用 HTTPS 并设置 `SECURE_COOKIE=1`。
3. **本地 CLI 权限与环境变量隔离**：
   - 默认**关闭**自动跳过权限参数（`codex` 不传 `approval_policy="never"`，`agy` 与 `claude` 不传 `--dangerously-skip-permissions`）。
   - 子进程仅通过白名单继承基础系统变量、代理变量及对应 CLI 的专属认证变量，禁止继承 `ADMIN_PASSWORD`、`AGENT_TOKEN` 及其他厂商密钥。
   - 严禁在包含生产数据、密钥目录或系统目录的环境中启用 `LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE=1`。

## 漏洞报告渠道

如果你发现安全隐患（例如身份认证绕过、CSRF/XSS、命令注入、子进程环境变量泄露或工作区逃逸），**请勿在公开 Issue 中直接披露可利用细节**。

请通过以下私密方式联系维护者：

- 优先使用 GitHub 仓库的 **Security → Report a vulnerability**（Private Vulnerability Reporting）功能提交报告；
- 请在报告中尽量提供：影响版本、复现步骤、风险评估及建议修复方向。

我们会在确认问题后优先安排修复并发布安全说明。
