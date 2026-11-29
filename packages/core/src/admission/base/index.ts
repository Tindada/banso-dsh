import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import { findActiveManagedStep, foldExpiredCandidates, formatUnadmittedFallback } from './fold.js'
import { DEFAULT_MANAGED_TOOLS, createAdmissionProjection } from './projection.js'
import type { ContextAdmissionStrategy, StepCandidate } from './types.js'

export { DEFAULT_MANAGED_TOOLS, formatUnadmittedFallback }
export type {
  ContextAdmissionMessageSource,
  ContextAdmissionStrategy,
  ManagedToolResult,
  StepCandidate,
} from './types.js'

/**
 * Register the step-admission SessionProjection and attach folding to `agent/pre-step`.
 * Lifecycle cleanup is owned by the calling Cordis context fiber.
 * @returns reader returning the latest unfolded managed step for a session.
 */
export async function registerContextAdmission(
  ctx: Context,
  strategy: ContextAdmissionStrategy,
): Promise<(session: Session) => StepCandidate | undefined> {
  const projection = await ctx.sessionProjections.register(createAdmissionProjection(strategy))

  ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
    const { candidates } = projection.stateOf(agent.session)
    foldExpiredCandidates(agent.session, candidates, { turn, step }, strategy.id)
    return next()
  })

  return session => findActiveManagedStep(projection.stateOf(session).candidates)
}
