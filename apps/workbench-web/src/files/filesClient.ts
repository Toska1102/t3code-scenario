import {
  workbenchFilesPath,
  workbenchMaterialPath,
  type WorkbenchMaterialReference,
  type WorkbenchSavedReceipt,
} from "@t3tools/contracts";

import { workbenchFetch } from "../http";
import type { MaterialsDraftUploadItem } from "./materialsDraftController.ts";
import { workbenchMaterialMimeType } from "@t3tools/shared/workbenchMaterialsShared";

export function createWorkbenchFilesClient(
  projectId: string,
  taskId?: string,
  fetcher?: (request: Request) => Promise<Response>,
  origin = window.location.origin,
) {
  const base = workbenchFilesPath(projectId);
  const taskPath = () => {
    if (!taskId) throw new Error("需要任务标识。");
    return `${base}/tasks/${encodeURIComponent(taskId)}`;
  };
  const request = async (path: string, init?: RequestInit) => {
    const options = {
      credentials: "same-origin",
      cache: "no-store",
      ...init,
    } satisfies RequestInit;
    const response = fetcher
      ? await fetcher(new Request(new URL(path, origin), options))
      : await workbenchFetch(path, options);
    if (!response.ok) {
      const body = await response.json().catch(() => undefined);
      throw new Error(
        typeof body?.error?.message === "string"
          ? body.error.message
          : `文件请求失败 (${response.status})。`,
      );
    }
    return response;
  };
  return {
    async upload(item: MaterialsDraftUploadItem) {
      const headers = new Headers({
        "content-type": workbenchMaterialMimeType(item.name, item.file.type),
        "x-workbench-filename": encodeURIComponent(item.name),
        "idempotency-key": item.localId,
      });
      if (item.previousMaterialId) headers.set("x-workbench-replaces", item.previousMaterialId);
      const response = await request(`${base}/materials`, {
        method: "POST",
        headers,
        body: item.file,
      });
      const body = (await response.json()) as { material: WorkbenchMaterialReference };
      return body.material;
    },
    async list(): Promise<readonly WorkbenchMaterialReference[]> {
      const response = await request(`${base}/materials`);
      return (await response.json()).materials;
    },
    async remove(materialId: string) {
      await request(workbenchMaterialPath(projectId, materialId), { method: "DELETE" });
    },
    async capture(materialIds: readonly string[]) {
      await request(`${taskPath()}/materials`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ materialIds }),
      });
    },
    async result(signal?: AbortSignal): Promise<{
      readonly receipt?: WorkbenchSavedReceipt;
      readonly taskStatus: string;
      readonly materials?: readonly WorkbenchMaterialReference[];
      readonly readError?: string;
    }> {
      return (await request(`${taskPath()}/result`, signal ? { signal } : undefined)).json();
    },
    async retry(): Promise<{
      readonly receipt: WorkbenchSavedReceipt;
      readonly committed: boolean;
    }> {
      return (await request(`${taskPath()}/result/retry`, { method: "POST" })).json();
    },
    fileUrl(materialId: string, download = false) {
      return `${workbenchMaterialPath(projectId, materialId, taskId)}${download ? "/download" : ""}`;
    },
  };
}
