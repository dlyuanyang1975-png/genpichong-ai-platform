/**
 * MCP 协议通道适配器：
 * 平台自身暴露 /mcp 端点，支持 MCP 的智能体（跟屁虫、反重力、Claude Code、Cursor 等）
 * 直接通过 MCP 工具领取任务、读共享记忆、提交产物与直接交接。
 */
export const mcpInboxAdapter = {
  type: 'mcp-inbox',
  label: 'MCP Server 通道（跟屁虫 / 反重力 / IDE）',
  deliveryMode: 'pull',

  async dispatch(payload) {
    return {
      delivered: true,
      queued: true,
      mode: 'pull',
      note: `任务 #${payload.taskId} 已进入 MCP 收件箱，智能体通过 /mcp 工具随时可拉取完整 Context Pack`
    }
  },

  async healthCheck() {
    return { online: true, note: 'MCP 端点 /mcp 就绪' }
  }
}
