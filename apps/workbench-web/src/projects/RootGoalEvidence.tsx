import { useCallback, useState } from "react";
import { WorkbenchGoalHandoffPreview } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useCopy } from "../i18n/LanguageProvider";
import { GoalMarkdown } from "./GoalMarkdown";
import { rootGoalClient } from "./rootGoalClient";
import { useResource } from "./useResource";
import { routeHref } from "./productRoutes";

export const isGoalHandoff = Schema.is(WorkbenchGoalHandoffPreview);

export function RootGoalEvidence({
  projectId,
  taskId,
  stepId,
  handoff,
  historicalAttempt,
  roundId,
  onSelectStep,
}: {
  projectId: string;
  taskId: string;
  stepId: string;
  handoff: typeof WorkbenchGoalHandoffPreview.Type;
  historicalAttempt?: number | undefined;
  roundId?: string | undefined;
  onSelectStep?: (stepId: string) => void;
}) {
  const t = useCopy();
  const [selected, setSelected] = useState<number>();
  const reference = selected === undefined ? undefined : handoff.evidence[selected]?.reference;
  const load = useCallback(
    (signal: AbortSignal) =>
      reference
        ? rootGoalClient.readEvidence(
            projectId,
            taskId,
            reference,
            signal,
            historicalAttempt === undefined ? undefined : { stepId, attempt: historicalAttempt },
          )
        : Promise.resolve(undefined),
    [projectId, taskId, stepId, historicalAttempt, reference],
  );
  const { resource } = useResource(load);
  const label = t("证据引用", "Evidence citations");
  return (
    <section className="root-goal-section" aria-label={label}>
      <h3>{label}</h3>
      {handoff.recoveredFromAttempt !== undefined && (
        <p className="product-muted">
          {t("证据重新绑定自第 {attempt} 次尝试", "Evidence rebound from attempt {attempt}", {
            attempt: handoff.recoveredFromAttempt,
          })}
        </p>
      )}
      <ol className="grid gap-2">
        {handoff.evidence.map(({ stance, reference }, index) => {
          const number = index + 1;
          return (
            <li key={number}>
              <button
                type="button"
                className="product-button"
                aria-expanded={selected === index}
                onClick={() => setSelected(selected === index ? undefined : index)}
              >
                {number}.{" "}
                {stance === "opposes"
                  ? t("反证", "Counterevidence")
                  : t("支持证据", "Supporting evidence")}
                {reference.blockId && ` · ${reference.blockId}`}
              </button>
              {selected === index && (
                <div className="mt-2 min-w-0 break-words">
                  <p className="product-muted">
                    {t("{step} · 第 {attempt} 次尝试", "{step} · Attempt {attempt}", {
                      step: reference.stepId,
                      attempt: reference.attempt,
                    })}
                    {reference.blockId && ` · ${reference.blockId}`} · [{reference.start},{" "}
                    {reference.end})
                  </p>
                  {resource.status === "loading" && (
                    <p role="status">{t("正在读取证据…", "Loading evidence…")}</p>
                  )}
                  {resource.status === "failed" && <p role="alert">{resource.message}</p>}
                  {resource.status === "ready" && resource.value && (
                    <>
                      <GoalMarkdown text={resource.value.text} />
                      {(resource.value.range.start > reference.start ||
                        resource.value.range.end < reference.end) && (
                        <p className="product-muted">
                          {t(
                            "此摘录省略了部分引用原文。",
                            "This excerpt omits part of the cited text.",
                          )}
                        </p>
                      )}
                    </>
                  )}
                  {reference.stepId !== stepId &&
                    (historicalAttempt !== undefined ? (
                      <a
                        className="product-button"
                        href={routeHref({
                          page: "goal-task",
                          projectId,
                          taskId,
                          ...(roundId ? { roundId } : {}),
                          destination: {
                            section: "step",
                            stepId: reference.stepId,
                            attempt: reference.attempt,
                          },
                        })}
                      >
                        {t("查看来源步骤", "View source step")}
                      </a>
                    ) : (
                      onSelectStep && (
                        <button
                          className="product-button"
                          type="button"
                          onClick={() => onSelectStep(reference.stepId)}
                        >
                          {t("查看来源步骤", "View source step")}
                        </button>
                      )
                    ))}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
