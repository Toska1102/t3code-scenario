import { useEffect, useState } from "react";
import * as Effect from "effect/Effect";
import { workbenchMaterialPath } from "@t3tools/contracts";
import { workbenchFetch } from "../http";
import { useCopy } from "../i18n/LanguageProvider";
import { ProductModal } from "../product-shell/ProductModal";
import { readResponse } from "../projects/productClient";

export function useTaskFileActions(projectId: string, taskId: string) {
  const t = useCopy();
  const [error, setError] = useState<string>();
  const [preview, setPreview] = useState<{
    name: string;
    text?: string;
    url?: string;
    kind: "text" | "image" | "pdf" | "unsupported";
  }>();
  const previewUrl = preview?.url;
  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );
  async function open(file: { materialId: string; name: string }, download = false) {
    setError(undefined);
    try {
      const path = workbenchMaterialPath(projectId, file.materialId, taskId);
      const response = await workbenchFetch(download ? `${path}/download` : path, {
        credentials: "include",
        cache: "no-store",
      });
      if (!response.ok) await readResponse(response);
      const blob = await response.blob();
      if (download) {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = file.name;
        anchor.click();
        void Effect.runPromise(Effect.sleep("1 second")).then(() => URL.revokeObjectURL(url));
      } else if (blob.type.startsWith("text/") && blob.size <= 1_048_576) {
        setPreview({ name: file.name, kind: "text", text: await blob.text() });
      } else if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(blob.type)) {
        setPreview({ name: file.name, kind: "image", url: URL.createObjectURL(blob) });
      } else if (blob.type === "application/pdf") {
        setPreview({ name: file.name, kind: "pdf", url: URL.createObjectURL(blob) });
      } else {
        setPreview({ name: file.name, kind: "unsupported" });
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("无法读取文件。", "Could not read the file."),
      );
    }
  }
  return {
    open,
    feedback: (
      <>
        {error && <p role="alert">{error}</p>}
        {preview && (
          <ProductModal title={preview.name} onClose={() => setPreview(undefined)}>
            {preview.kind === "text" ? (
              <pre className="whitespace-pre-wrap break-words">{preview.text}</pre>
            ) : preview.kind === "image" ? (
              <img src={preview.url} alt={preview.name} className="max-w-full" />
            ) : preview.kind === "pdf" ? (
              <iframe
                title={preview.name}
                src={preview.url}
                sandbox=""
                className="h-[65vh] w-full"
              />
            ) : (
              <p>{t("此文件暂不支持预览，请下载后打开。", "Download this file to view it.")}</p>
            )}
          </ProductModal>
        )}
      </>
    ),
  };
}

export function TaskFileList({
  files,
  onOpen,
  onDownload,
}: {
  files: readonly { materialId: string; name: string }[];
  onOpen: (materialId: string) => void;
  onDownload: (materialId: string) => void;
}) {
  const t = useCopy();
  if (!files.length) return null;
  return (
    <ul className="flex flex-col gap-1">
      {files.map((file) => (
        <li key={file.materialId} className="flex min-w-0 items-center gap-2 text-xs">
          <span className="min-w-0 truncate">{file.name}</span>
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => onOpen(file.materialId)}
          >
            {t("打开", "Open")}
          </button>
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => onDownload(file.materialId)}
          >
            {t("下载", "Download")}
          </button>
        </li>
      ))}
    </ul>
  );
}
