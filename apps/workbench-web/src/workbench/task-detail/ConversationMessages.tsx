import type { ReactNode } from "react";
import type { ChatMessage } from "./conversations";
import { useCopy } from "../../i18n/LanguageProvider";

export function ConversationMessages({
  messages,
  label,
  onRetry,
  collapseExecutionInputs = false,
}: {
  messages: readonly (ChatMessage & { author?: string; materials?: ReactNode })[];
  label?: string;
  collapseExecutionInputs?: boolean;
  onRetry?: (message: ChatMessage) => void;
}) {
  const t = useCopy();
  return (
    <ol role="list" aria-label={label} className="task-chat-history">
      {messages.map((message) => (
        <li key={message.id} data-message-id={message.id} data-role={message.role}>
          {message.author && <span className="task-chat-author">{message.author}</span>}
          <div className="task-chat-bubble" data-failed={message.status === "failed" || undefined}>
            {collapseExecutionInputs && message.role === "user" ? (
              <details>
                <summary>{t("查看执行输入", "View execution input")}</summary>
                <p className="whitespace-pre-wrap">{message.text}</p>
              </details>
            ) : (
              <p className="whitespace-pre-wrap">{message.text}</p>
            )}
            {message.materials}
            {message.textTruncated && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t("记录已截断", "Record truncated")}
              </p>
            )}
            {onRetry && message.status === "failed" && (
              <div className="mt-1 flex items-center gap-2">
                <span className="text-xs text-destructive">{t("发送失败", "Send failed")}</span>
                <button
                  type="button"
                  onClick={() => onRetry(message)}
                  className="rounded-md border border-border px-2 py-0.5 text-xs text-foreground hover:bg-hover"
                >
                  {t("重试", "Retry")}
                </button>
              </div>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}
