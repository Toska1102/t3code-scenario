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
} from "./taskComposer.logic";
import type { TaskMessagePort, TaskMessageRequest } from "./taskMessagePort";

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
}: {
  context: ComposerContext;
  port: TaskMessagePort;
  /** The scoped draft key, so an unsent draft returns to the task and step it came from. */
  storageKey: string;
  /** A pinned or linked step: a plain message carries it as its focus. */
  step?: { readonly stepId: string; readonly attempt: number } | undefined;
  onSent?: (() => void) | undefined;
}) {
  const t = useCopy();
  const listboxId = useId();
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(() => decodeTaskDraft(readStored(storageKey)));
  const [caret, setCaret] = useState(0);
  const [highlight, setHighlight] = useState(-1);
  const [pendingStepId, setPendingStepId] = useState<string | null>(null);
  const [pendingStepWord, setPendingStepWord] = useState({ start: 0, end: 0 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState(false);
  const request = useRef<string | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const pending = draft.pending;
  const [materialsController] = useState(createMaterialsDraftController);
  const materialsState = useSyncExternalStore(
    materialsController.subscribe,
    materialsController.getState,
  );

  const stored = (next: typeof draft) => {
    setDraft(next);
    writeStored(storageKey, next);
  };
  const reading = readTaskDraft(draft, context);
  const trigger = pendingStepId === null ? detectTrigger(draft.text, caret) : null;
  const pendingStep =
    pendingStepId === null ? undefined : context.steps.find((entry) => entry.id === pendingStepId);
  const candidates =
    pendingStep !== undefined
      ? actionsForStep(pendingStep.status).map((action) => ({ key: action, label: action }))
      : trigger === null
        ? []
        : candidatesFor(trigger, context).map((candidate) => ({
            key: candidate.key,
            label: trigger.kind === "action" ? candidate.key : candidate.label,
          }));
  const materials = materialsState.items.filter(
    (item) => item.status === "uploaded" && item.materialId !== undefined,
  );
  const unsettledMaterials = materialsState.items.some((item) => item.status !== "uploaded");
  const tooManyMaterials = materialsState.items.length > 20;
  const filesBusy = busy || unsettledMaterials || tooManyMaterials;
  const recipientName = reading.recipient.name ?? t("根节点", "Root agent");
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
    reading.correction !== null;

  async function upload(item: MaterialsDraftUploadItem) {
    const uploaded = await port.upload(item.file, item.localId);
    return { materialId: uploaded.materialId };
  }

  function update(next: typeof draft) {
    setHighlight(-1);
    // A new keystroke or scope is a new request; the old request id no longer applies.
    stored({ ...next, pending: undefined });
    setSent(false);
    setError(undefined);
    request.current = undefined;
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
      update({ ...draft, text, step: { stepId: pendingStep.id, action } });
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
    setPendingStepId(null);
    setHighlight(-1);
    setCaret(areaRef.current?.selectionStart ?? 0);
  };

  async function send() {
    if (submitDisabled) return;
    const text = draft.text.trim();
    if (text === "") return;
    const requestId = request.current ?? pending ?? SecureRandom.uuidV4Unsafe();
    request.current = requestId;
    stored({ ...draft, pending: requestId });
    const materialIds = materials.map((item) => item.materialId!);
    const message: TaskMessageRequest = {
      requestId,
      text,
      recipient:
        reading.recipient.kind === "role"
          ? { kind: "role", roleId: reading.recipient.roleId }
          : { kind: "root" },
      mode:
        reading.step !== null ? "step" : reading.scope.kind === "feedback" ? "feedback" : "message",
      step:
        reading.step === null
          ? null
          : {
              stepId: reading.step.stepId,
              attempt: reading.step.attempt,
              action: reading.step.action,
            },
      materialIds,
      ...(step !== undefined && reading.step === null && { focus: step }),
    };
    setBusy(true);
    setError(undefined);
    try {
      await port.send(message);
      if (!mounted.current) return;
      for (const item of materialsState.items) materialsController.remove(item.localId);
      request.current = undefined;
      stored({ text: "", roleId: null, step: null, taskScope: false });
      setSent(true);
      onSent?.();
    } catch (cause) {
      if (!mounted.current) return;
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : t("发送失败，请重试。", "Could not send. Try again."),
      );
    } finally {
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
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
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
          : t("普通问答", "Question");

  return (
    <form
      className="task-message-composer"
      aria-label={t("根节点消息", "Root agent message")}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void send();
      }}
    >
      <ForeignDraftPrompt
        ownKey={storageKey}
        onMove={(text) => update({ ...draft, text })}
      />
      <div className="task-message-marks">
        <span className="task-message-mark" data-mark="recipient">
          {t("收件", "To")}：{recipientName}
          {draft.roleId !== null && (
            <button
              type="button"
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
              aria-label={t("移除步骤范围", "Remove step scope")}
              onClick={() => update({ ...draft, step: null })}
            >
              ×
            </button>
          )}
          {draft.taskScope && (
            <button
              type="button"
              aria-label={t("移除任务范围", "Remove task scope")}
              onClick={() => update({ ...draft, taskScope: false })}
            >
              ×
            </button>
          )}
        </span>
        <span className="task-message-hint">
          {t("@ 选岗位 · / 选步骤 · = 当前任务", "@ role · / step · = this task")}
        </span>
      </div>
      {reading.correction === "replan-needs-root" && (
        <p className="product-error" role="alert">
          {t(
            "结构性调整只能由根节点接收。请切回收件岗位「{root}」，或移除“当前任务”。",
            "Only the root role accepts a structural change. Switch the recipient back to {root}, or remove “this task”.",
            { root: context.rootRole?.name ?? "" },
          )}
        </p>
      )}
      <div className="task-message-input">
        <textarea
          ref={areaRef}
          value={draft.text}
          aria-label={messageLabel}
          aria-controls={candidates.length > 0 ? listboxId : undefined}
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
      />
      {candidates.length > 0 && (
        <ul id={listboxId} role="listbox" className="task-message-candidates">
          {candidates.map((candidate, index) => (
            <li
              key={candidate.key}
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
          {error}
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

function readStored(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, draft: ReturnType<typeof decodeTaskDraft>) {
  try {
    if (draft.text.trim() === "") sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, encodeTaskDraft(draft));
  } catch {
    // A full or blocked storage keeps the draft in memory only.
  }
}
