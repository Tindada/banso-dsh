import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { StepSegment, ToolExchange } from './types.js'

interface MutableStepSegment {
  readonly turn: number
  readonly step: number
  readonly assistantSeq: SessionSeq
  endSeq: SessionSeq
  readonly surfaceSeqs: SessionSeq[]
  readonly toolExchanges: ToolExchange[]
}

/**
 * Scan current surface nodes into contiguous unfolded step segments.
 * Each segment starts at an `assistant/message` and collects its immediately
 * following `tool/result` nodes until another non-tool-result surface node appears.
 */
export function scanStepSegments(session: Session): StepSegment[] {
  const segments: MutableStepSegment[] = []
  let current: MutableStepSegment | undefined

  for (const seq of session.surface.nodes) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read matches DSH compaction/pruner.
    const event = session.eventAt(seq)
    if (event === undefined) {
      current = undefined
      continue
    }

    if (event.type === 'assistant/message') {
      current = {
        turn: event.data.turn,
        step: event.data.step,
        assistantSeq: event.seq,
        endSeq: event.seq,
        surfaceSeqs: [event.seq],
        toolExchanges: [],
      }
      segments.push(current)
      continue
    }

    if (event.type === 'tool/result' && current !== undefined) {
      current.endSeq = event.seq
      current.surfaceSeqs.push(event.seq)
      const callSeq = event.sourceEventSeqs?.[0]
      if (callSeq !== undefined) {
        // oxlint-disable-next-line typescript/no-deprecated -- Resolve originating tool/call from durable log.
        const callEvent = session.eventAt(callSeq)
        if (callEvent?.type === 'tool/call') {
          current.toolExchanges.push({
            callSeq: callEvent.seq,
            call: callEvent,
            resultSeq: event.seq,
            result: event,
            name: callEvent.data.name,
            isError: event.data.message.isError === true,
          })
        }
      }
      continue
    }

    current = undefined
  }

  return segments
}
