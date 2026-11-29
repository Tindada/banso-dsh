import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { materialsProjection } from '../materials/index.js'
import { foldExpiredSteps } from './fold.js'
import {
  ADMIT_MATERIALS_TOOL_NAME,
  MANAGED_RESEARCH_TOOLS,
  admissionProjection,
  allocateHandles,
  findActiveStepIndex,
} from './projection.js'
import type { AdmissionState } from './projection.js'
import { CLEARED_RESULT_TEXT, renderTemporaryResult } from './render.js'

export const name = 'banso-context-admission'
export const inject = ['tools', 'systemPrompt', 'sessionProjections']

export {
  ADMIT_MATERIALS_TOOL_NAME,
  CLEARED_RESULT_TEXT,
  admissionProjection,
}

export interface Config {
  maxDirectChars: number
}

export const Config: z<Config> = z.object({
  maxDirectChars: z.number().step(1).min(1).default(100_000).description('Maximum characters of page text retained when admitting a direct-mode web_read handle.'),
})

const ADMISSION_GUIDANCE = [
  'Context management:',
  `Research tool results (web_search, web_read) first appear as <temporary_result> blocks tagged with temporary handles (S1, S2, ...). They remain visible for one step only. After the next step, each <temporary_result> is replaced in place: admitted handles stay as <retained_materials> for all subsequent steps, and the remaining handles are cleared.`,
  '',
  'What to admit:',
  '- Admit materials you still need in later steps or the final answer.',
  '- Do not admit empty extracts ("No relevant evidence found"), blocked/login/empty-shell pages, or off-topic/truncated pages you plan to re-fetch differently.',
  '- Be selective with web_read(direct): admitting a direct page keeps its full text in every subsequent step. Admit it only when you still need the full table or detailed text; otherwise skip it or re-read with mode="extract".',
  '',
  `When to call ${ADMIT_MATERIALS_TOOL_NAME}:`,
  `- Whenever <temporary_result> blocks are present and you call web_search or web_read, you must call ${ADMIT_MATERIALS_TOOL_NAME}({ handles }) in parallel (use [] to discard). Never call it alone.`,
  '',
  'Handle scope:',
  `- Handles (S1, S2, ...) are temporary internal IDs for ${ADMIT_MATERIALS_TOOL_NAME} only; never include them in user-facing answers.`,
].join('\n')

const admitOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    admitted: { type: 'array', items: { type: 'string' }, required: true },
    ignored: { type: 'array', items: { type: 'string' }, required: true },
  },
} as const satisfies ValueSchemaSpec

function normalizeHandles(handles: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of handles) {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function admitActiveHandles(
  state: AdmissionState,
  requested: readonly string[],
): { admitted: string[]; ignored: string[] } {
  const activeIdx = findActiveStepIndex(state.steps, state.currentPosition)
  const activeStep = activeIdx === -1 ? undefined : state.steps[activeIdx]

  if (activeStep === undefined) {
    return { admitted: [], ignored: [...requested] }
  }

  const available = new Set<string>()
  for (const result of activeStep.results) {
    for (const handle of result.handles) available.add(handle)
  }

  const admitted: string[] = []
  const ignored: string[] = []
  for (const handle of requested) {
    if (available.has(handle)) admitted.push(handle)
    else ignored.push(handle)
  }
  return { admitted, ignored }
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  const maxDirectChars = config.maxDirectChars
  const materialsHandle = await ctx.sessionProjections.register(materialsProjection)
  const admissionHandle = await ctx.sessionProjections.register(admissionProjection)

  ctx.tools.register(defineTool({
    name: ADMIT_MATERIALS_TOOL_NAME,
    description: 'Admit valuable handles from the latest <temporary_result> blocks into permanent <retained_materials> (or [] to discard).',
    parameters: {
      handles: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description: 'Material handles from the immediately preceding step to admit (e.g. ["S8", "S9"]), or [] to admit none.',
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const requested = normalizeHandles(args.handles)
      if (exec.agent === undefined) {
        return { admitted: [], ignored: requested }
      }
      return admitActiveHandles(admissionHandle.stateOf(exec.agent.session), requested)
    },
    output: {
      schema: admitOutputSchema,
      render: (_args, value) => {
        const parts: string[] = []
        if (value.admitted.length > 0) {
          parts.push(`Admitted to <retained_materials>: ${value.admitted.join(', ')}.`)
        } else {
          parts.push('Admitted 0 handles.')
        }
        if (value.ignored.length > 0) {
          parts.push(`Ignored (not in the current <temporary_result> zone; previously retained materials stay in context): ${value.ignored.join(', ')}.`)
        }
        return [{ type: 'text', text: parts.join(' ') }]
      },
      presentationMeta: (_args, value) => value,
    },
  }))

  ctx.systemPrompt.section({
    name: 'banso:context-admission',
    order: ctx.systemPrompt.getSectionOrder('TOOL_WEB_SEARCH') - 1,
    interpolate: false,
    text: ADMISSION_GUIDANCE,
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept' || decision.value !== undefined) return decision
    if (!MANAGED_RESEARCH_TOOLS.has(exec.name) || exec.agent === undefined) return decision
    const session = exec.agent.session
    const { handles } = allocateHandles(
      admissionHandle.stateOf(session).nextId,
      exec.name,
      result.meta,
      result.isError === true,
    )
    return {
      kind: 'accept',
      content: renderTemporaryResult({
        toolName: exec.name,
        meta: result.meta,
        fallbackContent: decision.content ?? result.content,
        handles,
        materials: materialsHandle.stateOf(session),
        maxDirectChars,
      }),
      ...(decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {}),
    }
  }, { prepend: true })

  ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
    const session = agent.session
    foldExpiredSteps(
      session,
      admissionHandle.stateOf(session),
      materialsHandle.stateOf(session),
      { turn, step },
      maxDirectChars,
    )
    return next()
  })
}
