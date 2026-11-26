import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { foldExpiredSteps } from './fold.js'
import type { ContextAdmissionStrategy } from './types.js'

export { DEFAULT_MANAGED_TOOLS, defaultFallbackText, foldExpiredSteps } from './fold.js'
export { scanStepSegments } from './scan.js'
export type {
  ContextAdmissionMessageSource,
  ContextAdmissionStrategy,
  FoldContextInput,
  StepSegment,
  ToolExchange,
} from './types.js'

/**
 * Attach step-level context admission folding to `agent/pre-step` on the given
 * Cordis context scope. Disposing the returned callback or the context removes
 * the listener.
 */
export function registerContextAdmission(
  ctx: Context,
  strategy: ContextAdmissionStrategy,
): () => void {
  return ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
    foldExpiredSteps(agent.session, { turn, step }, strategy)
    return next()
  })
}
