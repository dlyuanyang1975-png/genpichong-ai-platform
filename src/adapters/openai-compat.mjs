/**
 * 通用 OpenAI 兼容适配器：
 * 一套适配器零代码覆盖 GROK BOT(xAI)、豆包(火山方舟)、通义(DashScope)、
 * Kimi(Moonshot)、智谱(GLM)、DeepSeek 等国内外主流智能体/API 端点。
 */
export const openaiCompatAdapter = {
  type: 'openai-compat',
  label: '云端 API（OpenAI 兼容 / GROK / 国内大厂）',
  deliveryMode: 'push',

  async dispatch(payload, config = {}) {
    const baseUrl = (config.baseUrl || '').replace(/\/+$/, '')
    const model = config.model || ''
    const apiKey = config.apiKey || (config.apiKeyEnv ? process.env[config.apiKeyEnv] : '')

    if (!baseUrl || !model || !apiKey) {
      return {
        delivered: false,
        queued: true,
        mode: 'push',
        note: '未配置完整 API 地址/模型/密钥，任务已留在共享队列等待配置或手动触发'
      }
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), Number(config.timeoutMs || 60_000))
    try {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages: [
            {
              role: 'system',
              content: `你是跟屁虫 AI 综合平台中的智能体。请严格遵守以下共享任务上下文与项目规范，直接给出清晰可执行的结果。\n若用户要求你把当前任务/方案转交给平台里的其他 BOT（可选ID：antigravity, codex, gpt, grok, gemini, deepseek, minimax, muse, dot），请在回复最后单独加一行：[[HANDOFF:目标ID|下一步目标]]，平台会自动交接并唤醒对方。\n\n${payload.contextPack.markdown}`
            },
            {
              role: 'user',
              content: payload.prompt || payload.contextPack.nextGoal || payload.contextPack.goal || payload.contextPack.title
            }
          ]
        })
      })

      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(`上游 API 返回 ${response.status}: ${text.slice(0, 200)}`)
      }

      const data = await response.json()
      const reply = data?.choices?.[0]?.message?.content || ''
      return {
        delivered: true,
        mode: 'push',
        reply,
        usage: data?.usage || null
      }
    } finally {
      clearTimeout(timeout)
    }
  },

  async healthCheck(config = {}) {
    const hasCreds = Boolean(config.baseUrl && config.model && (config.apiKey || (config.apiKeyEnv && process.env[config.apiKeyEnv])))
    return { online: hasCreds, note: hasCreds ? '配置就绪' : '待填写 API Key' }
  }
}
