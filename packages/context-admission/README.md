# banso-dsh-context-admission

Shared step-level context admission base for DeepSeek Harness research strategies.

## Mechanism

- **Active window (1 step):** The immediately preceding research step (`step - 1`) stays intact on the session surface so the model can inspect raw tool results, call the strategy's admission tool, and issue follow-up research tool calls in the same step.
- **Fixed context (append-only):** On `agent/pre-step`, any earlier managed step (`seg.turn < turn || seg.step <= step - 2`) is replaced in place (`surfaceOp: replace`) with a single `user/message` produced by the injected strategy.
- **Provenance:** Replacement messages record `{ kind: 'banso-context-admission', strategyId, admissionCallSeqs }` in `message.source`, while `sourceEventSeqs` preserves the shadowed original step events in the durable session log.

## Usage

Concrete strategies (handle-based selection or direct incremental notes) import `registerContextAdmission(ctx, strategy)` inside their Cordis plugin `apply(ctx)` and register their own admission tool and prompt guidance.
