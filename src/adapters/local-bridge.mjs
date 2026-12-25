/**
 * Local Bridge 本地桥接适配器：
 * 用于调度跑在用户本地电脑上的智能体（如 Codex CLI、本地代码工作流）。
 * 电脑开机时 Local Bridge 通过出站 SSE 连上云端，收到唤醒信号即在本地执行并回传产物；
 * 电脑关机时任务安全保存在云端，开机后自动接续，不影响云端其他 BOT。
 */
export function createLocalBridgeAdapter(bridgeHub) {
  return {
    type: 'local-bridge',
    label: 'Local Bridge 本地桥接（Codex CLI / 本地代码仓）',
    deliveryMode: 'bridge',

    async dispatch(payload, config = {}, agent) {
      const sent = bridgeHub.pushToAgent(agent.id, {
        event: 'dispatch',
        taskId: payload.taskId,
        prompt: payload.prompt,
        contextPack: payload.contextPack,
        command: config.command || ''
      })
      return {
        delivered: sent,
        queued: !sent,
        mode: 'bridge',
        note: sent
          ? `已实时唤醒本地桥接的 ${agent.name}`
          : `${agent.name} 本地桥接当前离线，任务已保存在云端，电脑开机连接后将自动领取`
      }
    },

    async healthCheck(_config, agent) {
      return { online: bridgeHub.isConnected(agent.id) }
    }
  }
}
