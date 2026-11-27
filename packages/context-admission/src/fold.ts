import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { StepCandidate } from './types.js'

/** Return the latest unfolded candidate containing at least one managed tool result. */
export function findActiveManagedStep(candidates: readonly StepCandidate[]): StepCandidate | undefined {
  for (let i = candidates.length - 1; i >= 0; i--) {
    const candidate = candidates[i]!
    if (candidate.managedResults.length > 0) return candidate
  }
  return undefined
}

function defaultFallbackText(candidate: StepCandidate): string {
  if (candidate.admissionStatus === 'failed') {
    return `[Turn ${candidate.turn}, Step ${candidate.step} research tool results could not be admitted because the admission tool call failed, and have been cleared from the active window.]`
  }
  return `[Turn ${candidate.turn}, Step ${candidate.step} research tool results were not admitted and have been cleared from the active window.]`
}

/**
 * Fold every expired managed candidate into an append-only `user/message` via `surfaceOp: replace`.
 *
 * A managed step expires when entering a later turn (`turn < curTurn`) or at least two steps ahead
 * in the same turn (`step <= curStep - 2`), leaving `step - 1` intact as the 1-step active window.
 */
export function foldExpiredCandidates(
  session: Session,
  candidates: readonly StepCandidate[],
  position: { readonly turn: number; readonly step: number },
  strategyId: string,
): void {
  for (const candidate of candidates) {
    if (candidate.managedResults.length === 0) continue
    if (candidate.turn >= position.turn && candidate.step > position.step - 2) continue

    const text = candidate.admissionStatus === 'admitted'
      ? (candidate.foldedTexts.length > 0 ? candidate.foldedTexts.join('\n') : null)
      : defaultFallbackText(candidate)

    const message = createUserMessage({
      content: text === null ? [] : [{ type: 'text', text }],
      source: {
        kind: 'banso-context-admission',
        strategyId,
        admissionCallSeqs: [...candidate.admissionCallSeqs],
      },
    })

    const startSeq = candidate.surfaceSeqs[0]
    const endSeq = candidate.surfaceSeqs.at(-1)
    if (startSeq === undefined || endSeq === undefined) continue

    session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [...candidate.surfaceSeqs],
    })
  }
}
