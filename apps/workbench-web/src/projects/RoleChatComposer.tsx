import type { SubmitWorkbenchRoleChat } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { useCallback, useState, type FormEvent } from "react";
import { useCopy } from "../i18n/LanguageProvider";
import { ResourceMessage } from "../product-shell/ProductShell";
import { productClient } from "./productClient";
import { useResource } from "./useResource";

export function RoleChatComposer({
  projectId,
  task,
  onSent,
}: {
  projectId: string;
  task: SubmitWorkbenchRoleChat["task"];
  onSent: () => void;
}) {
  const t = useCopy();
  const [kind, setKind] = useState<"question" | "feedback">("question");
  const load = useCallback(
    (signal: AbortSignal) => productClient.projectChatRoles(projectId, kind, signal),
    [projectId, kind],
  );
  const { resource, retry } = useResource(load);
  const [selectedRole, setSelectedRole] = useState("");
  const [text, setText] = useState("");
  const [requestId, setRequestId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const roles = resource.status === "ready" ? resource.value : undefined;
  const roleId = roles?.some((role) => role.id === selectedRole) ? selectedRole : "";
  const feedback = kind === "feedback";
  const textLabel = feedback
    ? t("给岗位的反馈", "Feedback for the role")
    : t("给岗位的问题", "Question for the role");
  const clearRequest = () => {
    setRequestId(undefined);
    setError(undefined);
  };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !roleId || !text.trim()) return;
    const fields = {
      requestId: requestId ?? SecureRandom.uuidV4Unsafe(),
      roleId,
      text: text.trim(),
    };
    const input: SubmitWorkbenchRoleChat =
      feedback && task
        ? { ...fields, kind: "feedback", task }
        : { ...fields, kind: "question", ...(task && { task }) };
    setBusy(true);
    setRequestId(input.requestId);
    setError(undefined);
    try {
      await productClient.submitRoleChat(projectId, input);
      setText("");
      clearRequest();
      onSent();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("发送失败，请重试。", "Could not send. Try again."),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="product-card product-composer goal-thread-composer"
      onSubmit={submit}
      aria-label={t("岗位消息", "Role message")}
    >
      {task && (
        <label className="product-composer-label">
          {t("消息类型", "Message type")}
          <select
            value={kind}
            disabled={busy}
            onChange={(event) => {
              setKind(event.target.value === "feedback" ? "feedback" : "question");
              clearRequest();
            }}
          >
            <option value="question">{t("普通问答", "Question")}</option>
            <option value="feedback">{t("任务反馈", "Task feedback")}</option>
          </select>
        </label>
      )}
      <ResourceMessage resource={resource} retry={retry} />
      {roles?.length === 0 && (
        <p className="product-muted">{t("暂无可用 AI 岗位。", "No AI roles are available.")}</p>
      )}
      {Boolean(roles?.length) && (
        <>
          <label className="product-composer-label">
            {t("AI 岗位", "AI role")}
            <select
              required
              value={roleId}
              disabled={busy}
              onChange={(event) => {
                setSelectedRole(event.target.value);
                clearRequest();
              }}
            >
              <option value="">{t("选择岗位", "Select role")}</option>
              {roles?.map((role) => (
                <option key={role.id} value={role.id}>
                  {role.name}
                </option>
              ))}
            </select>
          </label>
          <label className="product-composer-label">
            {textLabel}
            <textarea
              required
              value={text}
              maxLength={100_000}
              disabled={busy}
              onChange={(event) => {
                setText(event.target.value);
                clearRequest();
              }}
            />
          </label>
          {error && (
            <p className="product-error" role="alert">
              {error}
            </p>
          )}
          <footer>
            <button
              className="product-button"
              type="submit"
              disabled={busy || !roleId || !text.trim()}
            >
              {busy
                ? t("发送中…", "Sending…")
                : feedback
                  ? t("保存反馈", "Save feedback")
                  : t("发送问题", "Send question")}
            </button>
          </footer>
        </>
      )}
    </form>
  );
}
