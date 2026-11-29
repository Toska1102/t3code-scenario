import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { MaterialsPanel } from "../files/MaterialsPanel";
import { createMaterialsDraftController } from "../files/materialsDraftController";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { ResourceMessage } from "../product-shell/ProductShell";
import { ProductModal } from "../product-shell/ProductModal";
import { workbenchFetch } from "../http";
import { createWorkflowHttpClient } from "../workflows/workflowHttpClient";
import { dispatchWorkflow, type ManualDispatchInput } from "../workflows/manualDispatchClient";
import { productClient } from "./productClient";
import type { ProductMountContext, WorkflowLink } from "./productMounts";
import { routeHref } from "./productRoutes";
import { useResource } from "./useResource";

const drafts = new Map<
  string,
  {
    values: Record<string, string>;
    materials: Map<string, ReturnType<typeof createMaterialsDraftController>>;
  }
>();

function canLeave(key: string) {
  const draft = drafts.get(key);
  const dirty =
    draft &&
    (Object.values(draft.values).some(Boolean) ||
      [...draft.materials.values()].some((controller) => controller.getState().items.length));
  return !dirty || window.confirm("保留本次输入和材料并离开？取消则继续填写。");
}

function readSubmission(key: string): ManualDispatchInput | undefined {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (
      !value ||
      typeof value !== "object" ||
      !("requestId" in value) ||
      typeof value.requestId !== "string" ||
      !value.requestId ||
      !("input" in value) ||
      !value.input ||
      typeof value.input !== "object" ||
      Array.isArray(value.input) ||
      Object.values(value.input).some((field) => typeof field !== "string")
    )
      return;
    if (
      "materialIds" in value &&
      (!Array.isArray(value.materialIds) ||
        value.materialIds.some((id) => typeof id !== "string" || !id))
    )
      return;
    return value as ManualDispatchInput;
  } catch {
    return;
  }
}

function storeSubmission(key: string, value?: ManualDispatchInput) {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch {}
}

export function ManualDispatch({
  project,
  workflow,
  navigate,
  onClose,
  identity,
}: ProductMountContext & {
  workflow: WorkflowLink;
}) {
  const sending = useRef(false);
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!/^[1-9]\d*$/.test(workflow.version) || !Number.isSafeInteger(Number(workflow.version)))
        throw new Error("请先在工作流编辑器确认版本，再填写本次输入。");
      const form = await createWorkflowHttpClient(project.id, {
        fetch: workbenchFetch,
      }).getDispatchForm(workflow.id, Number(workflow.version));
      if (signal.aborted) throw new Error("读取已取消。");
      return form;
    },
    [project.id, workflow.id, workflow.version],
  );
  const { resource, retry } = useResource(load);
  const storageKey = `workbench:manual-dispatch:${JSON.stringify([identity.sessionId ?? "browser", project.id, workflow.id, workflow.version])}`;
  return (
    <ProductModal
      title={resource.status === "ready" ? `派发${resource.value.title}` : "派发任务"}
      className="product-dispatch-modal"
      onClose={() => {
        if (!sending.current && canLeave(storageKey)) onClose();
      }}
    >
      {resource.status === "ready" ? (
        <DispatchForm
          key={storageKey}
          storageKey={storageKey}
          projectId={project.id}
          workflow={workflow}
          form={resource.value}
          navigate={navigate}
          onClose={onClose}
          mayLeave={() => !sending.current && canLeave(storageKey)}
          beginSubmit={() => {
            if (sending.current) return false;
            sending.current = true;
            return true;
          }}
          endSubmit={() => {
            sending.current = false;
          }}
        />
      ) : (
        <ResourceMessage resource={resource} retry={retry} />
      )}
    </ProductModal>
  );
}

function DispatchForm({
  projectId,
  workflow,
  form,
  navigate,
  onClose,
  storageKey,
  mayLeave,
  beginSubmit,
  endSubmit,
}: {
  projectId: string;
  workflow: WorkflowLink;
  form: Awaited<ReturnType<ReturnType<typeof createWorkflowHttpClient>["getDispatchForm"]>>;
  navigate: ProductMountContext["navigate"];
  onClose: () => void;
  storageKey: string;
  mayLeave: () => boolean;
  beginSubmit: () => boolean;
  endSubmit: () => void;
}) {
  const files = useMemo(() => createWorkbenchFilesClient(projectId), [projectId]);
  const [draft] = useState(() => {
    const existing = drafts.get(storageKey);
    if (existing) return existing;
    const next = {
      values: { ...readSubmission(storageKey)?.input },
      materials: new Map(
        form.fields
          .filter((field) => field.kind === "file")
          .map((field) => [field.id, createMaterialsDraftController()]),
      ),
    };
    drafts.set(storageKey, next);
    return next;
  });
  const materials = draft.materials;
  const loadActivity = useCallback(
    (signal: AbortSignal) => productClient.projectActivity(projectId, signal),
    [projectId],
  );
  const activity = useResource(loadActivity);
  const [restored] = useState(() => readSubmission(storageKey));
  const [values, setValues] = useState<Record<string, string>>(() => ({
    ...restored?.input,
    ...draft.values,
  }));
  function updateValues(next: Record<string, string>) {
    drafts.set(storageKey, { ...draft, values: next });
    setValues(next);
  }
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(Boolean(restored));
  const [error, setError] = useState<string>();
  const submission = useRef<ManualDispatchInput>(restored);
  const request = useRef<AbortController>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!beginSubmit()) return;
    setBusy(true);
    setError(undefined);
    const controller = new AbortController();
    request.current = controller;
    try {
      if (!submission.current) {
        await Promise.all(
          [...materials.values()].map((controller) => controller.upload(files.upload)),
        );
        if (controller.signal.aborted) return;
        const input = { ...values };
        const materialIds: string[] = [];
        for (const field of form.fields) {
          if (field.kind === "file") {
            const items = materials.get(field.id)!.getState().items;
            if (items.some((item) => item.status !== "uploaded" || !item.materialId))
              throw new Error(`请完成「${field.label}」的文件上传后重试。`);
            const ids = items.flatMap((item) => (item.materialId ? [item.materialId] : []));
            input[field.id] = ids[0] ?? "";
            materialIds.push(...ids);
          }
          if (field.required && !input[field.id]?.trim())
            throw new Error(`请填写「${field.label}」。`);
        }
        submission.current = {
          requestId: SecureRandom.uuidV4Unsafe(),
          input,
          ...(materialIds.length ? { materialIds } : {}),
        };
        drafts.set(storageKey, { ...draft, values: input });
        storeSubmission(storageKey, submission.current);
      }
      setLocked(true);
      const receipt = await dispatchWorkflow(
        projectId,
        workflow.id,
        workflow.version,
        submission.current,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      storeSubmission(storageKey);
      drafts.delete(storageKey);
      navigate({ page: "task", projectId, taskId: receipt.taskId });
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (
        cause &&
        typeof cause === "object" &&
        "status" in cause &&
        [400, 403, 404, 422].includes(Number(cause.status))
      ) {
        submission.current = undefined;
        storeSubmission(storageKey);
        setLocked(false);
      }
      setError(cause instanceof Error ? cause.message : "派发失败，请重试。");
    } finally {
      endSubmit();
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const sameVersion =
    activity.resource.status === "ready"
      ? activity.resource.value.tasks.filter(
          (task) =>
            task.kind === "manual" &&
            task.workflow?.id === workflow.id &&
            task.workflow.version === workflow.version,
        )
      : [];
  return (
    <>
      <p className="product-muted">
        使用{form.title} v{workflow.version}。每次填写本次输入，提交后创建独立任务。
      </p>
      <form aria-label={form.title} onSubmit={(event) => void submit(event)}>
        <fieldset disabled={busy || locked}>
          <legend>本次输入</legend>
          {form.fields.map((field) =>
            field.kind === "file" ? (
              <section key={field.id} className="product-dispatch-materials">
                <h3 className="product-dispatch-field-label">
                  {field.label}
                  {field.required ? " *" : ""}
                </h3>
                {locked && !materials.get(field.id)!.getState().items.length && values[field.id] ? (
                  <p>已上传材料已保留。重试将使用原材料，无需再次上传。</p>
                ) : (
                  <MaterialsPanel
                    controller={materials.get(field.id)!}
                    label={`${field.label}${field.required ? " *" : ""}`}
                    onUpload={files.upload}
                    disabled={busy || locked}
                  />
                )}
              </section>
            ) : (
              <label key={field.id}>
                <span>
                  {field.label}
                  {field.required ? " *" : ""}
                </span>
                {field.kind === "longText" ? (
                  <textarea
                    name={field.id}
                    value={values[field.id] ?? ""}
                    required={field.required}
                    placeholder={field.help}
                    rows={3}
                    onChange={(event) =>
                      updateValues({ ...values, [field.id]: event.target.value })
                    }
                  />
                ) : (
                  <input
                    name={field.id}
                    value={values[field.id] ?? ""}
                    required={field.required}
                    placeholder={field.help}
                    onChange={(event) =>
                      updateValues({ ...values, [field.id]: event.target.value })
                    }
                  />
                )}
              </label>
            ),
          )}
        </fieldset>
        <section className="product-dispatch-tasks" aria-label="同一版本的已有任务">
          <h3>同一版本的已有任务 · v{workflow.version}</h3>
          {activity.resource.status !== "ready" ? (
            <ResourceMessage resource={activity.resource} retry={activity.retry} />
          ) : sameVersion.length ? (
            <table>
              <thead>
                <tr>
                  <th scope="col">任务</th>
                  <th scope="col">岗位</th>
                  <th scope="col">状态</th>
                </tr>
              </thead>
              <tbody>
                {sameVersion.map((task) => (
                  <tr key={task.id}>
                    <td>
                      <a
                        href={routeHref({ page: "task", projectId, taskId: task.id })}
                        onClick={(event) => {
                          if (!mayLeave()) event.preventDefault();
                        }}
                      >
                        #{task.id}
                      </a>
                    </td>
                    <td>{task.title}</td>
                    <td>
                      <span className="product-badge">{task.statusLabel}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="product-muted">此版本尚无任务。</p>
          )}
        </section>
        {error && (
          <p role="alert" className="product-error">
            {error}
          </p>
        )}
        {locked && (
          <p role="status">提交结果尚未确认。重试会使用同一提交标识找回任务，不会再建一单。</p>
        )}
        <footer className="product-title-row">
          <small>
            提交后打开新任务的根节点会话。
            <a
              onClick={(event) => {
                if (!mayLeave()) event.preventDefault();
              }}
              href={routeHref({
                page: "workflow",
                projectId,
                workflowId: workflow.id,
                version: workflow.version,
              })}
            >
              查看此版本
            </a>
          </small>
          <div className="product-actions">
            <button
              type="button"
              className="product-button"
              disabled={busy}
              onClick={() => {
                if (mayLeave()) onClose();
              }}
            >
              取消
            </button>
            <button type="submit" className="product-button product-primary" disabled={busy}>
              {busy ? "派发中…" : locked ? "重试本次派发" : "派发并运行"}
            </button>
          </div>
        </footer>
      </form>
    </>
  );
}
