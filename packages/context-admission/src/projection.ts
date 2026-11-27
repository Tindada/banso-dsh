import { z } from 'zod'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { ContextAdmissionStrategy, ManagedToolResult, StepCandidate } from './types.js'

export const DEFAULT_MANAGED_TOOLS: ReadonlySet<string> = new Set(['web_search', 'web_read'])

interface AdmissionProjectionState {
  readonly pendingCallNames: Readonly<Record<string, string>>
  readonly candidates: readonly StepCandidate[]
}

const sessionSeqSchema: z.ZodType<SessionSeq> = z.custom<SessionSeq>(
  value => typeof value === 'number' && Number.isInteger(value) && value >= 0,
)

const managedToolResultSchema: z.ZodType<ManagedToolResult> = z.object({
  name: z.string(),
  isError: z.boolean(),
  meta: z.json().optional(),
})

const stepCandidateSchema: z.ZodType<StepCandidate> = z.object({
  turn: z.number().int(),
  step: z.number().int(),
  surfaceSeqs: z.array(sessionSeqSchema),
  managedResults: z.array(managedToolResultSchema),
  admissionStatus: z.enum(['none', 'admitted', 'failed']),
  admissionCallSeqs: z.array(sessionSeqSchema),
  foldedTexts: z.array(z.string()),
})

const stateSchema: z.ZodType<AdmissionProjectionState> = z.object({
  pendingCallNames: z.record(z.string(), z.string()),
  candidates: z.array(stepCandidateSchema),
})

function extractFoldedText(meta: unknown): string | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const text = (meta as Record<string, unknown>)['foldedText']
  return typeof text === 'string' && text.length > 0 ? text : undefined
}

function findStepIndex(candidates: readonly StepCandidate[], turn: number, step: number): number {
  for (let i = candidates.length - 1; i >= 0; i--) {
    const c = candidates[i]!
    if (c.turn === turn && c.step === step) return i
  }
  return -1
}

/** Build a host-only SessionProjection that tracks fold candidates and their admission results. */
export function createAdmissionProjection(
  strategy: ContextAdmissionStrategy,
): ProjectionDefinition<string, AdmissionProjectionState> {
  const isManaged = (name: string) =>
    strategy.isManagedTool ? strategy.isManagedTool(name) : DEFAULT_MANAGED_TOOLS.has(name)

  return {
    key: `bansoContextAdmission:${strategy.id}`,
    stateSchema,
    stateVersion: 1,
    init: () => ({ pendingCallNames: {}, candidates: [] }),
    apply(state, event: SessionEvent) {
      if ('surfaceOp' in event && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
        const { startSeq, endSeq } = event.surfaceOp
        const next = state.candidates.filter(c => {
          const head = c.surfaceSeqs[0]
          return head === undefined || head < startSeq || head > endSeq
        })
        return next.length === state.candidates.length ? state : { ...state, candidates: next }
      }

      if (event.type === 'assistant/message') {
        const hasManagedCall = event.data.message.content.some(
          block => block.type === 'tool-call' && isManaged(block.name),
        )
        if (!hasManagedCall) return state
        const candidate: StepCandidate = {
          turn: event.data.turn,
          step: event.data.step,
          surfaceSeqs: [event.seq],
          managedResults: [],
          admissionStatus: 'none',
          admissionCallSeqs: [],
          foldedTexts: [],
        }
        return { ...state, candidates: [...state.candidates, candidate] }
      }

      if (event.type === 'tool/call') {
        return {
          ...state,
          pendingCallNames: { ...state.pendingCallNames, [String(event.seq)]: event.data.name },
        }
      }

      if (event.type === 'tool/result') {
        const callSeq = event.sourceEventSeqs?.[0]
        const callKey = callSeq !== undefined ? String(callSeq) : undefined
        const toolName = callKey !== undefined && Object.hasOwn(state.pendingCallNames, callKey)
          ? state.pendingCallNames[callKey]
          : undefined

        let nextPending = state.pendingCallNames
        if (toolName !== undefined && callKey !== undefined) {
          const rest = { ...state.pendingCallNames }
          delete rest[callKey]
          nextPending = rest
        }

        const isError = event.data.message.isError === true
        const nextCandidates = [...state.candidates]
        let candidatesChanged = false

        const curIdx = findStepIndex(nextCandidates, event.data.turn, event.data.step)
        if (curIdx !== -1) {
          const cur = nextCandidates[curIdx]!
          const managedResults = toolName !== undefined && isManaged(toolName)
            ? [...cur.managedResults, { name: toolName, isError, ...(event.data.meta !== undefined ? { meta: event.data.meta } : {}) }]
            : cur.managedResults
          nextCandidates[curIdx] = {
            ...cur,
            surfaceSeqs: [...cur.surfaceSeqs, event.seq],
            managedResults,
          }
          candidatesChanged = true
        }

        if (toolName !== undefined && strategy.isAdmissionTool(toolName)) {
          const prevIdx = findStepIndex(nextCandidates, event.data.turn, event.data.step - 1)
          if (prevIdx !== -1) {
            const prev = nextCandidates[prevIdx]!
            const extracted = isError ? undefined : extractFoldedText(event.data.meta)
            nextCandidates[prevIdx] = {
              ...prev,
              admissionStatus: !isError ? 'admitted' : prev.admissionStatus === 'admitted' ? 'admitted' : 'failed',
              admissionCallSeqs: callSeq !== undefined ? [...prev.admissionCallSeqs, callSeq] : prev.admissionCallSeqs,
              foldedTexts: extracted !== undefined ? [...prev.foldedTexts, extracted] : prev.foldedTexts,
            }
            candidatesChanged = true
          }
        }

        if (!candidatesChanged && nextPending === state.pendingCallNames) return state
        return { pendingCallNames: nextPending, candidates: nextCandidates }
      }

      return state
    },
  }
}
