# Workbench browser acceptance

## Story 50 execution-time clarification

Run serially from the repository root with workspace dependencies, Playwright Chromium and an authenticated real provider that supports `t3_submit_output`. Select the provider explicitly; the existing model selection prefers a verified, enabled inexpensive model. For example, with a configured Claude provider:

```sh
WORKBENCH_TEST_PROVIDER=claudeAgent \
node specs/workbench/run-browser-acceptance.mjs --execution-clarification
```

`--execution-clarification` selects the root-goal browser journey automatically. It starts an isolated T3 server and Chromium, uses the actual organization, goal, message, pinned-plan and step-history APIs, and runs real provider turns. Provider authentication follows the existing root-goal runner; the disposable goal database is inspected read-only for accepted outputs and provider thread/turn identities. No replay provider, scripted result, database mutation or recovery trigger supplies the evidence.

The root first dispatches two independent leaves. Recruiting succeeds; payroll's already-started provider turn returns `{needsInput:true,text:...}` asking for its missing budget approval identifier. The root relays that execution question in the original conversation. Before answering, the journey requires no payroll deliverable or formal result and no synthesis turn, and rejects leakage of the withheld random identifier into the task, provider history, accepted outputs or pinned plan. Only then does the browser send the identifier to the root.

After the answer, the original task, goal, execution and pinned plan must remain unchanged. Recruiting's full step, provider activity and paginated history must be identical. Only payroll gets a second leaf turn, with the same step ID and attempt and one recorded clarification; the root's structured answer routes only to payroll. The root keeps its original provider thread, saves a formal result containing both identifiers, and the existing journey opens that result and verifies root follow-up recall.

This variant runs separately from `--branch-recovery`, manual-dispatch variants, review/delivery recovery and planning-only clarification. The existing planning-only journey is unchanged:

```sh
WORKBENCH_TEST_PROVIDER=claudeAgent WORKBENCH_TEST_CLARIFICATION=1 \
node specs/workbench/run-browser-acceptance.mjs --root-goal
```

That journey still asks “How many hires?” before dispatching any leaf. Existing image, review, restart, root-rebinding, AgentTrail and story 46 variants retain their current entry points. Live runs incur provider usage; run them serially, not as part of syntax checks.

## Story 46 with live Pi

Run from the repository root with workspace dependencies, Playwright Chromium, and a compatible `pi` executable installed. The run uses temporary T3 state, a fresh Pi configuration and session directory, and an isolated server home. It starts with no Pi `models.json`, adds the custom ID in Chromium, then installs the supplied test config and runs Workbench’s normal connection check. The two IDs must be different and reported by Pi. The selected model must support tool calls so it can submit the workflow result.

For a local test without account credentials, start Ollama and make `qwen3:4b` and `qwen3:8b` available there (`ollama pull qwen3:4b` and `ollama pull qwen3:8b`). Save this Pi config as `models.json` in a dedicated temporary directory outside the checkout. The `ollama` API key value is the local client placeholder. The example assumes Ollama is listening on `127.0.0.1:11434` and has enough memory to serve the target model.

```json
{
  "providers": {
    "story46-ollama": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "models": [
        {
          "id": "qwen3:4b",
          "name": "Qwen3 4B",
          "reasoning": false,
          "input": ["text"],
          "contextWindow": 32768,
          "maxTokens": 4096
        },
        {
          "id": "qwen3:8b",
          "name": "Qwen3 8B",
          "reasoning": false,
          "input": ["text"],
          "contextWindow": 32768,
          "maxTokens": 4096
        }
      ]
    }
  }
}
```

```sh
WORKBENCH_TEST_PI_MODELS_FILE=/absolute/path/to/test/models.json \
WORKBENCH_TEST_PI_DEFAULT_MODEL_ID=story46-ollama/qwen3:4b \
WORKBENCH_TEST_PI_MODEL_ID=story46-ollama/qwen3:8b \
node specs/workbench/run-browser-acceptance.mjs --story-46
```

Set `WORKBENCH_TEST_PI_EXECUTABLE` to the absolute path to Pi if it is outside `PATH`. To use another test endpoint, put its actual, available model IDs in the test config and set both environment variables to the exact Pi `provider/model` identities. Use a provider name unique to this test so the custom ID is absent before registration. The runner copies only the explicitly supplied `models.json`. It ignores ambient provider credentials and uses the distinct configured default to detect fallback.
