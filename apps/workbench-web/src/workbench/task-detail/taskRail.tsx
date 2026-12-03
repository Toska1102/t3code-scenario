import { createContext, useContext, type ReactNode } from "react";

import { useCopy } from "../../i18n/LanguageProvider";

/**
 * The task page owns the side rails but the right rail's title lives inside the
 * project chat it renders, so the collapse control is published here instead of
 * being re-rendered above the chat. Keeps one owner for the collapse state.
 */
const TaskRailContext = createContext<{
  collapseRightRail: () => void;
  controlsId: string;
  expanded: boolean;
} | null>(null);

export function TaskRailProvider({
  collapseRightRail,
  controlsId,
  expanded,
  children,
}: {
  collapseRightRail: () => void;
  controlsId: string;
  expanded: boolean;
  children: ReactNode;
}) {
  return (
    <TaskRailContext.Provider value={{ collapseRightRail, controlsId, expanded }}>
      {children}
    </TaskRailContext.Provider>
  );
}

/** Renders beside the project chat title; a rail without a provider shows nothing. */
export function TaskRailCollapseButton() {
  const t = useCopy();
  const rail = useContext(TaskRailContext);
  if (!rail) return null;
  return (
    <button
      type="button"
      className="task-rail-toggle"
      aria-expanded={rail.expanded}
      aria-controls={rail.controlsId}
      onClick={rail.collapseRightRail}
    >
      <span aria-hidden="true">▸</span>
      <span className="task-rail-toggle-label">{t("收起右栏", "Collapse right sidebar")}</span>
    </button>
  );
}
