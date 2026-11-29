import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ManualDispatchRequest, type ManualDispatchSourceMaterials } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import {
  confirmedWorkflowVersions,
  matchDispatchFields,
} from "../../../../packages/workbench-core/src/redispatch/redispatch";

import { MaterialsPanel } from "../files/MaterialsPanel";
import { useCopy } from "../i18n/LanguageProvider";
import type { Translate } from "../i18n/runtime";
import {
  createMaterialsDraftController,
  type StagedMaterial,
} from "../files/materialsDraftController";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { ResourceMessage } from "../product-shell/ProductShell";
import { ProductModal } from "../product-shell/ProductModal";
import { workbenchFetch } from "../http";
import { createWorkflowHttpClient } from "../workflows/workflowHttpClient";
import {
  dispatchWorkflow,
  loadDispatchSource,
  type ManualDispatchInput,
} from "../workflows/manualDispatchClient";
import { productClient } from "./productClient";
import type { ProductMountContext, WorkflowLink } from "./productMounts";
import { routeHref, type DispatchOrigin } from "./productRoutes";
import { useResource } from "./useResource";
import type { WorkflowVersionRecord } from "../../../../packages/workbench-contracts/src/workflow/types";
import { startWorkflowRevision } from "./workflowRevision";

type DispatchFormDefinition = Awaited<
  ReturnType<ReturnType<typeof createWorkflowHttpClient>["getDispatchForm"]>
>;

type DispatchDraft = {
  storageKey: string;
  fields: DispatchFormDefinition["fields"];
  values: Record<string, string>;
  materials: Map<string, ReturnType<typeof createMaterialsDraftController>>;
  reusedIds: readonly string[];
  droppedMaterials: ReadonlyArray<ReturnType<typeof createMaterialsDraftController>>;
  newRequired: ReadonlySet<string>;
  rejected?: { version: string; submission: ManualDispatchInput };
};

const drafts = new Map<string, DispatchDraft>();
const decodeSubmission = Schema.decodeUnknownSync(ManualDispatchRequest);

function canLeave(key: string, t: Translate) {
  const draft = drafts.get(key);
  const dirty =
    draft &&
    (draft.reusedIds.length ||
      Object.values(draft.values).some(Boolean) ||
      [...draft.materials.values()].some((controller) => controller.getState().items.length));
  return (
    !dirty ||
    window.confirm(
      t(
        "保留本次输入和材料并离开？取消则继续填写。",
        "Leave and keep these inputs and attachments? Cancel to continue editing.",
      ),
    )
  );
}

type PendingDispatch = {
  submission: ManualDispatchInput;
  uploads: Readonly<Record<string, readonly StagedMaterial[]>>;
};

const decodeUploads = Schema.decodeUnknownSync(
  Schema.Record(
    Schema.String,
    Schema.Array(Schema.Struct({ materialId: Schema.String, name: Schema.String })),
  ),
);

const pendingDispatches = new Map<string, PendingDispatch>();

function readSubmission(key: string): PendingDispatch | undefined {
  const pending = pendingDispatches.get(key);
  if (pending) return pending;
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    const envelope =
      value && typeof value === "object" && "submission" in value ? value : undefined;
    const submission = decodeSubmission(envelope ? envelope.submission : value);
    let uploads: PendingDispatch["uploads"] = {};
    try {
      if (envelope && "uploads" in envelope) uploads = decodeUploads(envelope.uploads);
    } catch {
      // Missing field metadata must not prevent replaying an otherwise valid request.
    }
    return { submission, uploads };
  } catch {
    return;
  }
}

function storeSubmission(key: string, value?: PendingDispatch) {
  pendingDispatches.delete(key);
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch {
    if (value) pendingDispatches.set(key, value);
  }
}

export function ManualDispatch({
  project,
  workflow,
  navigate,
  onClose,
  identity,
  dispatchOrigin,
}: ProductMountContext & {
  workflow: WorkflowLink;
  dispatchOrigin?: DispatchOrigin;
}) {
  const t = useCopy();
  const sending = useRef(false);
  const originVersion = dispatchOrigin?.version ?? workflow.version;
  const taskId = dispatchOrigin?.taskId;
  const client = useMemo(
    () => createWorkflowHttpClient(project.id, { fetch: workbenchFetch }),
    [project.id],
  );
  const historyKey = JSON.stringify([project.id, workflow.id]);
  const [older, setOlder] = useState<{
    key: string;
    versions: WorkflowVersionRecord[];
    exhausted: boolean;
  }>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState<string>();
  const loadVersions = useCallback(async () => {
    const versions = await client.listHistory(workflow.id);
    return confirmedWorkflowVersions(versions, workflow.id).sort(
      (left, right) => right.versionNumber - left.versionNumber,
    );
  }, [client, workflow.id]);
  const history = useResource(loadVersions);
  const olderPage = older?.key === historyKey ? older : undefined;
  const versions =
    history.resource.status === "ready"
      ? [...history.resource.value, ...(olderPage?.versions ?? [])]
      : [];
  const oldest = versions.at(-1)?.versionNumber;
  const canLoadOlder = oldest !== undefined && oldest > 1 && !olderPage?.exhausted;
  async function loadOlder() {
    if (!canLoadOlder || loadingOlder) return;
    setLoadingOlder(true);
    setHistoryError(undefined);
    try {
      const page = confirmedWorkflowVersions(
        await client.listHistory(workflow.id, oldest),
        workflow.id,
      )
        .filter((version) => version.versionNumber < oldest)
        .sort((left, right) => right.versionNumber - left.versionNumber);
      setOlder({
        key: historyKey,
        versions: [...(olderPage?.versions ?? []), ...page],
        exhausted: page.length === 0,
      });
    } catch (cause) {
      setHistoryError(cause instanceof Error ? cause.message : "无法读取更早版本，请重试。");
    } finally {
      setLoadingOlder(false);
    }
  }
  const loadSource = useCallback(
    (signal: AbortSignal) =>
      taskId
        ? loadDispatchSource(project.id, workflow.id, originVersion, taskId, signal)
        : Promise.resolve(undefined),
    [project.id, workflow.id, originVersion, taskId],
  );
  const source = useResource(loadSource);
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!/^[1-9]\d*$/.test(workflow.version) || !Number.isSafeInteger(Number(workflow.version)))
        throw new Error("请先在工作流编辑器确认版本，再填写本次输入。");
      const form = await client.getDispatchForm(workflow.id, Number(workflow.version));
      if (signal.aborted) throw new Error("读取已取消。");
      return form;
    },
    [client, workflow.id, workflow.version],
  );
  const { resource, retry } = useResource(load);
  const draftKey = `workbench:manual-dispatch:${JSON.stringify([identity.sessionId ?? "browser", project.id, workflow.id, originVersion, ...(taskId ? [taskId] : [])])}`;
  const storageKey =
    taskId || originVersion !== workflow.version ? `${draftKey}:${workflow.version}` : draftKey;
  return (
    <ProductModal
      title={
        resource.status === "ready"
          ? t("派发{title}", "Dispatch {title}", { title: resource.value.title })
          : t("派发任务", "Dispatch task")
      }
      className="product-dispatch-modal"
      onClose={() => {
        if (!sending.current && canLeave(draftKey, t)) onClose();
      }}
    >
      {resource.status === "ready" ? (
        <DispatchForm
          key={JSON.stringify([draftKey, storageKey])}
          draftKey={draftKey}
          storageKey={storageKey}
          projectId={project.id}
          workflow={workflow}
          originVersion={originVersion}
          taskId={taskId}
          history={history}
          versions={versions}
          olderVersions={
            canLoadOlder
              ? { load: loadOlder, loading: loadingOlder, error: historyError }
              : undefined
          }
          source={source}
          form={resource.value}
          navigate={navigate}
          onClose={onClose}
          mayLeave={() => !sending.current && canLeave(draftKey, t)}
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
  originVersion,
  taskId,
  history,
  versions,
  olderVersions,
  source,
  form,
  navigate,
  onClose,
  draftKey,
  storageKey,
  mayLeave,
  beginSubmit,
  endSubmit,
}: {
  projectId: string;
  workflow: WorkflowLink;
  originVersion: string;
  taskId: string | undefined;
  history: ReturnType<typeof useResource<WorkflowVersionRecord[]>>;
  versions: WorkflowVersionRecord[];
  olderVersions:
    | { load: () => Promise<void>; loading: boolean; error: string | undefined }
    | undefined;
  source: ReturnType<typeof useResource<ManualDispatchSourceMaterials | undefined>>;
  form: DispatchFormDefinition;
  navigate: ProductMountContext["navigate"];
  onClose: () => void;
  draftKey: string;
  storageKey: string;
  mayLeave: () => boolean;
  beginSubmit: () => boolean;
  endSubmit: () => void;
}) {
  const t = useCopy();
  const files = useMemo(() => createWorkbenchFilesClient(projectId), [projectId]);
  const [restored] = useState(() => readSubmission(storageKey));
  const replayed = restored?.submission;
  const [draft] = useState<DispatchDraft>(() => {
    const previous = drafts.get(draftKey);
    const { matching, newRequired } = matchDispatchFields(
      form.fields,
      previous?.fields ?? form.fields,
    );
    const pending = replayed;
    const values = pending?.input ?? previous?.values ?? {};
    const matchingIds = new Set(matching.map((field) => field.id));
    const previousPending =
      previous && previous.storageKey !== storageKey
        ? readSubmission(previous.storageKey)
        : undefined;
    // Direct navigation can bypass the locked version selector while another version is pending.
    const protectedIds = new Set(previousPending?.submission.materialIds);
    const isProtected = (controller: ReturnType<typeof createMaterialsDraftController>) =>
      controller
        .getState()
        .items.some(({ materialId }) => materialId !== undefined && protectedIds.has(materialId));
    const materials = new Map(
      form.fields
        .filter((field) => field.kind === "file")
        .map((field) => {
          const prior = matchingIds.has(field.id) ? previous?.materials.get(field.id) : undefined;
          const current = prior && !isProtected(prior) ? prior : undefined;
          const staged = restored?.uploads[field.id];
          const primary = values[field.id];
          // Older submissions only identified the primary file. Replay the original payload, but
          // never rematch secondary IDs whose field is unknown.
          const legacy =
            primary && pending?.materialIds?.includes(primary) && !staged
              ? [{ materialId: primary, name: primary }]
              : [];
          return [
            field.id,
            staged
              ? createMaterialsDraftController({ staged })
              : (current ?? createMaterialsDraftController({ staged: legacy })),
          ];
        }),
    );
    const next = {
      storageKey,
      fields: form.fields,
      values: Object.fromEntries(Object.entries(values).filter(([id]) => matchingIds.has(id))),
      materials,
      reusedIds: pending ? (pending.reuse?.materialIds ?? []) : (previous?.reusedIds ?? []),
      droppedMaterials: [
        ...(previous?.droppedMaterials ?? []),
        ...[...(previous?.materials ?? [])]
          .filter(([id, controller]) => !matchingIds.has(id) && !isProtected(controller))
          .map(([, controller]) => controller),
      ],
      newRequired: new Set(
        [...newRequired.map((field) => field.id), ...(previous?.newRequired ?? [])].filter((id) =>
          form.fields.some((field) => field.id === id && field.required),
        ),
      ),
      ...(previous?.rejected ? { rejected: previous.rejected } : {}),
    };
    drafts.set(draftKey, next);
    return next;
  });
  const materials = draft.materials;
  const [locked, setLocked] = useState(Boolean(replayed));
  useEffect(() => {
    if (locked || draft.droppedMaterials.length === 0) return;
    const activeDraft = drafts.get(draftKey);
    if (activeDraft?.droppedMaterials === draft.droppedMaterials) {
      drafts.set(draftKey, { ...activeDraft, droppedMaterials: [] });
      for (const dropped of draft.droppedMaterials) void dropped.releaseUploaded(files.remove);
    }
  }, [draft.droppedMaterials, draftKey, files, locked]);
  const loadActivity = useCallback(
    (signal: AbortSignal) => productClient.projectActivity(projectId, signal),
    [projectId],
  );
  const activity = useResource(loadActivity);
  const [values, setValues] = useState(draft.values);
  const [reusedIds, setReusedIds] = useState(draft.reusedIds);
  const previousMaterials = source.resource.status === "ready" ? source.resource.value : undefined;
  const fileFieldIds = new Set(materials.keys());
  const compatiblePreviousMaterials = previousMaterials?.materials.filter(({ materialId }) => {
    const boundFields = Object.entries(previousMaterials.fields).filter(
      ([, value]) => value === materialId,
    );
    return boundFields.length === 0 || boundFields.some(([id]) => fileFieldIds.has(id));
  });
  const hasCurrentVersion = versions.some(
    (version) => String(version.versionNumber) === workflow.version,
  );
  const unavailableSelections = reusedIds.filter(
    (id) => !previousMaterials?.materials.some((material) => material.materialId === id),
  );
  function saveDraft(update: Partial<DispatchDraft>) {
    drafts.set(draftKey, { ...(drafts.get(draftKey) ?? draft), ...update });
  }
  function updateValues(next: Record<string, string>) {
    saveDraft({ values: next });
    setValues(next);
  }
  function updateReusedIds(next: readonly string[]) {
    saveDraft({ reusedIds: next });
    setReusedIds(next);
  }
  function toggleMaterial(id: string, checked: boolean) {
    updateReusedIds(checked ? [...reusedIds, id] : reusedIds.filter((value) => value !== id));
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; revisionRequired?: boolean }>();
  const submission = useRef<ManualDispatchInput>(replayed);
  const uncertain = useRef(Boolean(replayed));
  const request = useRef<AbortController>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  const dispatchOrigin = { version: originVersion, ...(taskId ? { taskId } : {}) };
  function switchVersion(version: string) {
    if (busy || locked || !versions.some((entry) => String(entry.versionNumber) === version))
      return;
    navigate({ page: "dispatch", projectId, workflowId: workflow.id, version, dispatchOrigin });
  }
  async function reviseWorkflow() {
    if (!beginSubmit()) return;
    setBusy(true);
    try {
      await startWorkflowRevision(
        createWorkflowHttpClient(projectId, { fetch: workbenchFetch }),
        workflow.id,
        Number(workflow.version),
      );
      navigate({
        page: "workflow",
        projectId,
        workflowId: workflow.id,
        version: "draft",
        dispatchOrigin,
      });
    } catch (cause) {
      setError({
        message: cause instanceof Error ? cause.message : "无法开始修订，请重试。",
        revisionRequired: true,
      });
    } finally {
      endSubmit();
      setBusy(false);
    }
  }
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
        const materialIds = new Set<string>();
        const uploads = new Map<string, StagedMaterial[]>();
        if (reusedIds.length && !previousMaterials) throw new Error("请重新读取历史材料后重试。");
        const incompatibleIds = new Set(
          previousMaterials?.materials
            .filter((material) => !compatiblePreviousMaterials?.includes(material))
            .map((material) => material.materialId),
        );
        const selected = reusedIds.filter((id) => !incompatibleIds.has(id));
        if (unavailableSelections.length)
          throw new Error("已选择的历史材料不可用，请取消复用后重试。");
        for (const field of form.fields) {
          if (field.kind === "file") {
            const items = materials.get(field.id)!.getState().items;
            if (items.some((item) => item.status !== "uploaded" || !item.materialId))
              throw new Error(`请完成「${field.label}」的文件上传后重试。`);
            const staged = items.flatMap(({ materialId, name }) =>
              materialId ? [{ materialId, name }] : [],
            );
            const historicalId = previousMaterials?.fields[field.id];
            input[field.id] =
              staged[0]?.materialId ??
              (historicalId && selected.includes(historicalId) ? historicalId : "");
            uploads.set(field.id, staged);
            for (const { materialId } of staged) materialIds.add(materialId);
          }
          if (field.required && !input[field.id]?.trim())
            throw new Error(`请填写「${field.label}」。`);
        }
        const payload = {
          input,
          ...(materialIds.size ? { materialIds: [...materialIds] } : {}),
          ...(taskId && selected.length ? { reuse: { taskId, materialIds: selected } } : {}),
        };
        const rejected = drafts.get(draftKey)?.rejected;
        const previous = rejected?.version === workflow.version ? rejected.submission : undefined;
        const requestId =
          previous &&
          JSON.stringify(payload) ===
            JSON.stringify({
              input: previous.input,
              ...(previous.materialIds && { materialIds: previous.materialIds }),
              ...(previous.reuse && { reuse: previous.reuse }),
            })
            ? previous.requestId
            : SecureRandom.uuidV4Unsafe();
        submission.current = { ...payload, requestId };
        storeSubmission(storageKey, {
          submission: submission.current,
          uploads: Object.fromEntries(uploads),
        });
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
      drafts.delete(draftKey);
      navigate({ page: "task", projectId, taskId: receipt.taskId });
    } catch (cause) {
      if (controller.signal.aborted) return;
      const status =
        cause && typeof cause === "object" && "status" in cause ? cause.status : undefined;
      if (
        submission.current &&
        [400, 403, 404, 422].includes(Number(status)) &&
        (!uncertain.current || status === 422)
      ) {
        saveDraft({ rejected: { version: workflow.version, submission: submission.current } });
        submission.current = undefined;
        uncertain.current = false;
        storeSubmission(storageKey);
        setLocked(false);
      } else if (submission.current) {
        uncertain.current = true;
      }
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
      if (code === "dispatch.material.unavailable" && taskId) source.retry();
      setError({
        message: cause instanceof Error ? cause.message : "派发失败，请重试。",
        revisionRequired: code === "dispatch.revision.required",
      });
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
  const emptyHistory = Boolean(
    taskId && source.resource.status === "ready" && !compatiblePreviousMaterials?.length,
  );
  return (
    <>
      <p className="product-muted">
        {t(
          "使用{title} v{version}。每次填写本次输入，提交后创建独立任务。",
          "Use {title} v{version}. Each submission creates a separate task.",
          { title: form.title, version: workflow.version },
        )}
        {emptyHistory &&
          t("此版本没有可复用的历史材料。", "This version has no reusable materials.")}
      </p>
      <form aria-label={form.title} onSubmit={(event) => void submit(event)}>
        <fieldset disabled={busy || locked}>
          <legend>{t("本次输入", "Dispatch inputs")}</legend>
          {history.resource.status === "failed" ? (
            <ResourceMessage resource={history.resource} retry={history.retry} />
          ) : versions.length > (hasCurrentVersion ? 1 : 0) ? (
            <label>
              <span>{t("已确认版本", "Confirmed version")}</span>
              <select
                value={workflow.version}
                onChange={(event) => switchVersion(event.target.value)}
              >
                {!hasCurrentVersion && (
                  <option value={workflow.version}>
                    v{workflow.version} · {form.title}
                  </option>
                )}
                {versions.map((version) => (
                  <option key={version.versionNumber} value={version.versionNumber}>
                    v{version.versionNumber} · {version.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {olderVersions && (
            <div>
              <button
                type="button"
                className="product-button"
                disabled={olderVersions.loading}
                onClick={() => void olderVersions.load()}
              >
                {olderVersions.loading
                  ? t("读取中…", "Loading…")
                  : t("加载更早版本", "Load earlier versions")}
              </button>
              {olderVersions.error && <p role="alert">{olderVersions.error}</p>}
            </div>
          )}
          {taskId && (!emptyHistory || unavailableSelections.length > 0) && (
            <section aria-label={t("历史材料", "Historical materials")}>
              {source.resource.status !== "ready" ? (
                <ResourceMessage resource={source.resource} retry={source.retry} />
              ) : compatiblePreviousMaterials?.length ? (
                <>
                  <h3>{t("选择要复用的历史材料", "Select historical materials to reuse")}</h3>
                  {compatiblePreviousMaterials.map(({ materialId, name }) => (
                    <label key={materialId} className="product-dispatch-material-choice">
                      <input
                        type="checkbox"
                        checked={reusedIds.includes(materialId)}
                        onChange={(event) => toggleMaterial(materialId, event.target.checked)}
                      />
                      <span>{name}</span>
                    </label>
                  ))}
                </>
              ) : null}
              {source.resource.status === "ready" && unavailableSelections.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    updateReusedIds(reusedIds.filter((id) => !unavailableSelections.includes(id)))
                  }
                >
                  {t("取消复用已不可用的材料", "Deselect unavailable materials")}
                </button>
              )}
            </section>
          )}
          {draft.newRequired.size > 0 && (
            <p role="status">
              {t("新增必填项：", "New required fields: ")}
              {form.fields
                .filter((field) => draft.newRequired.has(field.id))
                .map((field) => field.label)
                .join("、")}
            </p>
          )}
          {form.fields.map((field) =>
            field.kind === "file" ? (
              <section key={field.id} className="product-dispatch-materials">
                <h3 className="product-dispatch-field-label">
                  {field.label}
                  {field.required ? " *" : ""}
                </h3>
                <MaterialsPanel
                  controller={materials.get(field.id)!}
                  label={`${field.label}${field.required ? " *" : ""}`}
                  onUpload={files.upload}
                  onRemoveUploaded={files.remove}
                  disabled={busy || locked}
                />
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
        <section
          className="product-dispatch-tasks"
          aria-label={t("同一版本的已有任务", "Existing tasks for this version")}
        >
          <h3>
            {t("同一版本的已有任务 · v{version}", "Existing tasks · v{version}", {
              version: workflow.version,
            })}
          </h3>
          {activity.resource.status !== "ready" ? (
            <ResourceMessage resource={activity.resource} retry={activity.retry} />
          ) : sameVersion.length ? (
            <table>
              <thead>
                <tr>
                  <th scope="col">{t("任务", "Task")}</th>
                  <th scope="col">{t("岗位", "Role")}</th>
                  <th scope="col">{t("状态", "Status")}</th>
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
            <p className="product-muted">
              {t("此版本尚无任务。", "No tasks for this version yet.")}
            </p>
          )}
        </section>
        {error && (
          <p role="alert" className="product-error">
            {error.message}
          </p>
        )}
        {error?.revisionRequired && (
          <button
            type="button"
            className="product-button"
            disabled={busy || locked}
            onClick={() => void reviseWorkflow()}
          >
            {t("修订 v{version} 并保留本次输入", "Revise v{version} and keep these inputs", {
              version: workflow.version,
            })}
          </button>
        )}
        {locked && (
          <p role="status">
            {t(
              "提交结果尚未确认。重试会使用同一提交标识找回任务，不会再建一单。",
              "Submission is unconfirmed. Retry to recover the same task.",
            )}
          </p>
        )}
        <footer className="product-title-row">
          <small>
            {t(
              "提交后打开新任务的根节点会话。",
              "After submission, open the new task’s root conversation.",
            )}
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
              {t("查看此版本", "View this version")}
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
              {t("取消", "Cancel")}
            </button>
            <button type="submit" className="product-button product-primary" disabled={busy}>
              {busy
                ? t("派发中…", "Dispatching…")
                : locked
                  ? t("重试本次派发", "Retry dispatch")
                  : t("派发并运行", "Dispatch and run")}
            </button>
          </div>
        </footer>
      </form>
    </>
  );
}
