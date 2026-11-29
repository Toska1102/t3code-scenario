import { useEffect, useRef, useState } from "react";
import { workbenchFetch } from "../http";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { createWorkflowHttpClient } from "../workflows/workflowHttpClient";
import { mountWorkflowEditor } from "../workflows/mountWorkflowEditor";
import { browserAgentGateway } from "./agentClient";
import { WorkflowComposer } from "./ProjectDetail";
import { routeHref } from "./productRoutes";
import type { ProductMounts, WorkflowLink } from "./productMounts";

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

function WorkflowEditor({
  projectId,
  workflow,
  openAgents,
}: {
  projectId: string;
  workflow: WorkflowLink;
  openAgents: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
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
          const current = await client.loadDraft(id);
          if (
            current.status === "draft" &&
            !window.confirm(
              `从 v${version} 开始修订会替换已保存的草稿「${current.name}」。确定继续吗？`,
            )
          ) {
            throw new Error("已保留当前草稿。");
          }
          const draft = await client.startRevision(id, version);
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
          window.location.hash = routeHref({
            page: "dispatch",
            projectId,
            workflowId: current.id,
            version: String(version?.versionNumber ?? "draft"),
          });
        },
      });
    }
    void open().catch((cause) => {
      if (active) setError(cause instanceof Error ? cause.message : "无法读取工作流");
    });
    return () => {
      active = false;
      editor?.destroy();
    };
  }, [projectId, workflow.id, workflow.version, openAgents]);
  return (
    <>
      <div ref={container} />
      {error && (
        <section role="alert">
          {error} <button onClick={() => window.location.reload()}>重试</button>
        </section>
      )}
    </>
  );
}

export function workflowMounts(openAgents: () => void): ProductMounts {
  return {
    createWorkflow,
    renderNewWorkflow: ({ project }) => (
      <WorkflowComposer
        projectId={project.id}
        projectName={project.name}
        mounts={{ createWorkflow }}
      />
    ),
    renderWorkflow: ({ project, workflow }) => (
      <WorkflowEditor projectId={project.id} workflow={workflow} openAgents={openAgents} />
    ),
  };
}
