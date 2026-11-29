/**
 * Design tokens measured from the 03.01 Pencil export
 * (.scratch/agent-team-workbench/reference/03-01-workflow-editor.json).
 * Values are exact; do not approximate them.
 */

export const workflowDesignTokens = {
  pageBackground: "rgb(10, 15, 26)",
  navBackground: "rgb(16, 25, 39)",
  panelBackground: "rgb(16, 26, 41)",
  panelBorder: "rgb(42, 56, 75)",
  panelRadius: "14px",
  canvasBackground: "rgb(13, 23, 37)",
  inputBackground: "rgb(10, 15, 26)",
  inputBorder: "rgb(42, 56, 75)",
  inputRadius: "12.5px",
  chipBackground: "rgb(17, 29, 45)",
  chipSelectedBackground: "rgba(26, 221, 255, 0.1)",
  chipRadius: "8px",
  accent: "rgb(26, 221, 255)",
  accentDim: "rgba(26, 221, 255, 0.4)",
  text: "rgb(243, 244, 247)",
  textMuted: "rgb(154, 168, 188)",
  nodeBackground: "rgb(22, 35, 53)",
  nodeBorder: "rgb(57, 80, 104)",
  nodeSelectedBackground: "rgb(21, 46, 61)",
  nodeSelectedBorder: "rgb(53, 213, 235)",
  portColor: "rgb(82, 199, 217)",
  danger: "rgb(239, 67, 67)",
  zoomBackground: "rgb(18, 29, 46)",
  zoomButtonBackground: "rgb(32, 50, 70)",
  zoomButtonBorder: "rgb(55, 76, 97)",
  promptBorder: "rgb(69, 96, 118)",
  fontStack: "Inter, system-ui, sans-serif",
} as const;

/** Scoped stylesheet for the workflow editor. All rules live under .wb-workflow-editor. */
export function workflowEditorCss(): string {
  const t = workflowDesignTokens;
  return `
.wb-workflow-editor, .wb-workflow-editor * { box-sizing: border-box; margin: 0; padding: 0; font-family: ${t.fontStack}; }
.wb-workflow-editor { min-height: 100vh; background: ${t.pageBackground}; color: ${t.text}; font-size: 15px; }
.wb-workflow-editor :where(button) { cursor: pointer; border: 0; background: none; color: inherit; font: inherit; }
.wb-workflow-editor input, .wb-workflow-editor textarea, .wb-workflow-editor select {
  background: ${t.inputBackground}; border: 1px solid ${t.inputBorder}; border-radius: ${t.inputRadius};
  color: ${t.text}; padding: 12px 16px; font-size: 17.5px; line-height: 24px; width: 100%; outline: none;
}
.wb-workflow-editor input, .wb-workflow-editor select { height: 50px; }
.wb-workflow-editor select {
  appearance: none; padding-inline-end: 36px;
  background: ${t.inputBackground} url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%239aa8bc' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m4 6 4 4 4-4'/%3E%3C/svg%3E") right 8px center / 16px no-repeat;
}
.wb-workflow-editor select:dir(rtl) { background-position: left 8px center; }
@media (forced-colors: active) { .wb-workflow-editor select { appearance: auto; } }
.wb-description-panel textarea { height: 72px; min-height: 72px; }
.wb-workflow-editor input:focus, .wb-workflow-editor textarea:focus, .wb-workflow-editor select:focus { border-color: ${t.accent}; }
.wb-nav { display: flex; align-items: center; justify-content: space-between; height: 80px; padding: 0 40px; background: ${t.navBackground}; border-bottom: 1px solid ${t.panelBorder}; }
.wb-crumbs { display: flex; align-items: center; gap: 10px; font-size: 15px; }
.wb-crumbs .wb-avatar { width: 28px; height: 28px; border-radius: 50%; border: 1px solid ${t.accentDim}; display: grid; place-items: center; color: ${t.accent}; font-weight: 600; }
.wb-crumbs .wb-crumb-team { color: ${t.text}; font-weight: 600; font-size: 15px; }
.wb-crumbs .wb-crumb-sep, .wb-crumbs .wb-crumb-page { color: ${t.textMuted}; }
.wb-agent-badge { background: ${t.pageBackground}; border: 1px solid ${t.panelBorder}; border-radius: ${t.inputRadius}; padding: 10px 18px; display: flex; align-items: center; gap: 10px; }
.wb-agent-badge strong { color: ${t.text}; font-weight: 500; font-size: 15px; }
.wb-agent-badge span { color: ${t.textMuted}; font-size: 13px; }
.wb-page { width: calc(100% - 80px); max-width: 2240px; margin: 0 auto; padding: 48px 0 32px; display: flex; flex-direction: column; gap: 28px; }
.wb-title-row { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 24px; }
.wb-title-row h1 { font-size: 46px; line-height: 55px; font-weight: 600; color: ${t.text}; }
.wb-subtitle { margin-top: 8px; color: #9fb7c8; font-size: 20px; line-height: 29px; display: flex; flex-wrap: wrap; align-items: center; gap: 0 12px; }
.wb-io-row { display: grid; grid-template-columns: minmax(0, 438fr) minmax(0, 350fr); gap: 24px; width: min(812px, 42%); flex-shrink: 0; }
.wb-io-label { color: ${t.textMuted}; font-size: 15px; line-height: 20px; font-weight: 500; margin-bottom: 7.5px; }
.wb-workflow-editor .wb-io-box { background: ${t.inputBackground}; border: 1px solid ${t.inputBorder}; border-radius: ${t.inputRadius}; padding: 10px 15px; min-height: 50px; width: 100%; color: ${t.text}; font-size: 17.5px; line-height: 25px; text-align: left; overflow-wrap: anywhere; }
.wb-panel { background: ${t.panelBackground}; border: 1px solid ${t.panelBorder}; border-radius: ${t.panelRadius}; padding: 32px; }
.wb-description-panel { min-height: 444px; }
.wb-description-panel > .wb-panel-head { align-items: center; }
.wb-description-panel > .wb-form-grid { margin-bottom: 12px; }
.wb-description-panel > .wb-field-label { margin-bottom: 10px; }
.wb-workflow-editor .wb-canvas-panel { border: 0; padding: 0; overflow: hidden; outline: 1px solid ${t.panelBorder}; outline-offset: -1px; }
.wb-canvas-panel .wb-canvas-toolbar { min-height: 82px; padding: 16px 30px; margin: 0; flex-wrap: wrap; border-bottom: 1px solid ${t.panelBorder}; }
.wb-panel-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 20px; }
.wb-panel-head h2 { font-size: 28px; line-height: 40px; font-weight: 600; color: ${t.text}; }
.wb-panel-head .wb-hint { margin-top: 6px; color: ${t.textMuted}; font-size: 15px; line-height: 24px; }
.wb-workflow-editor .wb-btn { display: inline-flex; align-items: center; justify-content: center; gap: 10px; border-radius: ${t.inputRadius}; min-height: 50px; padding: 9px 20px; font-size: 17.5px; font-weight: 500; line-height: 25px; }
.wb-workflow-editor .wb-subtitle .wb-btn { padding: 2px 8px; min-height: 29px; line-height: 23px; }
.wb-workflow-editor .wb-btn-ghost { color: ${t.textMuted}; }
.wb-workflow-editor .wb-btn-outline { border: 1px solid ${t.panelBorder}; background: ${t.pageBackground}; color: ${t.text}; }
.wb-workflow-editor :is(.wb-btn-accent, .wb-btn-primary) { background: ${t.accent}; color: ${t.pageBackground}; font-weight: 600; }
.wb-workflow-editor .wb-btn-danger { color: ${t.danger}; }
.wb-workflow-editor .wb-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.wb-describe-panel { background: ${t.panelBackground}; border: 1px solid ${t.panelBorder}; border-radius: ${t.panelRadius}; padding: 26px 26px 28px; max-width: 720px; display: flex; flex-direction: column; gap: 14px; }
.wb-describe-panel h2 { font-size: 26px; font-weight: 600; color: ${t.text}; }
.wb-materials { display: flex; flex-direction: column; gap: 8px; }
.wb-field-error { color: ${t.danger}; font-size: 13px; }
.wb-field-label { color: ${t.textMuted}; font-size: 15px; line-height: 20px; font-weight: 500; margin-bottom: 8px; display: block; }
.wb-form-grid { display: grid; grid-template-columns: minmax(240px, 504px) 1fr; gap: 16px 24px; margin-bottom: 20px; }
.wb-members { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px 12px; }
.wb-workflow-editor .wb-member-chip { display: flex; align-items: center; gap: 10px; background: ${t.chipBackground}; border: 1px solid #344357; border-radius: ${t.chipRadius}; min-height: 46px; min-width: 0; padding: 0 13px; text-align: left; }
.wb-workflow-editor .wb-member-chip.is-selected { background: ${t.chipSelectedBackground}; border-color: #2f7386; }
.wb-member-chip:disabled { cursor: default; }
.wb-member-dot { width: 20px; height: 20px; border-radius: 50%; border: 1px solid ${t.accent}; flex-shrink: 0; display: grid; place-items: center; color: ${t.pageBackground}; font-size: 14px; }
.wb-member-chip.is-selected .wb-member-dot, .wb-member-chip.is-auto .wb-member-dot { background: ${t.accent}; }
.wb-member-chip.is-auto .wb-member-dot { opacity: 0.5; }
.wb-member-chip.is-auto .wb-member-name { color: ${t.textMuted}; }
.wb-member-name { color: ${t.text}; font-size: 17.5px; line-height: 25px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wb-member-tag { margin-left: auto; color: ${t.textMuted}; font-size: 15px; line-height: 20px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-member-tag:empty { display: none; }
.wb-members-caption { margin-top: 4px; color: ${t.textMuted}; font-size: 15px; line-height: 24px; }
.wb-canvas-toolbar { display: flex; align-items: center; gap: 24px; }
.wb-canvas-toolbar h2 { font-size: 28px; line-height: 40px; font-weight: 600; }
.wb-workflow-editor .wb-canvas-toolbar .wb-btn { min-height: 45px; padding: 4px 16px; }
.wb-canvas-hint { color: ${t.textMuted}; font-size: 15px; line-height: 20px; }
.wb-canvas { position: relative; height: 490px; background: ${t.canvasBackground}; overflow: hidden;
  background-image: linear-gradient(#192536 1px, transparent 1px), linear-gradient(90deg, #192536 1px, transparent 1px);
  background-size: 48px 48px; background-position: 31.5px 31.5px; }
.wb-canvas-scroll { position: absolute; inset: 0; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); padding: 32px; overflow: auto; }
.wb-canvas-stage { position: relative; place-self: safe center; overflow: clip; overflow-clip-margin: 8px; }
.wb-canvas-world { position: absolute; inset: 0 auto auto 0; transform-origin: top left; }
.wb-canvas-empty { position: static; place-self: center; }
.wb-canvas[data-readonly] .wb-node { cursor: pointer; }
.wb-node { position: absolute; display: flex; flex-direction: column; justify-content: center; gap: 6px; width: 332px; height: 104px; background: ${t.nodeBackground}; border: 1.5px solid ${t.nodeBorder}; border-radius: 12px; padding: 12px 24px; cursor: grab; user-select: none; }
.wb-node.is-selected { background: ${t.nodeSelectedBackground}; border-color: ${t.nodeSelectedBorder}; box-shadow: 0 0 5px #1addff66; }
.wb-node strong, .wb-node span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wb-node strong { color: ${t.text}; font-size: 24px; line-height: 31px; font-weight: 600; }
.wb-node span { color: ${t.textMuted}; font-size: 18px; line-height: 23px; }
.wb-port { position: absolute; width: 10px; height: 10px; border-radius: 50%; background: ${t.portColor}; border: 3px solid ${t.pageBackground}; top: 50%; transform: translateY(-50%); }
.wb-port.is-target { left: -6px; }
.wb-port.is-source { right: -6px; }
.wb-canvas:not([data-readonly]) .wb-port { cursor: crosshair; }
.wb-canvas[data-readonly] .wb-port { pointer-events: none; }
.wb-edges { position: absolute; inset: 0; overflow: visible; pointer-events: none; }
.wb-edge-path { fill: none; stroke: #5598ac; stroke-width: 3; stroke-linecap: round; pointer-events: stroke; cursor: pointer; }
.wb-edge-path.is-selected { stroke: ${t.accent}; }
.wb-zoom { position: absolute; right: 20px; bottom: 16px; display: flex; flex-direction: column; background: ${t.zoomBackground}; border: 1px solid ${t.panelBorder}; border-radius: 10px; }
.wb-zoom button { width: 32px; height: 32px; display: grid; place-items: center; font-size: 23px; line-height: 1; color: ${t.text}; background: ${t.zoomButtonBackground}; border-bottom: 1px solid ${t.zoomButtonBorder}; }
.wb-zoom button:first-child { border-radius: 9px 9px 0 0; }
.wb-zoom button:last-child { border-bottom: 0; border-radius: 0 0 9px 9px; }
.wb-zoom button:hover { background: ${t.zoomButtonBorder}; }
.wb-step-config .wb-panel-head { align-items: center; margin-bottom: 19px; }
.wb-step-config .wb-panel-head h2 { font-size: 30px; line-height: 43px; }
.wb-step-form-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px 24px; margin-bottom: 24px; }
.wb-step-config .wb-field-label { margin-bottom: 0; }
.wb-step-dependencies { margin-top: 7.5px; color: ${t.text}; font-size: 17.5px; line-height: 25px; overflow-wrap: anywhere; }
.wb-input-sources { display: flex; flex-wrap: wrap; gap: 7.5px 8px; align-content: start; }
.wb-input-sources > .wb-field-label { width: 100%; margin-bottom: 0; }
.wb-workflow-editor .wb-input-source { display: inline-flex; align-items: center; gap: 8px; min-height: 42px; max-width: 100%; padding: 6px 12px; border: 1px solid #344357; border-radius: ${t.chipRadius}; background: ${t.chipBackground}; color: ${t.text}; overflow-wrap: anywhere; }
.wb-workflow-editor .wb-input-source input { width: 16px; height: 16px; margin: 0; padding: 0; flex: none; accent-color: ${t.accent}; }
@media (min-width: 1280px) {
  .wb-step-config { padding: 36px; }
  .wb-step-io { grid-template-columns: repeat(2, minmax(0, 1fr)); margin-bottom: 23px; }
  .wb-step-io > div:last-child { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; }
}
.wb-prompt-title { font-size: 23px; line-height: 31px; font-weight: 600; margin-bottom: 14px; }
.wb-workflow-editor .wb-prompt-editor { display: block; min-height: 528px; padding: 28px; font-size: 21px; line-height: 35px; resize: vertical; border-color: ${t.promptBorder}; border-radius: 10px; }
.wb-run-params { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px 24px; margin-top: 24px; }
.wb-footer { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding-top: 20px; border-top: 1px solid ${t.panelBorder}; }
.wb-footer-status { color: ${t.textMuted}; font-size: 15px; line-height: 20px; }
.wb-footer-status.has-problem { color: ${t.danger}; }
.wb-footer-actions { display: flex; gap: 10px; margin-left: auto; }
.wb-history-list { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
.wb-history-row { display: flex; align-items: center; gap: 12px; background: ${t.chipBackground}; border-radius: ${t.chipRadius}; padding: 10px 14px; }
.wb-history-row .wb-history-name { color: ${t.text}; font-size: 14px; font-weight: 500; }
.wb-history-row .wb-history-meta { color: ${t.textMuted}; font-size: 12px; margin-left: auto; }
.wb-fields-editor { border-top: 1px solid ${t.panelBorder}; margin-top: 16px; padding-top: 16px; display: flex; flex-direction: column; gap: 12px; }
.wb-field-row { display: grid; grid-template-columns: 1fr 1fr 120px 90px 2fr auto; gap: 8px; align-items: center; }
.wb-field-row input, .wb-field-row select { padding: 8px 12px; font-size: 13px; }
.wb-problems { display: flex; flex-direction: column; gap: 6px; margin-top: 12px; }
.wb-problem { color: ${t.danger}; font-size: 13px; }
.wb-empty { display: grid; place-items: center; height: 100%; color: ${t.textMuted}; font-size: 14px; text-align: center; padding: 24px; }
.wb-workflow-editor :focus-visible { outline: 2px solid ${t.accent}; outline-offset: 3px; }
.wb-field-label > input, .wb-field-label > textarea, .wb-field-label > select { display: block; margin-top: 8px; }
@media (max-width: 1100px) {
  .wb-io-row { width: 100%; }
  .wb-members { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .wb-step-form-grid, .wb-run-params { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .wb-canvas-hint { display: none; }
}
@media (max-width: 700px) {
  .wb-page { width: calc(100% - 32px); padding-top: 32px; }
  .wb-panel { padding: 20px; }
  .wb-title-row h1 { font-size: 32px; }
  .wb-form-grid, .wb-step-form-grid, .wb-run-params { grid-template-columns: minmax(0, 1fr); }
  .wb-members { grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 0; }
  .wb-panel-head, .wb-footer, .wb-footer-actions { flex-wrap: wrap; gap: 16px; }
  .wb-field-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
`;
}
