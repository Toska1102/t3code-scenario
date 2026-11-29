import { useCallback, useEffect, useRef, useState } from "react";
import { useResource } from "./useResource";
import { useCopy } from "../i18n/LanguageProvider";
import { ConversationMessages } from "../workbench/task-detail/ConversationMessages";
import type { TaskDetailSnapshot } from "../workbench/task-detail/domain";
import { RootGoalComposer } from "./RootGoalComposer";
import { GoalMaterialLinks } from "./RootGoalTask";
import { manualRootClient } from "./manualRootClient";
import type { Project } from "./productClient";

export function ManualRootConversation({
  project,
  snapshot,
}: {
  project: Project;
  snapshot: TaskDetailSnapshot;
}) {
  const t = useCopy();
  const taskId = snapshot.taskId;
  const load = useCallback(
    (signal: AbortSignal) => manualRootClient.read(project.id, snapshot.taskId, signal),
    [project.id, snapshot],
  );
  const { resource, retry: refresh } = useResource(load);
  const value = resource.status === "ready" ? resource.value : undefined;
  const readError = resource.status === "failed" ? resource.message : undefined;
  const [retryError, setRetryError] = useState<string>();
  const [retrying, setRetrying] = useState(false);
  const write = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    return () => {
      write.current?.abort();
    };
  }, []);
  async function retry() {
    if (write.current) return;
    const controller = new AbortController();
    write.current = controller;
    setRetrying(true);
    setRetryError(undefined);
    try {
      await manualRootClient.retry(project.id, taskId, controller.signal);
      if (!controller.signal.aborted) refresh();
    } catch (cause) {
      if (!controller.signal.aborted)
        setRetryError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      write.current = undefined;
      if (!controller.signal.aborted) setRetrying(false);
    }
  }
  return (
    <>
      <ConversationMessages
        label={t("根节点与用户对话历史", "Root agent conversation history")}
        messages={
          value?.conversation.map((entry) => ({
            ...entry,
            status: "sent" as const,
            author:
              entry.role === "user" ? entry.actorId : t("团队根节点", "Team root agent"),
            materials: entry.materialIds?.length ? (
              <GoalMaterialLinks
                projectId={project.id}
                taskId={taskId}
                materialIds={entry.materialIds}
              />
            ) : undefined,
          })) ?? []
        }
      />
      {readError && (
        <p role="alert">
          {readError}{" "}
          <button type="button" className="product-button" onClick={refresh}>
            {t("重试读取", "Retry loading")}
          </button>
        </p>
      )}
      {value?.error && (
        <p role="alert">
          {value.error}{" "}
          <button
            type="button"
            className="product-button"
            disabled={retrying}
            onClick={() => void retry()}
          >
            {t("重试", "Retry")}
          </button>
        </p>
      )}
      {retryError && <p role="alert">{retryError}</p>}
      {value?.replyPending && !value.error && (
        <p role="status">{t("等待根节点回复…", "Waiting for the root agent to reply…")}</p>
      )}
      <RootGoalComposer project={project} taskId={taskId} manual onSent={refresh} />
    </>
  );
}
