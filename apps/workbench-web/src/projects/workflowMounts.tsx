import { useEffect, useRef, useState } from "react";
import { workbenchFetch } from "../http";
import { useCopy } from "../i18n/LanguageProvider";
import { LocalizedError } from "../i18n/copy";
import { createWorkflowHttpClient } from "../workflows/workflowHttpClient";
import { mountWorkflowEditor } from "../workflows/mountWorkflowEditor";
import { browserAgentGateway } from "./agentClient";
import { WorkflowComposer } from "./ProjectDetail";
import { routeHref, type DispatchOrigin } from "./productRoutes";
import { startWorkflowRevision } from "./workflowRevision";
import type { ProductIdentity, ProductMounts, WorkflowLink } from "./productMounts";
import { ManualDispatch } from "./ManualDispatch";
import { hasPendingFirstDispatch } from "./pendingDispatch";
import { guardUnsavedChanges } from "./useUnsavedChanges";
import { workflowReplayIdentity } from "./workflowReplay";

const createWorkflow: NonNullable<ProductMounts["createWorkflow"]> = async (
  { projectId, prompt, materials, submissionKey },
  requestReplayScope,
) => {
  const result = await createWorkflowHttpClient(projectId, {
    fetch: workbenchFetch,
    submissionKey,
    requestReplayScope,
  }).createWorkflowDraft({ description: prompt, materials: [...materials] });
  return result.ok ? { ok: true, value: { id: result.value.id, version: "draft" } } : result;
};

function WorkflowEditor(props: {
  projectId: string;
  workflow: WorkflowLink;
  identity: ProductIdentity;
  dispatchOrigin?: DispatchOrigin;
  openAgents: () => void;
  stepId?: string;
}) {
  const [attempt, setAttempt] = useState(0);
  return (
    <WorkflowEditorSession
      key={JSON.stringify([props.projectId, props.workflow, attempt])}
      {...props}
      onRetry={() => setAttempt((value) => value + 1)}
    />
  );
}

function WorkflowEditorSession({
  projectId,
  workflow,
  identity,
  dispatchOrigin,
  openAgents,
  stepId,
  onRetry,
}: {
  projectId: string;
  workflow: WorkflowLink;
  identity: ProductIdentity;
  dispatchOrigin?: DispatchOrigin;
  openAgents: () => void;
  stepId?: string;
  onRetry: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const editorRef = useRef<ReturnType<typeof mountWorkflowEditor> | undefined>(undefined);
  const t = useCopy();
  const translateRef = useRef(t);
  useEffect(() => {
    translateRef.current = t;
    editorRef.current?.setTranslate(t);
  }, [t]);
  const [error, setError] = useState<string | LocalizedError>();
  const originVersion = dispatchOrigin?.version;
  const originTaskId = dispatchOrigin?.taskId;
  useEffect(() => {
    let active = true;
    let editor: ReturnType<typeof mountWorkflowEditor> | undefined;
    const stopGuard = guardUnsavedChanges(
      () => editor?.controller.getState().dirty ?? false,
      () =>
        translateRef.current(
          "有未保存的修改，离开将丢失这些修改。确定离开吗？",
          "You have unsaved changes. Leave and discard them?",
        ),
    );
    const client = createWorkflowHttpClient(projectId, { fetch: workbenchFetch });
    async function open() {
      const [snapshot, catalog] = await Promise.all([
        client.loadEditor(workflow.id),
        browserAgentGateway.getSnapshot(),
      ]);
      const versionNumber =
        workflow.version === "draft"
          ? snapshot.draft.status === "confirmed"
            ? snapshot.draft.lastConfirmedVersionNumber
            : null
          : Number(workflow.version);
      const pinned =
        versionNumber === null ? undefined : await client.getVersion(workflow.id, versionNumber);
      if (!active || !container.current) return;
      let dispatching = false;
      const operations = {
        ...client,
        startRevision: (id: string, version: number) =>
          startWorkflowRevision(client, id, version, (...args) => translateRef.current(...args)),
      };
      const origin = originVersion
        ? {
            dispatchOrigin: {
              version: originVersion,
              ...(originTaskId ? { taskId: originTaskId } : {}),
            },
          }
        : {};
      const draft = pinned
        ? {
            ...snapshot.draft,
            ...pinned,
            memberIds: pinned.memberIds ?? [...new Set(pinned.steps.map((step) => step.ownerId))],
            status: "confirmed" as const,
            baseVersionNumber: pinned.versionNumber,
            lastConfirmedVersionNumber: pinned.versionNumber,
          }
        : snapshot.draft;
      editor = mountWorkflowEditor({
        container: container.current,
        showNavigation: false,
        navigationGuarded: true,
        translate: translateRef.current,
        draft,
        versions: pinned
          ? [pinned, ...snapshot.versions.filter((v) => v.versionNumber !== pinned.versionNumber)]
          : snapshot.versions,
        teamGraph: pinned?.teamGraph ?? snapshot.teamGraph,
        project: { teamName: snapshot.teamGraph.teamName, pageName: snapshot.project.name },
        agentSummary: { total: catalog.totalCount, available: catalog.availableCount },
        operations,
        onOpenAgentConnections: openAgents,
        onBackToProject: () => {
          const state = editor?.controller.getState();
          const version =
            state?.draft.status === "confirmed" && state.confirmedVersion
              ? String(state.confirmedVersion.versionNumber)
              : "draft";
          window.location.hash = routeHref({
            page: "project",
            projectId,
            workflowSelection: { id: workflow.id, version },
          });
        },
        onViewVersion: (version) => {
          window.location.hash = routeHref({
            page: "workflow",
            projectId,
            workflowId: workflow.id,
            version: String(version),
            ...origin,
          });
        },
        ...(workflow.version === "draft"
          ? {}
          : {
              onRevisionStarted: () => {
                if (!active) return;
                window.location.hash = routeHref({
                  page: "workflow",
                  projectId,
                  workflowId: workflow.id,
                  version: "draft",
                  ...origin,
                });
              },
            }),
        onContinueDispatch: (current, version) => {
          if (dispatching) return;
          dispatching = true;
          if (container.current) container.current.inert = true;
          async function continueDispatch() {
            if (!version && editor?.controller.getState().dirty) {
              if (!(await editor.controller.saveDraft())) return;
            }
            const saved = editor?.controller.getState().draft ?? current;
            const recoveringFirstDispatch =
              workflow.version === "draft" &&
              hasPendingFirstDispatch(identity, projectId, current.id);
            const targetVersion = recoveringFirstDispatch
              ? null
              : (version?.versionNumber ??
                (saved.status === "confirmed" ? saved.lastConfirmedVersionNumber : null));
            if (active)
              window.location.hash = routeHref({
                page: "dispatch",
                projectId,
                workflowId: current.id,
                version: targetVersion === null ? "draft" : String(targetVersion),
                ...origin,
              });
          }
          void continueDispatch()
            .catch((cause: unknown) => {
              if (active)
                setError(
                  LocalizedError.from(cause, (t) =>
                    t("无法打开派发表单，请重试。", "Could not open the dispatch form. Try again."),
                  ),
                );
            })
            .finally(() => {
              dispatching = false;
              if (active && container.current) container.current.inert = false;
            });
        },
      });
      if (stepId && draft.steps.some((step) => step.id === stepId))
        editor.controller.selectStep(stepId);
      editorRef.current = editor;
    }
    void open().catch((cause) => {
      if (active)
        setError(
          LocalizedError.from(cause, (t) => t("无法读取工作流", "Could not load the workflow")),
        );
    });
    return () => {
      active = false;
      stopGuard();
      editor?.destroy();
      editorRef.current = undefined;
    };
  }, [
    identity,
    projectId,
    workflow.id,
    workflow.version,
    originVersion,
    originTaskId,
    openAgents,
    stepId,
  ]);
  return (
    <>
      <div ref={container} />
      {error && (
        <section role="alert">
          {error instanceof LocalizedError ? error.messageFor(t) : error}{" "}
          <button onClick={onRetry}>{t("重试", "Retry")}</button>
        </section>
      )}
    </>
  );
}

export function workflowMounts(
  openAgents: () => void,
  openOrganization?: (teamId: string) => void,
): ProductMounts {
  return {
    createWorkflow,
    reviseWorkflow: async (projectId, workflow, t) => {
      await startWorkflowRevision(
        createWorkflowHttpClient(projectId, { fetch: workbenchFetch }),
        workflow.id,
        Number(workflow.version),
        t,
      );
    },
    renderDispatch: (context) => (
      <ManualDispatch
        {...context}
        openAgents={openAgents}
        {...(openOrganization ? { openOrganization } : {})}
      />
    ),
    renderNewWorkflow: ({ project, identity }) => {
      const replayIdentity = workflowReplayIdentity(identity);
      const composerKey = `workbench:workflow-creation:${JSON.stringify([replayIdentity, project.id])}`;
      return (
        <WorkflowComposer
          key={composerKey}
          composerKey={composerKey}
          durable={replayIdentity !== undefined}
          projectId={project.id}
          projectName={project.name}
          mounts={{ createWorkflow: (input) => createWorkflow(input, identity.requestReplayScope) }}
        />
      );
    },
    renderWorkflow: ({ project, workflow, identity, dispatchOrigin, stepId }) => (
      <WorkflowEditor
        projectId={project.id}
        workflow={workflow}
        identity={identity}
        openAgents={openAgents}
        {...(stepId ? { stepId } : {})}
        {...(dispatchOrigin ? { dispatchOrigin } : {})}
      />
    ),
  };
}
