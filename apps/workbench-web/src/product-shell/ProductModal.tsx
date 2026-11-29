import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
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
  className,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
}) {
  const t = useCopy();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      className={["product-modal", className].filter(Boolean).join(" ")}
      aria-label={title}
      ref={dialog}
      onKeyDown={keepFocusInDialog}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="product-title-row">
        <h2>{title}</h2>
        <button className="product-button" onClick={onClose} aria-label={t("关闭", "Close")}>
          ×
        </button>
      </header>
      {children}
    </dialog>
  );
}
