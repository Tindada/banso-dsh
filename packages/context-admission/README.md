# banso-dsh-context-admission

Shared step-level context admission base for DeepSeek Harness research strategies.

## Mechanism

- **Candidate projection:** A host-only `SessionProjection` tracks unfolded step candidates (`surfaceSeqs` and managed tool `meta`) and updates each candidate's replacement text when the next step's admission tool commits its `tool/result`.
- **Active window (1 step):** The immediately preceding research step (`step - 1`) stays intact on the session surface so the model can inspect raw tool results, call the strategy's admission tool, and issue follow-up research tool calls in the same step.
- **Fixed context (append-only):** On `agent/pre-step`, any expired managed candidate (`turn < curTurn || step <= curStep - 2`) is replaced in place (`surfaceOp: replace`) with a single `user/message` carrying the prepared replacement text (or a default fallback notice when no admission succeeded).
- **Provenance:** Replacement messages record `{ kind: 'banso-context-admission', strategyId, admissionCallSeqs }` in `message.source`, while `sourceEventSeqs` preserves the shadowed original step events in the durable session log.

## Usage

Concrete strategies declare `inject = ['sessionProjections', ...]`, call `const getActiveStep = await registerContextAdmission(ctx, strategy)` inside `async apply(ctx)`, compute `foldedText` inside their admission tool's `execute()` (persisted in `tool/result.data.meta`), and call `getActiveStep(session)` as needed.
