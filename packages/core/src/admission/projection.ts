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

export interface AdmissionBatch {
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
  readonly active: AdmissionBatch | null
  readonly outgoing: readonly AdmissionBatch[]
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

const admissionBatchSchema: z.ZodType<AdmissionBatch> = z.object({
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
  active: admissionBatchSchema.nullable(),
  outgoing: z.array(admissionBatchSchema),
})

const admitMetaSchema = z.object({
  admitted: z.array(z.string()),
})

function sameStep(a: StepPosition, b: StepPosition): boolean {
  return a.turn === b.turn && a.step === b.step
}

/**
 * Locate the batch eligible for `admit_materials` at `position`:
 * the earlier-step `active` batch if still present, otherwise the trailing `outgoing` batch
 * (e.g. already moved by a concurrent `web_search`/`web_read` or earlier `admit_materials` in the same step).
 */
export function findAdmitTarget(
  state: AdmissionState,
  position: StepPosition = state.currentPosition,
): AdmissionBatch | undefined {
  if (state.active !== null && !sameStep(state.active, position)) {
    return state.active
  }
  return state.outgoing.at(-1)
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

function pruneBatchBySeqRange(
  batch: AdmissionBatch,
  startSeq: SessionSeq,
  endSeq: SessionSeq,
): { batch: AdmissionBatch | null; changed: boolean } {
  const remaining = batch.results.filter(r => r.seq < startSeq || r.seq > endSeq)
  if (remaining.length === batch.results.length) {
    return { batch, changed: false }
  }
  return {
    batch: remaining.length > 0 ? { ...batch, results: remaining } : null,
    changed: true,
  }
}

/**
 * Single SessionProjection owning temporary handle allocation, the capacity-1 active
 * temporary batch, and dequeued (`outgoing`) batches awaiting `agent/pre-step` folding.
 */
export const admissionProjection: ProjectionDefinition<'bansoContextAdmission', AdmissionState> = {
  key: 'bansoContextAdmission',
  stateVersion: 2,
  stateSchema,
  init: () => ({
    nextId: 1,
    currentPosition: { turn: 0, step: 0 },
    pendingCalls: {},
    active: null,
    outgoing: [],
  }),
  apply(state, event: SessionEvent): AdmissionState {
    if ('surfaceOp' in event && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
      const { startSeq, endSeq } = event.surfaceOp
      let changed = false

      let nextActive = state.active
      if (state.active !== null) {
        const pruned = pruneBatchBySeqRange(state.active, startSeq, endSeq)
        if (pruned.changed) {
          changed = true
          nextActive = pruned.batch
        }
      }

      const nextOutgoing: AdmissionBatch[] = []
      for (const batch of state.outgoing) {
        const pruned = pruneBatchBySeqRange(batch, startSeq, endSeq)
        if (pruned.changed) changed = true
        if (pruned.batch !== null) nextOutgoing.push(pruned.batch)
      }

      return changed ? { ...state, active: nextActive, outgoing: nextOutgoing } : state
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

        const pos: StepPosition = { turn: event.data.turn, step: event.data.step }
        if (state.active !== null && sameStep(state.active, pos)) {
          return {
            ...state,
            nextId,
            pendingCalls: nextPending,
            active: {
              ...state.active,
              results: [...state.active.results, pendingResult],
            },
          }
        }

        const nextBatch: AdmissionBatch = {
          turn: event.data.turn,
          step: event.data.step,
          results: [pendingResult],
          admittedHandles: [],
        }
        const nextOutgoing = state.active !== null ? [...state.outgoing, state.active] : state.outgoing
        return {
          ...state,
          nextId,
          pendingCalls: nextPending,
          active: nextBatch,
          outgoing: nextOutgoing,
        }
      }

      if (toolName === ADMIT_MATERIALS_TOOL_NAME && !isError) {
        const target = findAdmitTarget(state, { turn: event.data.turn, step: event.data.step })
        if (target === undefined) {
          return { ...state, pendingCalls: nextPending }
        }
        const parsed = admitMetaSchema.safeParse(event.data.meta)
        const admitted = parsed.success ? parsed.data.admitted : []
        const updatedBatch: AdmissionBatch = {
          ...target,
          admittedHandles: mergeUnique(target.admittedHandles, admitted),
        }

        if (target === state.active) {
          return {
            ...state,
            pendingCalls: nextPending,
            active: null,
            outgoing: [...state.outgoing, updatedBatch],
          }
        }

        return {
          ...state,
          pendingCalls: nextPending,
          outgoing: [...state.outgoing.slice(0, -1), updatedBatch],
        }
      }

      return { ...state, pendingCalls: nextPending }
    }

    return state
  },
}
