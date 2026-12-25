/**
 * 通用 REST 收件箱通道适配器：
 * 继承并升级雏形的最小权限拉模式 API，适合 DOT（狗腿子）及任何轻量外部代理。
 */
export const restInboxAdapter = {
  type: 'rest-inbox',
  label: '通用收件箱 REST API（DOT / 轻量脚本）',
  deliveryMode: 'pull',

  async dispatch(payload) {
    return {
      delivered: true,
      queued: true,
      mode: 'pull',
      note: `任务 #${payload.taskId} 已投递至通用收件箱，智能体可调用 GET /api/agent/tasks 领取`
    }
  },

  async healthCheck() {
    return { online: true, note: '通用收件箱 API 就绪' }
  }
}
