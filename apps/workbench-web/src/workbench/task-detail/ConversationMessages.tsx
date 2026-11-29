import type { ChatMessage } from "./conversations";
import { useCopy } from "../../i18n/LanguageProvider";
import { cn } from "./cn";

export function ConversationMessages({
  messages,
  onRetry,
}: {
  messages: readonly ChatMessage[];
  onRetry?: (message: ChatMessage) => void;
}) {
  const t = useCopy();
  return (
    <div className="mt-3 min-h-0 flex-1 space-y-3 overflow-auto">
      {messages.map((message) => (
        <div
          key={message.id}
          data-message-id={message.id}
          className={cn("flex", message.role === "user" ? "justify-end" : "justify-start")}
        >
          <div
            className={cn(
              "max-w-[70%] min-w-0 rounded-lg px-3 py-2 text-sm break-words",
              message.role === "user"
                ? "bg-[#14324A] text-[#F3F4F7]"
                : "border border-[#2A384B] bg-[#101A29] text-[#F3F4F7]",
              message.status === "failed" && "border-red-400/70",
            )}
          >
            <p className="whitespace-pre-wrap">{message.text}</p>
            {message.textTruncated && (
              <p className="mt-1 text-xs text-[#9AA8BC]">{t("记录已截断", "Record truncated")}</p>
            )}
            {onRetry && message.status === "failed" && (
              <div className="mt-1 flex items-center gap-2">
                <span className="text-xs text-red-300">{t("发送失败", "Send failed")}</span>
                <button
                  type="button"
                  onClick={() => onRetry(message)}
                  className="rounded-md border border-[#2A384B] px-2 py-0.5 text-xs text-[#F3F4F7] hover:bg-[#16233A]"
                >
                  {t("重试", "Retry")}
                </button>
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
