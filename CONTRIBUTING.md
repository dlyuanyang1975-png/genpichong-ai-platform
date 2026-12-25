# 贡献指南（Contributing）

感谢你关注并参与 **跟屁虫 AI 综合平台（GenPiChong AI Platform）** 的共建！

## 开发环境要求

- Node.js `>= 22.13.0`（推荐使用 Node.js 24 LTS，零外部依赖，直接使用原生 `node:sqlite`）

## 本地运行与测试

```powershell
# 1. 运行全量自动化测试
npm test

# 2. 首次启动本地开发服务（需在同一终端中将占位符替换为自定义强密码）
$env:ADMIN_USER="admin"
$env:ADMIN_PASSWORD="<REPLACE_WITH_YOUR_STRONG_PASSWORD>"
npm start
```

## 架构与提交原则

1. **保持零外部依赖与核心简洁**：新增智能体通道优先通过 `src/adapters/` 扩展，不随意修改核心调度与评审分离逻辑。
2. **严守安全默认**：
   - 不得将高危跳过权限参数设为默认开启；
   - 不得放宽子进程环境变量白名单，防止泄露平台密钥或跨厂商密钥；
   - 不得在代码、测试或文档中提交任何真实密钥、令牌、个人绝对路径或本地运行库（`data/`、`*.db*`、`.env.local`）。
3. **测试先行**：提交 PR 前请确保 `npm test` 全部通过，并为新功能或安全修复补充对应的自动化测试。
