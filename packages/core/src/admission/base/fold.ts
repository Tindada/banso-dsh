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

/** Format the unified notice placed when a managed step expires without retained materials. */
export function formatUnadmittedFallback(turn: number, step: number): string {
  return `[Turn ${turn}, Step ${step}: no materials from this step were retained; temporary results have been cleared.]`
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

    const text = candidate.admitted
      ? (candidate.foldedTexts.length > 0 ? candidate.foldedTexts.join('\n') : null)
      : formatUnadmittedFallback(candidate.turn, candidate.step)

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
