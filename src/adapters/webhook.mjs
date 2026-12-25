/**
 * 通用 HTTP Webhook 推模式适配器：
 * 适用于自建 Bot 服务、飞书/企微/Telegram 机器人中转或第三方 Agent HTTP 回调。
 */
export const webhookAdapter = {
  type: 'webhook',
  label: 'HTTP Webhook 推送通道',
  deliveryMode: 'push',

  async dispatch(payload, config = {}) {
    const url = config.webhookUrl
    if (!url) {
      return { delivered: false, queued: true, mode: 'push', note: '未配置 webhookUrl，任务已入队' }
    }
    const headers = { 'Content-Type': 'application/json' }
    if (config.bearerToken) headers.Authorization = `Bearer ${config.bearerToken}`

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        event: payload.event || 'task.dispatch',
        taskId: payload.taskId,
        prompt: payload.prompt,
        contextPack: payload.contextPack
      })
    })
    if (!res.ok) {
      throw new Error(`Webhook 返回 ${res.status}`)
    }
    let reply = ''
    try {
      const json = await res.json()
      reply = json.reply || json.message || ''
    } catch {
      // 允许无 body 的 200/202 异步响应
    }
    return { delivered: true, mode: 'push', reply }
  },

  async healthCheck(config = {}) {
    return { online: Boolean(config.webhookUrl) }
  }
}
