/**
 * 订阅服务直达适配器（零 API Key 模式）：
 * 面向 ChatGPT Plus / Grok Plus / Google AI Pro / 跟屁虫 / DOT 等订阅制网页或客户端。
 * 派活或交接时，自动组装完整 Context Pack，供一键复制直达对应订阅页面，
 * 无需额外购买 API 额度，也不写交接日志。
 */
export const subscriptionWebAdapter = {
  type: 'subscription-web',
  label: '订阅服务直达（零 API Key · 网页/客户端）',
  deliveryMode: 'subscription',

  async dispatch(payload, config = {}, agent) {
    return {
      delivered: true,
      queued: true,
      mode: 'subscription',
      launchUrl: config.launchUrl || '',
      clipboardPrompt: payload.contextPack.markdown + (payload.prompt ? `\n\n---\n最新指令：${payload.prompt}` : ''),
      note: `已为 ${agent?.name || '该 BOT'} 生成订阅派活包，可直接一键复制并打开订阅页执行`
    }
  },

  async healthCheck(config = {}) {
    return {
      online: true,
      note: config.launchUrl ? `订阅入口就绪（${config.launchUrl}）` : '订阅模式就绪'
    }
  }
}
