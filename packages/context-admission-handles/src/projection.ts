import { z } from 'zod'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { DEFAULT_MANAGED_TOOLS } from 'banso-dsh-context-admission'
import { readMetaSchema, searchMetaSchema } from 'banso-dsh-materials'

export interface AdmissionHandlesState {
  readonly nextId: number
  readonly pendingCallNames: Readonly<Record<string, string>>
  readonly stepHandles: Readonly<Record<string, readonly (readonly string[])[]>>
}

const stateSchema: z.ZodType<AdmissionHandlesState> = z.object({
  nextId: z.number().int().positive(),
  pendingCallNames: z.record(z.string(), z.string()),
  stepHandles: z.record(z.string(), z.array(z.array(z.string()))),
})

export function stepKey(turn: number, step: number): string {
  return `${turn}:${step}`
}

/**
 * Shared pure transition that allocates monotonic temporary admission handles for one managed
 * tool result, used identically by both `tools/post-execute` rendering and projection fold.
 */
export function allocateHandles(
  state: AdmissionHandlesState,
  toolName: string,
  meta: unknown,
  isError: boolean,
): { handles: string[]; nextId: number } {
  if (isError || meta === undefined) {
    return { handles: [], nextId: state.nextId }
  }

  if (toolName === 'web_search') {
    const parsed = searchMetaSchema.safeParse(meta)
    if (!parsed.success) return { handles: [], nextId: state.nextId }
    let nextId = state.nextId
    const handles = parsed.data.sources.map(() => `S${nextId++}`)
    return { handles, nextId }
  }

  if (toolName === 'web_read') {
    const parsed = readMetaSchema.safeParse(meta)
    if (!parsed.success) return { handles: [], nextId: state.nextId }
    return { handles: [`S${state.nextId}`], nextId: state.nextId + 1 }
  }

  return { handles: [], nextId: state.nextId }
}

/**
 * Projection owning monotonic temporary admission handle allocation and the per-result handle
 * lists for the active research step.
 */
export const admissionHandlesProjection: ProjectionDefinition<'bansoAdmissionHandles', AdmissionHandlesState> = {
  key: 'bansoAdmissionHandles',
  stateVersion: 1,
  stateSchema,
  init: () => ({ nextId: 1, pendingCallNames: {}, stepHandles: {} }),
  apply(state, event: SessionEvent): AdmissionHandlesState {
    if (event.type === 'step/start') {
      const { turn, step } = event.data
      let pruned = false
      const nextStepHandles: Record<string, readonly (readonly string[])[]> = {}
      for (const [key, value] of Object.entries(state.stepHandles)) {
        const [tStr, sStr] = key.split(':')
        const t = Number(tStr)
        const s = Number(sStr)
        if (t < turn || (t === turn && s <= step - 2)) {
          pruned = true
          continue
        }
        nextStepHandles[key] = value
      }
      return pruned ? { ...state, stepHandles: nextStepHandles } : state
    }

    if (event.type === 'tool/call') {
      if (!DEFAULT_MANAGED_TOOLS.has(event.data.name)) return state
      return {
        ...state,
        pendingCallNames: { ...state.pendingCallNames, [String(event.seq)]: event.data.name },
      }
    }

    if (event.type === 'tool/result') {
      const callSeq = event.sourceEventSeqs?.[0]
      if (callSeq === undefined) return state
      const callKey = String(callSeq)
      if (!Object.hasOwn(state.pendingCallNames, callKey)) return state

      const toolName = state.pendingCallNames[callKey]!
      const nextPending = { ...state.pendingCallNames }
      delete nextPending[callKey]

      const { handles, nextId } = allocateHandles(
        state,
        toolName,
        event.data.meta,
        event.data.message.isError === true,
      )
      const key = stepKey(event.data.turn, event.data.step)
      const prevList = Object.hasOwn(state.stepHandles, key) ? state.stepHandles[key]! : []
      return {
        nextId,
        pendingCallNames: nextPending,
        stepHandles: { ...state.stepHandles, [key]: [...prevList, handles] },
      }
    }

    return state
  },
}
