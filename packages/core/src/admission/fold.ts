import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEventInput, ToolResultMessage } from '@deepseek-ai/dsh-session'
import type { MaterialsState } from '../materials/index.js'
import { findActiveStepIndex } from './projection.js'
import type { AdmissionState, StepPosition } from './projection.js'
import { renderReplacedResult } from './render.js'

/**
 * Replace every expired managed `tool/result` in-place via single-node `surfaceOp: replace`.
 *
 * The active 1-step window (`findActiveStepIndex`) stays intact: within a turn that is
 * `step - 1`, and on `step === 1` of a new turn it carries over the trailing step of
 * `turn - 1` so the model can decide on it after seeing the follow-up message.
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
  const activeIdx = findActiveStepIndex(state.steps, position)
  const batch: SessionEventInput[] = []

  for (let i = 0; i < state.steps.length; i++) {
    const step = state.steps[i]!
    if (i === activeIdx) continue
    if (step.turn === position.turn && step.step >= position.step) continue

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
