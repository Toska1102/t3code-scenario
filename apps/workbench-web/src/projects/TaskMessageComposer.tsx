import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { useCopy } from "../i18n/LanguageProvider";
import { LocalizedError } from "../i18n/copy.ts";
import { MaterialsPanel } from "../files/MaterialsPanel";
import {
  createMaterialsDraftController,
  type MaterialsDraftUploadItem,
} from "../files/materialsDraftController";
import { ForeignDraftPrompt } from "./ProjectChat";
import {
  actionsForStep,
  candidatesFor,
  decodeTaskDraft,
  detectTrigger,
  encodeTaskDraft,
  moveHighlight,
  readTaskDraft,
  type ComposerAction,
  type ComposerContext,
  type RoleIntent,
} from "./taskComposer.logic";
import {
  isComposerError,
  type TaskMessageMode,
  type TaskMessagePort,
  type TaskMessageRequest,
  type UploadedAttachment,
} from "./taskMessagePort";

/**
 * The task's single message box: one text area that asks, gives role feedback,
 * or targets one step of the current run. Recipient and scope are separate
 * removable marks, so a role never moves the target and a step never changes
 * the recipient. A pending request keeps its id so a retry cannot duplicate it.
 */
export function TaskMessageComposer({
  context,
  port,
  storageKey,
  step,
  onSent,
  firstPlan,
}: {
  context: ComposerContext;
  port: TaskMessagePort;
  /** The scoped draft key, so an unsent draft returns to the task and step it came from. */
  storageKey: string;
  /** A pinned or linked step: a plain message carries it as its focus. */
  step?: { readonly stepId: string; readonly attempt: number } | undefined;
  onSent?: (() => void) | undefined;
  /** An unconfirmed first draft changes by ordinary description, never by `=`. */
  firstPlan?: boolean | undefined;
}) {
  const t = useCopy();
  const listboxId = useId();
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(() => decodeTaskDraft(readStored(storageKey)));
  const [caret, setCaret] = useState(0);
  const [highlight, setHighlight] = useState(-1);
  const [pendingStepId, setPendingStepId] = useState<string | null>(null);
  const [pendingStepWord, setPendingStepWord] = useState({ start: 0, end: 0 });
  // An explicitly dismissed trigger stays closed until the text changes again.
  const [dismissed, setDismissed] = useState<{ kind: string; start: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | LocalizedError>();
  const [sent, setSent] = useState(false);
  const request = useRef<string | undefined>(undefined);
  // The exact classified request while its receipt is unconfirmed, replayed verbatim and
  // restored from the scoped storage, so a reload cannot rebuild it from drifted state.
  const [pendingMessage, setPendingMessage] = useState<TaskMessageRequest | undefined>(() =>
    readStoredRequest(storageKey),
  );
  const mounted = useRef(true);
  const inFlight = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      inFlight.current?.abort();
    };
  }, []);
  const pending = draft.pending;
  const [materialsController] = useState(() =>
    createMaterialsDraftController({ staged: readStoredAttachments(storageKey) }),
  );
  const materialsState = useSyncExternalStore(
    materialsController.subscribe,
    materialsController.getState,
  );
  useEffect(() => {
    writeStoredAttachments(storageKey, uploadedOf(materialsState.items));
  }, [materialsState.items, storageKey]);

  const stored = (next: typeof draft) => {
    setDraft(next);
    writeStored(storageKey, next);
  };
  const reading = readTaskDraft(draft, context);
  const rawTrigger = pendingStepId === null ? detectTrigger(draft.text, caret) : null;
  const trigger =
    rawTrigger !== null &&
    dismissed !== null &&
    dismissed.kind === rawTrigger.kind &&
    dismissed.start === rawTrigger.start
      ? null
      : rawTrigger;
  const pendingStep =
    pendingStepId === null ? undefined : context.steps.find((entry) => entry.id === pendingStepId);
  const candidates =
    pendingStep !== undefined
      ? actionsForStep(pendingStep.status).map((action) => ({
          key: action,
          label: t(...actionCopy(action)),
        }))
      : trigger === null
        ? []
        : candidatesFor(trigger, context);
  const materials = uploadedOf(materialsState.items);
  const unsettledMaterials = materialsState.items.some((item) => item.status !== "uploaded");
  const tooManyMaterials =
    materialsState.items.length > materialsController.limits.maxMaterialsPerScope;
  // The same resolved scope the marks show, so the routed mode cannot drift from it.
  const mode: TaskMessageMode = reading.scope.kind;
  // While a trigger or its menu is open, Enter picks a row and never sends the raw word.
  const candidateOpen = candidates.length > 0 || pendingStepId !== null || trigger !== null;
  const attachmentsPresent = materials.length > 0;
  const attachmentsUnsupported =
    attachmentsPresent && mode !== "message" && mode !== "task";
  const promotedMaterialIds = draft.promotedMaterialIds ?? [];
  const promotedMaterials = materials.filter((item) =>
    promotedMaterialIds.includes(item.materialId),
  );
  const structuralBlocked = mode === "task" && (!port.supportsTaskChange || firstPlan === true);
  // A submitted-but-unconfirmed request replays its pinned attempt; a fresh stale step reselects.
  const staleStepBlocked = reading.staleStep && draft.pending === undefined;
  // A reloaded legacy receipt with a step but no saved payload cannot be replayed exactly.
  const pendingUnrecoverable =
    draft.pending !== undefined && draft.step !== null && pendingMessage === undefined;
  const filesBusy = busy || unsettledMaterials || tooManyMaterials;
  // The correction names the control that is actually on screen for this scope.
  const attachmentFix =
    mode === "step"
      ? t(
          "附件只随发给根节点的普通消息发送。请移除步骤范围，或移除附件。",
          "Attachments only travel with an ordinary message to the root role. Remove the step scope, or remove them.",
        )
      : mode === "task"
        ? t(
            "附件只随发给根节点的普通消息发送。请移除任务范围，或移除附件。",
            "Attachments only travel with an ordinary message to the root role. Remove the task scope, or remove them.",
          )
        : t(
            "附件只随发给根节点的普通消息发送。请移除收件岗位，或移除附件。",
            "Attachments only travel with an ordinary message to the root role. Remove the recipient, or remove them.",
          );
  const recipientName =
    reading.recipient.kind === "unresolved"
      ? t("已失效岗位", "Unavailable role")
      : (reading.recipient.name ?? t("根节点", "Root agent"));
  const messageLabel = t("发给{role}", "Message to {role}", { role: recipientName });
  const sendLabel = busy
    ? t("发送中…", "Sending…")
    : pending !== undefined
      ? t("重试原提交", "Retry original submission")
      : t("发送给{role}", "Send to {role}", { role: recipientName });
  const submitDisabled =
    busy ||
    unsettledMaterials ||
    tooManyMaterials ||
    draft.text.trim() === "" ||
    reading.correction !== null ||
    structuralBlocked ||
    staleStepBlocked ||
    pendingUnrecoverable ||
    attachmentsUnsupported ||
    candidateOpen;

  async function upload(item: MaterialsDraftUploadItem): Promise<{ materialId: string }> {
    // Pass the whole item so a replacement keeps its previousMaterialId contract.
    const uploaded = await port.upload(item);
    return { materialId: uploaded.materialId };
  }

  function update(next: typeof draft) {
    // The request is frozen while it is outstanding, so nothing can change under it.
    if (busy) return;
    setHighlight(-1);
    setDismissed(null);
    // A new keystroke or scope is a new request; the old request id no longer applies.
    stored({ ...next, pending: undefined });
    setSent(false);
    setError(undefined);
    request.current = undefined;
    setPendingMessage(undefined);
    clearStoredRequest(storageKey);
  }

  function choose(index: number) {
    const pick = candidates[index];
    if (pick === undefined) return;
    setHighlight(-1);
    if (pendingStep !== undefined) {
      // Only an action this step accepts can be recorded, so nothing offered can fail later.
      const accepted = actionsForStep(pendingStep.status);
      const action = accepted.find((entry) => entry === pick.key) ?? accepted[0];
      setPendingStepId(null);
      if (action === undefined) return;
      const text =
        draft.text.slice(0, pendingStepWord.start) + draft.text.slice(pendingStepWord.end);
      // A step action is a task operation, so it replaces any task-wide scope. Pin the
      // attempt the user saw, so a later retry cannot silently move to a newer one.
      update({
        ...draft,
        text,
        taskScope: false,
        step: { stepId: pendingStep.id, attempt: pendingStep.attempt, action },
      });
      setCaret(pendingStepWord.start);
      return;
    }
    if (trigger === null) return;
    if (trigger.kind === "step") {
      setPendingStepId(pick.key);
      setPendingStepWord({
        start: trigger.start,
        end: Math.max(
          caret,
          areaRef.current?.selectionStart ?? 0,
          trigger.start + 1 + trigger.query.length,
        ),
      });
      return;
    }
    const end = Math.max(caret, areaRef.current?.selectionStart ?? 0);
    const text = draft.text.slice(0, trigger.start) + draft.text.slice(end);
    update(
      trigger.kind === "role"
        ? { ...draft, text, roleId: pick.key }
        : { ...draft, text, taskScope: true, step: null },
    );
    setCaret(trigger.start);
  }

  const closeLists = () => {
    // Dismiss the trigger itself, not just the rows, so it stays closed for this text.
    if (pendingStepId !== null) setDismissed({ kind: "step", start: pendingStepWord.start });
    else if (trigger !== null) setDismissed({ kind: trigger.kind, start: trigger.start });
    setPendingStepId(null);
    setHighlight(-1);
    setCaret(areaRef.current?.selectionStart ?? 0);
  };

  async function send() {
    if (submitDisabled) return;
    const text = draft.text.trim();
    if (text === "") return;
    const replay = request.current !== undefined || pending !== undefined;
    const requestId = request.current ?? pending ?? SecureRandom.uuidV4Unsafe();
    request.current = requestId;
    stored({ ...draft, pending: requestId });
    const message: TaskMessageRequest =
      replay && pendingMessage !== undefined
        ? { ...pendingMessage, retry: true }
        : {
            requestId,
            text,
            recipient:
              reading.recipient.kind === "role"
                ? { kind: "role", roleId: reading.recipient.roleId }
                : { kind: "root" },
            mode,
            step:
              reading.step === null
                ? null
                : {
                    stepId: reading.step.stepId,
                    attempt: reading.step.attempt,
                    action: reading.step.action,
                    nodeId: reading.step.nodeId,
                    planVersionId: context.planVersionId ?? "",
                  },
            materialIds:
              mode === "message"
                ? materials.map((item) => item.materialId)
                : mode === "task"
                  ? promotedMaterials.map((item) => item.materialId)
                  : [],
            ...(mode === "task" && materials.length > 0
              ? { planningMaterialIds: materials.map((item) => item.materialId) }
              : {}),
            ...(step !== undefined && reading.step === null && { focus: step }),
            retry: replay,
          };
    setPendingMessage(message);
    writeStoredRequest(storageKey, message);
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      await port.send(message, controller.signal);
      if (!mounted.current) return;
      for (const item of materialsState.items) materialsController.remove(item.localId);
      request.current = undefined;
      setPendingMessage(undefined);
      clearStoredRequest(storageKey);
      stored({
        text: "",
        roleId: null,
        step: null,
        taskScope: false,
        intent: "question",
        promotedMaterialIds: [],
      });
      setSent(true);
      onSent?.();
    } catch (cause) {
      if (!mounted.current) return;
      if (isComposerError(cause, "stale_step")) {
        // The selected attempt is gone: keep the text and clears only the dead scope, so the
        // next send is a fresh request and the user can reselect a step.
        stored({ ...draft, step: null, pending: undefined });
        request.current = undefined;
        setPendingMessage(undefined);
        clearStoredRequest(storageKey);
      }
      setError(
        LocalizedError.is(cause)
          ? cause
          : cause instanceof Error && cause.message
            ? cause.message
            : t("发送失败，请重试。", "Could not send. Try again."),
      );
    } finally {
      if (inFlight.current === controller) inFlight.current = undefined;
      setBusy(false);
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // An input method's Enter picks a character; it must never pick a candidate or send.
    if (event.nativeEvent.isComposing || event.key === "Process") return;
    if (candidates.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setHighlight(moveHighlight(highlight, 1, candidates.length));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setHighlight(moveHighlight(highlight, -1, candidates.length));
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        choose(highlight < 0 ? 0 : highlight);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeLists();
        return;
      }
    }
    // A menu whose step vanished on a refresh still closes, so the composer cannot strand.
    if (event.key === "Escape" && (pendingStepId !== null || trigger !== null)) {
      event.preventDefault();
      closeLists();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (pendingStepId !== null || trigger !== null) {
        closeLists();
        return;
      }
      void send();
    }
  };

  const scopeLabel =
    reading.step !== null
      ? t(
          "步骤 · {step} · 第 {attempt} 次 · {action}",
          "Step · {step} · attempt {attempt} · {action}",
          {
            step: reading.step.title,
            attempt: String(reading.step.attempt),
            action: t(...actionCopy(reading.step.action)),
          },
        )
      : draft.taskScope
        ? t("当前任务", "This task")
        : reading.scope.kind === "feedback"
          ? t("岗位反馈", "Role feedback")
          : reading.scope.kind === "question"
            ? t("岗位问答", "Role question")
            : t("普通问答", "Question");
  const activeDescendant =
    highlight >= 0 && highlight < candidates.length
      ? `${listboxId}-option-${highlight}`
      : undefined;

  return (
    <form
      className="task-message-composer"
      aria-label={t("根节点消息", "Root agent message")}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void send();
      }}
    >
      {!busy && (
        <ForeignDraftPrompt ownKey={storageKey} onMove={(text) => update({ ...draft, text })} />
      )}
      <div className="task-message-marks">
        <span className="task-message-mark" data-mark="recipient">
          {t("收件", "To")}：{recipientName}
          {draft.roleId !== null && (
            <button
              type="button"
              disabled={busy}
              aria-label={t("移除收件岗位", "Remove recipient")}
              onClick={() => update({ ...draft, roleId: null })}
            >
              ×
            </button>
          )}
        </span>
        <span className="task-message-mark" data-mark="scope">
          {t("范围", "Scope")}：{scopeLabel}
          {draft.step !== null && (
            <button
              type="button"
              disabled={busy}
              aria-label={t("移除步骤范围", "Remove step scope")}
              onClick={() => update({ ...draft, step: null })}
            >
              ×
            </button>
          )}
          {draft.taskScope && (
            <button
              type="button"
              disabled={busy}
              aria-label={t("移除任务范围", "Remove task scope")}
              onClick={() => update({ ...draft, taskScope: false })}
            >
              ×
            </button>
          )}
        </span>
        {reading.recipient.kind === "role" ? (
          <label className="task-message-mode">
            {t("消息类型", "Message type")}
            <select
              value={draft.intent}
              disabled={busy}
              onChange={(event) => update({ ...draft, intent: event.target.value as RoleIntent })}
            >
              <option value="question">{t("普通问答", "Question")}</option>
              <option value="feedback">{t("岗位反馈", "Role feedback")}</option>
            </select>
          </label>
        ) : (
          <span className="task-message-hint">
            {t("@ 选岗位 · / 选步骤 · = 当前任务", "@ role · / step · = this task")}
          </span>
        )}
      </div>
      {reading.correction === "role-unavailable" && (
        <p className="product-error" role="alert">
          {t(
            "该岗位已不可用，请移除收件岗位后重试。",
            "This role is no longer available. Remove the recipient and try again.",
          )}
        </p>
      )}
      {pendingUnrecoverable && (
        <p className="product-error" role="alert">
          {t(
            "上次未确认的步骤请求无法恢复，请移除步骤范围后重新选择。",
            "The unconfirmed step request cannot be recovered. Remove the step scope and pick again.",
          )}
        </p>
      )}
      {staleStepBlocked && (
        <p className="product-error" role="alert">
          {t(
            "所选步骤已不在当前执行轮。请移除步骤范围，再从当前步骤中重新选择。",
            "The chosen step is no longer in this run. Remove the step scope and pick a current step.",
          )}
        </p>
      )}
      {reading.correction === "step-needs-root" && (
        <p className="product-error" role="alert">
          {t(
            "步骤操作由根节点执行。请移除收件岗位，或移除步骤范围。",
            "Step actions run through the root role. Remove the recipient, or remove the step scope.",
          )}
        </p>
      )}
      {reading.correction === "replan-needs-root" && (
        <p className="product-error" role="alert">
          {t(
            "结构性调整只能由根节点接收。请切回收件岗位「{root}」，或移除“当前任务”。",
            "Only the root role accepts a structural change. Switch the recipient back to {root}, or remove “this task”.",
            { root: context.rootRole?.name ?? "" },
          )}
        </p>
      )}
      {structuralBlocked && (
        <p role="status">
          {firstPlan === true
            ? t(
                "首次计划尚未确认，不需要用 =，直接描述修改即可。",
                "The first plan is not confirmed yet, so = is not needed. Describe the change directly.",
              )
            : t(
                "结构性调整由下一版提供，暂时不能发送；“当前任务”范围已保留。",
                "Structural changes arrive in the next slice; “this task” stays selected and cannot send yet.",
              )}
        </p>
      )}
      {attachmentsUnsupported && (
        <p className="product-error" role="alert">
          {attachmentFix}
        </p>
      )}
      <div className="task-message-input">
        <textarea
          ref={areaRef}
          value={draft.text}
          aria-label={messageLabel}
          aria-controls={candidates.length > 0 ? listboxId : undefined}
          aria-activedescendant={activeDescendant}
          aria-expanded={candidates.length > 0}
          rows={1}
          maxLength={100_000}
          disabled={busy}
          onChange={(event) => {
            update({ ...draft, text: event.target.value });
            setCaret(event.target.selectionStart);
            setPendingStepId(null);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(event) => setCaret(event.currentTarget.selectionStart)}
          onClick={(event) => setCaret(event.currentTarget.selectionStart)}
        />
        <button
          type="submit"
          className="product-button product-primary"
          aria-label={sendLabel}
          disabled={submitDisabled}
        >
          {sendLabel}
        </button>
      </div>
      <MaterialsPanel
        controller={materialsController}
        label={t("补充材料（可选）", "Additional materials (optional)")}
        emptyText={t("可上传文件作为补充材料。", "Upload files as additional materials.")}
        onUpload={upload}
        disabled={filesBusy}
        {...(mode === "task" && {
          renderItemExtra: (item) => (
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={
                  item.materialId !== undefined &&
                  promotedMaterialIds.includes(item.materialId)
                }
                disabled={item.status !== "uploaded" || item.materialId === undefined}
                aria-label={t("纳入新版资料 {file}", "Include {file} in new version", {
                  file: item.name,
                })}
                onChange={(event) => {
                  if (!item.materialId) return;
                  const next = event.target.checked
                    ? [...promotedMaterialIds, item.materialId]
                    : promotedMaterialIds.filter((id) => id !== item.materialId);
                  update({ ...draft, promotedMaterialIds: next });
                }}
              />
              {t("纳入新版资料", "Include in new version")}
            </label>
          ),
        })}
      />
      {candidates.length > 0 && (
        <ul id={listboxId} role="listbox" className="task-message-candidates">
          {candidates.map((candidate, index) => (
            <li
              key={candidate.key}
              id={`${listboxId}-option-${index}`}
              role="option"
              aria-selected={index === highlight}
              className={index === highlight ? "is-highlighted" : undefined}
              onMouseDown={(event) => {
                event.preventDefault();
                choose(index);
              }}
            >
              {candidate.label}
            </li>
          ))}
        </ul>
      )}
      {error !== undefined && (
        <p className="product-error" role="alert">
          {LocalizedError.is(error) ? error.messageFor(t) : error}
        </p>
      )}
      {pending !== undefined && !busy && (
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
            "消息已交给{role}，正在重新读取任务。",
            "Message sent to {role}. Reloading the task.",
            { role: recipientName },
          )}
        </p>
      )}
    </form>
  );
}

const actionCopy = (action: ComposerAction): readonly [string, string] =>
  action === "retry"
    ? ["按原要求重试", "Retry with the original request"]
    : action === "redo"
      ? ["重做", "Redo"]
      : ["调整这一步", "Change this step"];

function uploadedOf(
  items: readonly { status: string; materialId?: string | undefined; name: string }[],
): UploadedAttachment[] {
  return items.flatMap((item) =>
    item.status === "uploaded" && item.materialId !== undefined
      ? [{ materialId: item.materialId, name: item.name }]
      : [],
  );
}

function readStored(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, draft: ReturnType<typeof decodeTaskDraft>) {
  try {
    const meaningful =
      draft.text.trim() !== "" ||
      draft.roleId !== null ||
      draft.step !== null ||
      draft.taskScope ||
      draft.pending !== undefined;
    if (meaningful) sessionStorage.setItem(key, encodeTaskDraft(draft));
    else sessionStorage.removeItem(key);
  } catch {
    // A full or blocked storage keeps the draft in memory only.
  }
}

const attachmentKey = (storageKey: string) => `${storageKey}:attachments`;

function readStoredAttachments(storageKey: string): UploadedAttachment[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(attachmentKey(storageKey)) ?? "[]");
    return Array.isArray(value)
      ? value.flatMap((entry: unknown) =>
          entry !== null &&
          typeof entry === "object" &&
          typeof (entry as Record<string, unknown>).materialId === "string" &&
          typeof (entry as Record<string, unknown>).name === "string"
            ? [
                {
                  materialId: String((entry as Record<string, unknown>).materialId),
                  name: String((entry as Record<string, unknown>).name),
                },
              ]
            : [],
        )
      : [];
  } catch {
    return [];
  }
}

function writeStoredAttachments(storageKey: string, attachments: readonly UploadedAttachment[]) {
  try {
    if (attachments.length === 0) sessionStorage.removeItem(attachmentKey(storageKey));
    else sessionStorage.setItem(attachmentKey(storageKey), JSON.stringify(attachments));
  } catch {
    // A full or blocked storage keeps the selection in memory only.
  }
}

const requestKey = (storageKey: string) => `${storageKey}:pending-request`;
const modes = ["message", "question", "feedback", "step", "task"] as const;
const actions = ["retry", "redo", "adjust"] as const;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Restores the exact classified request, or undefined when it cannot be trusted. */
function readStoredRequest(storageKey: string): TaskMessageRequest | undefined {
  try {
    const raw = sessionStorage.getItem(requestKey(storageKey));
    if (raw === null) return undefined;
    const value: unknown = JSON.parse(raw);
    if (
      !isRecord(value) ||
      typeof value.requestId !== "string" ||
      typeof value.text !== "string" ||
      typeof value.mode !== "string" ||
      !modes.includes(value.mode as (typeof modes)[number]) ||
      !isRecord(value.recipient) ||
      (value.recipient.kind !== "root" && value.recipient.kind !== "role") ||
      !Array.isArray(value.materialIds) ||
      !value.materialIds.every((id) => typeof id === "string") ||
      (value.planningMaterialIds !== undefined &&
        (!Array.isArray(value.planningMaterialIds) ||
          !value.planningMaterialIds.every((id) => typeof id === "string"))) ||
      typeof value.retry !== "boolean"
    )
      return undefined;
    if (value.step !== null) {
      const step = value.step;
      if (
        !isRecord(step) ||
        typeof step.stepId !== "string" ||
        typeof step.attempt !== "number" ||
        typeof step.action !== "string" ||
        !actions.includes(step.action as (typeof actions)[number]) ||
        typeof step.nodeId !== "string" ||
        typeof step.planVersionId !== "string"
      )
        return undefined;
    }
    return value as unknown as TaskMessageRequest;
  } catch {
    return undefined;
  }
}

function writeStoredRequest(storageKey: string, request: TaskMessageRequest) {
  try {
    sessionStorage.setItem(requestKey(storageKey), JSON.stringify(request));
  } catch {
    // A full or blocked storage keeps the request in memory only.
  }
}

function clearStoredRequest(storageKey: string) {
  try {
    sessionStorage.removeItem(requestKey(storageKey));
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}
