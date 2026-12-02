export interface GoalDraft {
  readonly goal: string;
  readonly audience?: string | undefined;
  readonly materialScope?: string | undefined;
  readonly deliverable?: string | undefined;
  readonly acceptance?: string | undefined;
}

const labels = [
  ["audience", "Audience"],
  ["materialScope", "Material scope"],
  ["deliverable", "Deliverable"],
  ["acceptance", "Acceptance criteria"],
] as const;

/** The goal text planned, pinned in the plan version, and sent to every role. */
export function goalDraftText(draft: GoalDraft) {
  return [
    draft.goal.trim(),
    ...labels.flatMap(([field, label]) => {
      const value = draft[field]?.trim();
      return value ? [`${label}: ${value}`] : [];
    }),
  ].join("\n\n");
}

export type GoalStartRefusal = {
  readonly code: "plan_version_stale" | "organization_changed";
  readonly message: string;
  readonly currentPlanVersionId?: string;
};

export function goalStartRefusal(
  preview: {
    readonly status: string;
    readonly planVersionId: string | undefined;
    readonly organization: { readonly teamId: string; readonly revision: number } | undefined;
  },
  planVersionId: string,
  live: { readonly teamId: string; readonly revision: number },
): GoalStartRefusal | undefined {
  const current = preview.status === "awaiting_start" ? preview.planVersionId : undefined;
  if (current !== planVersionId)
    return {
      code: "plan_version_stale",
      message: current
        ? "你确认的预览已不是当前版本。请查看当前预览后再确认。"
        : "草稿已修改或预览尚未生成，你确认的预览已失效。请生成新的预览。",
      ...(current && { currentPlanVersionId: current }),
    };
  const pinned = preview.organization;
  if (pinned?.teamId !== live.teamId || pinned.revision !== live.revision)
    return {
      code: "organization_changed",
      message: `预览基于组织修订 ${pinned?.revision ?? "?"}，当前组织修订为 ${live.revision}。请重新生成预览后再确认。`,
      currentPlanVersionId: current,
    };
}
