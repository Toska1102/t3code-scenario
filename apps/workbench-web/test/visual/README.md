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

- The actual `ProductApp`, `WorkbenchSession`, project/root-goal components, organization dialog, Agent dialog, workflow controller/editor and dispatch dialog, with their production CSS. No `demoAdapter`, embedded screenshot, or design HTML is imported by the product fixture.
- Seeded in-memory Agent/workflow application services and an isolated HTTP fixture for teams, projects, organization revisions and root-goal transport. Organization writes run the existing domain validator. Fixture secrets are non-credentials.
- Ten native-size captures, selected using the exact board name from each geometry JSON. The HTML exports contain an entire design mural; only the named board is captured. PNG dimensions and all three reference SHA-256 hashes are recorded before browser startup.
- Unmasked comparisons against both the existing PNG and the rendered HTML board. Pink difference PNGs, measured anchor rectangles/deltas, unlabeled controls, page overflow, loaded font faces and browser errors are written to `report.json`. Every board is attempted even if another fails.
- Root-only goal submission, read-only leaves, workflow typing/focus/validation, reversible Agent enablement, unavailable-provider default gating, modal Tab/Escape/focus return, required dispatch inputs and request-identity preservation on retry, empty teams and access-denied states. Supplementary 390/768px captures exercise the responsive web layouts.

## Evidence and limits

`--audit-only` needs no installed packages and checks all ten HTML/PNG/geometry triplets. It does **not** verify rendering. `--capture-only` writes the same evidence without failing the process solely for measured differences; it does not relabel differences as passing. The default run exits nonzero for differences, failed controls or capture/setup failures. Thresholds are explicit in the JSON report: 24 channel levels, 2% changed pixels and 2px anchor displacement. No region masks hide failures.

External requests, including Google Fonts links in the exports, are blocked for reproducibility. Chromium and OS font versions can change rasterization; loaded fonts are reported. A matching fallback-font HTML comparison does not prove that the archived PNG font rasterization matches.

The revised root-goal-first interaction intentionally differs from the original workflow-first project/leaf-chat boards. Those differences remain visible in the unmasked report. PNG design annotations also remain in the comparison.

**Production integration boundary:** the default `rootGoalMounts` has real root-goal HTTP integration but no workflow/activity/dispatch service mounts. The fixture supplies these explicit ports with application services; it does not claim the default server has those APIs. `WorkflowEditor` and `DispatchDialog` are reusable production components, not a replacement backend. A production dispatch adapter must persist and enforce `DispatchSubmission.requestId`; the dialog alone cannot guarantee server-side idempotency. Generator/probe absence is an honest unavailable state, never fabricated success.

This verifies the web workbench, including the renderer shared with desktop. It does not constitute an Electron IPC, React Native mobile, live provider CLI, remote relay or tunnel integration test. No wire contract or goal backend is changed.
