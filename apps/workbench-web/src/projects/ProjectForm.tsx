import { useState, type FormEvent } from "react";
import { useCopy } from "../i18n/LanguageProvider";

import type { Project, Team } from "./productClient";
import { productClient } from "./productClient";
import { useUnsavedChanges } from "./useUnsavedChanges";

export function ProjectForm({
  project,
  teams,
  initialTeamId,
  cancelHref,
  onSaved,
}: {
  project?: Project | undefined;
  teams: Team[];
  initialTeamId: string | null;
  cancelHref: string;
  onSaved: (project: Project) => void;
}) {
  const t = useCopy();
  const [name, setName] = useState(project?.name ?? "");
  const [teamId, setTeamId] = useState(project?.teamId ?? initialTeamId ?? "");
  const [directory, setDirectory] = useState(project?.workDirectory ?? "");
  // @effect-diagnostics-next-line cryptoRandomUUID:off -- The browser creates one idempotency key per form submission.
  const [requestId] = useState(() => crypto.randomUUID());
  const [savedId, setSavedId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const dirty =
    name !== (project?.name ?? "") ||
    teamId !== (project?.teamId ?? initialTeamId ?? "") ||
    directory !== (project?.workDirectory ?? "");
  const teamChanged = project !== undefined && (teamId || null) !== project.teamId;
  const directoryChanged =
    project !== undefined && (directory.trim() || null) !== project.workDirectory;
  useUnsavedChanges(dirty && !savedId);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(undefined);
    let confirmedId = savedId;
    try {
      if (!confirmedId) {
        const input = {
          name: name.trim(),
          teamId: teamId || null,
          workDirectory: directory.trim() || null,
        };
        const result = project
          ? await productClient.updateProject(project.id, input)
          : await productClient.createProject({ requestId, ...input });
        confirmedId = result.id;
        setSavedId(result.id);
      }
      onSaved(await productClient.project(confirmedId));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "保存失败，请重试。";
      setError(confirmedId ? `项目已保存，但重新读取失败。重试只会重新读取。${message}` : message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="product-settings">
      <form className="product-card product-project-form" onSubmit={save}>
        <h1>{project ? t("编辑项目", "Edit project") : t("新建项目", "New project")}</h1>
        <p className="product-muted">
          {t(
            "先为这组工作命名。团队和目录可以在需要时再选。",
            "Name this project. You can choose a team and directory later.",
          )}
        </p>
        <fieldset disabled={busy || Boolean(savedId)}>
          <label>
            {t("项目名称 *", "Project name *")}
            <input
              name="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              autoFocus
            />
          </label>
          <label>
            {t("团队 · 可稍后选择", "Team · optional")}
            <select
              name="teamId"
              value={teamId}
              onChange={(event) => setTeamId(event.target.value)}
            >
              <option value="">{t("暂不选择团队", "No team")}</option>
              {project?.teamId && !teams.some((team) => team.id === project.teamId) && (
                <option value={project.teamId}>
                  {t("当前团队（暂不可用）", "Current team (unavailable)")}
                </option>
              )}
              {teams.map((team) => (
                <option key={team.id} value={team.id}>
                  {team.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("本地工作目录 · 可选", "Local working directory · optional")}
            <input
              name="workDirectory"
              value={directory}
              placeholder={t("暂未设置，例如 ~/work/recruiting", "For example, ~/work/recruiting")}
              onChange={(event) => setDirectory(event.target.value)}
            />
            <span className="product-field-hint">
              {t(
                "流程需要读写本地文件时再设置。",
                "Set a directory when workflows need to read or write local files.",
              )}
            </span>
          </label>
        </fieldset>
        {(teamChanged || directoryChanged) && (
          <div className="product-field-hint" role="status">
            {teamChanged && (
              <p>
                {teamId
                  ? t(
                      "后续派发将按新团队的组织架构、岗位绑定和评审规则校验。若现有流程不兼容，请修订并重新确认。",
                      "Future dispatches will be validated against the new team's organization, role bindings, and review rules. Revise and reconfirm any incompatible workflows.",
                    )
                  : t("再次派发前须选择团队。", "Choose a team before dispatching again.")}
              </p>
            )}
            {directoryChanged && (
              <p>
                {directory.trim()
                  ? t(
                      "后续派发将使用新的本地工作目录。",
                      "Future dispatches will use the new local working directory.",
                    )
                  : t(
                      "需要本地文件的流程须先设置工作目录才能派发。",
                      "Set a working directory before dispatching workflows that need local files.",
                    )}
              </p>
            )}
            <p>
              {t("已派发任务保留其运行快照。", "Dispatched tasks keep their execution snapshots.")}
            </p>
          </div>
        )}
        {error && (
          <p className="product-error" role="alert">
            {error}
          </p>
        )}
        <footer className="product-actions">
          <a
            className="product-button"
            href={cancelHref}
            onClick={(event) => {
              if (busy) event.preventDefault();
            }}
          >
            {t("取消", "Cancel")}
          </a>
          <button
            className="product-button product-primary"
            type="submit"
            disabled={busy || !name.trim()}
          >
            {busy ? t("保存中…", "Saving…") : savedId ? t("重新读取", "Reload") : t("保存", "Save")}
          </button>
        </footer>
      </form>
    </main>
  );
}
