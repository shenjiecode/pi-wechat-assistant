import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from '@earendil-works/pi-coding-agent'
import { createAssistantMessageEventStream, type Context, type Message } from '@earendil-works/pi-ai'
import { Type } from '@sinclair/typebox'

const state = vi.hoisted(() => ({
  owner: null as string | null,
  directory: '',
  config: {} as Record<string, unknown>,
}))

vi.mock('../../src/bridge/config.js', () => ({
  loadConfig: async () => state.config,
  getConfigCache: () => state.config,
}))
vi.mock('../../src/bridge/auth.js', () => ({
  loadCredentials: async () => ({
    userId: 'bound-user', accountId: 'bot', botToken: 'tok', baseUrl: 'http://127.0.0.1:1',
  }),
  acquireLock: async (id: string) => { state.owner = id; return { success: true } },
  releaseLock: async () => { state.owner = null },
  hasHandoffRequest: async () => false,
  getBridgeLockState: async () => state.owner
    ? { kind: 'current', pid: process.pid, sessionId: state.owner, protocol: 1 }
    : { kind: 'missing' },
  requestHandoff: vi.fn(),
}))
vi.mock('../../src/bridge/state-storage.js', async () => ({
  ...await vi.importActual<typeof import('../../src/bridge/state-storage.js')>('../../src/bridge/state-storage.js'),
  getStateDir: () => state.directory,
}))
vi.mock('../../src/wechat/client.js', () => ({
  SessionExpiredError: class extends Error {},
  WeixinClient: {
    create: async () => ({
      userId: 'bound-user', accountId: 'bot',
      onStatusChange: undefined, onNeedsFreshContext: undefined,
      sendText: vi.fn(async () => {}),
      notifyStart: vi.fn(async () => {}),
      notifyStop: vi.fn(async () => {}),
      pauseSending: vi.fn(async () => {}),
      resumeSending: vi.fn(),
      reloadReceiveState: vi.fn(async () => {}),
      flushReceiveState: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      startTyping: vi.fn(async () => {}),
      stopTyping: vi.fn(async () => {}),
      getUpdates: vi.fn((signal: AbortSignal) => new Promise<any[]>(resolve => {
        if (signal.aborted) resolve([])
        else signal.addEventListener('abort', () => resolve([]), { once: true })
      })),
    }),
  },
}))

import extension from '../../index.js'

const TEST_MODEL = {
  id: 'mock-reasoning',
  name: 'Mock Reasoning',
  api: 'openai-codex-responses' as const,
  provider: 'openai-codex',
  baseUrl: 'http://127.0.0.1:1',
  reasoning: true,
  input: ['text' as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 16000,
  compat: {
    supportsAdditionalTools: true,
    supportsMidConvoSystemMessages: true,
  },
}

interface StepPlan {
  toolCall?: boolean
}

function reasoningIdOf(message: Message): string | undefined {
  if (message.role !== 'assistant') return undefined
  const block = message.content.find(part => part.type === 'thinking')
  if (!block || block.type !== 'thinking' || !block.thinkingSignature) return undefined
  return JSON.parse(block.thinkingSignature).id as string | undefined
}

describe('Prompt prefix stability across bridge start/stop/restart (issue #71)', () => {
  let runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>> | undefined
  let temporary = ''

  afterEach(async () => {
    await runtime?.dispose()
    runtime = undefined
    if (temporary) await rm(temporary, { recursive: true, force: true })
    temporary = ''
  })

  it('keeps every prior reasoning prefix immutable across start, stop, multi-step tool calls, and restart', async () => {
    const cache = path.join(process.cwd(), 'node_modules', '.cache')
    await mkdir(cache, { recursive: true })
    temporary = await mkdtemp(path.join(cache, 'wechat-prefix-'))
    state.directory = temporary
    state.owner = null
    state.config = { autoStart: false, sendAck: false, messageSourceTag: { enabled: true } }

    const modelRuntime = await ModelRuntime.create({
      authPath: path.join(temporary, 'auth.json'),
      modelsPath: null,
      modelsStorePath: path.join(temporary, 'models.json'),
      refreshOnCreate: false,
      allowModelNetwork: false,
    })
    modelRuntime.registerProvider('openai-codex', {
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'test-only',
      api: 'openai-codex-responses',
      models: [TEST_MODEL as any],
    })

    const plans: StepPlan[] = [
      // Turn 1 (running): 1 tool call -> 2 requests
      { toolCall: true },
      { toolCall: false },
      // Turn 2 (stopped): 2 tool calls -> 3 requests
      { toolCall: true },
      { toolCall: true },
      { toolCall: false },
      // Turn 3 (stopped): 1 tool call -> 2 requests
      { toolCall: true },
      { toolCall: false },
      // Turn 4 (restarted): 1 tool call -> 2 requests
      { toolCall: true },
      { toolCall: false },
    ]

    const captured: Context[] = []
    const reasoningPrefix = new Map<string, string>()
    const mismatchedIdsByRequest: string[][] = []
    let reasoningSeq = 0
    let callSeq = 0

    const echoTool: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: 'echo_tool',
        label: 'Echo',
        description: 'Echo a string.',
        parameters: Type.Object({ text: Type.String() }),
        async execute(_id, params: any) {
          return { content: [{ type: 'text', text: `echo:${params.text}` }], details: {} }
        },
      })
    }

    const createRuntime = async (sessionManager: SessionManager) => {
      const create = async ({ sessionManager: manager, sessionStartEvent }: any) => {
        const services = await createAgentSessionServices({
          cwd: temporary,
          agentDir: temporary,
          modelRuntime,
          settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
          resourceLoaderOptions: {
            noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
            extensionFactories: [extension, echoTool],
          },
        })
        const model = modelRuntime.getModel('openai-codex', 'mock-reasoning')!
        const result = await createAgentSessionFromServices({
          services, sessionManager: manager, sessionStartEvent, model,
        })
        result.session.agent.streamFunction = (_model, context) => {
          const index = captured.length
          const plan = plans[index] ?? { toolCall: false }
          captured.push(structuredClone(context))

          // Verify every previously generated reasoning item sees the exact same message prefix.
          const mismatched: string[] = []
          for (let i = 0; i < context.messages.length; i++) {
            const id = reasoningIdOf(context.messages[i])
            if (!id) continue
            const expected = reasoningPrefix.get(id)
            const actual = JSON.stringify(context.messages.slice(0, i))
            if (expected && actual !== expected) mismatched.push(id)
          }
          mismatchedIdsByRequest.push(mismatched)

          const rsId = `rs_${++reasoningSeq}`
          reasoningPrefix.set(rsId, JSON.stringify(context.messages))

          const content: any[] = [{
            type: 'thinking',
            thinking: `reasoning ${rsId}`,
            thinkingSignature: JSON.stringify({
              type: 'reasoning',
              id: rsId,
              summary: [{ type: 'summary_text', text: `reasoning ${rsId}` }],
              encrypted_content: `enc_${rsId}`,
            }),
          }]
          if (plan.toolCall) {
            const callId = `call_${++callSeq}`
            content.push({
              type: 'toolCall',
              id: `${callId}|fc_${callId}`,
              name: 'echo_tool',
              arguments: { text: `step-${index + 1}` },
            })
          } else {
            content.push({
              type: 'text',
              text: `reply-${index + 1}`,
              textSignature: JSON.stringify({ v: 1, id: `msg_${index + 1}`, phase: 'final_answer' }),
            })
          }

          const assistantMsg: any = {
            role: 'assistant',
            api: 'openai-codex-responses',
            provider: 'openai-codex',
            model: 'mock-reasoning',
            content,
            stopReason: plan.toolCall ? 'toolUse' : 'stop',
            timestamp: Date.now(),
            usage: {
              input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          }
          const stream = createAssistantMessageEventStream()
          stream.push({ type: 'done', reason: assistantMsg.stopReason, message: assistantMsg })
          return stream
        }
        return { ...result, services, diagnostics: [] }
      }

      const rt = await createAgentSessionRuntime(create, { cwd: temporary, agentDir: temporary, sessionManager })
      await rt.session.bindExtensions({
        commandContextActions: { newSession: (o: any) => rt.newSession(o) },
        onError: (err: any) => { throw new Error(`Extension error: ${JSON.stringify(err)}`) },
      })
      return rt
    }

    const sessionManager = SessionManager.create(temporary, path.join(temporary, 'sessions'))
    runtime = await createRuntime(sessionManager)

    await runtime.session.prompt('/wechat start')
    await runtime.session.prompt('turn 1 running')
    await runtime.session.prompt('/wechat stop')
    await runtime.session.prompt('turn 2 stopped')
    await runtime.session.prompt('turn 3 stopped')
    await runtime.session.prompt('/wechat start')
    await runtime.session.prompt('turn 4 restarted')

    expect(captured).toHaveLength(9)
    // Zero reasoning prefix mismatches across the entire lifecycle.
    expect(mismatchedIdsByRequest).toEqual([[], [], [], [], [], [], [], [], []])

    // Every request is a strict prefix extension of the previous request.
    for (let i = 1; i < captured.length; i++) {
      const prev = captured[i - 1].messages
      const curr = captured[i].messages
      expect(curr.length).toBeGreaterThan(prev.length)
      expect(curr.slice(0, prev.length)).toEqual(prev)
    }

    // Stop boundary emits one mid-conversation system patch with stop notice + tool removal,
    // and no trailing custom/user stop notice is injected on stopped requests.
    const finalMessages = captured[captured.length - 1].messages
    const systemMessages = finalMessages.filter(m => m.role === 'system') as Array<any>
    expect(systemMessages).toHaveLength(3)
    expect(systemMessages[0].sections?.['wechat-system-rules']).toContain('<wechat-system-rules>')
    expect(systemMessages[1].sections?.['wechat-system-rules']).toBeNull()
    expect(systemMessages[1].sections?.['wechat-tool-status']).toContain('均不可用')
    expect(systemMessages[1].toolsRemoved?.map((t: any) => t.name)).toEqual(
      expect.arrayContaining(['send_file_to_wechat', 'send_image_to_wechat']),
    )
    expect(systemMessages[2].sections?.['wechat-tool-status']).toBeNull()
    expect(systemMessages[2].sections?.['wechat-system-rules']).toContain('<wechat-system-rules>')
    expect(systemMessages[2].toolsAdded?.map((t: any) => t.name)).toEqual(
      expect.arrayContaining(['send_file_to_wechat', 'send_image_to_wechat']),
    )

    // Stopped requests never append a transient user/custom stop notice at the tail.
    for (const stoppedReq of captured.slice(2, 7)) {
      const lastMsg = stoppedReq.messages[stoppedReq.messages.length - 1]
      expect(JSON.stringify(lastMsg)).not.toContain('微信桥接当前已停止')
    }

    // Resuming the stopped-then-restarted session (or stopping again and resuming with autoStart)
    // must clear any stale stop notice in place without breaking prior reasoning prefixes.
    await runtime.session.prompt('/wechat stop')
    await runtime.session.prompt('turn 5 stopped before exit')
    const sessionFile = sessionManager.getSessionFile()!
    await runtime.dispose()
    runtime = undefined

    state.config = { autoStart: true, sendAck: false, messageSourceTag: { enabled: true } }
    const resumedManager = SessionManager.open(sessionFile, path.join(temporary, 'sessions'))
    runtime = await createRuntime(resumedManager)
    await runtime.session.prompt('turn 6 resumed with autoStart')

    expect(mismatchedIdsByRequest.every(ids => ids.length === 0)).toBe(true)
    const resumedMessages = captured[captured.length - 1].messages
    const resumedSystems = resumedMessages.filter(m => m.role === 'system') as Array<any>
    const lastSystem = resumedSystems[resumedSystems.length - 1]
    expect(lastSystem.sections?.['wechat-tool-status']).toBeNull()
    expect(lastSystem.sections?.['wechat-system-rules']).toContain('<wechat-system-rules>')
  }, 30_000)
})
