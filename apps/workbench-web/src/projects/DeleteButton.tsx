import { useId, useLayoutEffect, useRef, useState } from "react";

import { useCopy } from "../i18n/LanguageProvider";
import { ProductModal } from "../product-shell/ProductModal";

export function DeleteButton({
  kind,
  name,
  remove,
  onDeleted,
}: {
  kind: "team" | "project" | "task";
  name: string;
  remove: () => Promise<void>;
  onDeleted: () => void;
}) {
  const t = useCopy();
  const descriptionId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const afterClose = useRef<() => void>(undefined);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { label, title, scope } = {
    team: {
      label: t("删除团队", "Delete team"),
      title: t("删除团队「{name}」？", "Delete team “{name}”?", { name }),
      scope: t(
        "该团队及其组织架构将从工作台移除。其项目将移至未分配团队的项目列表。",
        "This team and its organization will be removed from Workbench. Its projects will move to the unassigned projects list.",
      ),
    },
    project: {
      label: t("删除项目", "Delete project"),
      title: t("删除项目「{name}」？", "Delete project “{name}”?", { name }),
      scope: t(
        "该项目及其所有任务将从工作台移除。",
        "This project and all its tasks will be removed from Workbench.",
      ),
    },
    task: {
      label: t("删除任务", "Delete task"),
      title: t("删除任务「{name}」？", "Delete task “{name}”?", { name }),
      scope: t("仅此任务将从项目中移除。", "Only this task will be removed from the project."),
    },
  }[kind];

  useLayoutEffect(() => {
    if (open || !afterClose.current) return;
    const action = afterClose.current;
    afterClose.current = undefined;
    action();
  }, [open]);

  function close(action: () => void) {
    afterClose.current = action;
    setOpen(false);
  }

  function dismiss() {
    if (!pending.current) close(() => trigger.current?.focus({ preventScroll: true }));
  }

  async function confirm() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await remove();
      close(onDeleted);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("删除失败，请重试。", "Could not delete. Please try again."),
      );
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <button
        className="product-button product-delete-trigger"
        ref={trigger}
        type="button"
        aria-label={title}
        onClick={() => {
          pending.current = false;
          setBusy(false);
          setError(undefined);
          setOpen(true);
        }}
      >
        {label}
      </button>
      {open && (
        <ProductModal
          className="product-delete-dialog"
          title={title}
          descriptionId={descriptionId}
          initialFocus={cancel}
          dismissDisabled={busy}
          onClose={dismiss}
        >
          <p id={descriptionId}>
            {scope}{" "}
            {t(
              "历史记录会保留，工作区文件也会保留。",
              "Historical records and workspace files will be kept.",
            )}
          </p>
          {error && (
            <p className="product-error" role="alert">
              {error}
            </p>
          )}
          <div className="product-actions product-delete-actions">
            <button
              className="product-button"
              ref={cancel}
              type="button"
              disabled={busy}
              onClick={dismiss}
            >
              {t("取消", "Cancel")}
            </button>
            <button
              className="product-button product-danger"
              type="button"
              aria-disabled={busy}
              onClick={() => void confirm()}
            >
              {busy ? t("删除中…", "Deleting…") : t("删除", "Delete")}
            </button>
          </div>
        </ProductModal>
      )}
    </>
  );
}
