import {
  WORKBENCH_MATERIAL_DEFAULT_LIMITS,
  materialExtension,
  validateWorkbenchMaterialName,
  type WorkbenchMaterialLimits,
} from "@t3tools/shared/workbenchMaterialsShared";

export type MaterialsDraftItem = {
  readonly localId: string;
  readonly file?: File;
  readonly name: string;
  readonly status: "ready" | "uploading" | "uploaded" | "removing" | "error";
  readonly error?: string | undefined;
  readonly materialId?: string | undefined;
  readonly previousMaterialId?: string | undefined;
  /** Set when this item replaces an earlier uploaded one; the old material drops on success. */
  readonly replaces?: string | undefined;
};

export type MaterialsDraftState = {
  readonly items: ReadonlyArray<MaterialsDraftItem>;
  /** The in-memory draft survives failures until the user discards it (spec: 失败保留草稿). */
  readonly draftRetained: boolean;
  readonly lastError?: string | undefined;
};

export type MaterialsDraftUploadItem = MaterialsDraftItem & { readonly file: File };
export type MaterialsDraftUpload = (item: MaterialsDraftUploadItem) => Promise<{ materialId: string }>;
export type StagedMaterial = { readonly materialId: string; readonly name: string };

export type ReplaceWorkbenchMaterial = (input: {
  readonly previousMaterialId: string;
  readonly stagedMaterialId: string;
}) => void;

const isReady = (item: MaterialsDraftItem): item is MaterialsDraftUploadItem =>
  item.status === "ready" && item.file !== undefined;

const newLocalId = () =>
  `wblocal-${Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16).padStart(8, "0")).join("")}`;

export function createMaterialsDraftController(input?: {
  readonly limits?: Partial<WorkbenchMaterialLimits>;
  readonly staged?: readonly StagedMaterial[];
  readonly replaceMaterial?: ReplaceWorkbenchMaterial;
}) {
  const limits: WorkbenchMaterialLimits = {
    ...WORKBENCH_MATERIAL_DEFAULT_LIMITS,
    ...input?.limits,
  };
  let items: MaterialsDraftItem[] = (input?.staged ?? []).map((material) => ({
    ...material,
    localId: material.materialId,
    status: "uploaded",
  }));
  let lastError: string | undefined;
  let snapshot: MaterialsDraftState = { items, draftRetained: true };
  const listeners = new Set<() => void>();
  let uploadPending: Promise<void> | undefined;

  function setState(next: { items: MaterialsDraftItem[]; lastError?: string | undefined }): void {
    items = next.items;
    lastError = next.lastError;
    snapshot = { items, draftRetained: true, lastError };
    for (const listener of listeners) listener();
  }

  function validateFile(file: File): string {
    try {
      validateWorkbenchMaterialName(file.name, limits);
    } catch (error) {
      return error instanceof Error ? error.message : "文件名不合法。";
    }
    if (materialExtension(file.name, limits) === null) {
      return "不支持的文件类型。";
    }
    if (file.size === 0) {
      return "文件内容不能为空。";
    }
    if (file.size > limits.maxMaterialBytes) {
      return `文件不能超过 ${Math.floor(limits.maxMaterialBytes / (1024 * 1024))} MiB。`;
    }
    return "";
  }

  return {
    limits,

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getState(): MaterialsDraftState {
      return snapshot;
    },

    addFiles(files: ReadonlyArray<File>): void {
      const staged: MaterialsDraftItem[] = files.map((file) => {
        const error = validateFile(file);
        return {
          localId: newLocalId(),
          file,
          name: file.name.trim(),
          status: (error ? "error" : "ready") as MaterialsDraftItem["status"],
          error: error || undefined,
        };
      });
      const failed = staged.find((item) => item.status === "error");
      setState({
        items: [...items, ...staged],
        // Valid files stay even when a sibling fails (spec: 失败标明文件并保留其他输入).
        lastError: failed?.error,
      });
    },

    remove(localId: string): void {
      setState({ items: items.filter((item) => item.localId !== localId) });
    },

    async removeUploaded(
      localId: string,
      remove: (materialId: string) => void | Promise<void>,
    ): Promise<void> {
      const item = items.find((candidate) => candidate.localId === localId);
      if (!item || item.status === "uploading" || item.status === "removing") return;
      if (item.materialId && items.some((candidate) => candidate.replaces === localId)) return;
      try {
        if (item.materialId) {
          setState({
            items: items.map((candidate) =>
              candidate.localId === localId ? { ...item, status: "removing" } : candidate,
            ),
          });
          await remove(item.materialId);
        }
        setState({ items: items.filter((candidate) => candidate.localId !== localId) });
      } catch (cause) {
        setState({
          items: items.map((candidate) => (candidate.localId === localId ? item : candidate)),
          lastError: cause instanceof Error ? cause.message : String(cause),
        });
      }
    },

    async releaseUploaded(remove: (materialId: string) => Promise<void>) {
      setState({ items: items.filter((item) => item.status !== "ready") });
      await uploadPending;
      await Promise.allSettled(
        items.flatMap(({ materialId }) => (materialId ? [remove(materialId)] : [])),
      );
    },

    retry(localId: string): void {
      setState({
        items: items.map((item) =>
          item.localId === localId &&
          item.status === "error" &&
          item.file &&
          !validateFile(item.file)
            ? { ...item, status: "ready", error: undefined }
            : item,
        ),
      });
    },

    replace(localId: string, file: File): void {
      const previous = items.find((item) => item.localId === localId);
      if (
        !previous ||
        previous.status === "uploading" ||
        previous.status === "removing" ||
        items.some((item) => item.replaces === localId)
      )
        return;
      const error = validateFile(file);
      if (error) {
        setState({ items, lastError: `${file.name}: ${error}` });
        return;
      }
      const replacement: MaterialsDraftItem = {
        localId: newLocalId(),
        file,
        name: file.name.trim(),
        status: "ready",
        replaces: previous.materialId ? previous.localId : previous.replaces,
        previousMaterialId: previous.materialId ?? previous.previousMaterialId,
      };
      setState({
        items: previous.materialId
          ? [...items, replacement]
          : items.map((item) => (item.localId === localId ? replacement : item)),
      });
    },

    /**
     * Upload every ready item. A failed item keeps its original File and error; siblings
     * are untouched. Replacements retire the previous material only after success.
     */
    upload(uploadItem: MaterialsDraftUpload): Promise<void> {
      if (uploadPending) return uploadPending;
      uploadPending = Promise.resolve()
        .then(async () => {
          let error: string | undefined = lastError;
          for (
            let item = items.find(isReady);
            item !== undefined;
            item = items.find(isReady)
          ) {
            setState({
              items: items.map((candidate) =>
                candidate.localId === item.localId
                  ? ({ ...candidate, status: "uploading" } as MaterialsDraftItem)
                  : candidate,
              ),
            });
            try {
              const { materialId } = await uploadItem(item);
              let next: MaterialsDraftItem[] = items.map((candidate) =>
                candidate.localId === item.localId
                  ? { ...candidate, status: "uploaded" as const, materialId, error: undefined }
                  : candidate,
              );
              if (item.replaces) {
                const previous = next.find((candidate) => candidate.localId === item.replaces);
                if (previous?.materialId && input?.replaceMaterial) {
                  input.replaceMaterial({
                    previousMaterialId: previous.materialId,
                    stagedMaterialId: materialId,
                  });
                }
                next = next.filter((candidate) => candidate.localId !== item.replaces);
              }
              setState({ items: next });
            } catch (cause) {
              error = cause instanceof Error ? cause.message : String(cause);
              setState({
                // The in-memory draft and the original File are kept on failure.
                items: items.map((candidate) =>
                  candidate.localId === item.localId
                    ? ({ ...candidate, status: "error", error } as MaterialsDraftItem)
                    : candidate,
                ),
                lastError: error,
              });
            }
          }
        })
        .finally(() => {
          uploadPending = undefined;
        });
      return uploadPending;
    },
  };
}

export type MaterialsDraftController = ReturnType<typeof createMaterialsDraftController>;
