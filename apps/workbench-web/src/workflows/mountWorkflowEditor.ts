import {
  type DispatchInputFieldKind,
  type TeamGraphSnapshot,
  type WorkflowDraft,
  type WorkflowProblem,
  type WorkflowStepMode,
  type WorkflowVersionRecord,
  edgeId,
} from "../../../../packages/workbench-contracts/src/workflow/types.ts";
import {
  applicableReviewRules,
  candidatePool,
} from "../../../../packages/workbench-core/src/workflow/members.ts";
import type { DependencyEdge } from "../../../../packages/workbench-core/src/workflow/graph.ts";
import { workflowEditorCss } from "./designTokens.ts";
import "./dispatchDialog.css";
import { translator, type Translate } from "../i18n/runtime";
import { LocalizedError } from "../i18n/copy";
import {
  WorkflowEditorController,
  type WorkflowEditorCallbacks,
  type WorkflowEditorOperations,
} from "./WorkflowEditorController.ts";

export interface WorkflowEditorMountOptions {
  container: HTMLElement;
  draft: WorkflowDraft;
  teamGraph: TeamGraphSnapshot;
  versions?: WorkflowVersionRecord[];
  project: { teamName: string; pageName?: string };
  agentSummary: { total: number; available: number };
  showNavigation?: boolean;
  navigationGuarded?: boolean;
  translate?: Translate;
  operations: WorkflowEditorOperations;
  confirm?: (message: string) => boolean | Promise<boolean>;
  onBackToProject?(): void;
  onViewVersion?(version: number): void;
  onRevisionStarted?(): void;
  onContinueDispatch?(draft: WorkflowDraft, version: WorkflowVersionRecord | null): void;
  onOpenAgentConnections?(): void;
}

export interface WorkflowEditorHandle {
  controller: WorkflowEditorController;
  setTranslate(translate: Translate): void;
  destroy(): void;
}

let styleInjected = false;
function injectStyle(): void {
  if (styleInjected || typeof document === "undefined") return;
  const style = document.createElement("style");
  style.textContent = workflowEditorCss();
  document.head.append(style);
  styleInjected = true;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(
  className: string,
  text: string,
  onClick: () => void,
  disabled = false,
): HTMLButtonElement {
  const node = el("button", className, text);
  node.type = "button";
  node.disabled = disabled;
  node.addEventListener("click", onClick);
  return node;
}

function labeled(label: string, input: HTMLElement, required = false): HTMLDivElement {
  const wrap = el("div");
  const labelNode = el("label", "wb-field-label", required ? `${label} *` : label);
  labelNode.append(input);
  wrap.append(labelNode);
  return wrap;
}

function updateEditorCopy(current: Element, next: Element): void {
  for (const attribute of ["aria-label", "placeholder", "title"]) {
    const value = next.getAttribute(attribute);
    if (current.getAttribute(attribute) !== value) {
      if (value === null) current.removeAttribute(attribute);
      else current.setAttribute(attribute, value);
    }
  }
  // Copy-only renders keep the element tree stable, including native input controls.
  const text = next.firstChild instanceof Text ? next.firstChild.data : "";
  if (current.firstChild instanceof Text) {
    if (current.firstChild.data !== text) current.firstChild.data = text;
  } else if (text) current.prepend(text);
  for (
    let child = current.firstElementChild, replacement = next.firstElementChild;
    child && replacement;
    child = child.nextElementSibling, replacement = replacement.nextElementSibling
  ) {
    updateEditorCopy(child, replacement);
  }
}

const canvasNodeWidth = 332;
const canvasNodeHeight = 104;
const canvasColumnSpacing = 1.8;

/**
 * Standalone browser component for 03.01 工作流编辑器 (stories 21–27).
 * Framework-free; mounts into any container and renders from the controller.
 */
export function mountWorkflowEditor(options: WorkflowEditorMountOptions): WorkflowEditorHandle {
  injectStyle();
  const { container } = options;
  let t = options.translate ?? translator("zh");
  const callbacks: WorkflowEditorCallbacks = {
    translate: (...args) => t(...args),
    confirm: (message) => {
      const handler =
        options.confirm ??
        ((text: string) => (typeof window !== "undefined" ? window.confirm(text) : true));
      return handler(message);
    },
  };
  if (options.onBackToProject) callbacks.onBackToProject = options.onBackToProject;
  if (options.onRevisionStarted) callbacks.onRevisionStarted = options.onRevisionStarted;
  if (options.onContinueDispatch) callbacks.onContinueDispatch = options.onContinueDispatch;
  const controller = new WorkflowEditorController(
    options.operations,
    callbacks,
    options.draft,
    options.teamGraph,
    options.versions ?? [],
  );

  let destroyed = false;
  let gesture: AbortController | undefined;
  function beginGesture() {
    gesture?.abort();
    const current = new AbortController();
    gesture = current;
    const end = () => current.abort();
    window.addEventListener("pointerup", end, { signal: current.signal });
    window.addEventListener("pointercancel", end, { signal: current.signal });
    return current.signal;
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      (event.key === "Delete" || event.key === "Backspace") &&
      !container.closest("[inert]") &&
      controller.getState().draft.status === "draft" &&
      controller.getState().selectedEdge
    ) {
      const target = event.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      event.preventDefault();
      void controller.deleteSelectedEdge();
    }
  };
  document.addEventListener("keydown", onKeyDown);

  const invalidFieldKeys = new WeakMap<WorkflowDraft["inputFields"][number], string>();
  let blockedConnection: (DependencyEdge & { steps: WorkflowDraft["steps"] }) | undefined;
  let composing = false;
  let renderAfterComposition: number | undefined;
  const onCompositionStart = () => {
    composing = true;
  };
  const onCompositionEnd = () => {
    composing = false;
    // Browsers can send the committed input after compositionend. Keep its target attached.
    if (renderAfterComposition === undefined) {
      renderAfterComposition = requestAnimationFrame(() => {
        renderAfterComposition = undefined;
        render();
      });
    }
  };
  container.addEventListener("compositionstart", onCompositionStart);
  container.addEventListener("compositionend", onCompositionEnd);
  const render = (): void => {
    if (destroyed || composing || renderAfterComposition !== undefined) return;
    if (blockedConnection?.steps !== controller.getState().draft.steps)
      blockedConnection = undefined;
    const controls = Array.from(
      container.querySelectorAll("input, textarea, select, button, [tabindex='0']"),
    );
    const active = document.activeElement;
    const focusedIndex = controls.findIndex((control) => control === active);
    const selection =
      active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
        ? ([active.selectionStart, active.selectionEnd] as const)
        : undefined;
    const previousCanvas = container.querySelector<HTMLElement>(".wb-canvas-scroll");
    const previousScroll = previousCanvas && {
      x: previousCanvas.scrollLeft,
      y: previousCanvas.scrollTop,
    };
    container.replaceChildren(renderEditor());
    const canvas = container.querySelector<HTMLElement>(".wb-canvas-scroll");
    if (canvas && previousScroll) {
      canvas.scrollLeft = previousScroll.x;
      canvas.scrollTop = previousScroll.y;
    }
    if (focusedIndex >= 0 && document.activeElement !== active) {
      const next = container.querySelectorAll<HTMLElement>(
        "input, textarea, select, button, [tabindex='0']",
      )[focusedIndex];
      next?.focus({ preventScroll: true });
      if (
        selection?.[0] !== null &&
        selection?.[0] !== undefined &&
        selection[1] !== null &&
        next &&
        (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement) &&
        next.selectionStart !== null
      )
        next.setSelectionRange(selection[0], selection[1]);
    }
  };

  const unsubscribe = controller.subscribe(render);
  render();

  return {
    controller,
    setTranslate(next) {
      if (next === t) return;
      t = next;
      const current = container.firstElementChild;
      if (current && !destroyed) updateEditorCopy(current, renderEditor());
    },
    destroy() {
      destroyed = true;
      gesture?.abort();
      unsubscribe();
      container.removeEventListener("compositionstart", onCompositionStart);
      container.removeEventListener("compositionend", onCompositionEnd);
      if (renderAfterComposition !== undefined) cancelAnimationFrame(renderAfterComposition);
      document.removeEventListener("keydown", onKeyDown);
      container.replaceChildren();
    },
  };

  // ── rendering ─────────────────────────────────────────────────────────

  function toolLabel(value: string): string {
    switch (value) {
      case "":
        return t("提供方默认（不限制工具）", "Provider default (unrestricted tools)");
      case "无工具":
        return t("无工具", "No tools");
      case "读取文件":
        return t("读取文件", "Read files");
      case "读写文件":
        return t("读写文件", "Read and write files");
      default:
        return value;
    }
  }

  function modeLabel(mode: WorkflowStepMode): string {
    return mode === "execution" ? t("执行", "Execution") : t("人工必审", "Human review");
  }

  function renderEditor(): HTMLElement {
    const state = controller.getState();
    const root = el("div", "wb-workflow-editor");
    if (options.showNavigation !== false) root.append(renderNav());
    const page = el("div", "wb-page");
    page.append(renderTitleRow(state));
    page.append(renderDescribePanel(state));
    page.append(renderCanvasPanel(state));
    page.append(renderStepConfigPanel(state));
    for (const input of page.querySelectorAll("input, textarea, select")) {
      if (
        !(
          input instanceof HTMLInputElement ||
          input instanceof HTMLTextAreaElement ||
          input instanceof HTMLSelectElement
        )
      )
        continue;
      if (
        state.draft.status === "confirmed" &&
        (input instanceof HTMLTextAreaElement ||
          (input instanceof HTMLInputElement && input.type !== "checkbox"))
      )
        input.readOnly = true;
      else if (state.draft.status === "confirmed" || state.status !== "idle") input.disabled = true;
    }
    page.append(renderFooter(state));
    root.append(page);
    return root;
  }

  function renderNav(): HTMLElement {
    const nav = el("div", "wb-nav");
    const crumbs = el("div", "wb-crumbs");
    const avatar = el("span", "wb-avatar", "A");
    crumbs.append(
      avatar,
      el("span", "wb-crumb-team", options.project.teamName),
      el("span", "wb-crumb-sep", "/"),
      el("span", "wb-crumb-page", options.project.pageName ?? t("任务工作流", "Task workflow")),
    );
    const badge = button("wb-agent-badge", "", () => options.onOpenAgentConnections?.());
    badge.append(
      el("strong", undefined, t("Agent 连接", "Agent connections")),
      el(
        "span",
        undefined,
        t("{available} / {total} 可用", "{available} / {total} available", options.agentSummary),
      ),
    );
    nav.append(crumbs, badge);
    return nav;
  }

  function renderTitleRow(state: ReturnType<WorkflowEditorController["getState"]>): HTMLElement {
    const row = el("div", "wb-title-row");
    const left = el("div");
    left.append(
      el(
        "h1",
        undefined,
        state.draft.status === "confirmed"
          ? t("查看流程", "View workflow")
          : t("配置任务工作流", "Configure task workflow"),
      ),
    );
    const subtitle = el("div", "wb-subtitle", controller.subtitle());
    const historyButton = button(
      "wb-btn wb-btn-ghost",
      state.historyOpen ? t("收起历史", "Hide version history") : t("历史版本", "Version history"),
      () => void controller.openHistory(),
    );
    subtitle.append(historyButton);
    left.append(subtitle);
    if (state.historyOpen) {
      const list = el("div", "wb-history-list");
      if (!state.versions.length)
        list.append(
          el("div", "wb-history-row", t("还没有已确认的版本。", "No confirmed versions yet.")),
        );
      for (const version of [...state.versions].reverse()) {
        const rowNode = el("div", "wb-history-row");
        rowNode.append(
          el("span", "wb-history-name", `v${version.versionNumber} · ${version.name}`),
          el("span", "wb-history-meta", `${version.confirmedAt} · ${version.confirmedBy}`),
        );
        if (options.onViewVersion)
          rowNode.append(
            button("wb-btn wb-btn-outline", t("查看流程", "View workflow"), () =>
              options.onViewVersion?.(version.versionNumber),
            ),
          );
        rowNode.append(
          button(
            "wb-btn wb-btn-outline",
            t("编辑流程", "Edit workflow"),
            () => void controller.editVersion(version.versionNumber),
            state.status !== "idle",
          ),
        );
        list.append(rowNode);
      }
      if ((state.versions[0]?.versionNumber ?? 1) > 1)
        list.append(
          button(
            "wb-btn wb-btn-outline",
            t("加载更早版本", "Load earlier versions"),
            () => void controller.loadEarlierHistory(),
            state.status !== "idle",
          ),
        );
      left.append(list);
    }
    const ioRow = el("div", "wb-io-row");
    const fieldSummary =
      state.draft.inputFields.map((field) => field.label).join(t("、", ", ")) ||
      t("未定义派发输入", "No dispatch inputs defined");
    const inputs = el("div", "wb-io");
    inputs.append(el("div", "wb-io-label", t("派发输入", "Dispatch inputs")));
    const inputsBox = el("button", "wb-io-box", fieldSummary);
    inputsBox.type = "button";
    inputsBox.setAttribute(
      "aria-label",
      state.draft.status === "confirmed"
        ? t("查看派发输入字段", "View dispatch input fields")
        : t("编辑派发输入字段", "Edit dispatch input fields"),
    );
    inputsBox.addEventListener("click", () => controller.toggleFieldsOpen());
    inputs.append(inputsBox);
    const deliverable = el("div", "wb-io");
    deliverable.append(el("div", "wb-io-label", t("交付物", "Deliverable")));
    const deliverableInput = el("input");
    deliverableInput.setAttribute("aria-label", t("交付物", "Deliverable"));
    deliverableInput.value = state.draft.deliverable;
    deliverableInput.placeholder = t("最终交付的产物", "Final deliverable");
    deliverableInput.addEventListener("input", () =>
      controller.setDeliverable(deliverableInput.value),
    );
    deliverable.append(deliverableInput);
    ioRow.append(inputs, deliverable);
    row.append(left, ioRow);
    if (state.fieldsOpen) {
      row.append(renderFieldsEditor(state));
    }
    return row;
  }

  function renderFieldsEditor(
    state: ReturnType<WorkflowEditorController["getState"]>,
  ): HTMLElement {
    const editor = el("div", "wb-fields-editor");
    editor.style.flexBasis = "100%";
    const fieldKinds = {
      shortText: t("短文本", "Short text"),
      longText: t("长文本", "Long text"),
      file: t("文件", "File"),
    } satisfies Record<DispatchInputFieldKind, string>;
    for (const field of state.draft.inputFields) {
      const row = el("div", "wb-field-row");
      const label = el("input");
      label.value = field.label;
      label.placeholder = t("标签", "Label");
      label.addEventListener("change", () => {
        controller.setInputFields(
          state.draft.inputFields.map((candidate) =>
            candidate.key === field.key ? { ...candidate, label: label.value } : candidate,
          ),
        );
      });
      const key = el("input");
      const invalidKey = invalidFieldKeys.get(field);
      key.value = invalidKey ?? field.key;
      key.placeholder = t("稳定标识", "Stable ID");
      const keyError = el("small", "wb-hint");
      keyError.setAttribute("role", "alert");
      const showKeyError = (error: string | null) => {
        keyError.textContent = error ?? "";
        key.setAttribute("aria-invalid", String(Boolean(error)));
      };
      if (invalidKey !== undefined) showKeyError(controller.inputFieldKeyError(invalidKey));
      key.addEventListener("change", () => {
        invalidFieldKeys.delete(field);
        const error = controller.renameInputField(field.key, key.value);
        if (error) invalidFieldKeys.set(field, key.value);
        showKeyError(error);
      });
      const kind = el("select");
      for (const [value, text] of Object.entries(fieldKinds)) {
        const option = el("option", undefined, text);
        (option as HTMLOptionElement).value = value;
        if (value === field.kind) option.selected = true;
        kind.append(option);
      }
      kind.addEventListener("change", () => {
        controller.setInputFields(
          state.draft.inputFields.map((candidate) =>
            candidate.key === field.key
              ? { ...candidate, kind: kind.value as typeof field.kind }
              : candidate,
          ),
        );
      });
      const required = el("select");
      for (const [value, text] of [
        ["required", t("必填", "Required")],
        ["optional", t("选填", "Optional")],
      ] as const) {
        const option = el("option", undefined, text);
        (option as HTMLOptionElement).value = value;
        if ((value === "required") === field.required) option.selected = true;
        required.append(option);
      }
      required.addEventListener("change", () => {
        controller.setInputFields(
          state.draft.inputFields.map((candidate) =>
            candidate.key === field.key
              ? { ...candidate, required: required.value === "required" }
              : candidate,
          ),
        );
      });
      const description = el("input");
      description.value = field.description;
      description.placeholder = t("说明", "Description");
      description.addEventListener("change", () => {
        controller.setInputFields(
          state.draft.inputFields.map((candidate) =>
            candidate.key === field.key
              ? { ...candidate, description: description.value }
              : candidate,
          ),
        );
      });
      const keyControl = el("div");
      keyControl.append(key, keyError);
      row.append(label, keyControl, kind, required, description);
      if (state.draft.status === "draft")
        row.append(
          button(
            "wb-btn wb-btn-danger",
            t("删除", "Delete"),
            () => void controller.removeInputField(field.key),
            state.status !== "idle",
          ),
        );
      editor.append(row);
    }
    if (state.draft.status === "draft")
      editor.append(
        button(
          "wb-btn wb-btn-outline",
          t("添加输入字段", "Add input field"),
          () => {
            const keys = new Set(state.draft.inputFields.map((field) => field.key));
            let index = 1;
            while (keys.has(`field-${index}`)) index++;
            const key = `field-${index}`;
            controller.setInputFields([
              ...state.draft.inputFields,
              {
                key,
                label: t("新字段", "New field"),
                kind: "shortText",
                required: false,
                description: "",
              },
            ]);
          },
          state.status !== "idle",
        ),
      );
    return editor;
  }

  function renderDescribePanel(
    state: ReturnType<WorkflowEditorController["getState"]>,
  ): HTMLElement {
    const panel = el("div", "wb-panel wb-description-panel");
    const head = el("div", "wb-panel-head");
    const headText = el("div");
    headText.append(
      el("h2", undefined, t("描述工作并选择参与成员", "Describe the work and select members")),
      el(
        "p",
        "wb-hint",
        t(
          "项目助手会根据描述和成员职责生成步骤草稿。",
          "The project assistant drafts steps from the description and member responsibilities.",
        ),
      ),
    );
    head.append(headText);
    if (state.draft.status === "draft")
      head.append(
        button(
          "wb-btn wb-btn-outline",
          state.status === "generating"
            ? t("正在生成…", "Generating…")
            : t("重新生成草稿", "Regenerate draft"),
          () => void controller.regenerate(),
          state.status !== "idle",
        ),
      );
    panel.append(head);

    const form = el("div", "wb-form-grid");
    const nameInput = el("input");
    nameInput.value = state.draft.name;
    nameInput.placeholder = t("例如：简历审核", "For example: Résumé review");
    nameInput.addEventListener("input", () => controller.setName(nameInput.value));
    form.append(labeled(t("任务名称", "Task name"), nameInput, true));
    const descriptionInput = el("textarea");
    descriptionInput.value = state.draft.description;
    descriptionInput.rows = 3;
    descriptionInput.placeholder = t(
      "我想审核一批研发岗简历。请整理每份简历和岗位要求的匹配依据，再由 HR 总管复核。",
      "I want to review a batch of engineering résumés. Show how each résumé matches the job requirements, then have the HR lead review the findings.",
    );
    descriptionInput.addEventListener("input", () =>
      controller.setDescription(descriptionInput.value),
    );
    form.append(labeled(t("这件事通常怎么做", "How is this usually done?"), descriptionInput));
    panel.append(form);

    panel.append(el("div", "wb-field-label", t("参与成员", "Participating members")));
    const chips = el("div", "wb-members");
    for (const chip of controller.memberChips()) {
      const node = el(
        "button",
        `wb-member-chip${chip.selected ? " is-selected" : ""}${chip.autoIncluded ? " is-auto" : ""}`,
      );
      node.type = "button";
      node.disabled =
        chip.autoIncluded || state.draft.status === "confirmed" || state.status !== "idle";
      const included = chip.selected || chip.autoIncluded;
      node.setAttribute("aria-pressed", included ? "true" : "false");
      node.append(
        el("span", "wb-member-dot", included ? "✓" : ""),
        el("span", "wb-member-name", chip.name),
      );
      node.append(
        el(
          "span",
          "wb-member-tag",
          chip.autoIncluded ? t("自动带入", "Auto-included") : chip.agentLabel,
        ),
      );
      node.addEventListener("click", () => controller.toggleMember(chip.id));
      chips.append(node);
    }
    panel.append(chips);
    panel.append(el("p", "wb-members-caption", controller.membersCaption()));
    return panel;
  }

  function renderCanvasPanel(state: ReturnType<WorkflowEditorController["getState"]>): HTMLElement {
    const panel = el("div", "wb-panel wb-canvas-panel");
    const toolbar = el("div", "wb-canvas-toolbar");
    toolbar.append(el("h2", undefined, t("执行流程", "Execution workflow")));
    if (state.draft.status === "draft")
      toolbar.append(
        button(
          "wb-btn wb-btn-outline",
          t("添加步骤", "Add step"),
          () => controller.addStep(),
          state.status !== "idle",
        ),
        button(
          "wb-btn wb-btn-outline",
          t("自动布局", "Auto layout"),
          () => controller.autoLayoutSteps(),
          !state.draft.steps.length || state.status !== "idle",
        ),
        el(
          "span",
          "wb-canvas-hint",
          t(
            "拖动右侧圆点连接步骤 · 选中连线按 Delete 删除",
            "Drag from the right dot to connect steps · Select a connection and press Delete to remove it",
          ),
        ),
      );
    panel.append(toolbar);
    panel.append(renderCanvas(state));
    return panel;
  }

  function renderCanvas(state: ReturnType<WorkflowEditorController["getState"]>): HTMLElement {
    const canvas = el("div", "wb-canvas");
    canvas.setAttribute("aria-label", t("工作流依赖图", "Workflow dependency graph"));
    if (blockedConnection) {
      const warning = controller.connectionProblem(blockedConnection.from, blockedConnection.to);
      if (warning) canvas.title = warning;
    }
    canvas.toggleAttribute("data-readonly", state.draft.status === "confirmed");
    const scroll = el("div", "wb-canvas-scroll");
    canvas.append(scroll);
    const world = el("div", "wb-canvas-world");
    if (!state.draft.steps.length) {
      world.append(
        el(
          "div",
          "wb-empty",
          t(
            "填写上方描述并选择成员后，点击「重新生成草稿」，或手动「添加步骤」。",
            "Describe the work and select members above, then choose Regenerate draft or add a step manually.",
          ),
        ),
      );
      world.classList.add("wb-canvas-empty");
      scroll.append(world);
      return canvas;
    }

    const nodeById = new Map(state.draft.steps.map((step) => [step.id, step]));
    const minX = Math.min(...state.draft.steps.map((step) => step.position.x));
    const minY = Math.min(...state.draft.steps.map((step) => step.position.y));
    const bounds = {
      width:
        (Math.max(...state.draft.steps.map((step) => step.position.x)) - minX) *
          canvasColumnSpacing +
        canvasNodeWidth,
      height:
        Math.max(...state.draft.steps.map((step) => step.position.y)) - minY + canvasNodeHeight,
    };
    const stage = el("div", "wb-canvas-stage");
    stage.style.width = `${bounds.width * state.zoom}px`;
    stage.style.height = `${bounds.height * state.zoom}px`;
    world.style.width = `${bounds.width}px`;
    world.style.height = `${bounds.height}px`;
    world.style.transform = `scale(${state.zoom})`;
    stage.append(world);
    scroll.append(stage);
    const port = (stepId: string, side: "source" | "target") => {
      const step = nodeById.get(stepId)!;
      return {
        x:
          (step.position.x - minX) * canvasColumnSpacing +
          (side === "source" ? canvasNodeWidth : 0),
        y: step.position.y - minY + canvasNodeHeight / 2,
      };
    };

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "wb-edges");
    svg.setAttribute("width", String(bounds.width));
    svg.setAttribute("height", String(bounds.height));
    const canEdit = state.draft.status === "draft" && state.status === "idle";
    const selectedEdgeId = controller.selectedEdgeId();
    for (const step of state.draft.steps) {
      for (const dependency of step.dependsOn) {
        if (!nodeById.has(dependency)) continue;
        const from = port(dependency, "source");
        const to = port(step.id, "target");
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        const end = to.x - 8;
        const bend = Math.max(60, Math.abs(end - from.x) / 2);
        path.setAttribute(
          "d",
          `M ${from.x} ${from.y} C ${from.x + bend} ${from.y}, ${end - bend} ${to.y}, ${end} ${to.y} M ${end - 10} ${to.y - 6} L ${end} ${to.y} L ${end - 10} ${to.y + 6}`,
        );
        path.setAttribute(
          "class",
          `wb-edge-path${selectedEdgeId === edgeId(dependency, step.id) ? " is-selected" : ""}`,
        );
        const edge: DependencyEdge = { from: dependency, to: step.id };
        path.addEventListener("click", (event) => {
          event.stopPropagation();
          controller.selectEdge(edge);
        });
        path.setAttribute("tabindex", "0");
        path.setAttribute("role", "button");
        path.setAttribute(
          "aria-label",
          t("选择依赖 {from} → {to}", "Select dependency {from} → {to}", {
            from: nodeById.get(dependency)!.title,
            to: step.title,
          }),
        );
        path.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            controller.selectEdge(edge);
          }
        });
        svg.append(path);
      }
    }
    world.append(svg);

    for (const step of state.draft.steps) {
      const node = el("div", `wb-node${state.selectedStepId === step.id ? " is-selected" : ""}`);
      node.style.left = `${(step.position.x - minX) * canvasColumnSpacing}px`;
      node.style.top = `${step.position.y - minY}px`;
      node.tabIndex = 0;
      node.setAttribute("role", "button");
      node.setAttribute("aria-pressed", String(state.selectedStepId === step.id));
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          controller.selectStep(step.id);
        }
      });
      const owner = state.teamGraph.nodes.find((candidate) => candidate.id === step.ownerId);
      const ownerName = owner?.name ?? step.ownerId;
      const mode = modeLabel(step.mode);
      node.append(
        el("strong", undefined, step.title || t("未命名步骤", "Untitled step")),
        el("span", undefined, `${ownerName} · ${mode}`),
      );
      node.setAttribute("aria-label", [step.title, ownerName, mode].join(t("，", ", ")));
      node.addEventListener("click", (event) => {
        event.stopPropagation();
        controller.selectStep(step.id);
      });

      const source = el("div", "wb-port is-source");
      source.setAttribute(
        "aria-label",
        t("从「{step}」连出", "Connect from {step}", { step: step.title }),
      );
      if (canEdit)
        source.addEventListener("pointerdown", (event) => {
          event.preventDefault();
          event.stopPropagation();
          startConnect(step.id);
        });
      const target = el("div", "wb-port is-target");
      target.setAttribute(
        "aria-label",
        t("连入「{step}」", "Connect to {step}", { step: step.title }),
      );
      if (canEdit) target.addEventListener("pointerup", () => finishConnect(step.id));
      else {
        target.setAttribute("aria-hidden", "true");
        source.setAttribute("aria-hidden", "true");
      }
      node.append(target, source);

      if (canEdit)
        node.addEventListener("pointerdown", (event) => {
          if (event.button !== 0 || event.target === target) return;
          event.preventDefault();
          const start = { x: event.clientX, y: event.clientY };
          const origin = { ...step.position };
          const onMove = (move: PointerEvent) => {
            controller.moveStep(step.id, {
              x: origin.x + (move.clientX - start.x) / (state.zoom * canvasColumnSpacing),
              y: origin.y + (move.clientY - start.y) / state.zoom,
            });
          };
          window.addEventListener("pointermove", onMove, { signal: beginGesture() });
        });
      world.append(node);
    }
    scroll.addEventListener("click", () => controller.selectStep(null));

    let pendingFrom: string | null = null;
    function startConnect(fromStepId: string): void {
      pendingFrom = fromStepId;
      beginGesture().addEventListener(
        "abort",
        () => {
          pendingFrom = null;
        },
        { once: true },
      );
    }
    function finishConnect(toStepId: string): void {
      if (!pendingFrom) return;
      const from = pendingFrom;
      pendingFrom = null;
      const blocked = controller.connectSteps(from, toStepId);
      if (blocked) {
        blockedConnection = { from, to: toStepId, steps: state.draft.steps };
        canvas.title = blocked;
      } else {
        blockedConnection = undefined;
        canvas.removeAttribute("title");
      }
    }

    const zoomControls = el("div", "wb-zoom");
    const zoomIn = button("wb-zoom-in", "+", () => controller.zoomIn());
    zoomIn.setAttribute("aria-label", t("放大", "Zoom in"));
    const zoomOut = button("wb-zoom-out", "−", () => controller.zoomOut());
    zoomOut.setAttribute("aria-label", t("缩小", "Zoom out"));
    const fit = button("wb-zoom-fit", "⤢", () => {
      const padding = getComputedStyle(scroll);
      controller.fitZoom(
        {
          width:
            canvas.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight),
          height:
            canvas.clientHeight -
            parseFloat(padding.paddingTop) -
            parseFloat(padding.paddingBottom),
        },
        bounds,
      );
      // A second fit at the same zoom still resets any manual scrolling.
      const fitted = container.querySelector<HTMLElement>(".wb-canvas-scroll");
      fitted?.scrollTo(0, 0);
    });
    fit.setAttribute("aria-label", t("适应画布", "Fit to canvas"));
    zoomControls.append(zoomIn, zoomOut, fit);
    canvas.append(zoomControls);
    return canvas;
  }

  function renderStepConfigPanel(
    state: ReturnType<WorkflowEditorController["getState"]>,
  ): HTMLElement {
    const panel = el("div", "wb-panel wb-step-config");
    const step = state.draft.steps.find((candidate) => candidate.id === state.selectedStepId);
    if (!step) {
      panel.append(
        el("h2", undefined, t("步骤配置", "Step settings")),
        el(
          "p",
          "wb-hint",
          t(
            "在画布上选择一个步骤后，在这里配置它的名称、负责人、输入输出、提示词与运行参数。",
            "Select a step on the canvas to configure its name, assignee, inputs, outputs, prompt, and run settings.",
          ),
        ),
      );
      return panel;
    }
    const head = el("div", "wb-panel-head");
    head.append(
      el(
        "h2",
        undefined,
        t("步骤配置 · {step}", "Step settings · {step}", {
          step: step.title || t("未命名步骤", "Untitled step"),
        }),
      ),
    );
    if (state.draft.status === "draft")
      head.append(
        button(
          "wb-btn wb-btn-danger",
          t("删除步骤", "Delete step"),
          () => void controller.deleteStep(step.id),
          state.status !== "idle",
        ),
      );
    panel.append(head);

    const grid = el("div", "wb-step-form-grid");
    const title = el("input");
    title.value = step.title;
    title.addEventListener("input", () => controller.updateStep(step.id, { title: title.value }));
    grid.append(labeled(t("步骤名称", "Step name"), title, true));

    const pool = candidatePool(state.teamGraph, state.draft.memberIds);
    const owner = el("select");
    for (const entry of pool) {
      const option = el("option", undefined, entry.node.name);
      (option as HTMLOptionElement).value = entry.node.id;
      if (entry.node.id === step.ownerId) option.selected = true;
      owner.append(option);
    }
    owner.addEventListener("change", () => {
      const nextOwner = pool.find((entry) => entry.node.id === owner.value);
      controller.updateStep(step.id, { ownerId: owner.value });
      if (nextOwner)
        controller.updateStepConfig(step.id, {
          model: nextOwner.node.model,
          tokens: Math.min(step.config.tokens, nextOwner.node.tokens),
        });
    });
    grid.append(labeled(t("负责人", "Assignee"), owner));

    const mode = el("select");
    for (const value of ["execution", "humanReview"] as const) {
      const option = el("option", undefined, modeLabel(value));
      (option as HTMLOptionElement).value = value;
      if (value === step.mode) option.selected = true;
      mode.append(option);
    }
    mode.addEventListener("change", () =>
      controller.updateStep(step.id, { mode: mode.value as typeof step.mode }),
    );
    grid.append(labeled(t("执行方式", "Execution mode"), mode));

    const dependencies = el("div");
    dependencies.append(
      el("span", "wb-field-label", t("依赖步骤", "Step dependencies")),
      el(
        "p",
        "wb-step-dependencies",
        step.dependsOn.length
          ? step.dependsOn.map((id) => controller.stepTitle(id)).join(t("、", ", "))
          : t("无（起始步骤）", "None (starting step)"),
      ),
    );
    grid.append(dependencies);
    panel.append(grid);

    // 输入来源 (story 24): dispatch fields and upstream outputs, toggle to add/remove.
    const inputGrid = el("div", "wb-form-grid wb-step-io");
    const inputSources = el("div", "wb-input-sources");
    inputSources.append(
      el(
        "div",
        "wb-field-label",
        t("输入来源（勾选后缺失的须补齐）", "Input sources (resolve any missing selections)"),
      ),
    );
    const stepById = new Map(state.draft.steps.map((candidate) => [candidate.id, candidate]));
    const upstreamIds = new Set<string>();
    const pending = [...step.dependsOn];
    for (const id of pending) {
      const source = stepById.get(id);
      if (!source || id === step.id || upstreamIds.has(id)) continue;
      upstreamIds.add(id);
      pending.push(...source.dependsOn);
    }
    const upstream = state.draft.steps.filter((candidate) => upstreamIds.has(candidate.id));
    const fieldKeys = new Set(state.draft.inputFields.map((field) => field.key));
    for (const ref of step.config.inputRefs) {
      if (ref.kind === "dispatch" ? fieldKeys.has(ref.fieldKey) : upstreamIds.has(ref.stepId))
        continue;
      const source = ref.kind === "step" ? controller.stepTitle(ref.stepId) : ref.fieldKey;
      inputSources.append(
        renderInputToggle(
          t("缺失输入来源 · {source}", "Missing input source · {source}", { source }),
          () => true,
          (enabled) => {
            if (!enabled)
              controller.updateStepConfig(step.id, {
                inputRefs: step.config.inputRefs.filter((entry) => entry !== ref),
              });
          },
        ),
      );
    }
    for (const field of state.draft.inputFields) {
      inputSources.append(
        renderInputToggle(
          t("派发输入 · {label}", "Dispatch input · {label}", { label: field.label }),
          () =>
            step.config.inputRefs.some(
              (ref) => ref.kind === "dispatch" && ref.fieldKey === field.key,
            ),
          (on) => {
            const refs = on
              ? [...step.config.inputRefs, { kind: "dispatch" as const, fieldKey: field.key }]
              : step.config.inputRefs.filter(
                  (ref) => !(ref.kind === "dispatch" && ref.fieldKey === field.key),
                );
            controller.updateStepConfig(step.id, { inputRefs: refs });
          },
        ),
      );
    }
    for (const source of upstream) {
      inputSources.append(
        renderInputToggle(
          t("步骤输出 · {label}", "Step output · {label}", {
            label: source.config.outputLabel || source.title,
          }),
          () =>
            step.config.inputRefs.some((ref) => ref.kind === "step" && ref.stepId === source.id),
          (on) => {
            const refs = on
              ? [...step.config.inputRefs, { kind: "step" as const, stepId: source.id }]
              : step.config.inputRefs.filter(
                  (ref) => !(ref.kind === "step" && ref.stepId === source.id),
                );
            controller.updateStepConfig(step.id, { inputRefs: refs });
          },
        ),
      );
    }
    inputGrid.append(inputSources);

    const outputs = el("div");
    const outputLabel = el("input");
    outputLabel.value = step.config.outputLabel;
    outputLabel.placeholder = t("例如：岗位标准", "For example: Hiring criteria");
    outputLabel.addEventListener("input", () =>
      controller.updateStepConfig(step.id, { outputLabel: outputLabel.value }),
    );
    outputs.append(labeled(t("输出", "Output"), outputLabel));
    if (step.mode === "execution") {
      const producer = el("input");
      producer.type = "checkbox";
      producer.checked = step.config.producesDeliverable === true;
      producer.addEventListener("change", () =>
        controller.updateStepConfig(step.id, { producesDeliverable: producer.checked }),
      );
      outputs.append(labeled(t("产出正式交付物", "Produces the final deliverable"), producer));
    }
    const outputKey = el("input");
    outputKey.value = step.config.outputKey;
    outputKey.placeholder = t("输出标识（必填）", "Output ID (required)");
    outputKey.addEventListener("input", () =>
      controller.updateStepConfig(step.id, { outputKey: outputKey.value }),
    );
    outputs.append(labeled(t("输出标识", "Output ID"), outputKey));
    inputGrid.append(outputs);
    panel.append(inputGrid);

    panel.append(el("h3", "wb-prompt-title", t("本步骤提示词", "Step prompt")));
    const prompt = el("textarea", "wb-prompt-editor");
    prompt.setAttribute("aria-label", t("本步骤提示词", "Step prompt"));
    prompt.value = step.config.prompt;
    prompt.placeholder = t(
      "根据岗位要求拆解可核对审核标准。",
      "Turn the job requirements into verifiable review criteria.",
    );
    prompt.addEventListener("input", () =>
      controller.updateStepConfig(step.id, { prompt: prompt.value }),
    );
    panel.append(prompt);

    const runParams = el("div", "wb-run-params");
    const tools = el("select");
    const ownerNode = controller
      .getState()
      .teamGraph.nodes.find((node) => node.id === step.ownerId);
    const toolOptions =
      ownerNode?.allowedTools === null
        ? [...new Set(["", "无工具", "读取文件", "读写文件", step.config.tools])]
        : ownerNode?.allowedTools !== undefined
          ? [...new Set(["无工具", ...ownerNode.allowedTools, ownerNode.tools, step.config.tools])]
          : ["无工具", "读取文件", "读写文件"];
    for (const tool of toolOptions) {
      const option = el("option", undefined, toolLabel(tool));
      (option as HTMLOptionElement).value = tool;
      if (tool === step.config.tools) option.selected = true;
      tools.append(option);
    }
    tools.addEventListener("change", () =>
      controller.updateStepConfig(step.id, { tools: tools.value }),
    );
    runParams.append(labeled(t("工具", "Tools"), tools));

    const tokens = el("input");
    tokens.type = "number";
    tokens.min = "1";
    const uncapped = ownerNode?.tokenLimit === null;
    if (uncapped)
      tokens.placeholder = t("无 Token 硬上限（留空）", "No hard token limit (leave blank)");
    tokens.value =
      uncapped && step.config.tokens === Number.MAX_SAFE_INTEGER ? "" : String(step.config.tokens);
    tokens.addEventListener("change", () =>
      controller.updateStepConfig(step.id, {
        tokens:
          tokens.value === "" && !tokens.validity.badInput && uncapped
            ? Number.MAX_SAFE_INTEGER
            : Math.max(1, Math.floor(Number(tokens.value) || 1)),
      }),
    );
    runParams.append(labeled("Token", tokens));

    const model = el("input");
    model.value = step.config.model;
    model.placeholder = ownerNode?.allowedModels?.join(", ") ?? t("模型 ID", "Model ID");
    model.addEventListener("change", () =>
      controller.updateStepConfig(step.id, { model: model.value }),
    );
    runParams.append(labeled(t("模型", "Model"), model));
    panel.append(runParams);
    return panel;
  }

  function renderInputToggle(
    label: string,
    isOn: () => boolean,
    onChange: (on: boolean) => void,
  ): HTMLElement {
    const row = el("label", "wb-input-source");
    const checkbox = el("input");
    checkbox.type = "checkbox";
    checkbox.checked = isOn();
    checkbox.addEventListener("change", () => onChange(checkbox.checked));
    row.append(checkbox, el("span", undefined, label));
    return row;
  }

  function problemLabel(
    { draft, teamGraph }: ReturnType<WorkflowEditorController["getState"]>,
    problem: WorkflowProblem,
  ): string {
    const { code, target } = problem;
    const step = draft.steps.find((candidate) =>
      target.kind === "edge"
        ? candidate.dependsOn.some((id) => edgeId(id, candidate.id) === target.id)
        : candidate.id === target.id,
    );
    const title = step?.title ?? "";
    const name = title || step?.id || "";
    const owner = step && teamGraph.nodes.find((node) => node.id === step.ownerId);
    switch (code) {
      case "organization.required":
        return t(
          "确认前请选择团队并保存组织架构。",
          "Select a team and save its organization before confirming.",
        );
      case "workflow.name.required":
        return t("请填写流程名称。", "Enter a workflow name.");
      case "workflow.description.required":
        return t("请填写这件事通常怎么做。", "Describe how the work is usually done.");
      case "workflow.deliverable.required":
      case "workflow.deliverable.producer":
        return t("请填写交付物。", "Enter a deliverable.");
      case "workflow.inputFields.invalid":
        return target.kind === "workflow"
          ? t("请至少定义一个派发输入字段。", "Define at least one dispatch input field.")
          : t(
              "请填写字段名称。标识须以字母开头，可包含字母、数字、连字符和下划线。",
              "Enter a field name. IDs must start with a letter and may contain letters, numbers, hyphens, and underscores.",
            );
      case "workflow.inputFields.duplicateKey":
        return t("输入字段标识「{id}」重复。", "Input field ID {id} is already in use.", {
          id: target.id ?? "",
        });
      case "workflow.steps.empty":
        return t("请添加执行步骤。", "Add an execution step.");
      case "graph.invalidStepId":
        return t("步骤标识不能为空或重复。", "Each step needs a unique, nonempty ID.");
      case "graph.duplicateEdge":
        return t("「{step}」存在重复依赖连线。", "{step} has duplicate dependencies.", {
          step: name,
        });
      case "graph.danglingDependency":
        return t("「{step}」依赖的步骤不存在。", "{step} depends on a missing step.", {
          step: name,
        });
      case "graph.cycle":
        return t("「{step}」存在成环的依赖。", "{step} has a circular dependency.", { step: name });
      case "step.title.required":
        return t("请填写步骤名称。", "Enter a step name.");
      case "step.owner.notInPool":
        return t(
          "「{step}」的负责人不在参与成员范围内。",
          "The assignee for {step} is outside the participating members.",
          { step: name },
        );
      case "step.owner.unbound":
        return t(
          "「{step}」的负责人尚未绑定人员或 Agent，确认前需补齐。",
          "Link a person or agent to the assignee for {step} before confirming.",
          { step: title },
        );
      case "step.owner.notRole":
        return t(
          "「{step}」的执行或评审成员必须是岗位，不能是能力节点。",
          "The assignee for {step} must be a role, not a capability node.",
          { step: title },
        );
      case "step.execution.needsAgent":
        return t(
          "「{step}」是执行步骤，负责人必须绑定 Agent 实例。",
          "The execution step {step} needs an assignee linked to an agent instance.",
          { step: title },
        );
      case "step.review.needsHuman":
        return t(
          "「{step}」是人工必审步骤，负责人必须绑定人员。",
          "{step} requires human review. Link its assignee to a person.",
          { step: title },
        );
      case "step.tokens.invalid":
        return t(
          "「{step}」的 Token 上限必须是正整数且不超过组织节点的 {limit}。",
          "The token limit for {step} must be a positive integer no greater than the organization limit of {limit}.",
          { step: title, limit: owner?.tokens ?? "" },
        );
      case "step.tools.exceedsOrg":
        return t(
          "「{step}」的工具超出组织节点允许范围（{tools}）。",
          "The tools for {step} exceed those allowed by the organization ({tools}).",
          { step: title, tools: owner?.tools ? toolLabel(owner.tools) : "" },
        );
      case "step.model.exceedsOrg":
        return t(
          "「{step}」的模型超出组织节点允许的 {model}。",
          "The model for {step} is outside the organization policy ({model}).",
          { step: title, model: owner?.model ?? "" },
        );
      case "step.output.required":
        return t("「{step}」需要定义输出。", "Define an output for {step}.", { step: title });
      case "step.input.unresolved":
        return t(
          "「{step}」存在无法解析的输入来源，须补齐。",
          "Resolve the missing input sources for {step}.",
          { step: title },
        );
      case "policy.review.unmet": {
        const rule = applicableReviewRules(teamGraph, draft.name).find(
          ({ ownerNodeId, reviewerNodeId }) => edgeId(ownerNodeId, reviewerNodeId) === target.id,
        );
        if (!rule) return problem.message;
        const reviewer =
          teamGraph.nodes.find((node) => node.id === rule.reviewerNodeId)?.name ??
          rule.reviewerNodeId;
        return t(
          "「{reviewer}」的评审规则要求对这些步骤进行人工必审。",
          "The review rule for {reviewer} requires human review of these steps.",
          { reviewer },
        );
      }
      default:
        return problem.message;
    }
  }

  function renderFooter(state: ReturnType<WorkflowEditorController["getState"]>): HTMLElement {
    const footer = el("div", "wb-footer");
    const readOnly = state.draft.status === "confirmed";
    const error = state.lastError;
    const statusText = error
      ? LocalizedError.is(error)
        ? error.messageFor(t)
        : error
      : state.status === "reloading"
        ? t("正在读取最新草稿…", "Loading the saved draft…")
        : readOnly
          ? t(
              "正在查看已确认版本。要修改，请从此版本开始修订。",
              "This confirmed version is read-only. Start a revision to make changes.",
            )
          : state.problems.length
            ? state.problems.map((problem) => problemLabel(state, problem)).join(" ")
            : t(
                "流程完整，可以确认或直接首次派发。",
                "The workflow is ready to confirm or dispatch.",
              );
    const status = el(
      "p",
      `wb-footer-status${(!readOnly && state.problems.length) || state.lastError ? " has-problem" : ""}`,
      !state.dirty && state.savedDraftRevision === state.draft.revision
        ? t("草稿已保存。{status}", "Draft saved. {status}", { status: statusText })
        : statusText,
    );
    status.setAttribute("role", "status");
    footer.append(status);
    const actions = el("div", "wb-footer-actions");
    actions.append(
      button("wb-btn wb-btn-ghost", t("返回项目详情", "Back to project details"), () => {
        if (options.navigationGuarded) controller.backToProject();
        else void controller.leave();
      }),
    );
    if (state.status === "reloadRequired" || state.status === "reloading")
      actions.append(
        button(
          "wb-btn wb-btn-outline",
          state.status === "reloading"
            ? t("正在读取草稿…", "Reloading draft…")
            : t("重新读取草稿", "Reload draft"),
          () => void controller.retryDraftReload(),
          state.status === "reloading",
        ),
      );
    if (readOnly && state.confirmedVersion) {
      const version = state.confirmedVersion.versionNumber;
      actions.append(
        button(
          "wb-btn wb-btn-outline",
          t("编辑流程", "Edit workflow"),
          () => void controller.editVersion(version),
          state.status !== "idle",
        ),
      );
    }
    if (!readOnly)
      actions.append(
        button(
          "wb-btn wb-btn-outline",
          state.status === "saving" ? t("正在保存…", "Saving…") : t("保存草稿", "Save draft"),
          () => void controller.saveDraft(),
          state.status !== "idle",
        ),
        button(
          "wb-btn wb-btn-outline",
          state.status === "confirming"
            ? t("正在确认…", "Confirming…")
            : t("只确认工作流", "Confirm workflow only"),
          () => void controller.confirmOnly(),
          state.problems.length > 0 || state.status !== "idle",
        ),
      );
    actions.append(
      button(
        "wb-btn wb-btn-accent",
        readOnly
          ? t("用此流程派发", "Dispatch using this workflow")
          : t("继续首次派发", "Continue to first dispatch"),
        () => controller.continueToDispatch(),
        (readOnly ? !state.confirmedVersion : state.problems.length > 0) || state.status !== "idle",
      ),
    );
    footer.append(actions);
    return footer;
  }
}
