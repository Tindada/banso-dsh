import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { scanStepSegments } from './scan.js'
import type { ContextAdmissionStrategy, StepSegment, ToolExchange } from './types.js'

export const DEFAULT_MANAGED_TOOLS: ReadonlySet<string> = new Set(['web_search', 'web_read'])

function isManagedTool(strategy: ContextAdmissionStrategy, toolName: string): boolean {
  return strategy.isManagedTool ? strategy.isManagedTool(toolName) : DEFAULT_MANAGED_TOOLS.has(toolName)
}

function hasManagedTool(segment: StepSegment, strategy: ContextAdmissionStrategy): boolean {
  return segment.toolExchanges.some(exchange => isManagedTool(strategy, exchange.name))
}

/** Default notice inserted when an expired managed step received no successful admission call. */
export function defaultFallbackText(
  batch: StepSegment,
  admissionCalls: readonly ToolExchange[],
): string {
  if (admissionCalls.length === 0) {
    return `[Turn ${batch.turn}, Step ${batch.step} research tool results were not admitted and have been cleared from the active window.]`
  }
  return `[Turn ${batch.turn}, Step ${batch.step} research tool results could not be admitted because the admission tool call failed, and have been cleared from the active window.]`
}

/**
 * Fold every expired managed step on the current session surface into an
 * append-only `user/message` via `surfaceOp: replace`.
 *
 * A managed step is expired once we are entering a later turn (`seg.turn < turn`)
 * or at least two steps ahead in the same turn (`seg.step <= step - 2`), leaving
 * the immediately preceding step (`step - 1`) intact as the active window.
 */
export function foldExpiredSteps(
  session: Session,
  position: { readonly turn: number; readonly step: number },
  strategy: ContextAdmissionStrategy,
): SessionSeq[] {
  const segments = scanStepSegments(session)
  const replaced: SessionSeq[] = []

  for (const segment of segments) {
    if (!hasManagedTool(segment, strategy)) continue
    const isExpired = segment.turn < position.turn || segment.step <= position.step - 2
    if (!isExpired) continue

    const nextSegment = segments.find(
      candidate => candidate.turn === segment.turn && candidate.step === segment.step + 1,
    )
    const admissionCalls = nextSegment === undefined
      ? []
      : nextSegment.toolExchanges.filter(exchange => strategy.isAdmissionTool(exchange.name))

    const rendered = strategy.renderFoldedContext({
      session,
      batch: segment,
      admissionCalls,
    })

    const hasSuccessfulAdmission = admissionCalls.some(call => !call.isError)
    let text: string | null
    if (rendered === undefined) {
      text = hasSuccessfulAdmission ? null : defaultFallbackText(segment, admissionCalls)
    } else if (rendered === null || rendered.length === 0) {
      text = null
    } else {
      text = rendered
    }

    const message = createUserMessage({
      content: text === null ? [] : [{ type: 'text', text }],
      source: {
        kind: 'banso-context-admission',
        strategyId: strategy.id,
        admissionCallSeqs: admissionCalls.map(call => call.callSeq),
      },
    })

    const event = session.append('user/message', message, {
      surfaceOp: {
        op: 'replace',
        startSeq: segment.assistantSeq,
        endSeq: segment.endSeq,
      },
      sourceEventSeqs: [...segment.surfaceSeqs],
    })
    replaced.push(event.seq)
  }

  return replaced
}
