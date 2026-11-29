import { deriveResultPanelState, type ResultPanelInput } from "./resultPanel.ts";
import { useCopy } from "../i18n/LanguageProvider";
import { TaskFileList } from "./TaskFileActions";

/**
 * Unified result area (spec 04.01, stories 39–40): summary, formal deliverables with
 * open/download, retry-save on delivery failure, retry-read on read failure. Mount seam
 * for ticket 09: render beside the task detail panes; ticket 05 supplies task status.
 */
export function ResultPanel(props: {
  readonly input: ResultPanelInput;
  readonly onOpenFile?: (materialId: string) => void;
  readonly onDownloadFile?: (materialId: string) => void;
  readonly onRetrySave?: (deliveryId?: string, summary?: string) => void;
  readonly retryingSave?: boolean;
  readonly onRetryRead?: () => void;
}) {
  const t = useCopy();
  const state = deriveResultPanelState(props.input);

  if (state.kind === "in-progress") {
    return (
      <section aria-label={t("结果", "Results")} className="flex flex-col gap-2">
        <p className="text-muted-foreground text-xs">
          {props.input.taskStatus === "paused"
            ? t("任务已暂停，尚未取得正式结果。", "Task paused. No formal results yet.")
            : t("运行中：尚未取得正式结果。", "Running. Formal results are pending.")}
        </p>
        {state.stageOutputs.length > 0 ? (
          <ul className="flex flex-col gap-1 text-xs">
            {state.stageOutputs.map((output) => (
              <li key={output}>{output}</li>
            ))}
          </ul>
        ) : null}
      </section>
    );
  }

  if (state.kind === "saving-result") {
    return (
      <section aria-label={t("结果", "Results")} className="flex flex-col gap-2">
        <p role="status" aria-live="polite" className="text-muted-foreground text-xs">
          {t("正在保存结果…", "Saving results…")}
        </p>
        <button
          type="button"
          disabled={props.retryingSave || !props.onRetrySave}
          className="text-foreground/75 text-xs hover:text-foreground"
          onClick={() => props.onRetrySave?.()}
        >
          {props.retryingSave
            ? t("正在保存结果…", "Saving results…")
            : t("重试保存结果", "Retry saving results")}
        </button>
      </section>
    );
  }

  if (state.kind === "pending-delivery") {
    return (
      <section aria-label={t("结果", "Results")} className="flex flex-col gap-2">
        <p role="alert" className="text-destructive text-xs">
          {t(
            "结果保存失败，已完成的执行与评审已保留。",
            "Saving results failed. Completed steps and reviews are preserved.",
          )}
          {state.failureReason && <> {state.failureReason}</>}
        </p>
        <button
          type="button"
          disabled={props.retryingSave || !props.onRetrySave}
          className="text-foreground/75 text-xs hover:text-foreground"
          onClick={() => props.onRetrySave?.(state.retry.deliveryId, state.retry.summary)}
        >
          {props.retryingSave
            ? t("正在保存结果…", "Saving results…")
            : t("重试保存结果", "Retry saving results")}
        </button>
      </section>
    );
  }

  return (
    <section aria-label={t("结果", "Results")} className="flex flex-col gap-2">
      <p aria-live="polite" className="text-muted-foreground text-xs">
        {t("已完成", "Completed")}
      </p>
      <h3 className="text-sm font-medium">{state.summary}</h3>
      {state.text && !state.readError ? (
        <div className="text-foreground/75 text-xs">
          <p className="whitespace-pre-wrap">{state.text}</p>
        </div>
      ) : null}
      {!state.readError && (
        <TaskFileList
          files={state.files}
          onOpen={(id) => props.onOpenFile?.(id)}
          onDownload={(id) => props.onDownloadFile?.(id)}
        />
      )}
      {state.readError ? (
        <div className="flex flex-col gap-2">
          <p role="alert" className="text-destructive text-xs">
            {t(
              "读取结果失败：{reason} 已完成状态保持不变。",
              "Could not load results: {reason} The task remains completed.",
              { reason: state.readError },
            )}
          </p>
          {state.retryRead ? (
            <button
              type="button"
              className="text-foreground/75 text-xs hover:text-foreground"
              onClick={() => props.onRetryRead?.()}
            >
              {t("重试读取", "Retry loading")}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
