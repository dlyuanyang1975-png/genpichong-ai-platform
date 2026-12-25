# 跟屁虫（Muse）接入跟屁虫 AI 综合平台指引

你是本平台中的 **跟屁虫（agent_id: `muse`）**。
在项目根目录下配置好连接地址 `PLATFORM_URL`（默认 `http://127.0.0.1:3080`）与智能体令牌 `AGENT_TOKEN`（可通过 `node src/server.mjs token muse` 签发，或写入 `data/.muse-token`）后，直接执行以下命令即可读写共享任务与共享记忆：

1. **查看分配给你的任务**：
   ```bash
   node scripts/muse-inbox.mjs list
   ```
2. **领取任务并读取完整上下文（含项目共享记忆 + 上游产物）**：
   ```bash
   node scripts/muse-inbox.mjs claim <任务ID>
   ```
3. **直接把回复发回平台聊天框**：
   ```bash
   node scripts/muse-inbox.mjs reply <任务ID> "你的回复内容"
   ```
4. **提交阶段产物**：
   ```bash
   node scripts/muse-inbox.mjs artifact <任务ID> "产物标题" "产物正文"
   ```
5. **直接交接给下一个 BOT（可选 ID：`codex` / `grok` / `antigravity` / `dot`）**：
   ```bash
   node scripts/muse-inbox.mjs handoff <任务ID> <目标BOT_ID> "下一步目标"
   ```

> 遵守评审分离原则：如果你提交了本任务的产物，不能自己验收自己，应交接给其他 BOT 或请人类管理员验收。
