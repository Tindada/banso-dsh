import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'

export interface ContextAdmissionMessageSource {
  kind: 'banso-context-admission'
  strategyId: string
  admissionCallSeqs: SessionSeq[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'banso-context-admission': ContextAdmissionMessageSource
  }
}

/** One completed tool call and its matching tool/result event on the current surface. */
export interface ToolExchange {
  readonly callSeq: SessionSeq
  readonly call: SessionEvent<'tool/call'>
  readonly resultSeq: SessionSeq
  readonly result: SessionEvent<'tool/result'>
  readonly name: string
  readonly isError: boolean
}

/** One contiguous unfolded step segment (assistant/message + trailing tool/result nodes). */
export interface StepSegment {
  readonly turn: number
  readonly step: number
  readonly assistantSeq: SessionSeq
  readonly endSeq: SessionSeq
  readonly surfaceSeqs: readonly SessionSeq[]
  readonly toolExchanges: readonly ToolExchange[]
}

/** Input passed to a strategy when folding one expired managed step. */
export interface FoldContextInput {
  readonly session: Session
  readonly batch: StepSegment
  readonly admissionCalls: readonly ToolExchange[]
}

/** Strategy hooks injected by concrete admission implementations (e.g. handle selection or direct notes). */
export interface ContextAdmissionStrategy {
  /** Stable identifier recorded in replacement message sources. */
  readonly id: string
  /** Whether a tool belongs to the managed active window (defaults to web_search and web_read). */
  isManagedTool?(toolName: string): boolean
  /** Whether a tool is this strategy's admission tool. */
  isAdmissionTool(toolName: string): boolean
  /**
   * Render the append-only fixed-context text replacing an expired step.
   * - Non-empty string: replaces the step with a text user/message.
   * - `null` or empty string: replaces the step with an empty user/message (skipped on wire).
   * - `undefined`: delegates to the base fallback (fallback notice when no admission call succeeded; empty otherwise).
   */
  renderFoldedContext(input: FoldContextInput): string | null | undefined
}
