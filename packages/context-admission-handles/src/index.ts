import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_MANAGED_TOOLS,
  registerContextAdmission,
  scanStepSegments,
} from 'banso-dsh-context-admission'
import type { ContextAdmissionStrategy, StepSegment } from 'banso-dsh-context-admission'
import type { Session } from '@deepseek-ai/dsh-session'
import type { MaterialsState } from 'banso-dsh-materials'
import { collectSegmentHandles, renderAdmittedBatch } from './extract.js'

export { collectSegmentHandles, renderAdmittedBatch } from './extract.js'

export const name = 'banso-context-admission-handles'
export const inject = ['tools', 'systemPrompt', 'sessionProjections']

export const ADMIT_MATERIALS_TOOL_NAME = 'admit_materials'

export interface Config {
  maxDirectChars: number
}

export const Config: z<Config> = z.object({
  maxDirectChars: z.number().step(1).min(1).default(100_000).description('Maximum characters of page text retained when admitting a direct-mode web_read handle.'),
})

const ADMISSION_GUIDANCE = [
  'Context admission (required every research step):',
  'Raw web_search and web_read results from a step remain visible for ONLY the immediately following step, after which they are cleared from context.',
  `Every time you receive web_search or web_read results, you MUST call ${ADMIT_MATERIALS_TOOL_NAME}({ handles }) in the next step to retain useful material handles (e.g. ["S1", "S3"]), or pass [] to explicitly discard them. Always issue ${ADMIT_MATERIALS_TOOL_NAME} in parallel with your next web_search or web_read calls in the same step.`,
  `The ONLY exception is when you are giving the final answer immediately with no further tool calls — in that case, answer directly without calling ${ADMIT_MATERIALS_TOOL_NAME}.`,
  'If you later need full text from a retained source URL, call web_read on it again.',
].join('\n')

function extractRenderedHandles(content: readonly ContentBlock[]): string[] {
  const seen = new Set<string>()
  const handles: string[] = []
  for (const block of content) {
    if (block.type !== 'text') continue
    for (const match of block.text.matchAll(/^Material:\s+(S\d+)\b/gm)) {
      const handle = match[1]
      if (handle !== undefined && !seen.has(handle)) {
        seen.add(handle)
        handles.push(handle)
      }
    }
  }
  return handles
}

function appendActiveWindowReminder(content: readonly ContentBlock[]): ContentBlock[] {
  const handles = extractRenderedHandles(content)
  const reminder = handles.length > 0
    ? `[Active window: handles ${handles.join(', ')} will be cleared after the next step. Required: call ${ADMIT_MATERIALS_TOOL_NAME}({ handles }) in parallel with your next tool calls (or [] to discard), unless you are giving the final answer now.]`
    : `[Active window: this step's results will be cleared after the next step. Required: call ${ADMIT_MATERIALS_TOOL_NAME}({ handles: [] }) in parallel with your next tool calls, unless you are giving the final answer now.]`

  const blocks = [...content]
  const last = blocks.at(-1)
  if (last?.type === 'text') {
    blocks[blocks.length - 1] = { ...last, text: `${last.text}\n\n${reminder}` }
    return blocks
  }
  blocks.push({ type: 'text', text: reminder })
  return blocks
}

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

function parseAdmitArguments(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
    const handles = (parsed as Record<string, unknown>)['handles']
    if (!Array.isArray(handles)) return []
    return normalizeHandles(handles.filter((item): item is string => typeof item === 'string'))
  } catch (_invalidJson) {
    return []
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMaterialsState(value: unknown): value is MaterialsState {
  return isRecord(value) && isRecord(value['items']) && isRecord(value['urlIndex'])
}

function readMaterialsState(ctx: Context, session: Session): MaterialsState | undefined {
  const raw: unknown = ctx.sessionProjections.stateOf(session, 'bansoMaterials')
  return isMaterialsState(raw) ? raw : undefined
}

function findLatestActiveManagedSegment(segments: readonly StepSegment[]): StepSegment | undefined {
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!
    if (seg.toolExchanges.some(ex => DEFAULT_MANAGED_TOOLS.has(ex.name))) {
      return seg
    }
  }
  return undefined
}

export function apply(ctx: Context, config: Config): void {
  const maxDirectChars = config.maxDirectChars

  ctx.tools.register(defineTool({
    name: ADMIT_MATERIALS_TOOL_NAME,
    description: 'Select material handles from the immediately preceding research step to retain in persistent context before that step is cleared. Pass [] to discard all items from the previous step.',
    parameters: {
      handles: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description: 'Material handles (e.g. ["S1", "S3"]) from the previous step to keep, or [] to keep none.',
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const requested = normalizeHandles(args.handles)
      if (exec.agent === undefined) {
        return { admitted: [], ignored: requested }
      }
      const session = exec.agent.session
      const materials = readMaterialsState(ctx, session)
      const active = findLatestActiveManagedSegment(scanStepSegments(session))
      const available = active === undefined
        ? new Set<string>()
        : collectSegmentHandles(active, materials)

      const admitted: string[] = []
      const ignored: string[] = []
      for (const handle of requested) {
        if (available.has(handle)) admitted.push(handle)
        else ignored.push(handle)
      }
      return { admitted, ignored }
    },
    output: {
      schema: admitOutputSchema,
      render: (_args, value) => {
        const parts: string[] = []
        if (value.admitted.length > 0) {
          parts.push(`Admitted handles: ${value.admitted.join(', ')}.`)
        } else {
          parts.push('Admitted 0 handles.')
        }
        if (value.ignored.length > 0) {
          parts.push(`Ignored (not in active step): ${value.ignored.join(', ')}.`)
        }
        return [{ type: 'text', text: parts.join(' ') }]
      },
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
    if (!DEFAULT_MANAGED_TOOLS.has(exec.name) || exec.agent === undefined) return decision
    const baseContent = decision.content ?? result.content
    return {
      kind: 'accept',
      content: appendActiveWindowReminder(baseContent),
      ...(decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {}),
    }
  }, { prepend: true })

  const strategy: ContextAdmissionStrategy = {
    id: 'handle-selection',
    isAdmissionTool: toolName => toolName === ADMIT_MATERIALS_TOOL_NAME,
    renderFoldedContext({ session, batch, admissionCalls }) {
      const okCalls = admissionCalls.filter(call => !call.isError)
      if (okCalls.length === 0) return undefined

      const requested = normalizeHandles(
        okCalls.flatMap(call => parseAdmitArguments(call.call.data.arguments)),
      )
      if (requested.length === 0) return null

      const materials = readMaterialsState(ctx, session)
      const selected = new Set(requested)
      const rendered = renderAdmittedBatch(batch, selected, materials, maxDirectChars)
      if (rendered !== undefined) return rendered

      return `[Turn ${batch.turn}, Step ${batch.step} admission matched no valid handles (ignored: ${requested.join(', ')}); active window cleared.]`
    },
  }

  registerContextAdmission(ctx, strategy)
}
