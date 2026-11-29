import type { ComponentProps, ReactNode } from "react";

export function TaskChatInput({
  picker,
  sendLabel,
  sendAccessibleLabel,
  sendDisabled,
  ...textarea
}: ComponentProps<"textarea"> & {
  picker?: ReactNode;
  sendLabel: string;
  sendAccessibleLabel?: string;
  sendDisabled: boolean;
}) {
  return (
    <div className="task-chat-input">
      {picker}
      <textarea {...textarea} className="task-chat-text" rows={1} />
      <button
        type="submit"
        className="product-button product-primary"
        disabled={sendDisabled}
        aria-label={sendAccessibleLabel}
      >
        {sendLabel}
      </button>
    </div>
  );
}
