# Root-goal execution clarification

These synthetic cases reproduce the S50/S51 production correction: a leaf's question must not become a completed deliverable, and the root must resume only the waiting subtasks that the user's answer resolves. The ready-output case guards against asking unnecessary questions. Cases import the actual production prompts and result schemas, not copies.

Run from `evals/` with an explicitly configured model supported by the local eval proxy:

```sh
pnpm root-goal-clarification --out /tmp/goal-eval --model <configured-model> --case missing-budget --samples 1
pnpm root-goal-clarification --out /tmp/goal-eval-full --model <configured-model> --samples 3 --baseline /tmp/earlier-goal-eval/results.json
```

The runner uses `shared/proxy.ts` to read the configured Codex provider without printing credentials. It writes each response and deterministic grade to `results.json`, and per-case results, optional same-model baseline comparison and token totals to `summary.json`. A case fails if half or more samples fail. The grader rejects unstructured questions, wrong clarification decisions, duplicate routing, and routing to unresolved or unknown subtasks. Business-runtime tests separately prove durable suspension, exact-version recovery, authorization, attachment preservation and review correlation.

Four cases at three samples make 12 paid model requests. Cost depends on the selected model and provider billing; the summary records tokens, not an invented price. Start with one case and one sample. No external tools or real user data are supplied. Add a case with its source and expected clarification decision or exact resolved step IDs, then add a grader test in `run.test.ts`. Paid model runs are not part of CI.
