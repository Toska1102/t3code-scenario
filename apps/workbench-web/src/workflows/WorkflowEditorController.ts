import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  type TeamGraphSnapshot,
  type WorkflowDraft,
  type WorkflowProblem,
  type WorkflowResult,
  type WorkflowStep,
  type WorkflowStepConfig,
  type WorkflowVersionRecord,
  edgeId,
} from "../../../../packages/workbench-contracts/src/workflow/types.ts";
import {
  autoLayout,
  canAddEdge,
  deleteStepImpact,
  type DependencyEdge,
  findGraphProblems,
  removeStep,
} from "../../../../packages/workbench-core/src/workflow/graph.ts";
import {
  candidatePool,
  coveragePreview,
} from "../../../../packages/workbench-core/src/workflow/members.ts";
import {
  confirmProblems,
  fieldKeyPattern,
} from "../../../../packages/workbench-core/src/workflow/validation.ts";
import { LocalizedError, nativeCopy, type Translate } from "../i18n/copy.ts";

export interface WorkflowEditorOperations {
  saveDraft(draft: WorkflowDraft): Promise<WorkflowResult<WorkflowDraft>>;
  confirmDraft(draft: WorkflowDraft): Promise<WorkflowResult<WorkflowVersionRecord>>;
  generateSteps(draft: WorkflowDraft): Promise<WorkflowResult<string[]>>;
  listHistory(workflowId: string, beforeVersion?: number): Promise<WorkflowVersionRecord[]>;
  startRevision(workflowId: string, versionNumber: number): Promise<WorkflowDraft>;
  /** Reload the persisted draft after the service mutated it (e.g. after generate). */
  loadDraft?(id: string): Promise<WorkflowDraft | null>;
}

export type EditorStatus =
  | "idle"
  | "saving"
  | "confirming"
  | "generating"
  | "reloading"
  | "reloadRequired";

type CanvasSize = { width: number; height: number };

export interface WorkflowEditorState {
  draft: WorkflowDraft;
  teamGraph: TeamGraphSnapshot;
  /** Live confirm problems (story 26 gates); derived, never stale. */
  problems: WorkflowProblem[];
  status: EditorStatus;
  /** Failure message from the last failed operation; the draft is preserved. */
  lastError: string | LocalizedError | null;
  dirty: boolean;
  versions: WorkflowVersionRecord[];
  savedDraftRevision?: number;
  historyOpen: boolean;
  fieldsOpen: boolean;
  selectedStepId: string | null;
  selectedEdge: DependencyEdge | null;
  zoom: number;
  /** Set after a successful confirm; the footer uses it for 继续首次派发. */
  confirmedVersion: WorkflowVersionRecord | null;
}

export interface WorkflowEditorCallbacks {
  /** Delete confirmations and unsaved-changes guards route through here. */
  confirm(message: string): boolean | Promise<boolean>;
  translate?: Translate;
  onBackToProject?(): void;
  onRevisionStarted?(): void;
  onContinueDispatch?(draft: WorkflowDraft, version: WorkflowVersionRecord | null): void;
  onOpenAgentConnections?(): void;
}

function initialState(
  draft: WorkflowDraft,
  teamGraph: TeamGraphSnapshot,
  versions: WorkflowVersionRecord[],
): WorkflowEditorState {
  return {
    draft,
    teamGraph,
    problems: confirmProblems(draft, teamGraph),
    status: "idle",
    lastError: null,
    dirty: false,
    versions,
    historyOpen: false,
    fieldsOpen: false,
    selectedStepId: draft.steps[0]?.id ?? null,
    selectedEdge: null,
    zoom: 1,
    confirmedVersion:
      draft.status === "confirmed"
        ? (versions.find((version) => version.versionNumber === draft.lastConfirmedVersionNumber) ??
          null)
        : null,
  };
}

/**
 * Pure-ish state machine behind the 03.01 editor view. All mutation goes
 * through actions; the view re-renders from `getState()`. Confirm gates are
 * the same `confirmProblems` the service runs, so the UI can never offer a
 * confirm the domain would reject.
 */
export class WorkflowEditorController {
  private state: WorkflowEditorState;
  private readonly listeners = new Set<() => void>();

  private readonly operations: WorkflowEditorOperations;
  private readonly callbacks: WorkflowEditorCallbacks;

  constructor(
    operations: WorkflowEditorOperations,
    callbacks: WorkflowEditorCallbacks,
    draft: WorkflowDraft,
    teamGraph: TeamGraphSnapshot,
    versions: WorkflowVersionRecord[] = [],
  ) {
    this.operations = operations;
    this.callbacks = callbacks;
    this.state = initialState(draft, teamGraph, versions);
  }

  getState(): WorkflowEditorState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<WorkflowEditorState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private get canEdit(): boolean {
    return this.state.status === "idle" && this.state.draft.status === "draft";
  }

  private copy(...args: Parameters<Translate>): string {
    return (this.callbacks.translate ?? nativeCopy)(...args);
  }

  private setDraft(patch: Partial<WorkflowDraft>): void {
    if (!this.canEdit) return;
    const draft = { ...this.state.draft, ...patch };
    this.set({ draft, dirty: true, problems: confirmProblems(draft, this.state.teamGraph) });
  }

  private async guard(message: string): Promise<boolean> {
    return Boolean(await this.callbacks.confirm(message));
  }

  // ── workflow-level editing ────────────────────────────────────────────

  setName(name: string): void {
    this.setDraft({ name });
  }

  setDescription(description: string): void {
    this.setDraft({ description });
  }

  setDeliverable(deliverable: string): void {
    this.setDraft({ deliverable });
  }

  setInputFields(inputFields: WorkflowDraft["inputFields"]): void {
    this.setDraft({ inputFields });
  }

  renameInputField(previous: string, next: string): string | null {
    if (!this.canEdit || previous === next) return null;
    const error = this.inputFieldKeyError(next);
    if (error) return error;
    const { inputFields, steps } = this.state.draft;
    this.setDraft({
      inputFields: inputFields.map((field) =>
        field.key === previous ? { ...field, key: next } : field,
      ),
      steps: steps.map((step) => ({
        ...step,
        config: {
          ...step.config,
          inputRefs: step.config.inputRefs.map((ref) =>
            ref.kind === "dispatch" && ref.fieldKey === previous ? { ...ref, fieldKey: next } : ref,
          ),
        },
      })),
    });
    return null;
  }

  inputFieldKeyError(key: string): string | null {
    if (!fieldKeyPattern.test(key))
      return this.copy(
        "字段标识须以字母开头，可包含字母、数字、连字符和下划线。",
        "Field IDs must start with a letter and may contain letters, numbers, hyphens, and underscores.",
      );
    if (this.state.draft.inputFields.some((field) => field.key === key))
      return this.copy("输入字段标识「{id}」重复。", "Input field ID {id} is already in use.", {
        id: key,
      });
    return null;
  }

  toggleFieldsOpen(): void {
    this.set({ fieldsOpen: !this.state.fieldsOpen });
  }

  /** Story 21: removing an input field warns with the affected steps first. */
  async removeInputField(fieldKey: string): Promise<void> {
    if (!this.canEdit) return;
    const affected = this.state.draft.steps
      .filter((step) =>
        step.config.inputRefs.some((ref) => ref.kind === "dispatch" && ref.fieldKey === fieldKey),
      )
      .map((step) => step.title);
    const label =
      this.state.draft.inputFields.find((field) => field.key === fieldKey)?.label ?? fieldKey;
    if (affected.length) {
      const proceed = await this.guard(
        this.copy(
          "删除字段「{label}」会影响步骤：{steps}。确定删除吗？",
          "Delete field {label}? Affected steps: {steps}",
          { label, steps: affected.join(this.copy("、", ", ")) },
        ),
      );
      if (!proceed) return;
    }
    this.setDraft({
      inputFields: this.state.draft.inputFields.filter((field) => field.key !== fieldKey),
      steps: this.state.draft.steps.map((step) => ({
        ...step,
        config: {
          ...step.config,
          inputRefs: step.config.inputRefs.filter(
            (ref) => !(ref.kind === "dispatch" && ref.fieldKey === fieldKey),
          ),
        },
      })),
    });
  }

  // ── members (story 22) ────────────────────────────────────────────────

  memberChips(): Array<{
    id: string;
    name: string;
    agentLabel: string;
    selected: boolean;
    autoIncluded: boolean;
  }> {
    const { teamGraph, draft } = this.state;
    const pool = candidatePool(teamGraph, draft.memberIds);
    const autoIncludedIds = new Set(
      pool.filter((entry) => entry.autoIncluded).map((entry) => entry.node.id),
    );
    const selectedIds = new Set(draft.memberIds);
    return teamGraph.nodes.map((node) => ({
      id: node.id,
      name: node.name,
      agentLabel: node.binding?.kind === "agent" ? node.binding.agentName : "",
      selected: selectedIds.has(node.id),
      autoIncluded: autoIncludedIds.has(node.id),
    }));
  }

  toggleMember(nodeId: string): void {
    const pool = candidatePool(this.state.teamGraph, this.state.draft.memberIds);
    const entry = pool.find((candidate) => candidate.node.id === nodeId);
    if (!this.state.teamGraph.nodes.some((node) => node.id === nodeId) || entry?.autoIncluded)
      return;
    const selected = this.state.draft.memberIds.includes(nodeId)
      ? this.state.draft.memberIds.filter((id) => id !== nodeId)
      : [...this.state.draft.memberIds, nodeId];
    this.setDraft({ memberIds: selected });
  }

  /** “已选 OD、招聘，上级 HR 总管 自动带入。” */
  membersCaption(): string {
    const pool = this.memberChips();
    const selected = pool.filter((chip) => chip.selected).map((chip) => chip.name);
    const auto = pool.filter((chip) => chip.autoIncluded).map((chip) => chip.name);
    if (!selected.length)
      return this.copy("尚未选择参与成员。", "No participating members selected.");
    const separator = this.copy("、", ", ");
    const members = selected.join(separator);
    return auto.length
      ? this.copy(
          "已选 {members}，上级 {managers} 自动带入。",
          "Selected: {members}. Managers included automatically: {managers}.",
          { members, managers: auto.join(separator) },
        )
      : this.copy("已选 {members}。", "Selected: {members}.", { members });
  }

  // ── steps (stories 24/25) ─────────────────────────────────────────────

  addStep(): void {
    if (!this.canEdit) return;
    const steps = this.state.draft.steps;
    const last = steps[steps.length - 1];
    const ownerId = this.state.draft.memberIds[0] ?? this.state.teamGraph.nodes[0]?.id ?? "";
    const step: WorkflowStep = {
      id: `s-${SecureRandom.uuidV4Unsafe()}`,
      title: this.copy("新步骤", "New step"),
      ownerId,
      mode: "execution",
      dependsOn: last ? [last.id] : [],
      position: last ? { x: last.position.x + 260, y: last.position.y } : { x: 0, y: 140 },
      config: this.defaultStepConfig(ownerId),
    };
    this.setDraft({ steps: [...steps, step] });
    this.set({ selectedStepId: step.id, selectedEdge: null });
  }

  private defaultStepConfig(ownerId: string): WorkflowStepConfig {
    const node = this.state.teamGraph.nodes.find((candidate) => candidate.id === ownerId);
    return {
      prompt: "",
      inputRefs: [],
      outputKey: "",
      outputLabel: "",
      tools: node?.allowedTools !== undefined ? node.tools : "读取文件",
      tokens:
        node?.tokenLimit === null ? Number.MAX_SAFE_INTEGER : Math.min(6000, node?.tokens ?? 6000),
      model: node?.model ?? "",
    };
  }

  selectStep(stepId: string | null): void {
    this.set({ selectedStepId: stepId, selectedEdge: null });
  }

  updateStep(stepId: string, patch: Partial<WorkflowStep>): void {
    this.setDraft({
      steps: this.state.draft.steps.map((step) =>
        step.id === stepId
          ? {
              ...step,
              ...patch,
              ...(patch.mode === "humanReview" &&
                step.config.producesDeliverable && {
                  config: { ...step.config, producesDeliverable: false },
                }),
            }
          : step,
      ),
    });
  }

  updateStepConfig(stepId: string, patch: Partial<WorkflowStepConfig>): void {
    this.setDraft({
      steps: this.state.draft.steps.map((step) =>
        step.id === stepId
          ? { ...step, config: { ...step.config, ...patch } }
          : patch.producesDeliverable && step.config.producesDeliverable
            ? { ...step, config: { ...step.config, producesDeliverable: false } }
            : step,
      ),
    });
  }

  /** Story 24: deletion shows its impact before removing. */
  async deleteStep(stepId: string): Promise<void> {
    if (!this.canEdit) return;
    const impact = deleteStepImpact(this.state.draft.steps, stepId);
    const separator = this.copy("、", ", ");
    const lines = [
      impact.directDependentTitles.length
        ? this.copy("直接依赖它的步骤：{steps}", "Directly dependent steps: {steps}", {
            steps: impact.directDependentTitles.join(separator),
          })
        : null,
      impact.inputStepTitles.length
        ? this.copy("读取它输出的步骤：{steps}", "Steps reading its output: {steps}", {
            steps: impact.inputStepTitles.join(separator),
          })
        : null,
    ].filter(Boolean);
    const step = this.stepTitle(stepId);
    const proceed = await this.guard(
      lines.length
        ? this.copy(
            "删除「{step}」将影响：{impact}。确定删除吗？",
            "Deleting {step} affects the following: {impact}. Delete it?",
            { step, impact: lines.join(this.copy("；", "; ")) },
          )
        : this.copy("确定删除「{step}」吗？", "Delete {step}?", { step }),
    );
    if (!proceed) return;
    this.setDraft({ steps: removeStep(this.state.draft.steps, stepId) });
    this.set({ selectedStepId: null });
  }

  stepTitle(stepId: string): string {
    return this.state.draft.steps.find((step) => step.id === stepId)?.title ?? stepId;
  }

  connectionProblem(from: string, to: string): string | null {
    const problem = canAddEdge(this.state.draft.steps, from, to);
    if (problem) {
      switch (problem.code) {
        case "graph.selfEdge":
          return this.copy("步骤不能连接自身。", "A step cannot connect to itself.");
        case "graph.duplicateEdge":
          return this.copy("这条连线已存在。", "This connection already exists.");
        case "graph.cycle":
          return this.copy("这条连线会形成执行环。", "This connection would create a cycle.");
        default:
          return problem.message;
      }
    }
    return null;
  }

  /** Returns a blocking message when the edge is rejected; null when added. */
  connectSteps(from: string, to: string): string | null {
    const error = this.connectionProblem(from, to);
    if (error) return error;
    this.setDraft({
      steps: this.state.draft.steps.map((step) =>
        step.id === to ? { ...step, dependsOn: [...step.dependsOn, from] } : step,
      ),
    });
    return null;
  }

  selectEdge(edge: DependencyEdge | null): void {
    this.set({ selectedEdge: edge, selectedStepId: null });
  }

  async deleteSelectedEdge(): Promise<void> {
    const { selectedEdge: edge, draft } = this.state;
    if (!this.canEdit || !edge) return;
    const steps = draft.steps.map((step) =>
      step.id === edge.to
        ? { ...step, dependsOn: step.dependsOn.filter((dependency) => dependency !== edge.from) }
        : step,
    );
    const unresolved = new Map<string, number>();
    for (const { code, target } of this.state.problems) {
      if (code === "step.input.unresolved" && target.id)
        unresolved.set(target.id, (unresolved.get(target.id) ?? 0) + 1);
    }
    const affected = new Set<string>();
    for (const { code, target } of confirmProblems({ ...draft, steps }, this.state.teamGraph)) {
      if (code !== "step.input.unresolved" || !target.id) continue;
      const count = unresolved.get(target.id) ?? 0;
      if (count > 0) unresolved.set(target.id, count - 1);
      else affected.add(this.stepTitle(target.id));
    }
    const values = {
      from: this.stepTitle(edge.from),
      to: this.stepTitle(edge.to),
      steps: [...affected].join(this.copy("、", ", ")),
    };
    const proceed = await this.guard(
      affected.size
        ? this.copy(
            "删除依赖「{from} → {to}」后，这些步骤的输入来源须补齐：{steps}。确定删除吗？",
            "Removing dependency {from} → {to} leaves inputs to repair in: {steps}. Remove it?",
            values,
          )
        : this.copy(
            "确定删除依赖「{from} → {to}」吗？",
            "Remove dependency {from} → {to}?",
            values,
          ),
    );
    if (!proceed || this.state.draft !== draft || this.state.selectedEdge !== edge || !this.canEdit)
      return;
    this.setDraft({ steps });
    this.set({ selectedEdge: null });
  }

  selectedEdgeId(): string | null {
    return this.state.selectedEdge
      ? edgeId(this.state.selectedEdge.from, this.state.selectedEdge.to)
      : null;
  }

  autoLayoutSteps(): void {
    this.setDraft({ steps: autoLayout(this.state.draft.steps) });
  }

  moveStep(stepId: string, position: { x: number; y: number }): void {
    this.setDraft({
      steps: this.state.draft.steps.map((step) =>
        step.id === stepId ? { ...step, position } : step,
      ),
    });
  }

  // ── canvas viewport (story 25; layout and zoom never change dependencies) ──

  zoomIn(): void {
    this.set({ zoom: Math.min(1.6, Math.round((this.state.zoom + 0.1) * 10) / 10) });
  }

  zoomOut(): void {
    const { zoom } = this.state;
    this.set({
      zoom:
        zoom < 0.4
          ? Math.min(zoom, Math.max(0.01, zoom / 1.2))
          : Math.max(0.4, Math.round((zoom - 0.1) * 10) / 10),
    });
  }

  fitZoom(viewport: CanvasSize, graph: CanvasSize): void {
    if (viewport.width <= 0 || viewport.height <= 0) return;
    this.set({
      zoom: Math.min(1, viewport.width / graph.width, viewport.height / graph.height),
    });
  }

  structuralProblems(): WorkflowProblem[] {
    return findGraphProblems(this.state.draft.steps);
  }

  // ── operations ────────────────────────────────────────────────────────

  /** 重新生成草稿 (story 23): failure keeps the previous draft and shows why. */
  async regenerate(): Promise<void> {
    if (!this.canEdit) return;
    const { draft, teamGraph } = this.state;
    const coverage = coveragePreview(teamGraph, draft.memberIds, draft.name);
    const byId = new Map(teamGraph.nodes.map((node) => [node.id, node]));
    const name = (id: string) => byId.get(id)?.name ?? id;
    const none = this.copy("无", "None");
    const missingMembers = draft.memberIds.filter((id) => !byId.has(id));
    const unbound = coverage.candidateIds.filter((id) => !byId.get(id)?.binding);
    const candidates = new Set(coverage.candidateIds);
    const reviewRules = coverage.appliedReviewRules.filter((rule) =>
      candidates.has(rule.ownerNodeId),
    );
    const missingReviewers = new Set(
      reviewRules
        .map(({ reviewerNodeId }) => reviewerNodeId)
        .filter((id) => {
          const node = byId.get(id);
          return (
            !candidates.has(id) || node?.type === "capability" || node?.binding?.kind !== "human"
          );
        }),
    );
    const join = (ids: Iterable<string>) => [...ids].map(name).join(this.copy("、", ", ")) || none;
    const notes = [
      this.copy(
        "重新生成将替换现有 {count} 个步骤（含连线和步骤配置），保留派发输入和交付物。",
        "Regenerating replaces all {count} existing steps, their connections and settings. Dispatch inputs and the deliverable are kept.",
        { count: draft.steps.length },
      ),
      this.copy("匹配成员：{members}", "Matched members: {members}", {
        members: join(coverage.candidateIds),
      }),
      this.copy("自动带入的上级：{members}", "Automatically included managers: {members}", {
        members: join(coverage.autoIncludedIds),
      }),
      this.copy(
        "匹配流程名称「{name}」的必审规则：{rules}",
        "Required review rules matching workflow name {name}: {rules}",
        {
          name: draft.name,
          rules:
            reviewRules
              .map(
                ({ ownerNodeId, reviewerNodeId }) =>
                  `${name(ownerNodeId)} → ${name(reviewerNodeId)}`,
              )
              .join(this.copy("；", "; ")) || none,
        },
      ),
    ];
    if (!coverage.candidateIds.length)
      notes.push(this.copy("请先选择参与成员。", "Select participating members first."));
    if (missingMembers.length)
      notes.push(
        this.copy("缺少成员：{members}", "Missing members: {members}", {
          members: join(missingMembers),
        }),
      );
    if (unbound.length)
      notes.push(
        this.copy(
          "尚未绑定人员或 Agent：{members}",
          "Missing person or agent bindings: {members}",
          {
            members: join(unbound),
          },
        ),
      );
    if (missingReviewers.size)
      notes.push(
        this.copy(
          "缺少参与的人工评审人：{members}",
          "Missing eligible human reviewers: {members}",
          {
            members: join(missingReviewers),
          },
        ),
      );
    if (!(await this.guard(notes.join("\n"))) || this.state.draft !== draft || !this.canEdit)
      return;
    this.set({ status: "generating", lastError: null });
    let result: WorkflowResult<string[]>;
    try {
      result = await this.operations.generateSteps(draft);
    } catch (error) {
      this.set({
        status: "idle",
        lastError: LocalizedError.from(error, (t) =>
          t("生成失败，请重试。", "Could not generate steps. Try again."),
        ),
      });
      return;
    }
    if (!result.ok) {
      this.set({
        status: "idle",
        lastError: result.problems.map((problem) => problem.message).join(" "),
      });
      return;
    }
    await this.reloadGeneratedDraft();
  }

  async retryDraftReload(): Promise<void> {
    if (this.state.status !== "reloadRequired") return;
    await this.reloadGeneratedDraft();
  }

  private async reloadGeneratedDraft(): Promise<void> {
    this.set({ status: "reloading", lastError: null });
    const latest = this.operations.loadDraft
      ? await this.operations.loadDraft(this.state.draft.id).catch(() => null)
      : null;
    if (!latest) {
      this.set({
        status: "reloadRequired",
        lastError: LocalizedError.make((t) =>
          t(
            "步骤已生成，但未能读取最新草稿。请重新读取草稿后再编辑。",
            "Steps were generated, but the saved draft could not be loaded. Reload the draft before editing.",
          ),
        ),
      });
      return;
    }
    this.set({
      status: "idle",
      draft: latest,
      savedDraftRevision: latest.revision,
      problems: confirmProblems(latest, this.state.teamGraph),
      dirty: false,
      selectedStepId:
        latest.steps.find((step) => step.id === this.state.selectedStepId)?.id ??
        latest.steps[0]?.id ??
        null,
      selectedEdge: null,
    });
  }

  /** 保存草稿: incomplete drafts are saveable (story 26). */
  async saveDraft(): Promise<boolean> {
    if (!this.canEdit) return false;
    this.set({ status: "saving", lastError: null });
    let result: WorkflowResult<WorkflowDraft>;
    try {
      result = await this.operations.saveDraft(this.state.draft);
    } catch (error) {
      this.set({
        status: "idle",
        lastError: LocalizedError.from(error, (t) =>
          t("保存失败，请重试。", "Could not save the draft. Try again."),
        ),
      });
      return false;
    }
    if (!result.ok) {
      this.set({
        status: "idle",
        lastError: result.problems.map((problem) => problem.message).join(" "),
      });
      return false;
    }
    this.set({
      status: "idle",
      draft: result.value,
      savedDraftRevision: result.value.revision,
      dirty: false,
      problems: confirmProblems(result.value, this.state.teamGraph),
    });
    return true;
  }

  /** 只确认工作流 (story 26): gates only; health and materials never block. */
  async confirmOnly(): Promise<WorkflowResult<WorkflowVersionRecord>> {
    if (!this.canEdit) {
      return {
        ok: false,
        problems: [
          {
            code: "workflow.request.failed",
            target: { kind: "workflow" },
            message:
              this.state.draft.status === "confirmed"
                ? this.copy(
                    "请先从已确认版本开始修订。",
                    "Start a revision from the confirmed version first.",
                  )
                : this.copy("正在处理其他操作。", "Another operation is in progress."),
          },
        ],
      };
    }
    this.set({ status: "confirming", lastError: null });
    let result: WorkflowResult<WorkflowVersionRecord>;
    try {
      result = await this.operations.confirmDraft(this.state.draft);
    } catch (error) {
      const lastError = LocalizedError.from(error, (t) =>
        t("确认失败，请重试。", "Could not confirm the workflow. Try again."),
      );
      const message =
        typeof lastError === "string"
          ? lastError
          : lastError.messageFor(this.callbacks.translate ?? nativeCopy);
      this.set({ status: "idle", lastError });
      return {
        ok: false,
        problems: [{ code: "workflow.request.failed", target: { kind: "workflow" }, message }],
      };
    }
    if (!result.ok) {
      this.set({
        status: "idle",
        lastError: result.problems.map((problem) => problem.message).join(" "),
      });
      return result;
    }
    const versions = await this.operations
      .listHistory(this.state.draft.id)
      .catch(() => this.state.versions);
    const persisted = this.operations.loadDraft
      ? await this.operations.loadDraft(this.state.draft.id).catch(() => null)
      : null;
    this.set({
      status: "idle",
      draft: {
        ...(persisted ?? { ...this.state.draft, revision: this.state.draft.revision + 1 }),
        status: "confirmed",
        baseVersionNumber: result.value.versionNumber,
        lastConfirmedVersionNumber: result.value.versionNumber,
      },
      confirmedVersion: result.value,
      teamGraph: result.value.teamGraph ?? this.state.teamGraph,
      dirty: false,
      versions,
      historyOpen: false,
    });
    return result;
  }

  continueToDispatch(): void {
    const { status, draft, confirmedVersion, problems } = this.state;
    if (status !== "idle" || (draft.status === "confirmed" ? !confirmedVersion : problems.length))
      return;
    this.callbacks.onContinueDispatch?.(
      draft,
      draft.status === "confirmed" ? confirmedVersion : null,
    );
  }

  backToProject(): void {
    this.callbacks.onBackToProject?.();
  }

  /** Story 27: leaving with unsaved changes warns first. */
  async leave(): Promise<void> {
    if (this.state.dirty) {
      const proceed = await this.guard(
        this.copy(
          "有未保存的修改，离开将丢失这些修改。确定离开吗？",
          "You have unsaved changes. Leave and discard them?",
        ),
      );
      if (!proceed) return;
    }
    this.backToProject();
  }

  // ── history (story 27) ────────────────────────────────────────────────

  async openHistory(): Promise<void> {
    const versions = await this.operations
      .listHistory(this.state.draft.id)
      .catch(() => this.state.versions);
    this.set({ historyOpen: !this.state.historyOpen, versions });
  }

  async loadEarlierHistory(): Promise<void> {
    if (this.state.status !== "idle") return;
    const before = this.state.versions[0]?.versionNumber;
    if (before === undefined || before <= 1) return;
    this.set({ status: "saving", lastError: null });
    try {
      const earlier = await this.operations.listHistory(this.state.draft.id, before);
      this.set({ status: "idle", versions: [...earlier, ...this.state.versions] });
    } catch (error) {
      this.set({
        status: "idle",
        lastError: LocalizedError.from(error, (t) =>
          t("读取历史版本失败，请重试。", "Could not load version history. Try again."),
        ),
      });
    }
  }

  async editVersion(versionNumber: number): Promise<void> {
    if (this.state.status !== "idle") return;
    if (this.state.dirty) {
      const proceed = await this.guard(
        this.copy(
          "有未保存的修改，从历史版本新建修订将丢失这些修改。确定继续吗？",
          "Starting a revision from history discards your unsaved changes. Continue?",
        ),
      );
      if (!proceed) return;
    }
    if (this.state.status !== "idle") return;
    this.set({ status: "saving", lastError: null });
    try {
      const draft = await this.operations.startRevision(this.state.draft.id, versionNumber);
      if (this.callbacks.onRevisionStarted) {
        this.set({ dirty: false });
        this.callbacks.onRevisionStarted();
        return;
      }
      this.set({
        status: "idle",
        draft,
        dirty: false,
        historyOpen: false,
        confirmedVersion: null,
        selectedStepId: draft.steps[0]?.id ?? null,
        selectedEdge: null,
        problems: confirmProblems(draft, this.state.teamGraph),
      });
    } catch (error) {
      this.set({
        status: "idle",
        lastError: LocalizedError.from(error, (t) =>
          t("无法编辑历史版本，请重试。", "Could not edit this version. Try again."),
        ),
      });
    }
  }

  subtitle(): string {
    const { draft, confirmedVersion } = this.state;
    const name = draft.name || this.copy("未命名", "Untitled");
    if (confirmedVersion)
      return this.copy("{name} · 已确认 v{version}", "{name} · Confirmed v{version}", {
        name,
        version: confirmedVersion.versionNumber,
      });
    if (draft.baseVersionNumber !== null)
      return this.copy(
        "{name} · 已确认 v{version}（修订草稿）",
        "{name} · Confirmed v{version} (revision draft)",
        { name, version: draft.baseVersionNumber },
      );
    return this.copy("{name} · 草稿", "{name} · Draft", { name });
  }
}
