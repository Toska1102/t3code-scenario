# Workbench visual acceptance

Run from the repository root with Node 25 and the locked workspace dependencies installed.

```sh
vp install --frozen-lockfile
node apps/workbench-web/node_modules/playwright/cli.js install chromium
node --test apps/workbench-web/test/visual/controls.test.mjs
node apps/workbench-web/test/visual/capture.mjs \
  --reference ../t3code-core-study/.scratch/agent-team-workbench/reference \
  --out /private/tmp/workbench-visual-ticket02
```

The runner owns an ephemeral, loopback-only Vite server and closes only that server and its browser. It never starts the production server, reads user data, edits reference files, or sets baked-in API origins. If loopback or dependencies are unavailable in the agent sandbox, run the same command from the parent shell. The Browser-panel tools are not exposed in that sandbox; this explicit visual acceptance runner is separate from the normal T3 Browser-panel workflow.

## What is tested

- The actual `ProductApp` and `WorkbenchSession`, with no replacement `ProductMounts`. Existing task history, organization and provider configuration use their production mounts, HTTP clients and CSS, including the application utility stylesheet. The standalone workflow editor and dispatch dialog were retired and are excluded from current browser captures.
- Seeded in-memory Agent/workflow application services and isolated HTTP fixtures for teams, projects, organization revisions, workflow versions, task snapshots/history and root-goal transport. Organization writes run the existing domain validator. Task data is seeded, not evidence of a live run. Fixture secrets are non-credentials.
- Eight active board captures selected from the ten original design exports. The HTML exports contain an entire design mural; only the named board is captured. PNG dimensions and all three reference SHA-256 hashes are recorded before browser startup.
- Unmasked comparisons against both the existing PNG and the rendered HTML board. Pink difference PNGs, anchor rectangles/deltas, heading typography, input/table geometry, provider launch/model configuration, unlabeled controls, overflow, loaded font faces, Chromium platform fonts and browser errors are written to `report.json`. Every board is attempted even if another fails. Computed CSS font families are not treated as proof that Inter is installed.
- Root-only goal submission, read-only leaves, reversible Agent enablement, unavailable-provider default gating, and modal Tab/Escape/focus return. The task-detail board waits for a saved receipt, file listing, root history and composer. Separate checks follow a project result link, download the fixture file, switch to read-only leaf history, and submit a follow-up through the scoped root conversation. Retired workflow links are checked for project and task fallbacks. Supplementary 390/768px captures check horizontal overflow.

## Evidence and limits

`--audit-only` needs no installed packages and checks all ten HTML/PNG/geometry triplets. It does **not** verify rendering. `--capture-only` writes the same evidence without failing the process solely for measured differences; it still fails for missing captures, browser errors or failed interaction checks and does not relabel differences as passing. The default run exits nonzero for differences, failed controls or capture/setup failures. Thresholds are explicit in the JSON report: 24 channel levels, at most 5% changed pixels for each board against each reference (PNG and HTML), and 2px anchor displacement. No region masks hide failures.

External requests, including Google Fonts links in the exports, are blocked for reproducibility. Chromium and OS font versions can change rasterization; loaded fonts are reported. A matching fallback-font HTML comparison does not prove that the archived PNG font rasterization matches.

The revised root-goal-first interaction intentionally differs from the original workflow-first project/leaf-chat boards. Those differences remain visible in the unmasked report. PNG design annotations also remain in the comparison.

**Production integration boundary.** The fixture exercises production UI mounts and clients over an isolated HTTP backend. Existing tasks use seeded execution snapshots. Production review, delivery, retry and history behavior also have dedicated `ManualTask.dom.test.tsx` coverage.

This verifies the web workbench, including the renderer shared with desktop. It does not constitute an Electron IPC, React Native mobile, live provider CLI, remote relay or tunnel integration test. No wire contract or goal backend is changed.
