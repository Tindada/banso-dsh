import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Agents from '@deepseek-ai/dsh-agent'
import Loop from '@deepseek-ai/dsh-agent-loop'
import Llm, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import Sessions, { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Prompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as ToolExecutorNative from '@deepseek-ai/dsh-tool-executor-native'
import * as WebTools from '@deepseek-ai/dsh-tool-web'
import Web from '@deepseek-ai/dsh-web'
import { formatUnadmittedFallback } from 'banso-dsh-context-admission'
import * as Materials from 'banso-dsh-materials'
import * as HandleAdmission from '../lib/index.js'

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
      reasoning: { efforts: [{ id: 'off', name: 'Off' }] },
    }
  }

  async *stream(request) {
    if (request.system !== undefined) {
      const text = 'Extracted fact: revenue rose 20%.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    this.requests.push(structuredClone(request))
    const next = this.#steps.shift()
    if (next === undefined) throw new Error(`Unexpected LLM request #${this.requests.length}`)

    let index = 0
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

async function setup(t, { steps, researchBudget = 15, maxDirectChars = 100_000 }) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const errors = []
  ctx.on('agent/error', ({ error }) => errors.push(error))

  for (const plugin of [Llm, Sessions, Projections, Prompt, Tools, ToolExecutorNative, Agents]) {
    await ctx.plugin(plugin)
  }
  await ctx.plugin(Loop, { agents: [] })
  await ctx.plugin(Web, { searchProvider: 'fixture', fetchProvider: 'fixture' })
  ctx.web.registerSearchProvider({
    id: 'fixture',
    available: () => true,
    async search() {
      return {
        sources: [
          { url: 'https://example.com/a', title: 'Alpha', snippet: 'Alpha snippet' },
          { url: 'https://example.com/b', title: 'Beta', snippet: 'Beta snippet' },
          { url: 'https://example.com/c', title: 'Gamma', snippet: 'Gamma snippet' },
        ],
        truncated: false,
      }
    },
  })
  ctx.web.registerFetchProvider({
    id: 'fixture',
    available: () => true,
    async fetch(request) {
      return {
        url: `${request.url}/final`,
        statusCode: 200,
        body: { kind: 'html', content: `<h1>Page</h1><p>BODY FOR ${request.url}</p>` },
        truncated: false,
      }
    },
  })
  await ctx.plugin(WebTools, { fetch: false })
  await ctx.plugin(Materials, { researchBudget, maxDirectChars })
  await ctx.plugin(HandleAdmission, { maxDirectChars })

  const adapter = new ScriptedAdapter(steps)
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx, adapter, errors }
}

test('filters search sources and direct/extract web_read results by admitted handles', async t => {
  const h = await setup(t, {
    steps: [
      { calls: [{ id: 's1', name: 'web_search', args: { queries: ['q'] } }] },
      {
        calls: [
          { id: 'a2', name: 'admit_materials', args: { handles: ['S1', 'S3'] } },
          { id: 'r2', name: 'web_read', args: { target: 'S1', mode: 'direct' } },
        ],
      },
      {
        calls: [
          { id: 'a3', name: 'admit_materials', args: { handles: ['S1'] } },
          { id: 'r3', name: 'web_read', args: { target: 'S1', mode: 'direct' } }, // reuses cached page
        ],
      },
      {
        calls: [
          { id: 'a4', name: 'admit_materials', args: { handles: ['S1'] } },
          { id: 'r4', name: 'web_read', args: { target: 'S3', mode: 'extract', focus: 'revenue' } },
        ],
      },
      { text: 'FINAL' },
    ],
  })

  const { agent } = await h.ctx.agents.create({
    sessionId: SessionId('handles-main'),
    agentOptions: { provider: 'mock', model: 'mock-m' },
  })
  agent.followup(userText('Find info'))
  await agent.whenIdle()

  assert.deepEqual(h.errors, [])
  assert.equal(h.adapter.requests.length, 5)

  // admit_materials is always present in tool list from Step 1 onward (stable KV Cache tool header).
  for (const req of h.adapter.requests) {
    assert.ok(req.tools.some(tool => tool.name === 'admit_materials'))
  }

  // Step 2 sees the temporary-zone wrapper and reminder listing S1, S2, S3 on the search tool result.
  const searchResult2 = h.adapter.requests[1].messages.find(m => m.role === 'tool' && m.toolCallId === 's1')
  assert.ok(searchResult2)
  assert.match(textOf(searchResult2), /^<temporary_result handles="S1, S2, S3">\n/)
  assert.match(textOf(searchResult2), /\n<\/temporary_result>\n\n\[Temporary: call admit_materials with useful handles from S1, S2, S3 \(or \[\]\)\.\]$/)

  // Step 3: Step 1 folded -> S1 and S3 retained inside <retained_materials>, S2 dropped, temporary wrapper not leaked.
  const req3 = h.adapter.requests[2].messages
  const admitted1 = req3.find(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.ok(admitted1)
  assert.match(textOf(admitted1), /^<retained_materials handles="S1, S3">\n/)
  assert.match(textOf(admitted1), /\n<\/retained_materials>$/)
  assert.match(textOf(admitted1), /Material: S1/)
  assert.match(textOf(admitted1), /Material: S3/)
  assert.doesNotMatch(textOf(admitted1), /Material: S2/)
  assert.doesNotMatch(textOf(admitted1), /Beta snippet/)
  assert.doesNotMatch(textOf(admitted1), /\[Temporary:/)
  assert.doesNotMatch(textOf(admitted1), /<temporary_result/)

  // Step 4: Step 2 folded -> S1 direct page text retained.
  const req4 = h.adapter.requests[3].messages
  const admittedMsgs4 = req4.filter(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.equal(admittedMsgs4.length, 2)
  assert.match(textOf(admittedMsgs4[1]), /BODY FOR https:\/\/example\.com\/a/)

  // Step 5: Step 3 (reused cached page) folded -> still retains page text via materials cache fallback!
  const req5 = h.adapter.requests[4].messages
  const admittedMsgs5 = req5.filter(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.equal(admittedMsgs5.length, 3)
  assert.match(textOf(admittedMsgs5[2]), /BODY FOR https:\/\/example\.com\/a/)
  // Step 4 extract result stays in active window for Step 5.
  assert.ok(req5.some(m => m.role === 'tool' && textOf(m).includes('Extracted fact: revenue rose 20%.')))
})

test('tolerantly ignores unknown handles, supports empty [], and preserves budget independence', async t => {
  const h = await setup(t, {
    researchBudget: 2,
    steps: [
      // Attempt 1/2
      { calls: [{ id: 's1', name: 'web_search', args: { queries: ['q'] } }] },
      // Partial valid + invalid handle; Attempt 2/2 (budget exhausted after this call)
      {
        calls: [
          { id: 'a2', name: 'admit_materials', args: { handles: ['S2', 'S99'] } },
          { id: 'r2', name: 'web_read', args: { target: 'S2', mode: 'direct' } },
        ],
      },
      // Budget is now exhausted: web_search & web_read hidden, admit_materials still available!
      // All-invalid non-empty handles -> no isError, records ignored notice on fold.
      { calls: [{ id: 'a3', name: 'admit_materials', args: { handles: ['S99'] } }] },
      { text: 'DONE' },
    ],
  })

  const { agent } = await h.ctx.agents.create({
    sessionId: SessionId('handles-tolerant'),
    agentOptions: { provider: 'mock', model: 'mock-m' },
  })
  agent.followup(userText('Check budget'))
  await agent.whenIdle()

  assert.deepEqual(h.errors, [])
  assert.equal(h.adapter.requests.length, 4)

  // Step 3: budget exhausted -> research tools hidden, admit_materials still exposed.
  const step3ToolNames = h.adapter.requests[2].tools.map(t => t.name)
  assert.ok(!step3ToolNames.includes('web_search'))
  assert.ok(!step3ToolNames.includes('web_read'))
  assert.ok(step3ToolNames.includes('admit_materials'))

  // Step 2 tool result for admit_materials reported admitted S2 and ignored S99 without error.
  const admitReceipt2 = h.adapter.requests[2].messages.find(m => m.role === 'tool' && m.toolCallId === 'a2')
  assert.ok(admitReceipt2)
  assert.equal(admitReceipt2.isError, false)
  assert.match(textOf(admitReceipt2), /Admitted to <retained_materials>: S2\./)
  assert.match(textOf(admitReceipt2), /Ignored \(not in the current <temporary_result> zone; previously retained handles stay in context\): S99\./)

  // Step 4: Step 1 kept S2 only; Step 2 (all-invalid S99) folded with brief ignored notice.
  const admitted4 = h.adapter.requests[3].messages.filter(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.equal(admitted4.length, 2)
  assert.match(textOf(admitted4[0]), /Material: S2/)
  assert.doesNotMatch(textOf(admitted4[0]), /Material: S1/)
  assert.equal(textOf(admitted4[1]), formatUnadmittedFallback(1, 2))
})

test('explicit empty handles [] folds to empty user/message', async t => {
  const h = await setup(t, {
    steps: [
      { calls: [{ id: 's1', name: 'web_search', args: { queries: ['noise'] } }] },
      {
        calls: [
          { id: 'a2', name: 'admit_materials', args: { handles: [] } },
          { id: 's2', name: 'web_search', args: { queries: ['next'] } },
        ],
      },
      { text: 'DONE' },
    ],
  })

  const { agent } = await h.ctx.agents.create({
    sessionId: SessionId('handles-empty'),
    agentOptions: { provider: 'mock', model: 'mock-m' },
  })
  agent.followup(userText('Discard noise'))
  await agent.whenIdle()

  assert.deepEqual(h.errors, [])
  const req3 = h.adapter.requests[2].messages
  const folded = req3.find(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.ok(folded)
  assert.deepEqual(folded.content, [])
  assert.equal(folded.source.admissionCallSeqs.length, 1)
})
