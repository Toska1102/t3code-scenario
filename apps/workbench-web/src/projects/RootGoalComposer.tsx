import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { useWorkbenchIdentity } from "../WorkbenchSession";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { MaterialsPanel } from "../files/MaterialsPanel";
import {
  createMaterialsDraftController,
  type MaterialsDraftItem,
} from "../files/materialsDraftController";
import type { Project } from "./productClient";
import { routeHref } from "./productRoutes";
import { rootGoalClient } from "./rootGoalClient";

interface Draft {
  text: string;
  materials: string;
  selected?: { name: string; materialId: string }[];
  pending?: { text: string; requestId: string; materialIds?: readonly string[] } | undefined;
  receipt?: string;
}

function readDraft(key: string): Draft {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (
      value &&
      typeof value === "object" &&
      "text" in value &&
      typeof value.text === "string" &&
      "materials" in value &&
      typeof value.materials === "string"
    ) {
      const pending = "pending" in value ? value.pending : null;
      const selected =
        "selected" in value && Array.isArray(value.selected)
          ? value.selected.filter(
              (item): item is { name: string; materialId: string } =>
                item !== null &&
                typeof item === "object" &&
                typeof item.name === "string" &&
                typeof item.materialId === "string",
            )
          : [];
      const receipt =
        "receipt" in value && typeof value.receipt === "string" && value.receipt
          ? { receipt: value.receipt }
          : {};
      if (
        pending &&
        typeof pending === "object" &&
        "text" in pending &&
        typeof pending.text === "string" &&
        "requestId" in pending &&
        typeof pending.requestId === "string"
      )
        return {
          text: value.text,
          materials: value.materials,
          selected,
          pending: {
            text: pending.text,
            requestId: pending.requestId,
            ...("materialIds" in pending &&
            Array.isArray(pending.materialIds) &&
            pending.materialIds.every((id) => typeof id === "string")
              ? { materialIds: pending.materialIds as string[] }
              : {}),
          },
          ...receipt,
        };
      return { text: value.text, materials: value.materials, selected, ...receipt };
    }
  } catch {}
  return { text: "", materials: "" };
}

function storeDraft(key: string, draft: Draft) {
  try {
    sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {}
}

export function RootGoalComposer({
  project,
  taskId,
  onSent,
}: {
  project: Project;
  taskId?: string;
  onSent?: () => void;
}) {
  const identity = useWorkbenchIdentity();
  const scope = JSON.stringify([identity.sessionId ?? "browser", project.id, taskId ?? null]);
  return (
    <ScopedRootComposer
      key={scope}
      project={project}
      taskId={taskId}
      onSent={onSent}
      storageKey={`workbench:root-draft:${scope}`}
    />
  );
}

function ScopedRootComposer({
  project,
  taskId,
  onSent,
  storageKey,
}: {
  project: Project;
  taskId: string | undefined;
  onSent: (() => void) | undefined;
  storageKey: string;
}) {
  const [draft, setDraft] = useState(() => readDraft(storageKey));
  const [materialsOpen, setMaterialsOpen] = useState(() =>
    Boolean(draft.materials || draft.selected?.length),
  );
  const currentDraft = useRef(draft);
  const [materialsController] = useState(createMaterialsDraftController);
  const materialsState = useSyncExternalStore(
    materialsController.subscribe,
    materialsController.getState,
  );
  const [filesClient] = useState(() => createWorkbenchFilesClient(project.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState(false);
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      request.current?.abort();
    };
  }, []);
  function update(next: Draft) {
    currentDraft.current = next;
    storeDraft(storageKey, next);
    setDraft(next);
    setSent(false);
  }
  async function upload(item: MaterialsDraftItem) {
    const selected = currentDraft.current.selected ?? [];
    if (
      selected.length >= materialsController.limits.maxMaterialsPerScope &&
      !item.previousMaterialId
    )
      throw new Error("每次最多附上 20 个文件，请移除文件后重试。");
    const { previousMaterialId, ...uploadItem } = item;
    const material = await filesClient.upload({
      ...uploadItem,
      ...(previousMaterialId ? { previousMaterialId } : {}),
    });
    if (mounted.current) {
      const latest = currentDraft.current;
      update({
        ...latest,
        selected: [
          ...(latest.selected ?? []).filter(
            (receipt) => receipt.materialId !== item.previousMaterialId,
          ),
          { name: item.name, materialId: material.materialId },
        ],
      });
    }
    return material;
  }
  function removeMaterial(materialId: string) {
    const latest = currentDraft.current;
    update({
      ...latest,
      selected: (latest.selected ?? []).filter((item) => item.materialId !== materialId),
    });
  }
  const unsettledMaterials = materialsState.items.some((item) => item.status !== "uploaded");
  const tooManyMaterials =
    (draft.selected?.length ?? 0) > materialsController.limits.maxMaterialsPerScope;
  const filesDisabled = busy || Boolean(draft.pending) || (!taskId && !project.teamId);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      (request.current && !request.current.signal.aborted) ||
      !draft.text.trim() ||
      unsettledMaterials ||
      tooManyMaterials ||
      (!taskId && !project.teamId)
    )
      return;
    const text =
      taskId || !draft.materials.trim()
        ? draft.text.trim()
        : `${draft.text.trim()}\n\n补充材料\n${draft.materials.trim()}`;
    const materialIds = draft.selected?.map((item) => item.materialId);
    const pending = draft.pending ?? {
      text,
      requestId: SecureRandom.uuidV4Unsafe(),
      ...(materialIds?.length ? { materialIds } : {}),
    };
    update({ ...draft, pending });
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      if (taskId) {
        await rootGoalClient.message(project.id, taskId, { ...pending }, controller.signal);
        if (controller.signal.aborted) return;
        for (const item of materialsController.getState().items)
          materialsController.remove(item.localId);
        update({ text: "", materials: "" });
        setSent(true);
        onSent?.();
      } else {
        const created = await rootGoalClient.create(
          project.id,
          {
            goal: pending.text,
            requestId: pending.requestId,
            ...(pending.materialIds ? { materialIds: pending.materialIds } : {}),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        for (const item of materialsController.getState().items)
          materialsController.remove(item.localId);
        update({ text: "", materials: "", receipt: created });
        window.location.hash = routeHref({
          page: "goal-task",
          projectId: project.id,
          taskId: created,
        });
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (
        cause &&
        typeof cause === "object" &&
        "status" in cause &&
        (cause.status === 400 ||
          cause.status === 422 ||
          (cause.status === 404 && "code" in cause && cause.code === "materials_not_found"))
      )
        update({ ...draft, pending: undefined });
      setError(cause instanceof Error ? cause.message : "发送失败，请重试。");
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }
  const materialControls = (
    <>
      <MaterialsPanel
        controller={materialsController}
        label="目标附件"
        emptyText="可上传文件给根节点，也可继续粘贴补充材料。"
        onUpload={upload}
        onRemoveUploaded={removeMaterial}
        disabled={filesDisabled}
      />
      {(draft.selected ?? [])
        .filter(
          (receipt) => !materialsState.items.some((item) => item.materialId === receipt.materialId),
        )
        .map((receipt) => (
          <div key={receipt.materialId} className="product-title-row">
            <span>{receipt.name}</span>
            <span>已附上</span>
            <button
              type="button"
              className="product-button"
              aria-label={`移除 ${receipt.name}`}
              disabled={filesDisabled}
              onClick={() => removeMaterial(receipt.materialId)}
            >
              移除
            </button>
          </div>
        ))}
      {tooManyMaterials && <p role="alert">每次最多附上 20 个文件，请移除文件后重试。</p>}
    </>
  );
  return (
    <form
      className="product-card product-composer"
      aria-label={taskId ? "根节点消息" : "项目目标"}
      onSubmit={submit}
    >
      <div className="product-title-row">
        <h2>{taskId ? "补充给根节点" : "项目助手"}</h2>
        {!taskId && <span className="product-badge">团队根节点</span>}
      </div>
      <p className="product-muted root-goal-composer-hint">
        目标交给团队根节点，自动拆分与派单；子任务只读，正式结论由根节点提交。
      </p>
      {!taskId && draft.receipt && (
        <a
          className="product-button"
          aria-label="最近提交的目标任务"
          href={routeHref({ page: "goal-task", projectId: project.id, taskId: draft.receipt })}
        >
          查看最近提交的任务 · {draft.receipt}
        </a>
      )}
      {taskId && materialControls}
      {!taskId && !project.teamId && (
        <p role="status">请先在项目设置选择团队，再向团队根节点提交目标。</p>
      )}
      <label className="product-composer-label">
        <span>{taskId ? "发给根节点" : "目标"}</span>
        <textarea
          aria-label={taskId ? "发给根节点" : "目标"}
          required
          value={draft.text}
          disabled={busy || (!taskId && !project.teamId)}
          readOnly={Boolean(draft.pending)}
          placeholder={
            taskId
              ? "补充材料、答复澄清，或请根节点恢复当前任务…"
              : "希望团队完成什么？说明目标、约束和预期交付物。"
          }
          onChange={(event) => update({ ...draft, text: event.target.value })}
        />
      </label>
      {!taskId && (
        <details
          className="root-goal-materials"
          open={materialsOpen}
          onToggle={(event) => setMaterialsOpen(event.currentTarget.open)}
        >
          <summary>补充材料（可选）</summary>
          {materialControls}
          <label className="product-composer-label">
            <span className="product-sr-only">补充材料（可选）</span>
            <textarea
              aria-label="补充材料（可选）"
              value={draft.materials}
              disabled={busy || !project.teamId}
              readOnly={Boolean(draft.pending)}
              placeholder="粘贴背景、材料内容或团队可访问的链接；会与目标一同提交。"
              onChange={(event) => update({ ...draft, materials: event.target.value })}
            />
          </label>
        </details>
      )}
      {error && (
        <p className="product-error" role="alert">
          {error}
        </p>
      )}
      {draft.pending && !busy && (
        <p role="status">发送结果尚未确认。重试沿用原内容和请求编号，不会另建任务或重复发送。</p>
      )}
      {sent && (
        <p role="status">消息已交给根节点，正在重新读取任务；进度和结果以服务端记录为准。</p>
      )}
      <footer className="product-title-row">
        <a className="product-button" href={routeHref({ page: "settings", projectId: project.id })}>
          项目设置
        </a>
        <button
          className="product-button product-primary"
          type="submit"
          disabled={
            busy ||
            unsettledMaterials ||
            tooManyMaterials ||
            !draft.text.trim() ||
            (!taskId && !project.teamId)
          }
        >
          {busy ? "发送中…" : draft.pending ? "重试原提交" : taskId ? "发送给根节点" : "交给根节点"}
        </button>
      </footer>
    </form>
  );
}
