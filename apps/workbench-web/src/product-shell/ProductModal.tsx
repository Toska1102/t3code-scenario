import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useCopy } from "../i18n/LanguageProvider";

export function keepFocusInDialog(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab") return;
  const controls = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], [tabindex]",
    ),
  ).filter(
    (control) =>
      control.tabIndex >= 0 && !control.matches(":disabled") && control.getClientRects().length > 0,
  );
  const boundary = event.shiftKey ? controls[0] : controls.at(-1);
  if (boundary && document.activeElement === boundary) {
    event.preventDefault();
    (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
  }
}

export function ProductModal({
  title,
  onClose,
  children,
  headerActions,
  className,
  descriptionId,
  initialFocus,
  returnFocus,
  dismissDisabled = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  headerActions?: ReactNode;
  className?: string;
  descriptionId?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  returnFocus?: RefObject<HTMLElement | null>;
  dismissDisabled?: boolean;
}) {
  const t = useCopy();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    const opener = returnFocus?.current;
    element.showModal();
    initialFocus?.current?.focus();
    return () => {
      element.close();
      opener?.focus();
    };
  }, [initialFocus, returnFocus]);
  return (
    <dialog
      className={["product-modal", className].filter(Boolean).join(" ")}
      aria-label={title}
      aria-describedby={descriptionId}
      ref={dialog}
      onKeyDown={keepFocusInDialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!dismissDisabled) onClose();
      }}
    >
      <header className="flex flex-nowrap items-start justify-between gap-3 sm:items-center">
        <h2 className="min-w-0 wrap-anywhere">{title}</h2>
        {headerActions}
        <button
          className="product-button shrink-0"
          type="button"
          onClick={onClose}
          disabled={dismissDisabled}
          aria-label={t("关闭", "Close")}
        >
          ×
        </button>
      </header>
      {children}
    </dialog>
  );
}
