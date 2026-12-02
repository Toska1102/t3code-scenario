import { QuitConfirmationMode, type QuitConfirmationMode as QuitMode } from "@t3tools/contracts";
import { useId, useState } from "react";

import { readDesktopClientSettings, updateDesktopClientSettings } from "../clientSettings";
import { LanguageSelect, useCopy } from "../i18n/LanguageProvider";
import { useResource } from "../projects/useResource";
import { ProductModal } from "./ProductModal";
import { ThemeSelect } from "./ThemeSelect";

export function Preferences({ standalone, onClose }: { standalone: boolean; onClose: () => void }) {
  const t = useCopy();
  return (
    <ProductModal title={t("偏好设置", "Preferences")} onClose={onClose}>
      <div className="grid gap-4 pt-4">
        {standalone && <ThemeSelect />}
        {window.desktopBridge && (
          <>
            <LanguageSelect />
            <QuitShortcutPreference />
          </>
        )}
      </div>
    </ProductModal>
  );
}

function QuitShortcutPreference() {
  const t = useCopy();
  const quitModeId = useId();
  const { resource, retry } = useResource(readDesktopClientSettings);
  const [savedMode, setSavedMode] = useState<QuitMode>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  async function changeQuitMode(mode: QuitMode) {
    setSaving(true);
    setFailed(false);
    try {
      await updateDesktopClientSettings({ confirmQuit: mode });
      setSavedMode(mode);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  const labels: Record<QuitMode, string> = {
    direct: t("直接退出", "Direct"),
    hold: t("长按", "Hold"),
    "double-click": t("按两次", "Double press"),
  };
  return (
    <>
      {resource.status === "ready" ? (
        <div className="workbench-language">
          <label htmlFor={quitModeId}>{t("退出快捷键行为", "Quit shortcut behavior")}</label>
          <select
            id={quitModeId}
            value={savedMode ?? resource.value.confirmQuit}
            disabled={saving}
            onChange={(event) => {
              const value = event.currentTarget.value;
              const next = QuitConfirmationMode.literals.find((mode) => mode === value);
              if (next) void changeQuitMode(next);
            }}
          >
            {QuitConfirmationMode.literals.map((mode) => (
              <option key={mode} value={mode}>
                {labels[mode]}
              </option>
            ))}
          </select>
          <p className="product-muted">
            {t("长按模式下，快速按两次也会退出。", "Hold mode also quits on two quick presses.")}
          </p>
        </div>
      ) : resource.status === "failed" ? (
        <div role="alert" className="grid justify-items-start gap-2">
          <p>{t("无法读取偏好设置。", "Could not load preferences.")}</p>
          <button type="button" className="product-button" onClick={retry}>
            {t("重试", "Retry")}
          </button>
        </div>
      ) : (
        <p role="status">{t("加载中…", "Loading…")}</p>
      )}
      {failed && <p role="alert">{t("无法保存偏好设置。", "Could not save preferences.")}</p>}
    </>
  );
}
