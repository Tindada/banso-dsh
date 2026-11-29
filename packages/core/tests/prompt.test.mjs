import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Agents from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm, { LlmAdapter, LlmError, createUserMessage } from '@deepseek-ai/dsh-llm'
import Sessions, { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, { renderPrompt, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import * as ToolExecutorNative from '@deepseek-ai/dsh-tool-executor-native'
import * as BansoPrompt from '../lib/prompt/index.js'
import { RESEARCH_PROMPT } from '../lib/prompt/prompts.js'

const T1 = '2026-10-04T08:00:00.000Z'
const T2 = '2026-10-05T09:00:00.000Z'
const message = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const textOf = msg => msg.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
const snapshots = request => request.messages.filter(msg => textOf(msg).includes('Research reference time (UTC)'))

class Adapter extends LlmAdapter {
  requests = []
  onRequest = () => {}
  async resolveModel(provider, model) { return { provider, id: model, name: model } }
  async *stream(request) {
    this.requests.push(request)
    const chunks = this.onRequest(request, this.requests.length)
    if (chunks) { yield* chunks; return }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'done' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function harness(t, config = {}) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  for (const plugin of [Llm, Sessions, Projections]) await ctx.plugin(plugin)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: true, personaPrefix: 'Banso' })
  for (const plugin of [Tools, ToolExecutorNative, Agents]) await ctx.plugin(plugin)
  await ctx.plugin(AgentLoop, { agents: [] })
  const fiber = await ctx.plugin(BansoPrompt, config)
  const adapter = new Adapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const create = id => ctx.agentLoop.create(SessionId(id), { provider: 'mock', model: 'mock' })
  return { ctx, fiber, adapter, create }
}

test('configured research prompt replaces defaults literally and retains reference time', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(T1) })
  const researchPrompt = 'Custom research rules with {{literal}} text.'
  const { ctx, adapter, create } = await harness(t, { researchPrompt })
  const agent = await create('custom-prompt')
  agent.followup(message('研究'))
  await agent.whenIdle()
  const request = adapter.requests[0]
  const system = textOf(request.messages.find(msg => msg.role === 'system'))
  assert.ok(system.includes(researchPrompt))
  const sections = (await ctx.systemPrompt.assemble({ agent, scope: agent })).sections
    .filter(section => section.name === 'banso:research')
  assert.equal(sections.length, 1)
  assert.equal(sections[0].text, researchPrompt)
  assert.match(textOf(snapshots(request)[0]), new RegExp(T1, 'u'))
})

test('empty research prompt omits research rules', async t => {
  const { ctx } = await harness(t, { researchPrompt: '' })
  assert.equal(renderPrompt(await ctx.systemPrompt.assemble()), 'Banso')
})

test('first request gets time; steering and later steps retain it; next turn refreshes it', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(T1) })
  const { ctx, adapter, create } = await harness(t)
  const agent = await create('time-turns')
  assert.equal(renderContextSnapshot(await ctx.systemPrompt.assemble()), '')
  assert.equal(renderContextSnapshot(await ctx.systemPrompt.assemble({ agent, scope: agent })), '')
  adapter.onRequest = (_, count) => {
    if (count === 1) {
      t.mock.timers.setTime(new Date(T2).getTime())
      agent.steer(message('补充要求'))
    }
  }
  agent.followup(message('最近一天的新闻'))
  await agent.whenIdle()
  assert.equal(adapter.requests.length, 2)
  for (const request of adapter.requests) {
    assert.equal(snapshots(request).length, 1)
    assert.match(textOf(snapshots(request)[0]), new RegExp(T1, 'u'))
    const system = textOf(request.messages.find(msg => msg.role === 'system'))
    assert.equal((await ctx.systemPrompt.assemble({ agent, scope: agent })).sections
      .find(section => section.name === 'banso:research')?.text, RESEARCH_PROMPT)
    assert.doesNotMatch(system, /\b(?:web_search|web_read|web_fetch)\b/)
  }
  agent.followup(message('再研究一次'))
  await agent.whenIdle()
  assert.equal(adapter.requests.length, 3)
  assert.equal(snapshots(adapter.requests[2]).length, 2)
  assert.match(textOf(snapshots(adapter.requests[2]).at(-1)), new RegExp(T2, 'u'))
  assert.equal(textOf(adapter.requests[0].messages[0]), textOf(adapter.requests[2].messages[0]))
})

test('retry reuses reference time without duplicating runtime context', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(T1) })
  const { ctx, adapter, create } = await harness(t)
  const agent = await create('time-retry')
  ctx.on('agent/request-error', () => ({ kind: 'retry' }))
  adapter.onRequest = (_, count) => {
    if (count === 1) {
      t.mock.timers.setTime(new Date(T2).getTime())
      throw new LlmError('temporary failure', 'RATE_LIMIT')
    }
  }
  agent.followup(message('研究'))
  await agent.whenIdle()
  assert.equal(adapter.requests.length, 2)
  for (const request of adapter.requests) {
    assert.equal(snapshots(request).length, 1)
    assert.match(textOf(snapshots(request)[0]), new RegExp(T1, 'u'))
  }
})

test('tool execution and the following model step keep the original reference time', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(T1) })
  const { ctx, adapter, create } = await harness(t)
  let executions = 0
  ctx.tools.register(defineTool({
    name: 'read_fixture', description: 'Read a fixture', parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute() {
      executions++
      t.mock.timers.setTime(new Date(T2).getTime())
      return { text: 'fixture evidence' }
    },
  }))
  adapter.onRequest = (_, count) => count === 1 ? [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'read_fixture', argumentsDelta: '{}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'read_fixture', arguments: '{}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ] : undefined
  const agent = await create('time-tools')
  agent.followup(message('读取资料'))
  await agent.whenIdle()
  assert.equal(executions, 1)
  assert.equal(adapter.requests.length, 2)
  assert.ok(adapter.requests[1].messages.some(msg => msg.role === 'tool'))
  for (const request of adapter.requests) {
    assert.equal(snapshots(request).length, 1)
    assert.match(textOf(snapshots(request)[0]), new RegExp(T1, 'u'))
  }
})

test('agents are isolated and plugin disposal removes registrations and listener', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(T1) })
  const researchPrompt = 'Research rules for disposal verification.'
  const { ctx, fiber, adapter, create } = await harness(t, { researchPrompt })
  const first = await create('time-first')
  const second = await create('time-second')
  first.followup(message('第一项研究'))
  await first.whenIdle()
  t.mock.timers.setTime(new Date(T2).getTime())
  second.followup(message('第二项研究'))
  await second.whenIdle()
  const assemble = agent => ctx.systemPrompt.assemble({ agent, scope: agent })
  assert.match(renderContextSnapshot(await assemble(first)), new RegExp(T1, 'u'))
  assert.match(renderContextSnapshot(await assemble(second)), new RegExp(T2, 'u'))
  assert.ok(renderPrompt(await assemble(first)).includes(researchPrompt))
  await fiber.dispose()
  assert.equal(renderContextSnapshot(await assemble(first)), '')
  assert.ok(!(await assemble(first)).sections.some(section => section.name === 'banso:research'))
  assert.ok(!renderPrompt(await assemble(first)).includes(researchPrompt))
  // Reloading must not resurrect state retained by the disposed plugin.
  await ctx.plugin(BansoPrompt)
  assert.equal(renderContextSnapshot(await assemble(first)), '')
  first.followup(message('新的研究'))
  await first.whenIdle()
  assert.match(textOf(snapshots(adapter.requests.at(-1)).at(-1)), new RegExp(T2, 'u'))
})

test('omitSections and omitContexts filter configured host entries and restore on disposal', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(T1) })
  const { ctx, fiber, adapter, create } = await harness(t, {
    omitSections: ['host:drop', 'host:missing'],
    omitContexts: ['host:ctx-drop', 'host:ctx-missing'],
  })
  ctx.systemPrompt.section({ name: 'host:drop', order: 100, text: 'DROP SECTION' })
  ctx.systemPrompt.section({ name: 'host:keep', order: 101, text: 'KEEP SECTION' })
  ctx.systemPrompt.context({ name: 'host:ctx-drop', order: 100, text: 'DROP CONTEXT' })
  ctx.systemPrompt.context({ name: 'host:ctx-keep', order: 101, text: 'KEEP CONTEXT' })

  const agent = await create('omit-filter')
  agent.followup(message('研究'))
  await agent.whenIdle()
  const request = adapter.requests[0]
  const system = textOf(request.messages.find(msg => msg.role === 'system'))
  const runtime = textOf(request.messages.find(msg => msg.source?.kind === 'runtime-context'))
  assert.doesNotMatch(system, /DROP SECTION/)
  assert.match(system, /KEEP SECTION/)
  assert.doesNotMatch(runtime, /DROP CONTEXT/)
  assert.match(runtime, /KEEP CONTEXT/)
  assert.match(runtime, new RegExp(T1, 'u'))

  await fiber.dispose()
  const afterDispose = await ctx.systemPrompt.assemble({ agent, scope: agent })
  assert.match(renderPrompt(afterDispose), /DROP SECTION/)
  assert.match(renderContextSnapshot(afterDispose), /DROP CONTEXT/)
})
