import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEventInput, ToolResultMessage } from '@deepseek-ai/dsh-session'
import type { MaterialsState } from '../materials/index.js'
import type { AdmissionState, StepPosition } from './projection.js'
import { renderReplacedResult } from './render.js'

/**
 * Replace every expired managed `tool/result` in-place via single-node `surfaceOp: replace`.
 *
 * A step expires when entering a later turn (`turn < curTurn`) or at least two steps ahead
 * in the same turn (`step <= curStep - 2`), preserving `step - 1` as the 1-step active window.
 * Assistant messages and `admit_materials` receipts remain intact.
 */
export function foldExpiredSteps(
  session: Session,
  state: AdmissionState,
  materials: MaterialsState,
  position: StepPosition,
  maxDirectChars: number,
): void {
  const surfaceNodes = new Set(session.surface.nodes)
  const batch: SessionEventInput[] = []

  for (const step of state.steps) {
    if (step.turn >= position.turn && step.step > position.step - 2) continue

    const admittedSet = new Set(step.admittedHandles)
    for (const result of step.results) {
      if (!surfaceNodes.has(result.seq)) continue

      const replacementText = renderReplacedResult(result, admittedSet, materials, maxDirectChars)
      const message = freezeMessage<ToolResultMessage>({
        id: result.messageId,
        role: 'tool',
        source: { kind: 'tool', callId: result.toolCallId },
        toolCallId: result.toolCallId,
        ...(result.isError !== undefined ? { isError: result.isError } : {}),
        content: [{ type: 'text', text: replacementText }],
      })

      batch.push([
        'tool/result',
        {
          turn: step.turn,
          step: step.step,
          message,
          meta: result.meta,
        },
        {
          surfaceOp: { op: 'replace', startSeq: result.seq, endSeq: result.seq },
          sourceEventSeqs: [result.seq],
        },
      ])
    }
  }

  if (batch.length > 0) {
    session.append(batch)
  }
}
