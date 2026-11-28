# banso-dsh-context-admission-handles

Handle-based context admission strategy (Plan A) built on `banso-dsh-context-admission` and `banso-dsh-materials`.

## Behavior

- Registers `admit_materials({ handles })` permanently in the tool list to keep the tool header stable for KV Cache reuse.
- Allocates session-monotonic temporary admission handles (`S1, S2, ...`) inside `<temporary_result>` blocks and strips handles when folding admitted materials into `<retained_materials>`.
- Reads cached page bodies from `bansoMaterials` projection (`items`) via `normalizeCacheUrl`.
- Tolerantly ignores handles not present in the active research step; explicit `handles: []` folds the step to an empty `user/message` (skipped on wire).
- When `handles` is non-empty but matches nothing in the active step, records a brief notice instead of silently pretending admission succeeded.
- Direct-mode `web_read` content follows `maxDirectChars` (default `100_000`), matching `packages/materials`.
