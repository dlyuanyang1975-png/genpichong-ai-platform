import { subscriptionWebAdapter } from './subscription-web.mjs'
import { createLocalCliAdapter } from './local-cli.mjs'
import { openaiCompatAdapter } from './openai-compat.mjs'
import { webhookAdapter } from './webhook.mjs'
import { mcpInboxAdapter } from './mcp-inbox.mjs'
import { restInboxAdapter } from './rest-inbox.mjs'
import { createLocalBridgeAdapter } from './local-bridge.mjs'

/**
 * 国内外主流智能体/大厂快捷预设模板：
 * 默认优先支持「本地订阅 CLI 直调」与「订阅服务直达（零 API Key）」，同时预留 OpenAI 兼容 / MCP / 本地桥接等插件通道。
 * 架构不写死在任何一家厂商上，新增智能体只写 1 个适配器或填配置，不动核心代码。
 */
export const PROVIDER_PRESETS = [
  { id: 'codex-cli', name: 'Codex（ChatGPT Plus 本地 CLI 直调）', avatar: '⚡', provider: 'openai', adapterType: 'local-cli', defaultConfig: { cli: 'codex', subscription: 'ChatGPT Plus 订阅' } },
  { id: 'claude-cli', name: 'Claude Code（Anthropic 订阅 CLI）', avatar: '🟠', provider: 'anthropic', adapterType: 'local-cli', defaultConfig: { cli: 'claude', launchUrl: 'https://claude.ai', subscription: 'Claude Pro / Max 订阅（海外可用）' } },
  { id: 'grok-sub', name: 'GROK BOT（Grok Plus 订阅）', avatar: '🚀', provider: 'xai', adapterType: 'subscription-web', defaultConfig: { launchUrl: 'https://grok.com', subscription: 'Grok Plus' } },
  { id: 'doubao-sub', name: '豆包（订阅/网页版）', avatar: '🫘', provider: 'bytedance', adapterType: 'subscription-web', defaultConfig: { launchUrl: 'https://www.doubao.com' } },
  { id: 'qwen-sub', name: '通义千问（订阅/网页版）', avatar: '☁️', provider: 'alibaba', adapterType: 'subscription-web', defaultConfig: { launchUrl: 'https://tongyi.aliyun.com' } },
  { id: 'kimi-sub', name: 'Kimi（订阅/网页版）', avatar: '🌙', provider: 'moonshot', adapterType: 'subscription-web', defaultConfig: { launchUrl: 'https://kimi.moonshot.cn' } },
  { id: 'zhipu-sub', name: '智谱清言（订阅/网页版）', avatar: '🧠', provider: 'zhipu', adapterType: 'subscription-web', defaultConfig: { launchUrl: 'https://chatglm.cn' } },
  { id: 'deepseek-sub', name: 'DeepSeek（订阅/网页版）', avatar: '🐋', provider: 'deepseek', adapterType: 'subscription-web', defaultConfig: { launchUrl: 'https://chat.deepseek.com' } },
  { id: 'mcp-agent', name: 'MCP 智能体（Muse / Antigravity / IDE）', avatar: '🔌', provider: 'mcp', adapterType: 'mcp-inbox', defaultConfig: {} },
  { id: 'local-bridge', name: '远程本地桥接（Local Bridge）', avatar: '💻', provider: 'local', adapterType: 'local-bridge', defaultConfig: { command: 'codex' } },
  { id: 'openai-api', name: '云端 API（OpenAI 兼容 · 预留）', avatar: '🔑', provider: 'custom', adapterType: 'openai-compat', defaultConfig: { baseUrl: '', model: '' } },
  { id: 'rest-agent', name: '通用收件箱智能体（DOT 等）', avatar: '📥', provider: 'custom', adapterType: 'rest-inbox', defaultConfig: {} }
]

export function createAdapterRegistry(bridgeHub, callbacks = {}) {
  const map = new Map()

  function register(adapter) {
    if (!adapter?.type || typeof adapter.dispatch !== 'function') {
      throw new Error('无效的适配器插件：必须包含 type 和 dispatch()')
    }
    map.set(adapter.type, adapter)
  }

  register(createLocalCliAdapter(callbacks))
  register(subscriptionWebAdapter)
  register(mcpInboxAdapter)
  register(createLocalBridgeAdapter(bridgeHub))
  register(restInboxAdapter)
  register(openaiCompatAdapter)
  register(webhookAdapter)

  return {
    register,
    get(type) {
      return map.get(type) || restInboxAdapter
    },
    listTypes() {
      return [...map.values()].map((a) => ({
        type: a.type,
        label: a.label || a.type,
        deliveryMode: a.deliveryMode
      }))
    },
    presets: PROVIDER_PRESETS,
    async dispatch(agent, payload) {
      const adapter = map.get(agent.adapterType) || restInboxAdapter
      return adapter.dispatch(payload, agent.adapterConfig || {}, agent)
    },
    async interrupt(agent, taskId, reason = '') {
      const adapter = map.get(agent.adapterType) || restInboxAdapter
      if (typeof adapter.interrupt === 'function') {
        return adapter.interrupt(taskId, agent.id, reason)
      }
      return { interrupted: false, note: `适配器 ${adapter.type} 无需中止进程` }
    }
  }
}
