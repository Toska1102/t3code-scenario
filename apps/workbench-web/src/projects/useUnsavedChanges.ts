import { useEffect } from "react";
import { useCopy } from "../i18n/LanguageProvider";

export function guardUnsavedChanges(isDirty: () => boolean, message: () => string) {
  const currentUrl = window.location.href;
  let confirmedUrl: string | undefined;
  function beforeUnload(event: BeforeUnloadEvent) {
    if (isDirty()) event.preventDefault();
  }
  function beforeLink(event: MouseEvent) {
    if (
      !isDirty() ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const anchor =
      event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
    if (
      !anchor ||
      (anchor.target && anchor.target !== "_self") ||
      anchor.hasAttribute("download") ||
      anchor.href === currentUrl ||
      anchor.href.split("#")[0] !== currentUrl.split("#")[0]
    )
      return;
    if (!window.confirm(message())) {
      event.preventDefault();
      return;
    }
    const url = anchor.href;
    confirmedUrl = url;
    queueMicrotask(() => {
      if (event.defaultPrevented && confirmedUrl === url) confirmedUrl = undefined;
    });
  }
  function beforeRoute(event: HashChangeEvent) {
    const accepted = confirmedUrl === window.location.href;
    confirmedUrl = undefined;
    if (window.location.href === currentUrl || !isDirty() || accepted || window.confirm(message()))
      return;
    window.history.replaceState(window.history.state, "", currentUrl);
    event.stopImmediatePropagation();
  }
  window.addEventListener("beforeunload", beforeUnload);
  document.addEventListener("click", beforeLink, true);
  // Block a rejected route before the shell's hashchange subscriber sees it.
  window.addEventListener("hashchange", beforeRoute, true);
  return () => {
    window.removeEventListener("beforeunload", beforeUnload);
    document.removeEventListener("click", beforeLink, true);
    window.removeEventListener("hashchange", beforeRoute, true);
  };
}

export function useUnsavedChanges(dirty: boolean) {
  const t = useCopy();
  const message = t(
    "项目尚未保存，确定放弃修改？",
    "You have unsaved changes. Leave and discard them?",
  );
  useEffect(() => {
    if (dirty)
      return guardUnsavedChanges(
        () => true,
        () => message,
      );
  }, [dirty, message]);
}
