import { useCopy } from "../i18n/LanguageProvider";
import { readWorkbenchTheme, saveWorkbenchTheme } from "../themePreference";

export function ThemeSelect() {
  const t = useCopy();
  return (
    <div className="workbench-language">
      <label>
        {t("主题", "Theme")}
        <select
          defaultValue={readWorkbenchTheme()}
          onChange={(event) =>
            saveWorkbenchTheme(event.currentTarget.value === "light" ? "light" : "dark")
          }
        >
          <option value="dark">{t("深色", "Dark")}</option>
          <option value="light">{t("浅色", "Light")}</option>
        </select>
      </label>
    </div>
  );
}
