import { useId, useSyncExternalStore } from "react";

import {
  createMaterialsDraftController,
  type MaterialsDraftController,
  type MaterialsDraftItem,
} from "./materialsDraftController.ts";

const STATUS_CLASSES: Record<MaterialsDraftItem["status"], string> = {
  ready: "text-muted-foreground",
  uploading: "text-warning",
  uploaded: "text-success",
  error: "text-destructive",
};

function statusLabel(status: MaterialsDraftItem["status"]): string {
  switch (status) {
    case "ready":
      return "待上传";
    case "uploading":
      return "上传中";
    case "uploaded":
      return "已附上";
    case "error":
      return "失败";
  }
}

export function MaterialsPanel(props: {
  readonly controller: MaterialsDraftController;
  readonly label?: string;
  readonly emptyText?: string;
  readonly onRemoveUploaded?: (materialId: string) => void | Promise<void>;
  readonly onUpload?: (item: MaterialsDraftItem) => Promise<{ materialId: string }>;
  readonly disabled?: boolean;
}) {
  const state = useSyncExternalStore(
    props.controller.subscribe.bind(props.controller),
    props.controller.getState.bind(props.controller),
  );
  const inputId = useId();
  const errorId = useId();
  const label = props.label ?? "添加附件";
  const emptyText = props.emptyText ?? "尚未选择文件";

  return (
    <section aria-label={`${label}列表`} className="flex flex-col gap-2">
      <div className="relative flex items-center gap-2">
        <label className="sr-only start-0 top-0" htmlFor={inputId}>
          {label}
        </label>
        <input
          id={inputId}
          type="file"
          multiple
          className="sr-only start-0 top-0"
          disabled={props.disabled}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            event.target.value = "";
            props.controller.addFiles(files);
            if (!props.onUpload) return;
            void props.controller.upload(props.onUpload);
          }}
        />
        <button
          type="button"
          className="text-foreground/75 text-xs hover:text-foreground"
          disabled={props.disabled}
          onClick={() => document.getElementById(inputId)?.click()}
        >
          选择文件
        </button>
      </div>

      <div role="status" aria-live="polite" id={errorId}>
        {state.lastError ? <p className="text-destructive text-xs">{state.lastError}</p> : null}
      </div>

      {state.items.length === 0 ? (
        <p className="text-muted-foreground text-xs">{emptyText}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {state.items.map((item) => (
            <li
              key={item.localId}
              className="relative flex min-w-0 items-center gap-2 text-xs"
              aria-describedby={item.error ? errorId : undefined}
            >
              <span className="min-w-0 truncate">{item.name}</span>
              <span className={STATUS_CLASSES[item.status]}>{statusLabel(item.status)}</span>
              {item.status === "error" && props.onUpload ? (
                <button
                  type="button"
                  disabled={props.disabled}
                  onClick={() => {
                    props.controller.retry(item.localId);
                    if (props.onUpload) void props.controller.upload(props.onUpload);
                  }}
                >
                  重试上传
                </button>
              ) : null}
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground"
                disabled={props.disabled || item.status === "uploading"}
                aria-label={`移除 ${item.name}`}
                onClick={() => {
                  if (props.onRemoveUploaded) {
                    void props.controller.removeUploaded(item.localId, props.onRemoveUploaded);
                    return;
                  }
                  props.controller.remove(item.localId);
                }}
              >
                移除
              </button>
              <label
                className="sr-only start-0 top-0"
                htmlFor={`${inputId}-replace-${item.localId}`}
              >
                替换 {item.name}
              </label>
              <input
                id={`${inputId}-replace-${item.localId}`}
                type="file"
                className="sr-only start-0 top-0"
                disabled={props.disabled}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  props.controller.replace(item.localId, file);
                  if (!props.onUpload) return;
                  void props.controller.upload(props.onUpload);
                }}
              />
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground"
                disabled={props.disabled || item.status === "uploading"}
                aria-label={`替换 ${item.name}`}
                onClick={() =>
                  document.getElementById(`${inputId}-replace-${item.localId}`)?.click()
                }
              >
                替换
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function createWorkbenchMaterialsPanel() {
  return createMaterialsDraftController();
}
