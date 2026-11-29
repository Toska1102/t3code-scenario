# Workbench browser acceptance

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
