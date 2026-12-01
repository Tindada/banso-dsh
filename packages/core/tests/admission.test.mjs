import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Agents from '@deepseek-ai/dsh-agent'
import Loop from '@deepseek-ai/dsh-agent-loop'
import Llm, { LlmAdapter, createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import Sessions, { SessionId } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import Projections from '@deepseek-ai/dsh-session-projection'
import Prompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as ToolExecutorNative from '@deepseek-ai/dsh-tool-executor-native'
import * as WebTools from '@deepseek-ai/dsh-tool-web'
import Web from '@deepseek-ai/dsh-web'
import * as Admission from '../lib/admission/index.js'
import {
  ADMIT_MATERIALS_TOOL_NAME,
  CLEARED_RESULT_TEXT,
  admissionProjection,
} from '../lib/admission/index.js'
import * as Materials from '../lib/materials/index.js'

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

async function setup(t, {
  steps = [],
  root,
  sessionId = SessionId('admission-test'),
  createAgent = true,
  researchBudget = 15,
  maxDirectChars = 100_000,
  searchHandler,
  fetchHandler,
} = {}) {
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
      if (fetchHandler !== undefined) return fetchHandler(request)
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
  await ctx.plugin(Admission, { maxDirectChars })

  const adapter = new ScriptedAdapter(steps)
  ctx.llm.registerAdapter(['mock'], adapter)
  if (!createAgent) {
    return { ctx, adapter, errors }
  }
  const { agent } = await ctx.agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'scripted' },
  })
  const runTurn = async text => {
    agent.followup(userText(text))
    await agent.whenIdle()
  }
  return { ctx, agent, session: agent.session, adapter, errors, runTurn }
}

test('replaces expired search and read tool results in place while preserving assistant messages, cached URL reuse, and admit receipts', async t => {
  const { session, adapter, errors, runTurn } = await setup(t, {
    steps: [
      {
        text: 'Step 1 thinking: let us search first.',
        calls: [{ id: 'c1', name: 'web_search', args: { queries: ['alpha beta'] } }],
      },
      {
        text: 'Step 2 thinking: admit S2 and read Beta.',
        calls: [
          { id: 'c2', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S2'] } },
          { id: 'c3', name: 'web_read', args: { url: 'https://example.com/b', mode: 'direct' } },
        ],
      },
      {
        text: 'Step 3 thinking: admit S4, ignore S999, and reuse cached Beta via anchor URL.',
        calls: [
          { id: 'c4', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S4', 'S999'] } },
          { id: 'c5', name: 'web_read', args: { url: 'https://example.com/b#section', mode: 'direct' } },
        ],
      },
      {
        text: 'Step 4 thinking: admit cached read S5 and run one more search to discard explicitly.',
        calls: [
          { id: 'c6', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S5'] } },
          { id: 'c7', name: 'web_search', args: { queries: ['discard me'] } },
        ],
      },
      {
        text: 'Step 5 thinking: explicitly pass [] to discard S6-S8.',
        calls: [{ id: 'c8', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: [] } }],
      },
      { text: 'Final answer.' },
    ],
  })

  await runTurn('Find facts about Beta')
  assert.deepEqual(errors, [])
  assert.equal(adapter.requests.length, 6)

  // admit_materials stays present in tool list across every step for stable KV Cache tool headers.
  for (const req of adapter.requests) {
    assert.ok(req.tools.some(tool => tool.name === ADMIT_MATERIALS_TOOL_NAME))
  }

  // Step 2 sees step 1's temporary search result with handles and budget footer.
  const req2Tool = adapter.requests[1].messages.find(m => m.role === 'tool' && m.toolCallId === 'c1')
  assert.ok(req2Tool)
  const req2Text = textOf(req2Tool)
  assert.match(req2Text, /<temporary_result handles="S1, S2, S3">/)
  assert.match(req2Text, /Research budget: 15\. Attempts used: 1\. Remaining: 14\./)

  // Step 3 sees step 1's assistant message preserved and c1 replaced in place with only Beta (no handles, no budget).
  const req3Msgs = adapter.requests[2].messages
  const step1Assistant = req3Msgs.find(m => m.role === 'assistant' && textOf(m).includes('Step 1 thinking'))
  assert.ok(step1Assistant, 'step 1 assistant message must stay in surface')
  const req3C1 = req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'c1')
  assert.ok(req3C1)
  const req3C1Text = textOf(req3C1)
  assert.match(req3C1Text, /<retained_materials>/)
  assert.match(req3C1Text, /https:\/\/example\.com\/b/)
  assert.doesNotMatch(req3C1Text, /https:\/\/example\.com\/a/)
  assert.doesNotMatch(req3C1Text, /Material: S2/)
  assert.doesNotMatch(req3C1Text, /Research budget:/)

  // Step 2's admit_materials receipt stays untouched and step 2's web_read is still in the active temporary window.
  const req3C2 = req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'c2')
  assert.ok(req3C2)
  assert.match(textOf(req3C2), /Admitted to <retained_materials>: S2\./)
  const req3C3 = req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'c3')
  assert.ok(req3C3)
  assert.match(textOf(req3C3), /<temporary_result handles="S4">/)

  // Step 4 sees c3 replaced in place with retained body, c4 receipt intact, and c5 reusing saved page.
  const req4Msgs = adapter.requests[3].messages
  const req4C3 = req4Msgs.find(m => m.role === 'tool' && m.toolCallId === 'c3')
  assert.ok(req4C3)
  const req4C3Text = textOf(req4C3)
  assert.match(req4C3Text, /<retained_materials>/)
  assert.match(req4C3Text, /BODY FOR https:\/\/example\.com\/b/)
  assert.doesNotMatch(req4C3Text, /Material: S4/)
  assert.doesNotMatch(req4C3Text, /Research budget:/)

  const req4C4 = req4Msgs.find(m => m.role === 'tool' && m.toolCallId === 'c4')
  assert.ok(req4C4)
  assert.match(textOf(req4C4), /Admitted to <retained_materials>: S4\./)
  assert.match(textOf(req4C4), /Ignored.*S999/)

  const req4C5 = req4Msgs.find(m => m.role === 'tool' && m.toolCallId === 'c5')
  assert.ok(req4C5)
  assert.match(textOf(req4C5), /<temporary_result handles="S5">/)
  assert.match(textOf(req4C5), /Saved page reused\./)

  // Step 5 sees cached URL reuse (c5) replaced in place using body restored from materials cache.
  const req5C5 = adapter.requests[4].messages.find(m => m.role === 'tool' && m.toolCallId === 'c5')
  assert.ok(req5C5)
  assert.match(textOf(req5C5), /<retained_materials>/)
  assert.match(textOf(req5C5), /BODY FOR https:\/\/example\.com\/b/)
  assert.doesNotMatch(textOf(req5C5), /Saved page reused\./)

  // Step 6 sees explicitly discarded search (c7, handles: []) replaced in place with CLEARED_RESULT_TEXT.
  const req6C7 = adapter.requests[5].messages.find(m => m.role === 'tool' && m.toolCallId === 'c7')
  assert.ok(req6C7)
  assert.equal(textOf(req6C7), CLEARED_RESULT_TEXT)

  // Verify admit_materials meta stores only { admitted, ignored } without redundant foldedText.
  const admitEvents = session.snapshotEvents().filter(
    ev => ev.type === 'tool/result' && ev.surfaceOp === 'append' && ['c2', 'c4', 'c8'].includes(ev.data.message.toolCallId),
  )
  assert.equal(admitEvents.length, 3)
  assert.deepEqual(admitEvents[0].data.meta, { admitted: ['S2'], ignored: [] })
  assert.deepEqual(admitEvents[1].data.meta, { admitted: ['S4'], ignored: ['S999'] })
  assert.deepEqual(admitEvents[2].data.meta, { admitted: [], ignored: [] })
})

test('replaces parallel tool calls in one step independently regardless of completion order', async t => {
  const { adapter, errors, runTurn } = await setup(t, {
    searchHandler: async request => {
      if (request.query === 'first') {
        // Delay first search so second search completes out of order.
        await new Promise(resolve => setTimeout(resolve, 25))
        return {
          sources: [
            { url: 'https://one.example/1', title: 'One-1', snippet: 'First query hit 1' },
            { url: 'https://one.example/2', title: 'One-2', snippet: 'First query hit 2' },
          ],
          truncated: false,
        }
      }
      return {
        sources: [
          { url: 'https://two.example/1', title: 'Two-1', snippet: 'Second query hit 1' },
          { url: 'https://two.example/2', title: 'Two-2', snippet: 'Second query hit 2' },
        ],
        truncated: false,
      }
    },
    steps: [
      {
        text: 'Step 1: parallel searches and read.',
        calls: [
          { id: 's1', name: 'web_search', args: { queries: ['first'] } },
          { id: 's2', name: 'web_search', args: { queries: ['second'] } },
          { id: 'r1', name: 'web_read', args: { url: 'https://example.com/report', mode: 'extract', focus: 'revenue' } },
        ],
      },
      {
        text: 'Step 2: admit S1 from first search and S5 from read; discard all of second search.',
        calls: [{ id: 'a1', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S1', 'S5'] } }],
      },
      { text: 'Done.' },
    ],
  })

  await runTurn('Check parallel results')
  assert.deepEqual(errors, [])

  const req3Msgs = adapter.requests[2].messages
  const s1Text = textOf(req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 's1'))
  const s2Text = textOf(req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 's2'))
  const r1Text = textOf(req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'r1'))

  assert.match(s1Text, /<retained_materials>/)
  assert.match(s1Text, /https:\/\/one\.example\/1/)
  assert.doesNotMatch(s1Text, /https:\/\/one\.example\/2/)
  assert.doesNotMatch(s1Text, /https:\/\/two\.example/)

  assert.equal(s2Text, CLEARED_RESULT_TEXT)

  assert.match(r1Text, /<retained_materials>/)
  assert.match(r1Text, /Extracted fact: revenue rose 20%\./)
})

test('leaves empty search, failed fetch, and tool errors untouched without temporary tags or replacement', async t => {
  const { adapter, errors, runTurn } = await setup(t, {
    searchHandler: async () => ({ sources: [], truncated: false }),
    fetchHandler: async () => {
      throw new Error('404 Not Found')
    },
    steps: [
      {
        text: 'Step 1: empty search, failing fetch, and invalid read args.',
        calls: [
          { id: 'empty_s', name: 'web_search', args: { queries: ['nothing'] } },
          { id: 'fail_r', name: 'web_read', args: { url: 'https://example.com/missing', mode: 'direct' } },
          { id: 'err_r', name: 'web_read', args: { url: 'ftp://invalid.example', mode: 'direct' } },
        ],
      },
      {
        text: 'Step 2: follow up without admission.',
        calls: [{ id: 'noop_a', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: [] } }],
      },
      { text: 'Final.' },
    ],
  })

  await runTurn('Handle failures cleanly')
  assert.deepEqual(errors, [])

  // Step 2: none of the three results should be wrapped in <temporary_result>.
  for (const callId of ['empty_s', 'fail_r', 'err_r']) {
    const req2Msg = adapter.requests[1].messages.find(m => m.role === 'tool' && m.toolCallId === callId)
    assert.ok(req2Msg, `step 2 should include ${callId}`)
    assert.doesNotMatch(textOf(req2Msg), /<temporary_result/)
  }

  // Step 3: none of the three results should be replaced with CLEARED_RESULT_TEXT.
  for (const callId of ['empty_s', 'fail_r', 'err_r']) {
    const req2Msg = adapter.requests[1].messages.find(m => m.role === 'tool' && m.toolCallId === callId)
    const req3Msg = adapter.requests[2].messages.find(m => m.role === 'tool' && m.toolCallId === callId)
    assert.ok(req3Msg, `step 3 should include ${callId}`)
    assert.equal(textOf(req3Msg), textOf(req2Msg))
    assert.notEqual(textOf(req3Msg), CLEARED_RESULT_TEXT)
  }
})

test('carries trailing step across turn boundary for Turn 2 step 1 admission and unions multiple admit_materials calls', async t => {
  const { adapter, errors, runTurn } = await setup(t, {
    steps: [
      // Turn 1: search then answer directly without calling admit_materials.
      {
        text: 'Turn 1 step 1 search.',
        calls: [{ id: 't1_s1', name: 'web_search', args: { queries: ['turn1'] } }],
      },
      { text: 'Turn 1 answer.' },
      // Turn 2 step 1: sees Turn 1's trailing <temporary_result>, admits S2 from Turn 1, and starts new search.
      {
        text: 'Turn 2 step 1 admit Turn 1 handle S2 and search.',
        calls: [
          { id: 't2_a0', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S2'] } },
          { id: 't2_s1', name: 'web_search', args: { queries: ['turn2'] } },
        ],
      },
      // Turn 2 step 2: double admit S4 and S6 in parallel.
      {
        text: 'Turn 2 step 2 double admit.',
        calls: [
          { id: 't2_a1', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S4'] } },
          { id: 't2_a2', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S6'] } },
        ],
      },
      { text: 'Turn 2 answer.' },
    ],
  })

  await runTurn('Turn 1 question')
  await runTurn('Turn 2 question')
  assert.deepEqual(errors, [])

  // Turn 2 step 1 still sees Turn 1's trailing search in <temporary_result> active window.
  const turn2Req1 = adapter.requests[2].messages
  const t1SearchOnT2S1 = turn2Req1.find(m => m.role === 'tool' && m.toolCallId === 't1_s1')
  assert.ok(t1SearchOnT2S1)
  assert.match(textOf(t1SearchOnT2S1), /<temporary_result handles="S1, S2, S3">/)
  assert.ok(turn2Req1.find(m => m.role === 'assistant' && textOf(m).includes('Turn 1 step 1 search.')))

  // Turn 2 step 2 sees Turn 1's search replaced in place with S2 (Beta) admitted during Turn 2 step 1.
  const turn2Req2 = adapter.requests[3].messages
  const t1SearchOnT2S2 = turn2Req2.find(m => m.role === 'tool' && m.toolCallId === 't1_s1')
  assert.ok(t1SearchOnT2S2)
  assert.match(textOf(t1SearchOnT2S2), /<retained_materials>/)
  assert.match(textOf(t1SearchOnT2S2), /https:\/\/example\.com\/b/)
  assert.doesNotMatch(textOf(t1SearchOnT2S2), /https:\/\/example\.com\/a/)

  // Turn 2 step 3 sees both S4 (Alpha) and S6 (Gamma) retained, excluding S5 (Beta).
  const turn2Req3 = adapter.requests[4].messages
  const t2Search = turn2Req3.find(m => m.role === 'tool' && m.toolCallId === 't2_s1')
  assert.ok(t2Search)
  const t2Text = textOf(t2Search)
  assert.match(t2Text, /<retained_materials>/)
  assert.match(t2Text, /https:\/\/example\.com\/a/)
  assert.match(t2Text, /https:\/\/example\.com\/c/)
  assert.doesNotMatch(t2Text, /https:\/\/example\.com\/b/)
})

test('safely skips nodes already replaced externally and keeps projection state schema-valid', async t => {
  const { ctx, session, errors, runTurn } = await setup(t, {
    steps: [
      {
        text: 'Step 1 search.',
        calls: [{ id: 'ext1', name: 'web_search', args: { queries: ['external replace'] } }],
      },
      {
        text: 'Step 2 admit.',
        calls: [{ id: 'ext_a', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S1'] } }],
      },
      { text: 'Done.' },
    ],
  })

  // Intercept after step 2 finishes (just before step 3 pre-step) by externally replacing ext1.
  let replacedExternally = false
  ctx.on('agent/pre-step', async ({ step }, next) => {
    if (step === 3 && !replacedExternally) {
      replacedExternally = true
      const ev = session.snapshotEvents().find(
        e => e.type === 'tool/result' && e.surfaceOp === 'append' && e.data.message.toolCallId === 'ext1',
      )
      assert.ok(ev)
      session.append('tool/result', {
        ...ev.data,
        message: freezeMessage({
          ...ev.data.message,
          content: [{ type: 'text', text: '[Externally pruned]' }],
        }),
      }, {
        surfaceOp: { op: 'replace', startSeq: ev.seq, endSeq: ev.seq },
        sourceEventSeqs: [ev.seq],
      })
    }
    return next()
  }, { prepend: true })

  await runTurn('External compaction coexistence')
  assert.deepEqual(errors, [])

  const finalExt1 = session.deriveMessages().find(m => m.role === 'tool' && m.toolCallId === 'ext1')
  assert.ok(finalExt1)
  assert.equal(textOf(finalExt1), '[Externally pruned]')

  // Verify projection state conforms to its zod schema and has no leftover pending steps.
  const handle = await ctx.sessionProjections.register(admissionProjection)
  const finalState = handle.stateOf(session)
  assert.doesNotThrow(() => admissionProjection.stateSchema.parse(finalState))
  assert.equal(finalState.active, null)
  assert.deepEqual(finalState.outgoing, [])
})

test('JSONL persistence reload preserves replaced results without double-folding and keeps handles monotonic', async t => {
  const root = await mkdtemp(join(tmpdir(), 'banso-admission-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const sessionId = SessionId('persist-1')
  const h1 = await setup(t, {
    root,
    sessionId,
    steps: [
      {
        text: 'Turn 1 step 1 search.',
        calls: [{ id: 'p1', name: 'web_search', args: { queries: ['p1'] } }],
      },
      {
        text: 'Turn 1 step 2 admit S1 and search again.',
        calls: [
          { id: 'p2a', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S1'] } },
          { id: 'p2s', name: 'web_search', args: { queries: ['p2'] } },
        ],
      },
      { text: 'T1_DONE' },
    ],
  })
  await h1.runTurn('Start')
  assert.deepEqual(h1.errors, [])
  await h1.ctx.fiber.dispose()

  // Reload session from JSONL in a fresh Context and run Turn 2.
  const h2 = await setup(t, {
    root,
    createAgent: false,
    steps: [
      {
        text: 'Turn 2 step 1 search.',
        calls: [{ id: 'p3', name: 'web_search', args: { queries: ['p3'] } }],
      },
      { text: 'T2_DONE' },
    ],
  })
  const { agent: agent2 } = await h2.ctx.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'scripted' },
  })
  agent2.followup(userText('Continue'))
  await agent2.whenIdle()
  assert.deepEqual(h2.errors, [])

  // Turn 2 step 1 sees p1 retained (not double-folded) and p2s carried over as active <temporary_result>.
  const req1Msgs = h2.adapter.requests[0].messages
  const p1 = req1Msgs.find(m => m.role === 'tool' && m.toolCallId === 'p1')
  const p2sOnT2S1 = req1Msgs.find(m => m.role === 'tool' && m.toolCallId === 'p2s')
  assert.ok(p1 && p2sOnT2S1)
  assert.match(textOf(p1), /<retained_materials>[\s\S]*https:\/\/example\.com\/a/)
  assert.match(textOf(p2sOnT2S1), /<temporary_result handles="S4, S5, S6">/)
  assert.ok(req1Msgs.some(m => m.role === 'assistant' && textOf(m) === 'T1_DONE'))

  // Turn 2 step 2 sees unadmitted p2s cleared in place and p3 continuing monotonic handles from S7.
  const req2Msgs = h2.adapter.requests[1].messages
  const p2sOnT2S2 = req2Msgs.find(m => m.role === 'tool' && m.toolCallId === 'p2s')
  const p3 = req2Msgs.find(m => m.role === 'tool' && m.toolCallId === 'p3')
  assert.ok(p2sOnT2S2 && p3)
  assert.equal(textOf(p2sOnT2S2), CLEARED_RESULT_TEXT)
  assert.match(textOf(p3), /<temporary_result handles="S7, S8, S9">/)

  // p1 was replaced exactly once across the entire persisted + resumed log.
  const p1Replaces = agent2.session.snapshotEvents().filter(
    ev => ev.type === 'tool/result' && typeof ev.surfaceOp === 'object' && ev.surfaceOp.op === 'replace' && ev.data.message.toolCallId === 'p1',
  )
  assert.equal(p1Replaces.length, 1)
})

test('DeepSeekAdapter wire serialization preserves thinking blocks and pairs in-place replaced tool results', async t => {
  const wireRequests = []
  const sseSteps = [
    // Step 1: thinking + web_search
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"wire-think-1"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"w1","name":"web_search","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"queries\\":[\\"one\\"]}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''),
    // Step 2: admit S1 + web_read
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m2","usage":{"input_tokens":20,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"w2a","name":"admit_materials","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"handles\\":[\\"S1\\"]}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"w2b","name":"web_read","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"url\\":\\"https://example.com/a\\",\\"mode\\":\\"direct\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''),
    // Step 3: explicit empty admit [] -> clears w2b
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m3","usage":{"input_tokens":15,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"w3a","name":"admit_materials","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"handles\\":[]}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''),
    // Step 4: final answer
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m4","usage":{"input_tokens":15,"output_tokens":0}}}\n\n',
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

  const h = await setup(t, { createAgent: false })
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
  h.ctx.llm.registerAdapter(['deepseek'], adapter)

  const { agent } = await h.ctx.agents.create({
    sessionId: SessionId('wire-1'),
    agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  agent.followup(userText('Wire question'))
  await agent.whenIdle()

  assert.deepEqual(h.errors, [])
  assert.equal(wireRequests.length, 4)

  // Step 4 wire payload preserves Step 1's thinking block, pairs w1 with retained materials, and w2b with cleared text.
  const step4Msgs = wireRequests[3].messages
  const step1Assistant = step4Msgs.find(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b.type === 'thinking'))
  assert.ok(step1Assistant, 'step 1 assistant thinking block must survive in-place replacement')
  assert.equal(step1Assistant.content.find(b => b.type === 'thinking').thinking, 'wire-think-1')

  const toolResults = step4Msgs.flatMap(m => (Array.isArray(m.content) ? m.content.filter(b => b.type === 'tool_result') : []))
  const w1Result = toolResults.find(b => b.tool_use_id === 'w1')
  const w2bResult = toolResults.find(b => b.tool_use_id === 'w2b')
  assert.ok(w1Result && w2bResult)
  assert.match(JSON.stringify(w1Result.content), /<retained_materials>/)
  assert.match(JSON.stringify(w1Result.content), /https:\/\/example\.com\/a/)
  assert.match(JSON.stringify(w2bResult.content), /Cleared: temporary result was not retained/)
})

test('web_read reminder shows char count while web_search reminder stays plain', async t => {
  const h = await setup(t, {
    fetchHandler: async ({ url }) => ({
      url,
      statusCode: 200,
      body: { kind: 'text', content: 'direct page body' },
      truncated: false,
    }),
    steps: [
      {
        calls: [
          { id: 's1', name: 'web_search', args: { queries: ['q'] } },
          { id: 'd1', name: 'web_read', args: { url: 'https://example.com/page', mode: 'direct' } },
          { id: 'e1', name: 'web_read', args: { url: 'https://example.com/ext', mode: 'extract', focus: 'fact' } },
        ],
      },
      { text: 'DONE' },
    ],
  })

  h.agent.followup(userText('Check reminders'))
  await h.agent.whenIdle()
  assert.deepEqual(h.errors, [])

  const req2Msgs = h.adapter.requests[1].messages
  const byId = id => textOf(req2Msgs.find(m => m.role === 'tool' && m.toolCallId === id))

  assert.match(byId('s1'), /\[Temporary handles: S1, S2, S3\. Call admit_materials in parallel/)
  assert.match(byId('d1'), /\[Temporary handles: S4 \(\d+ chars\)\. Call admit_materials in parallel/)
  assert.match(byId('e1'), /\[Temporary handles: S5 \(\d+ chars\)\. Call admit_materials in parallel/)
})

test('keeps active temporary batch across multiple plain turns until a later turn admits or enqueues new research', async t => {
  const { adapter, session, errors, runTurn } = await setup(t, {
    steps: [
      // Turn 1: search then answer directly.
      {
        text: 'Turn 1 search.',
        calls: [{ id: 'q1', name: 'web_search', args: { queries: ['first'] } }],
      },
      { text: 'Turn 1 answer.' },
      // Turn 2: plain chat (no research tool, no admit).
      { text: 'Turn 2 plain answer.' },
      // Turn 3: plain chat again (no research tool, no admit).
      { text: 'Turn 3 plain answer.' },
      // Turn 4: new search without admitting Turn 1 -> evicts Turn 1 batch to outgoing, folds on Turn 4 step 2.
      {
        text: 'Turn 4 new search.',
        calls: [{ id: 'q4', name: 'web_search', args: { queries: ['fourth'] } }],
      },
      { text: 'Turn 4 answer.' },
    ],
  })

  await runTurn('T1')
  await runTurn('T2')
  await runTurn('T3')
  assert.deepEqual(errors, [])

  // Across Turn 2 and Turn 3, Turn 1's search stays in <temporary_result> with zero replace events.
  const t3Msgs = adapter.requests[3].messages
  const q1OnT3 = t3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'q1')
  assert.ok(q1OnT3)
  assert.match(textOf(q1OnT3), /<temporary_result handles="S1, S2, S3">/)
  const replaceBeforeT4 = session.snapshotEvents().filter(
    e => 'surfaceOp' in e && typeof e.surfaceOp === 'object' && e.surfaceOp.op === 'replace',
  )
  assert.equal(replaceBeforeT4.length, 0)

  // Turn 4 step 1 still sees q1 as <temporary_result>, then Turn 4 step 2 sees q1 cleared and q4 active.
  await runTurn('T4')
  assert.deepEqual(errors, [])

  const t4Step1Msgs = adapter.requests[4].messages
  assert.match(textOf(t4Step1Msgs.find(m => m.role === 'tool' && m.toolCallId === 'q1')), /<temporary_result handles="S1, S2, S3">/)

  const t4Step2Msgs = adapter.requests[5].messages
  assert.equal(textOf(t4Step2Msgs.find(m => m.role === 'tool' && m.toolCallId === 'q1')), CLEARED_RESULT_TEXT)
  assert.match(textOf(t4Step2Msgs.find(m => m.role === 'tool' && m.toolCallId === 'q4')), /<temporary_result handles="S4, S5, S6">/)
})

test('concurrent web_search completing before admit_materials in the same step still lets admit_materials target the evicted batch', async t => {
  const { ctx, adapter, errors, runTurn } = await setup(t, {
    searchHandler: async () => ({
      sources: [
        { url: 'https://example.com/a', title: 'Alpha', snippet: 'Snippet A' },
        { url: 'https://example.com/b', title: 'Beta', snippet: 'Snippet B' },
      ],
      truncated: false,
    }),
    steps: [
      {
        text: 'Step 1 search.',
        calls: [{ id: 'c1', name: 'web_search', args: { queries: ['first'] } }],
      },
      {
        text: 'Step 2 parallel search + admit.',
        calls: [
          { id: 'c2_search', name: 'web_search', args: { queries: ['second'] } },
          { id: 'c2_admit', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S2', 'S3'] } },
        ],
      },
      { text: 'Step 3 answer.' },
    ],
  })

  // Delay admit_materials so c2_search completes and evicts c1 to outgoing first.
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === ADMIT_MATERIALS_TOOL_NAME) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return next()
  })

  await runTurn('Concurrent order test')
  assert.deepEqual(errors, [])

  const req3Msgs = adapter.requests[2].messages
  const c1Text = textOf(req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'c1'))
  const c2AdmitText = textOf(req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'c2_admit'))
  const c2SearchText = textOf(req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'c2_search'))

  // S2 belonged to c1 (admitted), while S3 belongs to c2_search (must be ignored, not admitted from new batch).
  assert.match(c2AdmitText, /Admitted to <retained_materials>: S2\./)
  assert.match(c2AdmitText, /Ignored.*S3/)
  assert.match(c1Text, /<retained_materials>/)
  assert.match(c1Text, /https:\/\/example\.com\/b/)
  assert.doesNotMatch(c1Text, /https:\/\/example\.com\/a/)
  assert.match(c2SearchText, /<temporary_result handles="S3, S4">/)
})

test('repeated admit_materials in one step intersects each call with target handles and unions admitted sets', async t => {
  const { ctx, adapter, session, errors, runTurn } = await setup(t, {
    steps: [
      {
        text: 'Step 1 search.',
        calls: [{ id: 'r1', name: 'web_search', args: { queries: ['dup'] } }],
      },
      {
        text: 'Step 2 repeated admit alone.',
        calls: [
          { id: 'ra1', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S1', 'S999'] } },
          { id: 'ra2', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S1', 'S3'] } },
        ],
      },
      { text: 'Done.' },
    ],
  })

  await runTurn('Duplicate admit test')
  assert.deepEqual(errors, [])

  const req3Msgs = adapter.requests[2].messages
  const ra1Text = textOf(req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'ra1'))
  const ra2Text = textOf(req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'ra2'))
  const r1Text = textOf(req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'r1'))

  assert.match(ra1Text, /Admitted to <retained_materials>: S1\./)
  assert.match(ra1Text, /Ignored.*S999/)
  assert.match(ra2Text, /Admitted to <retained_materials>: S1, S3\./)
  assert.match(r1Text, /<retained_materials>/)
  assert.match(r1Text, /https:\/\/example\.com\/a/)
  assert.match(r1Text, /https:\/\/example\.com\/c/)
  assert.doesNotMatch(r1Text, /https:\/\/example\.com\/b/)

  // After folding an admit-only step, both active and outgoing are empty.
  const handle = await ctx.sessionProjections.register(admissionProjection)
  const finalState = handle.stateOf(session)
  assert.equal(finalState.active, null)
  assert.deepEqual(finalState.outgoing, [])
})

test('failed fetch or empty search does not evict the active temporary batch', async t => {
  let searchCount = 0
  const { adapter, errors, runTurn } = await setup(t, {
    searchHandler: async () => {
      searchCount++
      if (searchCount === 1) {
        return {
          sources: [
            { url: 'https://example.com/a', title: 'Alpha', snippet: 'Snippet A' },
            { url: 'https://example.com/b', title: 'Beta', snippet: 'Snippet B' },
          ],
          truncated: false,
        }
      }
      return { sources: [], truncated: false }
    },
    fetchHandler: async () => {
      throw new Error('HTTP 403 forbidden')
    },
    steps: [
      {
        text: 'Step 1 valid search.',
        calls: [{ id: 'ok1', name: 'web_search', args: { queries: ['good'] } }],
      },
      {
        text: 'Step 2 empty search and failed read without admit.',
        calls: [
          { id: 'empty2', name: 'web_search', args: { queries: ['empty'] } },
          { id: 'fail2', name: 'web_read', args: { url: 'https://example.com/blocked', mode: 'direct' } },
        ],
      },
      {
        text: 'Step 3 still admits S1 from Step 1.',
        calls: [{ id: 'admit3', name: ADMIT_MATERIALS_TOOL_NAME, args: { handles: ['S1'] } }],
      },
      { text: 'Final answer.' },
    ],
  })

  await runTurn('Failed calls should not evict active batch')
  assert.deepEqual(errors, [])

  // Step 3 still sees ok1 in <temporary_result> (not evicted by empty2/fail2).
  const req3Msgs = adapter.requests[2].messages
  assert.match(textOf(req3Msgs.find(m => m.role === 'tool' && m.toolCallId === 'ok1')), /<temporary_result handles="S1, S2">/)

  // Step 4 sees ok1 retained with S1 after Step 3 admitted it.
  const req4Msgs = adapter.requests[3].messages
  const ok1Final = textOf(req4Msgs.find(m => m.role === 'tool' && m.toolCallId === 'ok1'))
  assert.match(ok1Final, /<retained_materials>/)
  assert.match(ok1Final, /https:\/\/example\.com\/a/)
  assert.doesNotMatch(ok1Final, /https:\/\/example\.com\/b/)
})
