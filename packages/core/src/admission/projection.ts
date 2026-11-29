import { z } from 'zod'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { readMetaSchema, searchMetaSchema } from '../materials/index.js'

export const ADMIT_MATERIALS_TOOL_NAME = 'admit_materials'
export const MANAGED_RESEARCH_TOOLS: ReadonlySet<string> = new Set(['web_search', 'web_read'])

export type ToolResultMeta = Exclude<SessionEvent<'tool/result'>['data']['meta'], undefined>

export interface PendingToolResult {
  readonly seq: SessionSeq
  readonly toolName: string
  readonly handles: readonly string[]
  readonly messageId: MessageId
  readonly toolCallId: ToolCallId
  readonly isError?: boolean
  readonly meta: ToolResultMeta
}

export interface PendingStep {
  readonly turn: number
  readonly step: number
  readonly results: readonly PendingToolResult[]
  readonly admittedHandles: readonly string[]
}

export interface StepPosition {
  readonly turn: number
  readonly step: number
}

export interface AdmissionState {
  readonly nextId: number
  readonly currentPosition: StepPosition
  readonly pendingCalls: Readonly<Record<string, string>>
  readonly steps: readonly PendingStep[]
}

const sessionSeqSchema: z.ZodType<SessionSeq> = z.custom<SessionSeq>(
  value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
)

const messageIdSchema: z.ZodType<MessageId> = z.custom<MessageId>(
  value => typeof value === 'string' && value.length > 0,
)

const toolCallIdSchema: z.ZodType<ToolCallId> = z.custom<ToolCallId>(
  value => typeof value === 'string' && value.length > 0,
)

const pendingToolResultSchema = z.object({
  seq: sessionSeqSchema,
  toolName: z.string(),
  handles: z.array(z.string()),
  messageId: messageIdSchema,
  toolCallId: toolCallIdSchema,
  isError: z.boolean().optional(),
  meta: z.json(),
}) as z.ZodType<PendingToolResult>

const pendingStepSchema: z.ZodType<PendingStep> = z.object({
  turn: z.number().int(),
  step: z.number().int(),
  results: z.array(pendingToolResultSchema),
  admittedHandles: z.array(z.string()),
})

const stepPositionSchema: z.ZodType<StepPosition> = z.object({
  turn: z.number().int(),
  step: z.number().int(),
})

const stateSchema: z.ZodType<AdmissionState> = z.object({
  nextId: z.number().int().positive(),
  currentPosition: stepPositionSchema,
  pendingCalls: z.record(z.string(), z.string()),
  steps: z.array(pendingStepSchema),
})

const admitMetaSchema = z.object({
  admitted: z.array(z.string()),
})

/**
 * Locate the single active `PendingStep` eligible for admission at `position`:
 * - within a turn (`step > 1`): the immediately preceding step (`turn, step - 1`);
 * - at the start of a new turn (`step === 1`): the trailing pending step of `turn - 1`.
 */
export function findActiveStepIndex(steps: readonly PendingStep[], position: StepPosition): number {
  if (position.step > 1) {
    return steps.findLastIndex(
      s => s.turn === position.turn && s.step === position.step - 1 && s.results.length > 0,
    )
  }
  return steps.findLastIndex(s => s.turn === position.turn - 1 && s.results.length > 0)
}

/**
 * Pure transition allocating monotonic temporary admission handles for one managed tool result.
 * Used identically by `tools/post-execute` rendering and the session projection fold.
 * Returns empty handles for errored calls, empty search results, or failed `web_read` fetches.
 */
export function allocateHandles(
  nextIdStart: number,
  toolName: string,
  meta: unknown,
  isError: boolean,
): { handles: string[]; nextId: number } {
  if (isError || meta === undefined) {
    return { handles: [], nextId: nextIdStart }
  }

  if (toolName === 'web_search') {
    const parsed = searchMetaSchema.safeParse(meta)
    if (!parsed.success || parsed.data.sources.length === 0) {
      return { handles: [], nextId: nextIdStart }
    }
    let nextId = nextIdStart
    const handles = parsed.data.sources.map(() => `S${nextId++}`)
    return { handles, nextId }
  }

  if (toolName === 'web_read') {
    const parsed = readMetaSchema.safeParse(meta)
    if (!parsed.success || parsed.data.error !== undefined) {
      return { handles: [], nextId: nextIdStart }
    }
    return { handles: [`S${nextIdStart}`], nextId: nextIdStart + 1 }
  }

  return { handles: [], nextId: nextIdStart }
}

function mergeUnique<T>(existing: readonly T[], additions: readonly T[]): T[] {
  const seen = new Set(existing)
  const merged = [...existing]
  for (const item of additions) {
    if (seen.has(item)) continue
    seen.add(item)
    merged.push(item)
  }
  return merged
}

/**
 * Single SessionProjection owning temporary handle allocation, pending managed tool results,
 * and admitted handle sets across the 1-step active admission window.
 */
export const admissionProjection: ProjectionDefinition<'bansoContextAdmission', AdmissionState> = {
  key: 'bansoContextAdmission',
  stateVersion: 1,
  stateSchema,
  init: () => ({ nextId: 1, currentPosition: { turn: 0, step: 0 }, pendingCalls: {}, steps: [] }),
  apply(state, event: SessionEvent): AdmissionState {
    if ('surfaceOp' in event && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
      const { startSeq, endSeq } = event.surfaceOp
      let changed = false
      const nextSteps: PendingStep[] = []
      for (const step of state.steps) {
        const remaining = step.results.filter(r => r.seq < startSeq || r.seq > endSeq)
        if (remaining.length !== step.results.length) {
          changed = true
        }
        if (remaining.length > 0) {
          nextSteps.push(remaining.length === step.results.length ? step : { ...step, results: remaining })
        }
      }
      return changed ? { ...state, steps: nextSteps } : state
    }

    if (event.type === 'step/start') {
      return {
        ...state,
        currentPosition: { turn: event.data.turn, step: event.data.step },
      }
    }

    if (event.type === 'turn/end') {
      return Object.keys(state.pendingCalls).length > 0 ? { ...state, pendingCalls: {} } : state
    }

    if (event.type === 'tool/call') {
      const { name } = event.data
      if (!MANAGED_RESEARCH_TOOLS.has(name) && name !== ADMIT_MATERIALS_TOOL_NAME) return state
      return {
        ...state,
        pendingCalls: { ...state.pendingCalls, [String(event.seq)]: name },
      }
    }

    if (event.type === 'tool/result') {
      if (event.surfaceOp !== 'append') return state
      const callSeq = event.sourceEventSeqs?.[0]
      if (callSeq === undefined) return state
      const callKey = String(callSeq)
      if (!Object.hasOwn(state.pendingCalls, callKey)) return state

      const toolName = state.pendingCalls[callKey]!
      const nextPending = { ...state.pendingCalls }
      delete nextPending[callKey]

      const isError = event.data.message.isError === true

      if (MANAGED_RESEARCH_TOOLS.has(toolName)) {
        const { handles, nextId } = allocateHandles(state.nextId, toolName, event.data.meta, isError)
        if (handles.length === 0 || event.data.meta === undefined) {
          return { ...state, pendingCalls: nextPending }
        }

        const pendingResult: PendingToolResult = {
          seq: event.seq,
          toolName,
          handles,
          messageId: event.data.message.id,
          toolCallId: event.data.message.toolCallId,
          ...(event.data.message.isError !== undefined ? { isError: event.data.message.isError } : {}),
          meta: event.data.meta,
        }

        const nextSteps = [...state.steps]
        const idx = nextSteps.findLastIndex(s => s.turn === event.data.turn && s.step === event.data.step)
        if (idx === -1) {
          nextSteps.push({
            turn: event.data.turn,
            step: event.data.step,
            results: [pendingResult],
            admittedHandles: [],
          })
        } else {
          const cur = nextSteps[idx]!
          nextSteps[idx] = { ...cur, results: [...cur.results, pendingResult] }
        }
        return { ...state, nextId, pendingCalls: nextPending, steps: nextSteps }
      }

      if (toolName === ADMIT_MATERIALS_TOOL_NAME && !isError) {
        const prevIdx = findActiveStepIndex(state.steps, { turn: event.data.turn, step: event.data.step })
        if (prevIdx === -1) {
          return { ...state, pendingCalls: nextPending }
        }
        const parsed = admitMetaSchema.safeParse(event.data.meta)
        const admitted = parsed.success ? parsed.data.admitted : []
        const prev = state.steps[prevIdx]!
        const nextSteps = [...state.steps]
        nextSteps[prevIdx] = {
          ...prev,
          admittedHandles: mergeUnique(prev.admittedHandles, admitted),
        }
        return { ...state, pendingCalls: nextPending, steps: nextSteps }
      }

      return { ...state, pendingCalls: nextPending }
    }

    return state
  },
}
