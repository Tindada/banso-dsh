import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEventInput, ToolResultMessage } from '@deepseek-ai/dsh-session'
import type { MaterialsState } from '../materials/index.js'
import type { AdmissionState } from './projection.js'
import { renderReplacedResult } from './render.js'

/**
 * Replace every dequeued (`state.outgoing`) managed `tool/result` in-place via single-node
 * `surfaceOp: replace`.
 *
 * The active temporary batch (`state.active`) stays intact until either `admit_materials`
 * is invoked or a later step enqueues new research results. Assistant messages and
 * `admit_materials` receipts remain intact.
 */
export function foldOutgoingBatches(
  session: Session,
  state: AdmissionState,
  materials: MaterialsState,
  maxDirectChars: number,
): void {
  if (state.outgoing.length === 0) return

  const surfaceNodes = new Set(session.surface.nodes)
  const batch: SessionEventInput[] = []

  for (const outgoingBatch of state.outgoing) {
    const admittedSet = new Set(outgoingBatch.admittedHandles)
    for (const result of outgoingBatch.results) {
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
          turn: outgoingBatch.turn,
          step: outgoingBatch.step,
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
