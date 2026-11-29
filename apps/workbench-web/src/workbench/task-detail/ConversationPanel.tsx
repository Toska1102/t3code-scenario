import type { ReactNode } from "react";
import type { ConversationDescriptor, ConversationScope } from "./domain";
import { useCopy } from "../../i18n/LanguageProvider";
import { conversationScopeKey, isRootConversation } from "./domain";
import type { ConversationStore } from "./conversations";
import { ConversationMessages } from "./ConversationMessages";

/**
 * The 会话 section: conversation switcher, message list and composer. All
 * state is keyed by exact conversation scope, so drafts, messages and late
 * replies stay with the conversation they belong to.
 */
export function ConversationPanel({
  conversations,
  activeScopeKey,
  onScopeChange,
  store,
  composerPlaceholder,
  onDraftChange,
  onSend,
  onRetry,
  readOnly = false,
  rootConversation,
  historyControls,
}: {
  conversations: readonly ConversationDescriptor[];
  activeScopeKey: string;
  onScopeChange: (scope: ConversationScope) => void;
  store: ConversationStore;
  composerPlaceholder: string;
  onDraftChange: () => void;
  onSend: (scope: ConversationScope, text: string) => void;
  onRetry: (scope: ConversationScope, messageId: string, text: string) => void;
  readOnly?: boolean;
  rootConversation?: ReactNode;
  historyControls?: ReactNode;
}) {
  const t = useCopy();
  const active =
    conversations.find((c) => conversationScopeKey(c.scope) === activeScopeKey) ?? conversations[0];
  if (!active) return null;
  const writable = !readOnly && isRootConversation(active.scope);
  const messages = store.messages(active.scope);
  const draft = store.draft(active.scope);
  const sending = store.isSending(active.scope);

  return (
    <section className="task-conversations flex min-h-0 flex-1 flex-col">
      <div className="task-conversations-header">
        <div className="flex min-w-0 items-center gap-3">
          <h3 className="text-sm font-medium text-[#F3F4F7]">{t("会话", "Conversations")}</h3>
          <select
            aria-label={t("切换会话", "Switch conversation")}
            value={activeScopeKey}
            onChange={(event) => {
              const next = conversations.find(
                (c) => conversationScopeKey(c.scope) === event.target.value,
              );
              if (next) onScopeChange(next.scope);
            }}
            className="rounded-md border border-[#2A384B] bg-[#101A29] px-3 py-1.5 text-sm text-[#F3F4F7]"
          >
            {conversations.map((conversation) => (
              <option
                key={conversationScopeKey(conversation.scope)}
                value={conversationScopeKey(conversation.scope)}
              >
                {isRootConversation(conversation.scope) && conversation.label === "根节点会话"
                  ? t("根节点会话", "Root agent conversation")
                  : conversation.label}
              </option>
            ))}
          </select>
        </div>
        <p className="task-conversations-hint text-[#9AA8BC]">
          {t(
            "切换任务时，进度、活动、评审与会话一起切换",
            "Progress, activity, reviews and conversations switch together with the task.",
          )}
        </p>
      </div>
      {historyControls}
      {rootConversation ?? (
        <>
          <ConversationMessages
            messages={messages}
            {...(writable
              ? { onRetry: (message) => onRetry(active.scope, message.id, message.text) }
              : {})}
          />
          {writable ? (
            <div className="flex items-end gap-3 border-t border-[#2A384B] py-4">
              <textarea
                value={draft}
                placeholder={composerPlaceholder}
                onChange={(event) => {
                  store.setDraft(active.scope, event.target.value);
                  onDraftChange();
                }}
                rows={2}
                className="min-h-11 flex-1 resize-none rounded-lg border border-[#2A384B] bg-[#101A29] px-4 py-3 text-sm text-[#F3F4F7] placeholder:text-[#9AA8BC]"
              />
              <button
                type="button"
                disabled={!store.canSend(active.scope, draft)}
                onClick={() => onSend(active.scope, draft)}
                className="rounded-lg bg-cyan-400 px-4 py-2.5 text-sm font-medium text-[#0A0F1A] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {sending ? t("发送中…", "Sending…") : t("发送", "Send")}
              </button>
            </div>
          ) : (
            <p className="py-4 text-sm text-[#9AA8BC]">
              {conversations.some((conversation) => isRootConversation(conversation.scope))
                ? t(
                    "只读记录。如需补充信息，请切换到根节点会话。",
                    "Read-only record. To add information, switch to the root agent conversation.",
                  )
                : t(
                    "只读运行记录。如需调整输入，请用此版本再派一单。",
                    "Read-only run record. To adjust inputs, dispatch again using this version.",
                  )}
            </p>
          )}
        </>
      )}
    </section>
  );
}
