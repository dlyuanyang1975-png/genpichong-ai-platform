/**
 * 标准 MCP (Model Context Protocol) JSON-RPC 2.0 端点：
 * 供跟屁虫、反重力、Claude Code、Cursor 等支持 MCP 的智能体直接接入。
 * 鉴权复用智能体最小权限 Bearer Token。
 */

const TOOLS = [
  {
    name: 'list_tasks',
    description: '列出共享任务列表（可按当前智能体或状态筛选）',
    inputSchema: {
      type: 'object',
      properties: {
        onlyMine: { type: 'boolean', description: '是否仅看我参与的任务' },
        status: { type: 'string', description: 'pending | in_progress | in_review | blocked | done' }
      }
    }
  },
  {
    name: 'get_context_pack',
    description: '获取指定任务的完整 Context Pack（目标 + 项目共享记忆 + 上游产物 + 时间线），免去人工传话',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'number' } }
    }
  },
  {
    name: 'claim_task',
    description: '领取并开始执行共享任务，同时返回完整 Context Pack',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'number' } }
    }
  },
  {
    name: 'submit_artifact',
    description: '向共享任务提交阶段性或最终产物（代码/方案/文档），可选流转至待验收',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'title', 'content'],
      properties: {
        taskId: { type: 'number' },
        title: { type: 'string' },
        content: { type: 'string' },
        kind: { type: 'string', description: 'text | code | file | link | plan' },
        requestReview: { type: 'boolean' }
      }
    }
  },
  {
    name: 'handoff_task',
    description: '将任务直接原子交接给下一个 BOT，上下文和产物自动随任务走，无需写交接日志',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'toAgentId'],
      properties: {
        taskId: { type: 'number' },
        toAgentId: { type: 'string' },
        nextGoal: { type: 'string' },
        artifactTitle: { type: 'string' },
        artifactContent: { type: 'string' }
      }
    }
  },
  {
    name: 'review_task',
    description: '提交验收结论（approve/reject）。注意：服务端强制评审分离，产出方智能体不能验收自己',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'decision'],
      properties: {
        taskId: { type: 'number' },
        decision: { type: 'string', enum: ['approve', 'reject'] },
        comment: { type: 'string' }
      }
    }
  },
  {
    name: 'read_shared_memory',
    description: '读取项目共享记忆（规范 canon、决策 decision、事实 fact）',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        query: { type: 'string' }
      }
    }
  },
  {
    name: 'add_shared_memory',
    description: '向项目沉淀一条共享记忆，供所有智能体共享',
    inputSchema: {
      type: 'object',
      required: ['title', 'content'],
      properties: {
        projectId: { type: 'string' },
        kind: { type: 'string', enum: ['canon', 'decision', 'fact'] },
        title: { type: 'string' },
        content: { type: 'string' }
      }
    }
  }
]

export function handleMcpRequest(body, agent, engine, adapters) {
  const { jsonrpc = '2.0', id = null, method, params = {} } = body || {}

  if (method === 'initialize') {
    return {
      jsonrpc,
      id,
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'genpichong-ai-platform', version: '2.0.0' },
        capabilities: { tools: {} }
      }
    }
  }

  if (method === 'tools/list') {
    return { jsonrpc, id, result: { tools: TOOLS } }
  }

  if (method === 'tools/call') {
    const toolName = params.name
    const args = params.arguments || {}
    try {
      let data
      switch (toolName) {
        case 'list_tasks':
          data = engine.listTasks({ agentId: args.onlyMine ? agent.id : undefined, status: args.status })
          break
        case 'get_context_pack':
          data = engine.buildContextPack(args.taskId)
          break
        case 'claim_task':
          data = engine.claimTask(args.taskId, agent.id)
          break
        case 'submit_artifact':
          data = engine.submitArtifact(args.taskId, {
            authorType: 'agent',
            authorId: agent.id,
            title: args.title,
            content: args.content,
            kind: args.kind || 'text',
            requestReview: Boolean(args.requestReview)
          })
          break
        case 'handoff_task': {
          const result = engine.handoffTask(args.taskId, {
            fromActorType: 'agent',
            fromActorId: agent.id,
            toAgentId: args.toAgentId,
            nextGoal: args.nextGoal || '',
            artifactTitle: args.artifactTitle || '',
            artifactContent: args.artifactContent || ''
          })
          const targetAgent = engine.listAgents().find((a) => a.id === args.toAgentId)
          if (targetAgent && adapters) {
            adapters.dispatch(targetAgent, {
              event: 'task.handoff',
              taskId: args.taskId,
              prompt: args.nextGoal || '',
              contextPack: result.contextPack
            }).catch(() => {})
          }
          data = result
          break
        }
        case 'review_task':
          data = engine.reviewTask(args.taskId, {
            reviewerType: 'agent',
            reviewerId: agent.id,
            decision: args.decision,
            comment: args.comment || ''
          })
          break
        case 'read_shared_memory':
          data = engine.listMemories({ projectId: args.projectId || 'default', query: args.query })
          break
        case 'add_shared_memory':
          data = engine.addMemory({
            projectId: args.projectId || 'default',
            kind: args.kind || 'fact',
            title: args.title,
            content: args.content,
            createdBy: agent.id
          })
          break
        default:
          return { jsonrpc, id, error: { code: -32601, message: `未知 MCP 工具: ${toolName}` } }
      }
      return {
        jsonrpc,
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
        }
      }
    } catch (err) {
      return {
        jsonrpc,
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err.message }]
        }
      }
    }
  }

  return { jsonrpc, id, error: { code: -32601, message: `不支持的 MCP 方法: ${method}` } }
}
