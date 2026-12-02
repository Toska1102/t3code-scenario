import type { QuitShortcutHintEvent } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { useCopy } from "../i18n/LanguageProvider";

export function DesktopQuitHint() {
  const t = useCopy();
  const [hint, setHint] = useState<QuitShortcutHintEvent>();
  useEffect(() => window.desktopBridge?.onQuitShortcut?.(setHint), []);
  if (hint?.state !== "down") return null;
  const shortcut = window.desktopBridge?.getClientPlatform() === "darwin" ? "⌘Q" : "Ctrl+Q";
  return (
    <div role="status" className="pointer-events-none fixed inset-x-0 top-[22%] z-50 text-center">
      <span className="inline-block rounded-full bg-foreground px-6 py-3 font-semibold text-background shadow-lg">
        {hint.mode === "hold"
          ? t("长按 {shortcut} 或按两次退出", "Hold {shortcut} or press twice to quit", {
              shortcut,
            })
          : t("再次按 {shortcut} 退出", "Press {shortcut} again to quit", { shortcut })}
      </span>
    </div>
  );
}
