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
import { formatUnadmittedFallback } from '../lib/admission/base/index.js'
import * as Materials from '../lib/materials/index.js'
import * as HandleAdmission from '../lib/admission/handles/index.js'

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

async function setup(t, { steps, researchBudget = 15, maxDirectChars = 100_000, searchHandler } = {}) {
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
    async search(request) {
      if (searchHandler !== undefined) return searchHandler(request)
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

test('filters search sources and direct/extract web_read results by monotonic temporary handles without leaking handles into retained zone', async t => {
  const h = await setup(t, {
    steps: [
      // Step 1: search returns 3 sources -> stamped S1, S2, S3
      { calls: [{ id: 's1', name: 'web_search', args: { queries: ['q'] } }] },
      // Step 2: admit S1 & S3, web_read /a (direct) -> stamped S4
      {
        calls: [
          { id: 'a2', name: 'admit_materials', args: { handles: ['S1', 'S3'] } },
          { id: 'r2', name: 'web_read', args: { url: 'https://example.com/a', mode: 'direct' } },
        ],
      },
      // Step 3: admit S4, web_read /a#1 (reuses cached page via normalized URL) -> stamped S5
      {
        calls: [
          { id: 'a3', name: 'admit_materials', args: { handles: ['S4'] } },
          { id: 'r3', name: 'web_read', args: { url: 'https://example.com/a#1', mode: 'direct' } },
        ],
      },
      // Step 4: admit S5, web_read /c (extract) -> stamped S6
      {
        calls: [
          { id: 'a4', name: 'admit_materials', args: { handles: ['S5'] } },
          { id: 'r4', name: 'web_read', args: { url: 'https://example.com/c', mode: 'extract', focus: 'revenue' } },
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

  // Step 2 sees the temporary-zone wrapper, stamped handles S1, S2, S3, and preserved Research budget line outside </temporary_result>.
  const searchResult2 = h.adapter.requests[1].messages.find(m => m.role === 'tool' && m.toolCallId === 's1')
  assert.ok(searchResult2)
  assert.match(textOf(searchResult2), /^<temporary_result handles="S1, S2, S3">\n/)
  assert.match(textOf(searchResult2), /Material: S1\nURL: https:\/\/example\.com\/a/)
  assert.match(textOf(searchResult2), /Material: S3\nURL: https:\/\/example\.com\/c/)
  assert.match(textOf(searchResult2), /\n<\/temporary_result>\n\nResearch budget: 15\. Attempts used: 1\. Remaining: 14\.\n\n\[Temporary: call admit_materials with useful handles from S1, S2, S3 \(or \[\]\)\.\]$/)

  // Step 3: Step 1 folded -> /a and /c retained inside <retained_materials> with NO handles; /b dropped.
  const req3 = h.adapter.requests[2].messages
  const admitted1 = req3.find(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.ok(admitted1)
  assert.match(textOf(admitted1), /^<retained_materials>\n/)
  assert.match(textOf(admitted1), /\n<\/retained_materials>$/)
  assert.match(textOf(admitted1), /URL: https:\/\/example\.com\/a/)
  assert.match(textOf(admitted1), /URL: https:\/\/example\.com\/c/)
  assert.doesNotMatch(textOf(admitted1), /URL: https:\/\/example\.com\/b/)
  assert.doesNotMatch(textOf(admitted1), /Beta snippet/)
  assert.doesNotMatch(textOf(admitted1), /Material: S\d+/)
  assert.doesNotMatch(textOf(admitted1), /\[Temporary:/)
  assert.doesNotMatch(textOf(admitted1), /<temporary_result/)

  // Step 3 also sees web_read on /a received a brand-new monotonic handle S4.
  const readResult3 = req3.find(m => m.role === 'tool' && m.toolCallId === 'r2')
  assert.ok(readResult3)
  assert.match(textOf(readResult3), /^<temporary_result handles="S4">\nMaterial: S4\nURL: https:\/\/example\.com\/a/)

  // Step 4: Step 2 folded -> S4 direct page text retained without handle.
  const req4 = h.adapter.requests[3].messages
  const admittedMsgs4 = req4.filter(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.equal(admittedMsgs4.length, 2)
  assert.match(textOf(admittedMsgs4[1]), /BODY FOR https:\/\/example\.com\/a/)
  assert.doesNotMatch(textOf(admittedMsgs4[1]), /Material: S\d+/)

  // Step 5: Step 3 (reused cached page via /a#1) folded -> still retains page text via normalized URL cache!
  const req5 = h.adapter.requests[4].messages
  const admittedMsgs5 = req5.filter(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.equal(admittedMsgs5.length, 3)
  assert.match(textOf(admittedMsgs5[2]), /BODY FOR https:\/\/example\.com\/a/)
  // Step 4 extract result stays in temporary zone with handle S6 for Step 5.
  assert.ok(req5.some(m => m.role === 'tool' && textOf(m).includes('<temporary_result handles="S6">') && textOf(m).includes('Extracted fact: revenue rose 20%.')))
})

test('tolerantly ignores unknown handles, supports empty [], and preserves budget independence', async t => {
  const h = await setup(t, {
    researchBudget: 2,
    steps: [
      // Attempt 1/2 -> S1, S2, S3
      { calls: [{ id: 's1', name: 'web_search', args: { queries: ['q'] } }] },
      // Partial valid + invalid handle; Attempt 2/2 (budget exhausted after this call) -> S4
      {
        calls: [
          { id: 'a2', name: 'admit_materials', args: { handles: ['S2', 'S99'] } },
          { id: 'r2', name: 'web_read', args: { url: 'https://example.com/b', mode: 'direct' } },
        ],
      },
      // Budget is now exhausted: web_search & web_read hidden, admit_materials still available!
      // All-invalid non-empty handles -> no isError, folds with unified fallback notice.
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
  assert.match(textOf(admitReceipt2), /Ignored \(not in the current <temporary_result> zone; previously retained materials stay in context\): S99\./)

  // Step 4: Step 1 kept /b only (without handle); Step 2 (all-invalid S99) folded with unified fallback.
  const admitted4 = h.adapter.requests[3].messages.filter(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.equal(admitted4.length, 2)
  assert.match(textOf(admitted4[0]), /URL: https:\/\/example\.com\/b/)
  assert.doesNotMatch(textOf(admitted4[0]), /URL: https:\/\/example\.com\/a/)
  assert.doesNotMatch(textOf(admitted4[0]), /Material: S\d+/)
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

test('concurrent parallel managed tools allocate distinct handles and admit accurately regardless of completion order', async t => {
  const releases = new Map()
  const h = await setup(t, {
    searchHandler: request => new Promise(resolve => {
      releases.set(request.query, () => resolve({
        sources: request.query === 'q1'
          ? [{ url: 'https://example.com/q1', title: 'Q1', snippet: 'Q1 snippet' }]
          : [{ url: 'https://example.com/q2', title: 'Q2', snippet: 'Q2 snippet' }],
        truncated: false,
      }))
    }),
    steps: [
      {
        calls: [
          { id: 'c1', name: 'web_search', args: { queries: ['q1'] } },
          { id: 'c2', name: 'web_search', args: { queries: ['q2'] } },
        ],
      },
      {
        calls: [
          { id: 'a2', name: 'admit_materials', args: { handles: ['S2'] } },
          { id: 'r2', name: 'web_read', args: { url: 'https://example.com/q1', mode: 'direct' } },
        ],
      },
      { text: 'DONE' },
    ],
  })

  const { agent } = await h.ctx.agents.create({
    sessionId: SessionId('handles-concurrent'),
    agentOptions: { provider: 'mock', model: 'mock-m' },
  })
  const idle = (async () => {
    agent.followup(userText('Parallel search'))
    await agent.whenIdle()
  })()
  for (let i = 0; i < 100 && releases.size < 2; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(releases.size, 2)
  // Resolve q2 BEFORE q1 to verify out-of-order completion still maps S2 to its exact URL.
  releases.get('q2')()
  releases.get('q1')()
  await idle

  assert.deepEqual(h.errors, [])
  const step1Tools = h.adapter.requests[1].messages.filter(m => m.role === 'tool')
  const s2Tool = step1Tools.find(m => textOf(m).includes('Material: S2\n'))
  assert.ok(s2Tool)
  const expectedUrl = textOf(s2Tool).match(/Material: S2\nURL: (\S+)/)[1]

  const folded1 = h.adapter.requests[2].messages.find(m => m.role === 'user' && m.source.kind === 'banso-context-admission')
  assert.ok(folded1)
  assert.match(textOf(folded1), new RegExp(`URL: ${expectedUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  const otherUrl = expectedUrl.endsWith('/q1') ? 'https://example.com/q2' : 'https://example.com/q1'
  assert.doesNotMatch(textOf(folded1), new RegExp(`URL: ${otherUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
})
