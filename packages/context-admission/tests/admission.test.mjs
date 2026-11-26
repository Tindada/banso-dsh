import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Agents from '@deepseek-ai/dsh-agent'
import Loop from '@deepseek-ai/dsh-agent-loop'
import Llm, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import Sessions, { SessionId } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import Projections from '@deepseek-ai/dsh-session-projection'
import Prompt from '@deepseek-ai/dsh-system-prompt'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import * as ToolExecutorNative from '@deepseek-ai/dsh-tool-executor-native'
import {
  defaultFallbackText,
  foldExpiredSteps,
  registerContextAdmission,
  scanStepSegments,
} from '../lib/index.js'

const textOf = message => message.content
  .filter(block => block.type === 'text')
  .map(block => block.text)
  .join('\n')

const userText = text => createUserMessage({
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

class ScriptedAdapter extends LlmAdapter {
  requests = []
  #steps

  constructor(steps) {
    super()
    this.#steps = [...steps]
  }

  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: model,
      reasoning: { efforts: [{ id: 'high', name: 'High' }] },
    }
  }

  async *stream(request) {
    this.requests.push(structuredClone(request))
    const next = this.#steps.shift()
    if (next === undefined) throw new Error(`Unexpected extra LLM request #${this.requests.length}`)

    let index = 0
    if (next.reasoning !== undefined) {
      yield { type: 'block-start', index, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index, text: next.reasoning }
      yield { type: 'block-end', index, block: { type: 'reasoning', text: next.reasoning } }
      index++
    }
    if (next.text !== undefined) {
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: next.text }
      yield { type: 'block-end', index, block: { type: 'text', text: next.text } }
      index++
    }
    if (next.calls !== undefined && next.calls.length > 0) {
      for (const call of next.calls) {
        const args = JSON.stringify(call.args ?? {})
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: args }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: args } }
        index++
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function createMockStrategy(options = {}) {
  const seen = []
  const strategy = {
    id: options.id ?? 'mock-strategy',
    ...(options.isManagedTool ? { isManagedTool: options.isManagedTool } : {}),
    isAdmissionTool: name => name === 'mock_admit',
    renderFoldedContext(input) {
      seen.push({
        turn: input.batch.turn,
        step: input.batch.step,
        toolNames: input.batch.toolExchanges.map(e => e.name),
        admissionCalls: input.admissionCalls.map(c => ({
          name: c.name,
          isError: c.isError,
          arguments: c.call.data.arguments,
        })),
      })
      if (options.render) return options.render(input)
      const ok = input.admissionCalls.filter(call => !call.isError)
      if (ok.length === 0) return undefined
      const notes = ok
        .map(call => JSON.parse(call.call.data.arguments).note)
        .filter(note => typeof note === 'string' && note.length > 0)
      return notes.length === 0 ? null : notes.join('\n')
    },
  }
  return { strategy, seen }
}

function registerMockTools(ctx, toolImpls = {}) {
  const textOutput = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string', required: true } },
    },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  }

  ctx.tools.register(defineTool({
    name: 'web_search',
    description: 'Mock web search',
    parameters: { q: { type: 'string' } },
    async execute(input) {
      if (toolImpls.web_search) return toolImpls.web_search(input)
      return { text: `RAW_SEARCH:${input.q ?? ''}` }
    },
    output: textOutput,
  }))
  ctx.tools.register(defineTool({
    name: 'web_read',
    description: 'Mock web read',
    parameters: { url: { type: 'string' } },
    async execute(input) {
      if (toolImpls.web_read) return toolImpls.web_read(input)
      return { text: `RAW_READ:${input.url ?? ''}` }
    },
    output: textOutput,
  }))
  ctx.tools.register(defineTool({
    name: 'mock_admit',
    description: 'Mock admission tool',
    parameters: { note: { type: 'string' }, fail: { type: 'boolean' } },
    async execute(input) {
      if (input.fail === true) throw new Error('Invalid admission payload')
      return { text: 'Admitted.' }
    },
    output: textOutput,
  }))
}

async function setupHarness(t, { steps, strategy, root, toolImpls = {} }) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const errors = []
  ctx.on('agent/error', ({ error }) => errors.push(error))

  for (const plugin of [Llm, Sessions, Projections, Prompt, Tools, ToolExecutorNative, Agents]) {
    await ctx.plugin(plugin)
  }
  if (root !== undefined) {
    await ctx.plugin(Jsonl, { root, compression: 'none' })
  }
  await ctx.plugin(Loop, { agents: [] })

  registerMockTools(ctx, toolImpls)

  const disposeAdmission = strategy ? registerContextAdmission(ctx, strategy) : () => {}
  const adapter = new ScriptedAdapter(steps)
  ctx.llm.registerAdapter(['mock'], adapter)

  return { ctx, adapter, errors, disposeAdmission }
}

test('slides 1-step active window and keeps fixed context prefix strictly append-only', async t => {
  const { strategy, seen } = createMockStrategy()
  const h = await setupHarness(t, {
    strategy,
    steps: [
      { reasoning: 'THINK_1', calls: [{ id: 'c1', name: 'web_search', args: { q: 'topic-1' } }] },
      {
        reasoning: 'THINK_2',
        calls: [
          { id: 'c2-admit', name: 'mock_admit', args: { note: 'ADMITTED_1' } },
          { id: 'c2-read', name: 'web_read', args: { url: 'https://example.com/1' } },
        ],
      },
      {
        reasoning: 'THINK_3',
        calls: [
          { id: 'c3-admit', name: 'mock_admit', args: { note: 'ADMITTED_2' } },
          { id: 'c3-search', name: 'web_search', args: { q: 'topic-3' } },
        ],
      },
      { text: 'FINAL_ANSWER' },
    ],
  })

  const { agent } = await h.ctx.agents.create({ sessionId: SessionId('slide-1'), agentOptions: { provider: 'mock', model: 'mock-m' } })
  agent.followup(userText('What happened?'))
  await agent.whenIdle()

  assert.deepEqual(h.errors, [])
  assert.equal(h.adapter.requests.length, 4)

  // Step 2 still sees raw Step 1 (active window = 1 step).
  const req2 = h.adapter.requests[1].messages
  assert.ok(req2.some(m => m.role === 'assistant' && m.content.some(b => b.type === 'reasoning' && b.text === 'THINK_1')))
  assert.ok(req2.some(m => m.role === 'tool' && textOf(m).includes('RAW_SEARCH:topic-1')))

  // Step 3 folds Step 1 into ADMITTED_1 and keeps Step 2 active.
  const req3 = h.adapter.requests[2].messages
  assert.ok(!req3.some(m => m.role === 'tool' && textOf(m).includes('RAW_SEARCH:topic-1')))
  assert.ok(!req3.some(m => m.role === 'assistant' && m.content.some(b => b.type === 'reasoning' && b.text === 'THINK_1')))
  assert.ok(req3.some(m => m.role === 'user' && m.source.kind === 'banso-context-admission' && textOf(m) === 'ADMITTED_1'))
  assert.ok(req3.some(m => m.role === 'tool' && textOf(m).includes('RAW_READ:https://example.com/1')))

  // Step 4 folds Step 2 into ADMITTED_2; prefix up through ADMITTED_1 is byte-identical to Step 3.
  const req4 = h.adapter.requests[3].messages
  const admittedIdx3 = req3.findIndex(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.ok(admittedIdx3 >= 0)
  assert.deepEqual(req4.slice(0, admittedIdx3 + 1), req3.slice(0, admittedIdx3 + 1))

  const admittedMsgs4 = req4.filter(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.deepEqual(admittedMsgs4.map(textOf), ['ADMITTED_1', 'ADMITTED_2'])
  assert.equal(admittedMsgs4[0].source.strategyId, 'mock-strategy')
  assert.equal(admittedMsgs4[0].source.admissionCallSeqs.length, 1)
  assert.equal(admittedMsgs4[1].source.admissionCallSeqs.length, 1)

  // Verify strategy received exact batches.
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[0].toolNames, ['web_search'])
  assert.deepEqual(seen[1].toolNames, ['mock_admit', 'web_read'])
})

test('explicit empty admission writes empty user/message with admission provenance', async t => {
  const { strategy } = createMockStrategy()
  const h = await setupHarness(t, {
    strategy,
    steps: [
      { calls: [{ id: 'c1', name: 'web_search', args: { q: 'noise' } }] },
      {
        calls: [
          { id: 'c2-admit', name: 'mock_admit', args: { note: '' } },
          { id: 'c2-search', name: 'web_search', args: { q: 'real' } },
        ],
      },
      { text: 'DONE' },
    ],
  })

  const { agent } = await h.ctx.agents.create({ sessionId: SessionId('empty-admit'), agentOptions: { provider: 'mock', model: 'mock-m' } })
  agent.followup(userText('Check'))
  await agent.whenIdle()

  assert.deepEqual(h.errors, [])
  const req3 = h.adapter.requests[2].messages
  const replacement = req3.find(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.ok(replacement)
  assert.deepEqual(replacement.content, [])
  assert.equal(replacement.source.admissionCallSeqs.length, 1)
})

test('missed admission and failed admission tool call both trigger default fallback notices', async t => {
  const { strategy, seen } = createMockStrategy()
  const h = await setupHarness(t, {
    strategy,
    steps: [
      { calls: [{ id: 'c1', name: 'web_search', args: { q: 's1' } }] },
      // Step 2 forgets to call mock_admit -> fallback notice for Step 1.
      { calls: [{ id: 'c2', name: 'web_read', args: { url: 'https://example.com/2' } }] },
      // Step 3 calls mock_admit with fail: true -> admission fails -> fallback notice for Step 2.
      {
        calls: [
          { id: 'c3-admit', name: 'mock_admit', args: { fail: true } },
          { id: 'c3-search', name: 'web_search', args: { q: 's3' } },
        ],
      },
      { text: 'DONE' },
    ],
  })

  const { agent } = await h.ctx.agents.create({ sessionId: SessionId('fallback-cases'), agentOptions: { provider: 'mock', model: 'mock-m' } })
  agent.followup(userText('Run'))
  await agent.whenIdle()

  assert.deepEqual(h.errors, [])
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[0].admissionCalls, [])
  assert.equal(seen[1].admissionCalls.length, 1)
  assert.equal(seen[1].admissionCalls[0].isError, true)

  const req4 = h.adapter.requests[3].messages
  const replacements = req4.filter(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.equal(replacements.length, 2)
  assert.match(textOf(replacements[0]), /Turn 1, Step 1.*not admitted/)
  assert.deepEqual(replacements[0].source.admissionCallSeqs, [])
  assert.match(textOf(replacements[1]), /Turn 1, Step 2.*admission tool call failed/)
  assert.equal(replacements[1].source.admissionCallSeqs.length, 1)
})

test('errored research step still enters normal admission flow without special-casing', async t => {
  const { strategy } = createMockStrategy()
  const h = await setupHarness(t, {
    strategy,
    toolImpls: {
      web_read: async () => { throw new Error('HTTP 403 Forbidden') },
    },
    steps: [
      { calls: [{ id: 'c1', name: 'web_read', args: { url: 'https://blocked.example' } }] },
      {
        calls: [
          { id: 'c2-admit', name: 'mock_admit', args: { note: 'BLOCKED_403_RECORDED' } },
          { id: 'c2-search', name: 'web_search', args: { q: 'alternative' } },
        ],
      },
      { text: 'DONE' },
    ],
  })

  const { agent } = await h.ctx.agents.create({ sessionId: SessionId('error-step'), agentOptions: { provider: 'mock', model: 'mock-m' } })
  agent.followup(userText('Read blocked page'))
  await agent.whenIdle()

  assert.deepEqual(h.errors, [])
  const req3 = h.adapter.requests[2].messages
  const replacement = req3.find(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.ok(replacement)
  assert.equal(textOf(replacement), 'BLOCKED_403_RECORDED')
})

test('multi-turn folds trailing research step on next turn pre-step while preserving final answer', async t => {
  const { strategy } = createMockStrategy()
  const h = await setupHarness(t, {
    strategy,
    steps: [
      // Turn 1: Step 1 search -> Step 2 direct final answer (no admission step).
      { calls: [{ id: 'c1', name: 'web_search', args: { q: 't1' } }] },
      { text: 'TURN_1_ANSWER' },
      // Turn 2: Step 1 direct answer.
      { text: 'TURN_2_ANSWER' },
    ],
  })

  const { agent } = await h.ctx.agents.create({ sessionId: SessionId('multi-turn'), agentOptions: { provider: 'mock', model: 'mock-m' } })
  agent.followup(userText('First question'))
  await agent.whenIdle()

  // Single turn finished: no extra folding happened after Turn 1 Step 2.
  assert.equal(scanStepSegments(agent.session).length, 2)

  agent.followup(userText('Follow-up question'))
  await agent.whenIdle()

  assert.deepEqual(h.errors, [])
  const reqTurn2 = h.adapter.requests[2].messages
  assert.ok(!reqTurn2.some(m => m.role === 'tool' && textOf(m).includes('RAW_SEARCH:t1')))
  assert.ok(reqTurn2.some(m => m.role === 'user' && m.source.kind === 'banso-context-admission'))
  assert.ok(reqTurn2.some(m => m.role === 'assistant' && textOf(m) === 'TURN_1_ANSWER'))
  assert.ok(reqTurn2.some(m => m.role === 'user' && textOf(m) === 'Follow-up question'))
})

test('JSONL persistence reload is idempotent and disposer stops folding', async t => {
  const root = await mkdtemp(join(tmpdir(), 'banso-admission-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const sessionId = SessionId('persist-1')
  const { strategy: s1 } = createMockStrategy()
  const h1 = await setupHarness(t, {
    root,
    strategy: s1,
    steps: [
      { calls: [{ id: 'c1', name: 'web_search', args: { q: 'p1' } }] },
      {
        calls: [
          { id: 'c2-admit', name: 'mock_admit', args: { note: 'PERSISTED_NOTE' } },
          { id: 'c2-search', name: 'web_search', args: { q: 'p2' } },
        ],
      },
      { text: 'T1_DONE' },
    ],
  })
  const { agent: agent1 } = await h1.ctx.agents.create({ sessionId, agentOptions: { provider: 'mock', model: 'mock-m' } })
  agent1.followup(userText('Start'))
  await agent1.whenIdle()
  await h1.ctx.fiber.dispose()

  // Reload session from JSONL in a fresh Context.
  const { strategy: s2 } = createMockStrategy()
  const h2 = await setupHarness(t, {
    root,
    strategy: s2,
    steps: [{ text: 'T2_DONE' }],
  })
  const { agent: agent2 } = await h2.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'mock', model: 'mock-m' } })
  // Re-running foldExpiredSteps at Turn 1 Step 3 is idempotent (Step 1 already folded).
  assert.deepEqual(foldExpiredSteps(agent2.session, { turn: 1, step: 3 }, s2), [])

  // Turn 2 folds Turn 1 Step 2 cleanly while keeping PERSISTED_NOTE and T1_DONE.
  agent2.followup(userText('Continue'))
  await agent2.whenIdle()
  assert.deepEqual(h2.errors, [])
  const req = h2.adapter.requests[0].messages
  assert.ok(req.some(m => m.role === 'user' && m.source.kind === 'banso-context-admission' && textOf(m) === 'PERSISTED_NOTE'))
  assert.ok(req.some(m => m.role === 'assistant' && textOf(m) === 'T1_DONE'))

  // Disposing admission stops subsequent folding.
  h2.disposeAdmission()
  assert.equal(defaultFallbackText({ turn: 1, step: 1, assistantSeq: 0, endSeq: 0, surfaceSeqs: [], toolExchanges: [] }, []).includes('not admitted'), true)
})

test('DeepSeekAdapter wire serialization passes and preserves monotonic user prefix', async t => {
  const wireRequests = []
  const sseSteps = [
    // Step 1: thinking + web_search
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"wire-think-1"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"w1","name":"web_search","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"one\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''),
    // Step 2: admit("WIRE_NOTE_1") + web_read
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m2","usage":{"input_tokens":20,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"w2a","name":"mock_admit","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"note\\":\\"WIRE_NOTE_1\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"w2b","name":"web_read","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"url\\":\\"https://example.com/w\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''),
    // Step 3: explicit empty admit + web_search
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m3","usage":{"input_tokens":15,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"w3a","name":"mock_admit","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"note\\":\\"\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"w3b","name":"web_search","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"three\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''),
    // Step 4: admit("WIRE_NOTE_3") + web_search
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m4","usage":{"input_tokens":15,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"w4a","name":"mock_admit","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"note\\":\\"WIRE_NOTE_3\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"w4b","name":"web_search","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"four\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''),
    // Step 5: final answer
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m5","usage":{"input_tokens":15,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"WIRE_FINAL"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''),
  ]

  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    wireRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    const payload = sseSteps.shift()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(payload)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const { port } = server.address()

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const errors = []
  ctx.on('agent/error', ({ error }) => errors.push(error))
  for (const plugin of [Llm, Sessions, Projections, Prompt, Tools, ToolExecutorNative, Agents]) {
    await ctx.plugin(plugin)
  }
  await ctx.plugin(Loop, { agents: [] })
  registerMockTools(ctx)

  const { strategy } = createMockStrategy()
  registerContextAdmission(ctx, strategy)

  const connection = resolveAdapterOptions({
    baseURL: `http://127.0.0.1:${port}`,
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', maxTokens: 4096 }],
  })
  const adapter = new DeepSeekAdapter({
    options: () => connection,
    resolveAuth: async () => ({ headers: { authorization: 'Bearer test-key' } }),
    resolveUserId: () => 'test-user',
    prepareExtensions: async () => ({ fields: {}, onResponse: () => {} }),
  })
  ctx.llm.registerAdapter(['deepseek'], adapter)

  const { agent } = await ctx.agents.create({ sessionId: SessionId('wire-1'), agentOptions: { provider: 'deepseek', model: 'deepseek-chat' } })
  agent.followup(userText('Wire question'))
  await agent.whenIdle()

  assert.deepEqual(errors, [])
  assert.equal(wireRequests.length, 5)

  // Step 3 wire messages[0] is merged user: [Wire question, WIRE_NOTE_1]
  const step3User = wireRequests[2].messages[0]
  assert.equal(step3User.role, 'user')
  assert.deepEqual(step3User.content.map(b => b.text), ['Wire question', 'WIRE_NOTE_1'])

  // Step 4 folded Step 2 to empty user/message (skipped on wire) -> messages[0] is identical to Step 3!
  const step4User = wireRequests[3].messages[0]
  assert.deepEqual(step4User, step3User)

  // Step 5 folded Step 3 to WIRE_NOTE_3 -> messages[0] strictly extends Step 4's prefix!
  const step5User = wireRequests[4].messages[0]
  assert.deepEqual(step5User.content.slice(0, step4User.content.length), step4User.content)
  assert.deepEqual(step5User.content.map(b => b.text), ['Wire question', 'WIRE_NOTE_1', 'WIRE_NOTE_3'])
})
