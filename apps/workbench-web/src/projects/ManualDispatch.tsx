import { taskDisplayTitle, taskHint } from "../tasks/taskIdentity";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { ManualDispatchSourceMaterials } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  confirmedWorkflowVersions,
  matchDispatchFields,
} from "@t3tools/workbench-core/redispatch/redispatch";

import { MaterialsPanel } from "../files/MaterialsPanel";
import { useCopy } from "../i18n/LanguageProvider";
import type { Translate } from "../i18n/runtime";
import {
  createMaterialsDraftController,
  type MaterialsDraftUploadItem,
  type StagedMaterial,
} from "../files/materialsDraftController";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { ResourceMessage } from "../product-shell/ProductShell";
import { ProductModal } from "../product-shell/ProductModal";
import { workbenchFetch } from "../http";
import { createWorkflowHttpClient } from "../workflows/workflowHttpClient";
import {
  dispatchDraft,
  dispatchWorkflow,
  loadDispatchSource,
  loadFirstDispatch,
} from "../workflows/manualDispatchClient";
import { productClient } from "./productClient";
import { ProjectTaskStatus } from "./ProjectDetail";
import type { ProductMountContext, WorkflowLink } from "./productMounts";
import { routeHref, type DispatchOrigin } from "./productRoutes";
import { useResource } from "./useResource";
import type { WorkflowVersionRecord } from "@t3tools/workbench-contracts/workflow/types";
import { startWorkflowRevision } from "./workflowRevision";
import type { FirstDispatchPreview } from "../../../../packages/workbench-contracts/src/workflow/dispatch";
import {
  firstDispatchStorageKey,
  pendingDispatches,
  type DispatchSubmission,
} from "./pendingDispatch";

type Repair = {
  openAgents?: () => void;
  openOrganization?: (teamId: string) => void;
  teamId: string | null;
};

type DispatchFormDefinition = Awaited<
  ReturnType<ReturnType<typeof createWorkflowHttpClient>["getDispatchForm"]>
>;

type RetainedDispatchInput = {
  field: DispatchFormDefinition["fields"][number];
  value: string | undefined;
  materials: ReturnType<typeof createMaterialsDraftController> | undefined;
  configured: readonly string[] | undefined;
};

function dispatchFieldKey(field: DispatchFormDefinition["fields"][number]) {
  return JSON.stringify([field.id, field.kind]);
}

function hasRetainedInput(input: RetainedDispatchInput) {
  return Boolean(
    input.value || input.materials?.getState().items.length || input.configured?.length,
  );
}

type DispatchDraft = {
  storageKey: string;
  pendingKeys: readonly string[];
  fields: DispatchFormDefinition["fields"];
  values: Record<string, string>;
  materials: Map<string, ReturnType<typeof createMaterialsDraftController>>;
  reusedIds: readonly string[];
  unmatchedInputs: readonly RetainedDispatchInput[];
  newRequired: ReadonlySet<string>;
  configured?: Readonly<Record<string, readonly string[]>>;
  configuredEdited?: boolean;
  rejected?: { version: string; submission: DispatchSubmission } | undefined;
};

function dispatchMaterialIds(submission: DispatchSubmission | undefined) {
  return submission
    ? [
        ...Object.values(submission.input),
        ...(submission.materialIds ?? []),
        ...Object.values(submission.fieldMaterialIds ?? {}).flat(),
        ...(submission.reuse?.materialIds ?? []),
      ]
    : [];
}

function pendingMaterialIds(keys: Iterable<string>) {
  return new Set(
    Array.from(keys).flatMap((key) => dispatchMaterialIds(pendingDispatches.read(key)?.submission)),
  );
}

function historicalBindings(source: ManualDispatchSourceMaterials) {
  return new Map(
    source.fieldMaterialIds
      ? Object.entries(source.fieldMaterialIds)
      : Object.entries(source.fields).map(([field, id]) => [field, [id]] as const),
  );
}

function compatibleHistory(
  source: ManualDispatchSourceMaterials,
  fields: DispatchFormDefinition["fields"],
  originalVersion: boolean,
) {
  const fieldMaterialIds = historicalBindings(source);
  const bound = new Set([...fieldMaterialIds.values()].flat());
  const matching = new Set(
    fields.flatMap(({ id, kind }) => (kind === "file" ? (fieldMaterialIds.get(id) ?? []) : [])),
  );
  return source.materials.filter(
    ({ materialId }) => matching.has(materialId) || (originalVersion && !bound.has(materialId)),
  );
}

const drafts = new Map<string, DispatchDraft>();

function canLeave(key: string, t: Translate) {
  const draft = drafts.get(key);
  const dirty =
    draft &&
    (draft.reusedIds.length ||
      draft.configuredEdited ||
      Object.values(draft.values).some(Boolean) ||
      [...draft.materials.values()].some((controller) => controller.getState().items.length) ||
      draft.unmatchedInputs.some(hasRetainedInput));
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

export function ManualDispatch({
  project,
  workflow,
  navigate,
  onClose,
  identity,
  dispatchOrigin,
  openAgents,
  openOrganization,
}: ProductMountContext & {
  workflow: WorkflowLink;
  dispatchOrigin?: DispatchOrigin;
  openAgents?: () => void;
  openOrganization?: (teamId: string) => void;
}) {
  const t = useCopy();
  const sending = useRef(false);
  const first = workflow.version === "draft";
  const originVersion = dispatchOrigin?.version ?? workflow.version;
  const taskId = dispatchOrigin?.taskId;
  const client = useMemo(
    () => createWorkflowHttpClient(project.id, { fetch: workbenchFetch }),
    [project.id],
  );
  const historyKey = JSON.stringify([project.id, workflow.id]);
  const [rejectedRecovery, setRejectedRecovery] = useState<{ key: string; message: string }>();
  const [older, setOlder] = useState<{
    key: string;
    versions: WorkflowVersionRecord[];
    exhausted: boolean;
  }>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState<string>();
  const loadVersions = useCallback(async () => {
    if (first) return [];
    const versions = await client.listHistory(workflow.id);
    return confirmedWorkflowVersions(versions, workflow.id).sort(
      (left, right) => right.versionNumber - left.versionNumber,
    );
  }, [client, first, workflow.id]);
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
    async (
      signal: AbortSignal,
    ): Promise<{ form: DispatchFormDefinition; preview?: FirstDispatchPreview }> => {
      if (first) {
        const preview = await loadFirstDispatch(project.id, workflow.id, signal);
        return { form: preview.form, preview };
      }
      if (!/^[1-9]\d*$/.test(workflow.version) || !Number.isSafeInteger(Number(workflow.version)))
        throw new Error("请先在工作流编辑器确认版本，再填写本次输入。");
      const form = await client.getDispatchForm(workflow.id, Number(workflow.version));
      if (signal.aborted) throw new Error("读取已取消。");
      return { form };
    },
    [client, first, project.id, workflow.id, workflow.version],
  );
  const { resource, retry } = useResource(load);
  const firstKey = first ? firstDispatchStorageKey(identity, project.id, workflow.id) : undefined;
  const draftKey = `workbench:manual-dispatch:${JSON.stringify([identity.sessionId ?? "browser", project.id, workflow.id, originVersion, ...(taskId ? [taskId] : [])])}`;
  const sessionKey =
    taskId || originVersion !== workflow.version ? `${draftKey}:${workflow.version}` : draftKey;
  const storageKey = firstKey ?? (first ? `${sessionKey}:first-memory` : sessionKey);
  const durable = !first || firstKey !== undefined;
  const legacyKey = first && identity.authenticated && identity.sessionId ? sessionKey : undefined;
  const confirmedPreview = resource.status === "ready" && resource.value.preview?.confirmed;
  const rejection = rejectedRecovery?.key === storageKey ? rejectedRecovery.message : undefined;
  const canRecover =
    confirmedPreview &&
    Boolean(
      pendingDispatches.read(storageKey, durable) ??
      (legacyKey && pendingDispatches.read(legacyKey)),
    );
  return (
    <ProductModal
      title={
        resource.status === "ready"
          ? t("派发{title}", "Dispatch {title}", { title: resource.value.form.title })
          : t("派发任务", "Dispatch task")
      }
      className="product-dispatch-modal"
      onClose={() => {
        if (!sending.current && canLeave(draftKey, t)) onClose();
      }}
    >
      {resource.status === "ready" && confirmedPreview && (!canRecover || rejection) ? (
        <>
          <p role="alert">
            {rejection ??
              t(
                "草稿已确认，请使用已确认版本派发。",
                "This draft is already confirmed. Dispatch the confirmed version instead.",
              )}
          </p>
          <button
            type="button"
            className="product-button"
            onClick={() => {
              if (!canLeave(draftKey, t)) return;
              navigate({
                page: "dispatch",
                projectId: project.id,
                workflowId: workflow.id,
                version: String(resource.value.preview!.versionNumber),
              });
            }}
          >
            {t("用此流程派发", "Dispatch using this workflow")}
          </button>
        </>
      ) : resource.status === "ready" ? (
        <DispatchForm
          key={JSON.stringify([draftKey, storageKey])}
          draftKey={draftKey}
          storageKey={storageKey}
          legacyKey={legacyKey}
          durable={durable}
          requestReplayScope={identity.requestReplayScope}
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
          form={resource.value.form}
          preview={resource.value.preview}
          retryPreview={retry}
          recoveryRejection={rejection}
          onRecoveryRejected={(message) => setRejectedRecovery({ key: storageKey, message })}
          repair={{
            teamId: project.teamId,
            ...(openAgents ? { openAgents } : {}),
            ...(openOrganization ? { openOrganization } : {}),
          }}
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
  preview,
  retryPreview,
  recoveryRejection,
  onRecoveryRejected,
  repair,
  navigate,
  onClose,
  draftKey,
  storageKey,
  legacyKey,
  durable,
  requestReplayScope,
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
  preview: FirstDispatchPreview | undefined;
  retryPreview: () => void;
  recoveryRejection: string | undefined;
  onRecoveryRejected: (message: string) => void;
  repair: Repair;
  navigate: ProductMountContext["navigate"];
  onClose: () => void;
  draftKey: string;
  storageKey: string;
  legacyKey: string | undefined;
  durable: boolean;
  requestReplayScope: string | undefined;
  mayLeave: () => boolean;
  beginSubmit: () => boolean;
  endSubmit: () => void;
}) {
  const t = useCopy();
  const files = useMemo(() => createWorkbenchFilesClient(projectId), [projectId]);
  const [restored] = useState(
    () =>
      pendingDispatches.read(storageKey, durable) ??
      (legacyKey ? pendingDispatches.read(legacyKey) : undefined),
  );
  const replayed = restored?.submission;
  const previousMaterials = source.resource.status === "ready" ? source.resource.value : undefined;
  const compatiblePreviousMaterials = previousMaterials
    ? compatibleHistory(previousMaterials, form.fields, workflow.version === originVersion)
    : [];
  const historicalIds = new Set(previousMaterials?.materials.map(({ materialId }) => materialId));
  const compatibleIds = new Set(compatiblePreviousMaterials.map(({ materialId }) => materialId));
  const incompatibleIds = new Set([...historicalIds].filter((id) => !compatibleIds.has(id)));
  const [draft] = useState<DispatchDraft>(() => {
    const previous = drafts.get(draftKey);
    const retainedInputs = new Map(
      previous?.unmatchedInputs.map((input) => [dispatchFieldKey(input.field), input]),
    );
    for (const field of previous?.fields ?? []) {
      retainedInputs.set(dispatchFieldKey(field), {
        field,
        value: previous?.values[field.id],
        materials: previous?.materials.get(field.id),
        configured: previous?.configured?.[field.id],
      });
    }
    const matchingInputs = new Map(
      form.fields.flatMap((field) => {
        const key = dispatchFieldKey(field);
        const retained = retainedInputs.get(key);
        retainedInputs.delete(key);
        return retained ? [[field.id, retained] as const] : [];
      }),
    );
    const { matching, newRequired } = matchDispatchFields(
      form.fields,
      previous ? [...matchingInputs.values()].map((input) => input.field) : form.fields,
    );
    const pending = replayed;
    const values = Object.fromEntries(
      form.fields.flatMap((field) => {
        const value = pending ? pending.input[field.id] : matchingInputs.get(field.id)?.value;
        return value === undefined ? [] : [[field.id, value]];
      }),
    );
    const matchingFiles = matching.filter((field) => field.kind === "file");
    const eligible = preview?.materials.map(({ materialId }) => materialId) ?? [];
    const canAutoAssign = form.fields.filter((field) => field.kind === "file").length === 1;
    const savedInput = pending && "draftRevision" in pending ? pending : undefined;
    // Direct navigation can bypass the locked version selector across several pending versions.
    const protectedIds = pendingMaterialIds(
      previous?.pendingKeys.filter((key) => key !== storageKey) ?? [],
    );
    const materials = new Map(
      form.fields
        .filter((field) => field.kind === "file")
        .map((field) => {
          const current = matchingInputs.get(field.id)?.materials;
          if (!restored && current) {
            for (const item of current.getState().items) {
              if (item.materialId && protectedIds.has(item.materialId))
                current.remove(item.localId);
            }
          }
          const staged = restored?.uploads[field.id];
          const primary = values[field.id];
          // Older submissions only identified the primary file. Replay the original payload, but
          // never rematch secondary IDs whose field is unknown.
          const legacy =
            primary &&
            !eligible.includes(primary) &&
            pending?.materialIds?.includes(primary) &&
            !staged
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
      pendingKeys: [
        ...new Set([
          ...(previous?.pendingKeys ?? []),
          storageKey,
          ...(legacyKey ? [legacyKey] : []),
        ]),
      ],
      fields: form.fields,
      values,
      materials,
      reusedIds: pending
        ? (pending.reuse?.materialIds ?? [])
        : (previous?.reusedIds ?? []).filter((id) => !incompatibleIds.has(id)),
      unmatchedInputs: [...retainedInputs.values()],
      ...(preview && {
        configuredEdited: previous?.configuredEdited ?? false,
        configured: Object.fromEntries(
          matchingFiles.map((field) => {
            const selected =
              restored?.configured?.[field.id] ??
              matchingInputs.get(field.id)?.configured ??
              (savedInput
                ? canAutoAssign
                  ? (savedInput.materialIds ?? [])
                  : [savedInput.input[field.id] ?? ""]
                : previous?.configured || !canAutoAssign
                  ? []
                  : eligible);
            return [field.id, selected.filter((id) => eligible.includes(id))] as const;
          }),
        ),
      }),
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
  function upload(item: MaterialsDraftUploadItem) {
    const protectedReplacement =
      item.previousMaterialId && pendingMaterialIds(draft.pendingKeys).has(item.previousMaterialId);
    return files.upload(protectedReplacement ? { ...item, previousMaterialId: undefined } : item);
  }
  const [locked, setLocked] = useState(Boolean(replayed));
  const first = !!preview;
  const loadActivity = useCallback(
    (signal: AbortSignal) =>
      first ? Promise.resolve(undefined) : productClient.projectActivity(projectId, signal),
    [first, projectId],
  );
  const activity = useResource(loadActivity);
  const [values, setValues] = useState(draft.values);
  const [reusedIds, setReusedIds] = useState(draft.reusedIds);
  const [configured, setConfigured] = useState(draft.configured ?? {});
  const hasCurrentVersion = versions.some(
    (version) => String(version.versionNumber) === workflow.version,
  );
  const unavailableSelections = reusedIds.filter((id) => !historicalIds.has(id));
  function saveDraft(update: Partial<DispatchDraft>) {
    drafts.set(draftKey, { ...(drafts.get(draftKey) ?? draft), ...update });
  }
  function updateValues(next: Record<string, string>) {
    saveDraft({ values: next });
    setValues(next);
  }
  function updateReusedIds(next: readonly string[]) {
    const compatible = next.filter((id) => !incompatibleIds.has(id));
    saveDraft({ reusedIds: compatible });
    setReusedIds(compatible);
  }
  function toggleMaterial(id: string, checked: boolean) {
    updateReusedIds(checked ? [...reusedIds, id] : reusedIds.filter((value) => value !== id));
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<
    | {
        message: string;
        revisionRequired?: boolean;
        stepId?: string;
        repair?: string;
      }
    | undefined
  >(() => (recoveryRejection ? { message: recoveryRejection } : undefined));
  const submission = useRef<DispatchSubmission>(replayed);
  const uncertain = useRef(Boolean(replayed));
  const request = useRef<AbortController>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  const dispatchOrigin = { version: originVersion, ...(taskId ? { taskId } : {}) };
  function switchVersion(version: string) {
    if (busy || locked || !versions.some((entry) => String(entry.versionNumber) === version))
      return;
    updateReusedIds(reusedIds);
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
        message:
          cause instanceof Error
            ? cause.message
            : t("无法开始修订，请重试。", "Could not start a revision. Try again."),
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
    const clearSubmission = () => {
      for (const key of new Set([storageKey, legacyKey])) {
        if (
          key &&
          pendingDispatches.read(key, durable)?.submission.requestId ===
            submission.current?.requestId
        ) {
          pendingDispatches.write(key, undefined, durable);
        }
      }
    };
    try {
      if (!submission.current) {
        await Promise.all([...materials.values()].map((controller) => controller.upload(upload)));
        if (controller.signal.aborted) return;
        const input = Object.fromEntries(
          Object.entries(values).filter(([id]) => form.fields.some((field) => field.id === id)),
        );
        const materialIds = new Set<string>();
        const fieldMaterialIds = new Map<string, readonly string[]>();
        const uploads = new Map<string, StagedMaterial[]>();
        if (reusedIds.length && !previousMaterials) throw new Error("请重新读取历史材料后重试。");
        const selected = reusedIds.filter((id) => !incompatibleIds.has(id));
        const historical = previousMaterials && historicalBindings(previousMaterials);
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
            const newIds = [
              ...staged.map(({ materialId }) => materialId),
              ...(configured[field.id] ?? []),
            ];
            const reused = historical?.get(field.id)?.filter((id) => selected.includes(id)) ?? [];
            const ids = [...new Set([...newIds, ...reused])];
            const historicalPrimary = previousMaterials?.fields[field.id];
            input[field.id] =
              newIds[0] ??
              (historicalPrimary && reused.includes(historicalPrimary)
                ? historicalPrimary
                : ids[0]) ??
              "";
            if (ids.length) fieldMaterialIds.set(field.id, ids);
            uploads.set(field.id, staged);
            for (const id of configured[field.id] ?? []) materialIds.add(id);
            for (const { materialId } of staged) materialIds.add(materialId);
          }
          if (field.required && !input[field.id]?.trim())
            throw new Error(`请填写「${field.label}」。`);
        }
        const payload = {
          input,
          ...(preview ? { draftRevision: preview.draftRevision } : {}),
          ...(materialIds.size ? { materialIds: [...materialIds] } : {}),
          ...(fieldMaterialIds.size
            ? { fieldMaterialIds: Object.fromEntries(fieldMaterialIds) }
            : {}),
          ...(taskId && selected.length ? { reuse: { taskId, materialIds: selected } } : {}),
        };
        const rejected = drafts.get(draftKey)?.rejected;
        const previous = rejected?.version === workflow.version ? rejected.submission : undefined;
        const requestId =
          previous &&
          JSON.stringify(payload) ===
            JSON.stringify({
              input: previous.input,
              ...("draftRevision" in previous ? { draftRevision: previous.draftRevision } : {}),
              ...(previous.materialIds && { materialIds: previous.materialIds }),
              ...(previous.fieldMaterialIds && { fieldMaterialIds: previous.fieldMaterialIds }),
              ...(previous.reuse && { reuse: previous.reuse }),
            })
            ? previous.requestId
            : SecureRandom.uuidV4Unsafe();
        submission.current = { ...payload, requestId };
        pendingDispatches.write(
          storageKey,
          {
            submission: submission.current,
            uploads: Object.fromEntries(uploads),
            ...(preview && { configured }),
          },
          durable,
        );
      } else if (
        restored &&
        legacyKey &&
        legacyKey !== storageKey &&
        pendingDispatches.read(legacyKey)?.submission.requestId === submission.current.requestId
      ) {
        pendingDispatches.write(storageKey, restored, durable);
      }
      setLocked(true);
      const receipt =
        "draftRevision" in submission.current
          ? await dispatchDraft(
              projectId,
              workflow.id,
              submission.current,
              controller.signal,
              requestReplayScope,
            )
          : await dispatchWorkflow(
              projectId,
              workflow.id,
              workflow.version,
              submission.current,
              controller.signal,
            );
      if (controller.signal.aborted) return;
      clearSubmission();
      const submittedIds = new Set(dispatchMaterialIds(submission.current));
      const releasedIds = new Set<string>();
      const release = async (materialId: string) => {
        if (submittedIds.has(materialId) || releasedIds.has(materialId)) return;
        const pendingKeys = new Set(draft.pendingKeys);
        for (const [key, retained] of drafts) {
          for (const pendingKey of retained.pendingKeys) pendingKeys.add(pendingKey);
          const controllers = [
            ...retained.materials.values(),
            ...(key === draftKey && retained.materials === materials
              ? []
              : retained.unmatchedInputs.flatMap(({ materials }) =>
                  materials ? [materials] : [],
                )),
          ];
          if (
            controllers.some((controller) =>
              controller.getState().items.some((item) => item.materialId === materialId),
            ) ||
            retained.reusedIds.includes(materialId) ||
            Object.values(retained.configured ?? {}).some((ids) => ids.includes(materialId))
          )
            return;
        }
        if (pendingMaterialIds(pendingKeys).has(materialId)) return;
        releasedIds.add(materialId);
        await files.remove(materialId);
      };
      for (const retained of new Set(
        draft.unmatchedInputs.flatMap(({ materials }) => (materials ? [materials] : [])),
      )) {
        const shared = [...drafts.entries()].some(
          ([key, other]) =>
            [...other.materials.values()].includes(retained) ||
            ((key !== draftKey || other.materials !== materials) &&
              other.unmatchedInputs.some((input) => input.materials === retained)),
        );
        if (!shared) void retained.releaseUploaded(release);
      }
      drafts.delete(draftKey);
      navigate({ page: "task", projectId, taskId: receipt.taskId });
    } catch (cause) {
      if (controller.signal.aborted) return;
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
      const status =
        cause && typeof cause === "object" && "status" in cause ? cause.status : undefined;
      const message =
        cause instanceof Error
          ? cause.message
          : t("派发失败，请重试。", "Dispatch failed. Try again.");
      if (
        submission.current &&
        (([400, 403, 404, 422].includes(Number(status)) &&
          (!uncertain.current || status === 422)) ||
          (first &&
            (code === "invalid_request" ||
              code === "dispatch.draft.changed" ||
              code === "dispatch.request.conflict")))
      ) {
        saveDraft({
          rejected:
            code === "dispatch.request.conflict"
              ? undefined
              : { version: workflow.version, submission: submission.current },
        });
        clearSubmission();
        submission.current = undefined;
        uncertain.current = false;
        setLocked(false);
        if (first && (preview?.confirmed || code === "dispatch.draft.changed")) {
          onRecoveryRejected(message);
          if (!preview?.confirmed) retryPreview();
        }
      } else if (submission.current) {
        uncertain.current = true;
      }
      if (code === "dispatch.material.unavailable" && taskId) source.retry();
      const details = typeof cause === "object" && cause !== null ? cause : {};
      setError({
        message,
        revisionRequired: !first && code === "dispatch.revision.required",
        ...("stepId" in details && typeof details.stepId === "string"
          ? { stepId: details.stepId }
          : {}),
        ...("repair" in details && typeof details.repair === "string"
          ? { repair: details.repair }
          : {}),
      });
    } finally {
      endSubmit();
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  function openDraftStep() {
    navigate({
      page: "workflow",
      projectId,
      workflowId: workflow.id,
      version: "draft",
      ...(originVersion === "draft" ? {} : { dispatchOrigin }),
      ...(error?.stepId ? { stepId: error.stepId } : {}),
    });
  }
  const sameVersion =
    activity.resource.status === "ready" && activity.resource.value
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
  const existingTasksLabel = t("同一版本的已有任务", "Existing tasks for this version");
  return (
    <>
      {preview ? (
        <section className="product-dispatch-tasks">
          <h3>
            {t("确认版本预览 · v{version}", "Version preview · v{version}", {
              version: preview.versionNumber,
            })}
          </h3>
          <p>{form.description}</p>
          <p>
            <strong>{t("交付物", "Deliverable")}</strong> · {preview.deliverable}
          </p>
          <ul>
            {preview.steps.map((step) => (
              <li key={step.id}>
                {step.title} · {step.owner} ·{" "}
                {step.mode === "execution" ? t("执行", "Execute") : t("人工必审", "Human review")}
              </li>
            ))}
          </ul>
          <h3>{t("结构校验", "Structure validation")}</h3>
          {preview.structureProblems.length ? (
            <ul role="alert">
              {preview.structureProblems.map(({ code, target, message }, index) => (
                <li key={JSON.stringify([code, target, index])}>{message}</li>
              ))}
            </ul>
          ) : (
            <p>{t("结构校验通过。", "Structure checks passed.")}</p>
          )}
          <p className="product-muted">
            {t(
              "运行校验将在确认并派发时执行。取消或校验不通过不会确认版本。",
              "Runtime checks run on submission. Canceling or failing validation does not confirm the version.",
            )}
          </p>
        </section>
      ) : (
        <p className="product-muted">
          {t(
            "使用{title} v{version}。每次填写本次输入，提交后创建独立任务。",
            "Use {title} v{version}. Each submission creates a separate task.",
            { title: form.title, version: workflow.version },
          )}
        </p>
      )}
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
                {preview && preview.materials.length > 0 && (
                  <div>
                    <p className="product-muted">
                      {t("工作流草稿材料", "Workflow draft materials")}
                    </p>
                    {preview.materials.map(({ materialId, name }) => (
                      <label key={materialId} className="product-dispatch-material-choice">
                        <input
                          type="checkbox"
                          disabled={busy || locked}
                          checked={configured[field.id]?.includes(materialId) ?? false}
                          onChange={(event) => {
                            const current = configured[field.id] ?? [];
                            const next = {
                              ...configured,
                              [field.id]: event.target.checked
                                ? [...current, materialId]
                                : current.filter((id) => id !== materialId),
                            };
                            setConfigured(next);
                            saveDraft({ configured: next, configuredEdited: true });
                          }}
                        />
                        <span>{name}</span>
                      </label>
                    ))}
                  </div>
                )}
                <MaterialsPanel
                  controller={materials.get(field.id)!}
                  label={`${field.label}${field.required ? " *" : ""}`}
                  onUpload={upload}
                  onRemoveUploaded={async (id) => {
                    if (!pendingMaterialIds(draft.pendingKeys).has(id)) await files.remove(id);
                  }}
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
        {draft.unmatchedInputs.some(hasRetainedInput) && (
          <details className="product-dispatch-tasks">
            <summary>{t("未匹配的原输入", "Unmatched original inputs")}</summary>
            <p className="product-muted">
              {t(
                "这些输入仅保留供回看，不会派发到当前版本。切回匹配的版本可恢复。",
                "These inputs are kept for review and are not sent to this version. Switch back to a matching version to restore them.",
              )}
            </p>
            {draft.unmatchedInputs.filter(hasRetainedInput).map((input) => (
              <section key={dispatchFieldKey(input.field)}>
                <h3>{input.field.label}</h3>
                {input.value && <p className="whitespace-pre-wrap">{input.value}</p>}
                {input.materials && (
                  <MaterialsPanel controller={input.materials} label={input.field.label} disabled />
                )}
                {input.configured?.map((materialId) => (
                  <p key={materialId}>
                    {preview?.materials.find((material) => material.materialId === materialId)
                      ?.name ?? materialId}
                  </p>
                ))}
              </section>
            ))}
          </details>
        )}
        {!first && (
          <section className="product-dispatch-tasks" aria-label={existingTasksLabel}>
            <h3>{existingTasksLabel}</h3>
            {activity.resource.status !== "ready" ? (
              <ResourceMessage resource={activity.resource} retry={activity.retry} />
            ) : sameVersion.length ? (
              <div className="product-dispatch-task-list">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">{t("任务", "Task")}</th>
                      <th scope="col">{t("状态", "Status")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sameVersion.map((task) => (
                      <tr key={task.id}>
                        <td>
                          <a
                            {...taskHint(task.id)}
                            href={routeHref({ page: "task", projectId, taskId: task.id })}
                            onClick={(event) => {
                              if (!mayLeave()) event.preventDefault();
                            }}
                          >
                            {taskDisplayTitle(task.title, task.id, t("任务", "Task"))}
                          </a>
                        </td>
                        <td>
                          <ProjectTaskStatus task={task} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="product-muted">
                {t("此版本尚无任务。", "No tasks for this version yet.")}
              </p>
            )}
          </section>
        )}
        {error && (
          <p role="alert" className="product-error">
            {error.message}
          </p>
        )}
        {first && error && !locked && (
          <div className="product-actions">
            {error.repair === "inputs" && (
              <button type="button" className="product-button" onClick={retryPreview}>
                {t("重试", "Retry")}
              </button>
            )}
            {error.repair === "agents" && repair.openAgents && (
              <button type="button" className="product-button" onClick={repair.openAgents}>
                {t("Agent 连接", "Agent connections")}
              </button>
            )}
            {error.repair === "organization" && repair.openOrganization && repair.teamId && (
              <button
                type="button"
                className="product-button"
                onClick={() => repair.openOrganization?.(repair.teamId!)}
              >
                {t("组织架构", "Organization")}
              </button>
            )}
            {error.repair === "project" && (
              <button
                type="button"
                className="product-button"
                onClick={() => navigate({ page: "settings", projectId })}
              >
                {t("项目设置", "Project settings")}
              </button>
            )}
            {(error.stepId || error.repair === "workflow") && (
              <button type="button" className="product-button" onClick={openDraftStep}>
                {error.stepId
                  ? t("返回编辑此步骤", "Edit this step")
                  : t("返回编辑工作流", "Back to workflow editor")}
              </button>
            )}
          </div>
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
            {!first && (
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
            )}
            {emptyHistory && (
              <span className="product-dispatch-history-note">
                {t("此版本没有可复用的历史材料。", "This version has no reusable materials.")}
              </span>
            )}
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
                  : first
                    ? t("确认并派发", "Confirm and dispatch")
                    : t("派发并运行", "Dispatch and run")}
            </button>
          </div>
        </footer>
      </form>
    </>
  );
}
