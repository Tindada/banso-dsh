import type { SessionSeq } from '@deepseek-ai/dsh-session'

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

/** Lightweight record of one managed tool result inside an active step. */
export interface ManagedToolResult {
  readonly name: string
  readonly isError: boolean
  readonly meta?: unknown
}

/** One unfolded step candidate tracked for admission and folding. */
export interface StepCandidate {
  readonly turn: number
  readonly step: number
  readonly surfaceSeqs: readonly SessionSeq[]
  readonly managedResults: readonly ManagedToolResult[]
  readonly admissionStatus: 'none' | 'admitted' | 'failed'
  readonly admissionCallSeqs: readonly SessionSeq[]
  readonly foldedTexts: readonly string[]
}

/** Strategy configuration injected into `registerContextAdmission`. */
export interface ContextAdmissionStrategy {
  /** Stable identifier recorded in replacement message sources and projection key. */
  readonly id: string
  /** Whether a tool belongs to the managed active window (defaults to web_search and web_read). */
  isManagedTool?(toolName: string): boolean
  /** Whether a tool is this strategy's admission tool. */
  isAdmissionTool(toolName: string): boolean
}
