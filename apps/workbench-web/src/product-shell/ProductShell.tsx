import { createPortal } from "react-dom";
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { LanguageSelect, useCopy } from "../i18n/LanguageProvider";

import { routeHref, type ProductRoute } from "../projects/productRoutes";
import type { Resource } from "../projects/useResource";
import { DesktopQuitHint } from "./DesktopQuitHint";
import { Preferences } from "./Preferences";
import "./productShell.css";

const BreadcrumbTarget = createContext<HTMLElement | null>(null);

export function ProductShell({
  children,
  breadcrumb,
  back,
  onAgents,
  agentStatus,
  standalone,
}: {
  children: ReactNode;
  breadcrumb?: string | undefined;
  back?: ProductRoute | undefined;
  onAgents: () => void;
  agentStatus?: string | undefined;
  standalone: boolean;
}) {
  const [breadcrumbTarget, setBreadcrumbTarget] = useState<HTMLElement | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const t = useCopy();
  const bridge = window.desktopBridge;
  useLayoutEffect(() => {
    return bridge?.onMenuAction?.((action) => {
      if (action === "open-settings") setSettingsOpen(true);
    });
  }, [bridge]);
  return (
    <div className="product-shell">
      <header className="product-nav">
        <a
          className="product-brand"
          href={routeHref({ page: "home" })}
          aria-label={t("团队首页", "Team home")}
        >
          <span>A</span>
          <strong data-project-breadcrumb ref={setBreadcrumbTarget}>
            <span>{breadcrumb ?? t("团队首页", "Team home")}</span>
          </strong>
        </a>
        <div className="product-actions">
          {back && (
            <a className="product-button" href={routeHref(back)}>
              {back.page === "project"
                ? t("返回项目详情", "Back to project details")
                : t("返回项目列表", "Back to projects")}
            </a>
          )}
          <button className="product-button" onClick={onAgents}>
            {t("Agent 连接", "Agent connections")}{" "}
            <small>{agentStatus ?? t("未检测", "Unchecked")}</small>
          </button>
          {!bridge && <LanguageSelect />}
          {(standalone || bridge) && (
            <button type="button" className="product-button" onClick={() => setSettingsOpen(true)}>
              {t("偏好设置", "Preferences")}
            </button>
          )}
        </div>
      </header>
      <BreadcrumbTarget.Provider value={breadcrumbTarget}>{children}</BreadcrumbTarget.Provider>
      {bridge && <DesktopQuitHint />}
      {settingsOpen && (
        <Preferences standalone={standalone} onClose={() => setSettingsOpen(false)} />
      )}
    </div>
  );
}

export function ProjectBreadcrumb({ children }: { children: ReactNode }) {
  const target = useContext(BreadcrumbTarget);
  return target
    ? createPortal(<span className="product-route-breadcrumb">{children}</span>, target)
    : null;
}

export function ResourceMessage({
  resource,
  retry,
}: {
  resource: Resource<unknown>;
  retry: () => void;
}) {
  const t = useCopy();
  if (resource.status === "ready") return null;
  if (resource.status === "loading")
    return (
      <p className="product-muted" role="status">
        {t("加载中…", "Loading…")}
      </p>
    );
  return (
    <div className="product-error" role="alert">
      <p>{resource.message}</p>
      <button className="product-button" onClick={retry}>
        {t("重试", "Retry")}
      </button>
    </div>
  );
}
