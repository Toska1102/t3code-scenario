import { useEffect, useRef, useState } from "react";
import { workbenchFetch } from "../http";
import { useCopy } from "../i18n/LanguageProvider";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { createWorkflowHttpClient } from "../workflows/workflowHttpClient";
import { mountWorkflowEditor } from "../workflows/mountWorkflowEditor";
import { browserAgentGateway } from "./agentClient";
import { WorkflowComposer } from "./ProjectDetail";
import { routeHref, type DispatchOrigin } from "./productRoutes";
import { startWorkflowRevision } from "./workflowRevision";
import type { ProductMounts, WorkflowLink } from "./productMounts";
import { ManualDispatch } from "./ManualDispatch";

const createWorkflow: NonNullable<ProductMounts["createWorkflow"]> = async ({
  projectId,
  prompt,
  attachments,
  submissionKey,
}) => {
  const files = createWorkbenchFilesClient(projectId);
  const materials = [];
  for (const [index, file] of attachments.entries()) {
    const reference = await files.upload({
      localId: `${submissionKey}-${index}`,
      file,
      name: file.name,
      status: "ready",
    });
    materials.push({ id: reference.materialId, fileName: reference.name });
  }
  const result = await createWorkflowHttpClient(projectId, {
    fetch: workbenchFetch,
    submissionKey,
  }).createWorkflowDraft({ description: prompt, materials });
  if (!result.ok) throw new Error(result.problems.map((problem) => problem.message).join("\n"));
  return { id: result.value.id, version: "draft" };
};

function WorkflowEditor(props: {
  projectId: string;
  workflow: WorkflowLink;
  dispatchOrigin?: DispatchOrigin;
  openAgents: () => void;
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
  dispatchOrigin,
  openAgents,
  onRetry,
}: {
  projectId: string;
  workflow: WorkflowLink;
  dispatchOrigin?: DispatchOrigin;
  openAgents: () => void;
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
  const [error, setError] = useState("");
  const originVersion = dispatchOrigin?.version;
  const originTaskId = dispatchOrigin?.taskId;
  useEffect(() => {
    let active = true;
    let editor: ReturnType<typeof mountWorkflowEditor> | undefined;
    const client = createWorkflowHttpClient(projectId, { fetch: workbenchFetch });
    async function open() {
      const [snapshot, catalog] = await Promise.all([
        client.loadEditor(workflow.id),
        browserAgentGateway.getSnapshot(),
      ]);
      const pinned =
        workflow.version === "draft"
          ? undefined
          : await client.getVersion(workflow.id, Number(workflow.version));
      if (!active || !container.current) return;
      let editable =
        !pinned ||
        (snapshot.draft.status === "confirmed" &&
          snapshot.draft.lastConfirmedVersionNumber === pinned.versionNumber);
      let dispatching = false;
      function requireEditable() {
        if (!editable) throw new Error("请先从历史版本开始修订，再保存或确认。");
      }
      const operations = {
        ...client,
        saveDraft: (draft: typeof snapshot.draft) => {
          requireEditable();
          return client.saveDraft(draft);
        },
        confirmDraft: (draft: typeof snapshot.draft) => {
          requireEditable();
          return client.confirmDraft(draft);
        },
        startRevision: async (id: string, version: number) => {
          const draft = await startWorkflowRevision(client, id, version);
          editable = true;
          return draft;
        },
      };
      const draft = pinned
        ? {
            ...snapshot.draft,
            ...pinned,
            status: "confirmed" as const,
            baseVersionNumber: pinned.versionNumber,
            lastConfirmedVersionNumber: pinned.versionNumber,
          }
        : snapshot.draft;
      editor = mountWorkflowEditor({
        container: container.current,
        showNavigation: false,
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
          window.location.hash = routeHref({ page: "project", projectId });
        },
        onContinueDispatch: (current, version) => {
          if (dispatching) return;
          dispatching = true;
          if (container.current) container.current.inert = true;
          async function continueDispatch() {
            const confirmed =
              version ??
              (await operations.confirmDraft(current).then((result) => {
                if (!result.ok)
                  throw new Error(result.problems.map((problem) => problem.message).join("\n"));
                return result.value;
              }));
            if (!confirmed) throw new Error("尚未生成已确认版本，请重新读取工作流。");
            if (active)
              window.location.hash = routeHref({
                page: "dispatch",
                projectId,
                workflowId: current.id,
                version: String(confirmed.versionNumber),
                ...(originVersion
                  ? {
                      dispatchOrigin: {
                        version: originVersion,
                        ...(originTaskId ? { taskId: originTaskId } : {}),
                      },
                    }
                  : {}),
              });
          }
          void continueDispatch()
            .catch((cause: unknown) => {
              if (active)
                setError(cause instanceof Error ? cause.message : "无法确认工作流，请重试。");
            })
            .finally(() => {
              dispatching = false;
              if (active && container.current) container.current.inert = false;
            });
        },
      });
      editorRef.current = editor;
    }
    void open().catch((cause) => {
      if (active) setError(cause instanceof Error ? cause.message : "无法读取工作流");
    });
    return () => {
      active = false;
      editor?.destroy();
      editorRef.current = undefined;
    };
  }, [projectId, workflow.id, workflow.version, originVersion, originTaskId, openAgents]);
  return (
    <>
      <div ref={container} />
      {error && (
        <section role="alert">
          {error} <button onClick={onRetry}>{t("重试", "Retry")}</button>
        </section>
      )}
    </>
  );
}

export function workflowMounts(openAgents: () => void): ProductMounts {
  return {
    createWorkflow,
    renderDispatch: (context) => <ManualDispatch {...context} />,
    renderNewWorkflow: ({ project }) => (
      <WorkflowComposer
        projectId={project.id}
        projectName={project.name}
        mounts={{ createWorkflow }}
      />
    ),
    renderWorkflow: ({ project, workflow, dispatchOrigin }) => (
      <WorkflowEditor
        projectId={project.id}
        workflow={workflow}
        openAgents={openAgents}
        {...(dispatchOrigin ? { dispatchOrigin } : {})}
      />
    ),
  };
}
