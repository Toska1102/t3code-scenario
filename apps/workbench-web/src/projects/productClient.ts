import {
  type SubmitWorkbenchRoleChat,
  WorkbenchProjectChat,
  WorkbenchRoleChatReceipt,
  WorkbenchRoleChatRoles,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { workbenchFetch } from "../http";
import type { ConfigurationImpact } from "@t3tools/contracts/workbenchOrganization";

export interface Team {
  id: string;
  name: string;
  description: string | null;
}

export interface Project {
  id: string;
  teamId: string | null;
  name: string;
  workDirectory: string | null;
}

export interface ProductSummary {
  teams: number;
  projects: number;
  tasks: number;
}

export async function readResponse<Body>(response: Response): Promise<Body> {
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = body && typeof body === "object" && "error" in body ? body.error : null;
    const code =
      error && typeof error === "object" && "code" in error ? String(error.code) : "http_error";
    const message =
      error && typeof error === "object" && "message" in error
        ? String(error.message)
        : response.status === 401
          ? "登录已失效，请重新连接工作台。"
          : response.status === 403
            ? "当前会话没有执行此操作的权限。"
            : response.status === 404
              ? "此资源不存在，或服务尚未接入。"
              : `请求失败（HTTP ${response.status}），请重试。`;
    const details = error && typeof error === "object" ? error : {};
    throw Object.assign(new Error(message), {
      status: response.status,
      code,
      ...("stepId" in details && typeof details.stepId === "string"
        ? { stepId: details.stepId }
        : {}),
      ...("repair" in details && typeof details.repair === "string"
        ? { repair: details.repair }
        : {}),
    });
  }
  if (body === null) throw new Error("服务返回了无法读取的数据，请重试。");
  return body as Body;
}

const decodeProjectChat = Schema.decodeUnknownSync(WorkbenchProjectChat);

export function createProductClient(transport: typeof fetch = workbenchFetch) {
  function send(path: string, options?: RequestInit) {
    return transport(`/api/workbench${path}`, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
    });
  }
  async function request<Body>(path: string, options?: RequestInit): Promise<Body> {
    return readResponse<Body>(await send(path, options));
  }
  async function remove(path: string): Promise<void> {
    const response = await send(path, { method: "DELETE" });
    if (response.status !== 204) await readResponse(response);
  }
  return {
    workflowRuntime: (signal: AbortSignal) =>
      request<{ workflowsEnabled: boolean }>("/workflow-runtime", { signal }),
    enableWorkflowRuntime: () =>
      request<{ workflowsEnabled: boolean }>("/workflow-runtime/enable", { method: "POST" }),
    teams: (signal?: AbortSignal) =>
      request<{ teams: Team[] }>("/teams", { signal: signal ?? null }),
    projects: (scope: { teamId?: string; unassigned?: boolean } = {}, signal?: AbortSignal) => {
      const query =
        scope.teamId !== undefined
          ? `?teamId=${encodeURIComponent(scope.teamId)}`
          : scope.unassigned
            ? "?unassigned=true"
            : "";
      return request<{ projects: (Project & { taskCount: number; workflowCount: number })[] }>(
        `/projects${query}`,
        { signal: signal ?? null },
      );
    },
    project: (id: string, signal?: AbortSignal) =>
      request<Project>(`/projects/${encodeURIComponent(id)}`, { signal: signal ?? null }),
    projectChat: (
      id: string,
      signal: AbortSignal,
      cursor?: { before: number } | { after: number },
    ) => {
      const page = cursor
        ? `?${"before" in cursor ? `before=${cursor.before}` : `after=${cursor.after}`}`
        : "";
      return request<unknown>(`/projects/${encodeURIComponent(id)}/chat${page}`, { signal }).then(
        decodeProjectChat,
      );
    },
    projectChatRoles: (
      projectId: string,
      kind: SubmitWorkbenchRoleChat["kind"],
      signal: AbortSignal,
    ) =>
      request<unknown>(
        `/projects/${encodeURIComponent(projectId)}/chat/roles${kind === "feedback" ? "?kind=feedback" : ""}`,
        { signal },
      ).then(Schema.decodeUnknownSync(WorkbenchRoleChatRoles)),
    submitRoleChat: (projectId: string, input: SubmitWorkbenchRoleChat) =>
      request<unknown>(`/projects/${encodeURIComponent(projectId)}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }).then(Schema.decodeUnknownSync(WorkbenchRoleChatReceipt)),
    projectActivity: (id: string, signal?: AbortSignal) =>
      request<
        import("../../../../packages/workbench-contracts/src/projectActivity").ProjectActivity
      >(`/projects/${encodeURIComponent(id)}/activity`, { signal: signal ?? null }),
    summary: (signal?: AbortSignal) =>
      request<ProductSummary>("/summary", { signal: signal ?? null }),
    createProject: (input: Omit<Project, "id"> & { requestId: string }) =>
      request<Project>("/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    updateProject: (id: string, input: Omit<Project, "id">) =>
      request<Project>(`/projects/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    createTeam: (input: { requestId: string; name: string; description: string | null }) =>
      request<Team>("/teams", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    deleteTeam: (id: string) => remove(`/teams/${encodeURIComponent(id)}`),
    deleteProject: (id: string) => remove(`/projects/${encodeURIComponent(id)}`),
    deleteTask: (projectId: string, kind: "goal" | "manual", taskId: string) =>
      remove(
        `/projects/${encodeURIComponent(projectId)}/${kind === "goal" ? "goals" : "tasks"}/${encodeURIComponent(taskId)}`,
      ),
    organizationPeople: (teamId: string, signal?: AbortSignal) =>
      request<{ people: { id: string; name: string }[] }>(
        `/teams/${encodeURIComponent(teamId)}/organization/people`,
        { signal: signal ?? null },
      ),
    organization: (teamId: string, signal?: AbortSignal) =>
      request<StoredOrganization>(`/teams/${encodeURIComponent(teamId)}/organization`, {
        signal: signal ?? null,
      }),
    organizationImpact: (teamId: string, signal?: AbortSignal) =>
      request<ConfigurationImpact>(`/teams/${encodeURIComponent(teamId)}/organization/impact`, {
        signal: signal ?? null,
      }),
    agentImpact: (target: { instanceId: string; modelId?: string }) => {
      const query = new URLSearchParams({ instanceId: target.instanceId });
      if (target.modelId !== undefined) query.set("modelId", target.modelId);
      return request<ConfigurationImpact>(`/configuration-impact?${query}`);
    },
    saveOrganization: (teamId: string, input: SaveOrganizationPayload) =>
      request<{ revision: number }>(`/teams/${encodeURIComponent(teamId)}/organization`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
  };
}

export const productClient = createProductClient();
import type { SaveOrganizationPayload } from "../../features/teams/organization";
import type { StoredOrganization } from "../../../../packages/workbench-core/src/teams/organization/SaveOrganization";
