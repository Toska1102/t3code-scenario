import { taskHint } from "../tasks/taskIdentity";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from "react";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { WorkbenchGoalReviewRequirements } from "@t3tools/contracts";

import { useWorkbenchIdentity } from "../WorkbenchSession";
import { useCopy } from "../i18n/LanguageProvider";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { MaterialsPanel } from "../files/MaterialsPanel";
import {
  createMaterialsDraftController,
  type MaterialsDraftUploadItem,
} from "../files/materialsDraftController";
import { productClient, type Project } from "./productClient";
import { routeHref } from "./productRoutes";
import { rootGoalClient } from "./rootGoalClient";
import { manualRootClient } from "./manualRootClient";
import { TaskChatInput } from "../workbench/task-detail/TaskChatInput";

interface Draft {
  text: string;
  materials: string;
  selected?: { name: string; materialId: string }[];
  reviewRequirements?: WorkbenchGoalReviewRequirements;
  pending?:
    | {
        text: string;
        requestId: string;
        materialIds?: readonly string[];
        reviewRequirements?: WorkbenchGoalReviewRequirements;
      }
    | undefined;
  receipt?: string;
}

const isReviewRequirements = Schema.is(WorkbenchGoalReviewRequirements);
type ReviewRuleRef = WorkbenchGoalReviewRequirements["rules"][number];
const sameRule = (left: ReviewRuleRef, right: ReviewRuleRef) =>
  left.ownerNodeId === right.ownerNodeId && left.ruleId === right.ruleId;
type ReviewOptions =
  | { status: "loading" | "error" | "unavailable" }
  | {
      status: "ready";
      teamId: string;
      options: { ref: ReviewRuleRef; owner: string; taskType: string; reviewer: string }[];
      saved: WorkbenchGoalReviewRequirements | undefined;
    };

function readDraft(key: string): Draft {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (
      value &&
      typeof value === "object" &&
      "text" in value &&
      typeof value.text === "string" &&
      "materials" in value &&
      typeof value.materials === "string"
    ) {
      const pending = "pending" in value ? value.pending : null;
      const selected =
        "selected" in value && Array.isArray(value.selected)
          ? value.selected.filter(
              (item): item is { name: string; materialId: string } =>
                item !== null &&
                typeof item === "object" &&
                typeof item.name === "string" &&
                typeof item.materialId === "string",
            )
          : [];
      const rules =
        "reviewRequirements" in value && isReviewRequirements(value.reviewRequirements)
          ? { reviewRequirements: value.reviewRequirements }
          : {};
      const receipt =
        "receipt" in value && typeof value.receipt === "string" && value.receipt
          ? { receipt: value.receipt }
          : {};
      if (
        pending &&
        typeof pending === "object" &&
        "text" in pending &&
        typeof pending.text === "string" &&
        "requestId" in pending &&
        typeof pending.requestId === "string"
      )
        return {
          text: value.text,
          materials: value.materials,
          selected,
          ...rules,
          pending: {
            text: pending.text,
            requestId: pending.requestId,
            ...("materialIds" in pending &&
            Array.isArray(pending.materialIds) &&
            pending.materialIds.every((id) => typeof id === "string")
              ? { materialIds: pending.materialIds as string[] }
              : {}),
            ...("reviewRequirements" in pending && isReviewRequirements(pending.reviewRequirements)
              ? { reviewRequirements: pending.reviewRequirements }
              : {}),
          },
          ...receipt,
        };
      return { text: value.text, materials: value.materials, selected, ...rules, ...receipt };
    }
  } catch {}
  return { text: "", materials: "" };
}

function storeDraft(key: string, draft: Draft) {
  try {
    sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {}
}

export function RootGoalComposer({
  project,
  taskId,
  onSent,
  manual = false,
}: {
  project: Project;
  taskId?: string;
  onSent?: () => void;
  manual?: boolean;
}) {
  const identity = useWorkbenchIdentity();
  const context = [identity.sessionId ?? "browser", project.id, taskId ?? null];
  const scope = JSON.stringify(manual ? [...context, "manual"] : context);
  return (
    <ScopedRootComposer
      key={scope}
      project={project}
      taskId={taskId}
      onSent={onSent}
      manual={manual}
      storageKey={`workbench:root-draft:${scope}`}
    />
  );
}

function ScopedRootComposer({
  project,
  taskId,
  onSent,
  manual,
  storageKey,
}: {
  project: Project;
  taskId: string | undefined;
  onSent: (() => void) | undefined;
  manual: boolean;
  storageKey: string;
}) {
  const t = useCopy();
  const [draft, setDraft] = useState(() => readDraft(storageKey));
  const [materialsOpen, setMaterialsOpen] = useState(() =>
    Boolean(draft.materials || draft.selected?.length),
  );
  const currentDraft = useRef(draft);
  const [materialsController] = useState(createMaterialsDraftController);
  const materialsState = useSyncExternalStore(
    materialsController.subscribe,
    materialsController.getState,
  );
  const [filesClient] = useState(() => createWorkbenchFilesClient(project.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState(false);
  const request = useRef<AbortController | null>(null);
  const reviewRequest = useRef<AbortController | null>(null);
  const [reviewOptions, setReviewOptions] = useState<ReviewOptions>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      request.current?.abort();
      reviewRequest.current?.abort();
    };
  }, []);
  function update(next: Draft) {
    currentDraft.current = next;
    storeDraft(storageKey, next);
    setDraft(next);
    setSent(false);
  }
  async function openReviewOptions() {
    if (reviewOptions && reviewOptions.status !== "error") {
      reviewRequest.current?.abort();
      setReviewOptions(undefined);
      return;
    }
    const controller = new AbortController();
    reviewRequest.current = controller;
    setReviewOptions({ status: "loading" });
    try {
      const task = taskId
        ? await rootGoalClient.read(project.id, taskId, controller.signal)
        : undefined;
      const teamId = project.teamId;
      if (!teamId || (task && !task.canEditReviewRequirements)) {
        if (!controller.signal.aborted) setReviewOptions({ status: "unavailable" });
        return;
      }
      const { organization } = await productClient.organization(teamId, controller.signal);
      if (controller.signal.aborted) return;
      const options = organization.nodes.flatMap((node) =>
        node.reviewRules.flatMap((rule) => {
          const reviewer = organization.nodes.find(
            (candidate) => candidate.id === rule.reviewerNodeId,
          );
          return reviewer?.assignee?.kind === "person" &&
            reviewer.assignee.personId.trim() &&
            node.reviewRules.filter((candidate) => candidate.id === rule.id).length === 1
            ? [
                {
                  ref: { ownerNodeId: node.id, ruleId: rule.id },
                  owner: node.name,
                  taskType: rule.taskType,
                  reviewer: reviewer.name,
                },
              ]
            : [];
        }),
      );
      setReviewOptions({ status: "ready", options, teamId, saved: task?.reviewRequirements });
    } catch {
      if (!controller.signal.aborted) setReviewOptions({ status: "error" });
    }
  }
  async function upload(item: MaterialsDraftUploadItem) {
    const selected = currentDraft.current.selected ?? [];
    if (
      selected.length >= materialsController.limits.maxMaterialsPerScope &&
      !item.previousMaterialId
    )
      throw new Error(
        t(
          "每次最多附上 20 个文件，请移除文件后重试。",
          "Attach up to 20 files at a time. Remove files and try again.",
        ),
      );
    const { previousMaterialId, ...uploadItem } = item;
    const material = await filesClient.upload({
      ...uploadItem,
      ...(previousMaterialId ? { previousMaterialId } : {}),
    });
    if (mounted.current) {
      const latest = currentDraft.current;
      update({
        ...latest,
        selected: [
          ...(latest.selected ?? []).filter(
            (receipt) => receipt.materialId !== item.previousMaterialId,
          ),
          { name: item.name, materialId: material.materialId },
        ],
      });
    }
    return material;
  }
  function removeMaterial(materialId: string) {
    const latest = currentDraft.current;
    update({
      ...latest,
      selected: (latest.selected ?? []).filter((item) => item.materialId !== materialId),
    });
  }
  const unsettledMaterials = materialsState.items.some((item) => item.status !== "uploaded");
  const tooManyMaterials =
    (draft.selected?.length ?? 0) > materialsController.limits.maxMaterialsPerScope;
  const filesDisabled = busy || Boolean(draft.pending) || (!taskId && !project.teamId);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      (request.current && !request.current.signal.aborted) ||
      !draft.text.trim() ||
      unsettledMaterials ||
      tooManyMaterials ||
      (!taskId && !project.teamId)
    )
      return;
    const text =
      taskId || !draft.materials.trim()
        ? draft.text.trim()
        : `${draft.text.trim()}\n\n补充材料\n${draft.materials.trim()}`;
    const materialIds = draft.selected?.map((item) => item.materialId);
    const pending = draft.pending ?? {
      text,
      requestId: SecureRandom.uuidV4Unsafe(),
      ...(materialIds?.length ? { materialIds } : {}),
      ...(draft.reviewRequirements && { reviewRequirements: draft.reviewRequirements }),
    };
    update({ ...draft, pending });
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      if (taskId) {
        const client = manual ? manualRootClient : rootGoalClient;
        await client.message(project.id, taskId, pending, controller.signal);
        if (controller.signal.aborted) return;
        for (const item of materialsController.getState().items)
          materialsController.remove(item.localId);
        update({ text: "", materials: "" });
        reviewRequest.current?.abort();
        setReviewOptions(undefined);
        setSent(true);
        onSent?.();
      } else {
        const created = await rootGoalClient.create(
          project.id,
          {
            goal: pending.text,
            requestId: pending.requestId,
            ...(pending.materialIds ? { materialIds: pending.materialIds } : {}),
            ...(pending.reviewRequirements && { reviewRequirements: pending.reviewRequirements }),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        for (const item of materialsController.getState().items)
          materialsController.remove(item.localId);
        update({ text: "", materials: "", receipt: created });
        window.location.hash = routeHref({
          page: "goal-task",
          projectId: project.id,
          taskId: created,
        });
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (
        cause &&
        typeof cause === "object" &&
        "status" in cause &&
        (cause.status === 400 ||
          cause.status === 422 ||
          (cause.status === 404 && "code" in cause && cause.code === "materials_not_found"))
      )
        update({ ...draft, pending: undefined });
      setError(cause instanceof Error ? cause.message : "发送失败，请重试。");
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }
  const messageLabel = t("发给根节点", "Message to the root agent");
  const sendLabel = t("发送给根节点", "Send to the root agent");
  const submitDisabled =
    busy ||
    unsettledMaterials ||
    tooManyMaterials ||
    !draft.text.trim() ||
    (!taskId && !project.teamId);
  const submitStatus = busy
    ? t("发送中…", "Sending…")
    : draft.pending
      ? t("重试原提交", "Retry original submission")
      : undefined;
  const textareaProps = {
    required: true,
    value: draft.text,
    disabled: busy || (!taskId && !project.teamId),
    readOnly: Boolean(draft.pending),
    placeholder: taskId
      ? t(
          "补充材料、答复澄清，或请根节点恢复当前任务…",
          "Add materials, answer a question, or ask the root agent to resume…",
        )
      : t(
          "希望团队完成什么？说明目标、约束和预期交付物。",
          "Describe the goal, constraints, and expected deliverables.",
        ),
    onChange: (event: ChangeEvent<HTMLTextAreaElement>) =>
      update({ ...draft, text: event.target.value }),
  };
  const materialControls = (
    <>
      <MaterialsPanel
        controller={materialsController}
        label={
          manual
            ? t("补充材料（可选）", "Additional materials (optional)")
            : t("目标附件", "Goal attachments")
        }
        emptyText={t(
          "可上传文件给根节点，也可继续粘贴补充材料。",
          "Upload files for the root agent or paste additional materials.",
        )}
        onUpload={upload}
        onRemoveUploaded={removeMaterial}
        disabled={filesDisabled}
        {...(manual && {
          renderPicker: (picker: ReactNode) => (
            <TaskChatInput
              {...textareaProps}
              aria-label={messageLabel}
              picker={picker}
              sendDisabled={submitDisabled}
              sendLabel={submitStatus ?? t("发送", "Send")}
              sendAccessibleLabel={submitStatus ?? sendLabel}
            />
          ),
        })}
      />
      {(draft.selected ?? [])
        .filter(
          (receipt) => !materialsState.items.some((item) => item.materialId === receipt.materialId),
        )
        .map((receipt) => (
          <div key={receipt.materialId} className="product-title-row">
            <span>{receipt.name}</span>
            <span>{t("已附上", "Attached")}</span>
            <button
              type="button"
              className="product-button"
              aria-label={t("移除 {file}", "Remove {file}", { file: receipt.name })}
              disabled={filesDisabled}
              onClick={() => removeMaterial(receipt.materialId)}
            >
              {t("移除", "Remove")}
            </button>
          </div>
        ))}
      {tooManyMaterials && (
        <p role="alert">
          {t(
            "每次最多附上 20 个文件，请移除文件后重试。",
            "Attach up to 20 files at a time. Remove files and try again.",
          )}
        </p>
      )}
    </>
  );
  const chosen =
    draft.reviewRequirements ??
    (reviewOptions?.status === "ready" ? reviewOptions.saved : undefined);
  const reviewControls = project.teamId && (
    <div>
      <button
        className="product-button"
        type="button"
        onClick={openReviewOptions}
        aria-expanded={Boolean(reviewOptions)}
      >
        {reviewOptions?.status === "error"
          ? t("重新加载评审规则", "Reload review rules")
          : taskId
            ? t("更改评审要求", "Change required reviews")
            : t("指定必须通过的评审", "Require organization reviews")}
      </button>
      {draft.reviewRequirements && (
        <p role="status">
          {t("已选择 {count} 项必需评审", "{count} required reviews selected", {
            count: String(draft.reviewRequirements.rules.length),
          })}
        </p>
      )}
      {reviewOptions?.status === "loading" && (
        <p role="status">{t("正在加载评审规则…", "Loading review rules…")}</p>
      )}
      {reviewOptions?.status === "error" && (
        <p role="alert">
          {t(
            "无法加载团队评审规则，请重试。",
            "Could not load the team’s review rules. Try again.",
          )}
        </p>
      )}
      {reviewOptions?.status === "unavailable" && (
        <p role="status">
          {t(
            "只有等待规划澄清的任务可以更改评审要求。",
            "Review requirements can be changed while the goal awaits planning clarification.",
          )}
        </p>
      )}
      {reviewOptions?.status === "ready" && (
        <fieldset disabled={filesDisabled}>
          <legend>{t("必须通过的团队评审", "Required team reviews")}</legend>
          {reviewOptions.options.length === 0 && (
            <p>
              {t(
                "团队尚无已指派人工评审人的可用规则。",
                "The team has no available rules with an assigned human reviewer.",
              )}
            </p>
          )}
          {chosen?.rules.some(
            (ref) =>
              chosen.teamId !== reviewOptions.teamId ||
              !reviewOptions.options.some((option) => sameRule(option.ref, ref)),
          ) && (
            <p role="alert">
              {t(
                "有已选规则不可用，请重选或清除评审要求。",
                "Some selected rules are unavailable. Select replacements or clear the review requirements.",
              )}
            </p>
          )}
          {reviewOptions.options.map(({ ref, owner, taskType, reviewer }) => {
            const selected = chosen?.teamId === reviewOptions.teamId ? chosen.rules : [];
            const wrongTeam = Boolean(
              chosen?.rules.length && chosen.teamId !== reviewOptions.teamId,
            );
            const checked = selected.some((rule) => sameRule(rule, ref));
            return (
              <label className="product-composer-label" key={JSON.stringify(ref)}>
                <span>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={wrongTeam || (!checked && selected.length >= 32)}
                    onChange={(event) => {
                      const rules = event.target.checked
                        ? [...selected, ref]
                        : selected.filter((rule) => !sameRule(rule, ref));
                      update({
                        ...currentDraft.current,
                        reviewRequirements: { teamId: reviewOptions.teamId, rules },
                      });
                    }}
                  />
                  {t(
                    "{owner} · {type}（评审人：{reviewer}）",
                    "{owner} · {type} (Reviewer: {reviewer})",
                    { owner, type: taskType, reviewer },
                  )}
                </span>
              </label>
            );
          })}
          {chosen?.rules.length ? (
            <button
              className="product-button"
              type="button"
              onClick={() =>
                update({
                  ...currentDraft.current,
                  reviewRequirements: { teamId: reviewOptions.teamId, rules: [] },
                })
              }
            >
              {t("清除指定评审", "Clear selected reviews")}
            </button>
          ) : null}
        </fieldset>
      )}
    </div>
  );
  const feedback = (
    <>
      {error && (
        <p className="product-error" role="alert">
          {error}
        </p>
      )}
      {draft.pending && !busy && (
        <p role="status">
          {t(
            "发送结果尚未确认。重试沿用原内容和请求编号，不会另建任务或重复发送。",
            "Sending is unconfirmed. Retrying uses the same content and request ID without creating a duplicate task or message.",
          )}
        </p>
      )}
      {sent && (
        <p role="status">
          {t(
            "消息已交给根节点，正在重新读取任务；进度和结果以服务端记录为准。",
            "Message sent to the root agent. Reloading the task to show progress and results from the server.",
          )}
        </p>
      )}
    </>
  );
  if (manual) {
    return (
      <form
        className="task-chat-composer"
        aria-label={t("根节点消息", "Root agent message")}
        onSubmit={submit}
      >
        {materialControls}
        {feedback}
      </form>
    );
  }
  return (
    <form
      className="product-card product-composer"
      aria-label={taskId ? t("根节点消息", "Root agent message") : t("项目目标", "Project goal")}
      onSubmit={submit}
    >
      <div className="product-title-row">
        <h2>
          {taskId
            ? t("补充给根节点", "Follow up with the root agent")
            : t("项目助手", "Project assistant")}
        </h2>
        {!taskId && <span className="product-badge">{t("团队根节点", "Team root agent")}</span>}
      </div>
      <p className="product-muted root-goal-composer-hint">
        {t(
          "目标交给团队根节点，自动拆分与派单；子任务只读，正式结论由根节点提交。",
          "The root agent splits and assigns the work, then submits the formal result. Subtasks are read-only.",
        )}
      </p>
      {!taskId && draft.receipt && (
        <a
          className="product-button"
          aria-label={t("最近提交的目标任务", "Most recently submitted goal task")}
          {...taskHint(draft.receipt)}
          href={routeHref({ page: "goal-task", projectId: project.id, taskId: draft.receipt })}
        >
          {t("查看最近提交的任务", "View the most recently submitted task")}
        </a>
      )}
      {taskId && materialControls}
      {!taskId && !project.teamId && (
        <p role="status">
          {t(
            "请先在项目设置选择团队，再向团队根节点提交目标。",
            "Choose a team in Project settings before submitting a goal to the root agent.",
          )}
        </p>
      )}
      <label className="product-composer-label">
        <span>{taskId ? messageLabel : t("目标", "Goal")}</span>
        <textarea {...textareaProps} aria-label={taskId ? messageLabel : t("目标", "Goal")} />
      </label>
      {!taskId && (
        <details
          className="root-goal-materials"
          open={materialsOpen}
          onToggle={(event) => setMaterialsOpen(event.currentTarget.open)}
        >
          <summary>{t("补充材料（可选）", "Additional materials (optional)")}</summary>
          {materialControls}
          <label className="product-composer-label">
            <textarea
              aria-label={t("补充材料（可选）", "Additional materials (optional)")}
              value={draft.materials}
              disabled={busy || !project.teamId}
              readOnly={Boolean(draft.pending)}
              placeholder={t(
                "粘贴背景、材料内容或团队可访问的链接；会与目标一同提交。",
                "Paste background, materials, or links the team can access. They will be submitted with the goal.",
              )}
              onChange={(event) => update({ ...draft, materials: event.target.value })}
            />
          </label>
        </details>
      )}
      {reviewControls}
      {feedback}
      <footer className="product-title-row">
        <a className="product-button" href={routeHref({ page: "settings", projectId: project.id })}>
          {t("项目设置", "Project settings")}
        </a>
        <button className="product-button product-primary" type="submit" disabled={submitDisabled}>
          {submitStatus ?? (taskId ? sendLabel : t("交给根节点", "Submit to the root agent"))}
        </button>
      </footer>
    </form>
  );
}
