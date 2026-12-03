import { useId, useSyncExternalStore, type ReactNode } from "react";
import { useCopy } from "../i18n/LanguageProvider";
import type { Translate } from "../i18n/copy";

import {
  createMaterialsDraftController,
  type MaterialsDraftController,
  type MaterialsDraftItem,
  type MaterialsDraftUpload,
} from "./materialsDraftController.ts";

const STATUS_CLASSES: Record<MaterialsDraftItem["status"], string> = {
  ready: "text-muted-foreground",
  uploading: "text-warning",
  uploaded: "text-success",
  removing: "text-warning",
  error: "text-destructive",
};

function statusLabel(status: MaterialsDraftItem["status"], t: Translate): string {
  switch (status) {
    case "ready":
      return t("待上传", "Ready to upload");
    case "uploading":
      return t("上传中", "Uploading");
    case "uploaded":
      return t("已附上", "Attached");
    case "removing":
      return t("移除中…", "Removing…");
    case "error":
      return t("失败", "Failed");
  }
}

export function MaterialsPanel(props: {
  readonly controller: MaterialsDraftController;
  readonly label?: string;
  readonly emptyText?: string;
  readonly onRemoveUploaded?: (materialId: string) => void | Promise<void>;
  readonly onUpload?: MaterialsDraftUpload;
  readonly disabled?: boolean;
  readonly renderPicker?: (picker: ReactNode) => ReactNode;
  readonly renderItemExtra?: (item: MaterialsDraftItem) => ReactNode;
}) {
  const state = useSyncExternalStore(
    props.controller.subscribe.bind(props.controller),
    props.controller.getState.bind(props.controller),
  );
  const t = useCopy();
  const inputId = useId();
  const errorId = useId();
  const label = props.label ?? t("添加附件", "Add attachments");
  const emptyText = props.emptyText ?? t("尚未选择文件", "No files selected");

  const picker = (
    <div className="relative flex shrink-0 items-center gap-2">
      <input
        id={inputId}
        aria-label={label}
        type="file"
        multiple
        tabIndex={-1}
        className="sr-only! start-0 top-0"
        disabled={props.disabled}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          props.controller.addFiles(files);
          if (props.onUpload) void props.controller.upload(props.onUpload);
        }}
      />
      <button
        type="button"
        className="product-button"
        disabled={props.disabled}
        onClick={() => document.getElementById(inputId)?.click()}
      >
        {t("选择文件", "Choose files")}
      </button>
    </div>
  );
  const materials = (
    <section
      aria-label={t("{label}列表", "{label} list", { label })}
      className="flex flex-col gap-2"
      data-empty={
        props.renderPicker && !state.items.length && !state.lastError ? "true" : undefined
      }
    >
      {!props.renderPicker && picker}
      <div role="status" aria-live="polite" id={errorId}>
        {state.lastError ? <p className="text-destructive text-xs">{state.lastError}</p> : null}
      </div>

      {state.items.length === 0 ? (
        !props.renderPicker && <p className="text-muted-foreground text-xs">{emptyText}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {state.items.map((item) => {
            const disabled =
              props.disabled ||
              item.status === "uploading" ||
              item.status === "removing" ||
              state.items.some((candidate) => candidate.replaces === item.localId);
            const replaceId = `${inputId}-replace-${item.localId}`;
            return (
              <li key={item.localId} className="relative flex min-w-0 items-center gap-2 text-xs">
                <span className="min-w-0 truncate">{item.name}</span>
                <span className={STATUS_CLASSES[item.status]}>
                  {item.error ?? statusLabel(item.status, t)}
                </span>
                {props.renderItemExtra?.(item)}
                {item.status === "error" && props.onUpload ? (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      props.controller.retry(item.localId);
                      if (props.onUpload) void props.controller.upload(props.onUpload);
                    }}
                  >
                    {t("重试上传", "Retry upload")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="text-muted-foreground hover:text-foreground"
                  disabled={disabled}
                  aria-label={t("移除 {file}", "Remove {file}", { file: item.name })}
                  onClick={() => {
                    if (props.onRemoveUploaded) {
                      void props.controller.removeUploaded(item.localId, props.onRemoveUploaded);
                      return;
                    }
                    props.controller.remove(item.localId);
                  }}
                >
                  {t("移除", "Remove")}
                </button>
                <label className="sr-only start-0 top-0" htmlFor={replaceId}>
                  {t("替换 {file}", "Replace {file}", { file: item.name })}
                </label>
                <input
                  id={replaceId}
                  type="file"
                  className="sr-only! start-0 top-0"
                  tabIndex={-1}
                  disabled={disabled}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (!file) return;
                    props.controller.replace(item.localId, file);
                    if (props.onUpload) void props.controller.upload(props.onUpload);
                  }}
                />
                <button
                  type="button"
                  className="text-muted-foreground hover:text-foreground"
                  disabled={disabled}
                  aria-label={t("替换 {file}", "Replace {file}", { file: item.name })}
                  onClick={() => document.getElementById(replaceId)?.click()}
                >
                  {t("替换", "Replace")}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
  return props.renderPicker ? (
    <>
      {props.renderPicker(picker)}
      {materials}
    </>
  ) : (
    materials
  );
}

export function createWorkbenchMaterialsPanel() {
  return createMaterialsDraftController();
}
