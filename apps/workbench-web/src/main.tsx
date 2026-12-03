import { createRoot } from "react-dom/client";

import { ProductApp } from "./projects/ProductApp";

import { getInitialSession, WorkbenchSession } from "./WorkbenchSession";
import { LanguageProvider } from "./i18n/LanguageProvider";
import { initialLanguage } from "./i18n/runtime";
import { standaloneLanguages } from "./i18n/standalone";
import { applyWorkbenchTheme, readWorkbenchTheme } from "./themePreference";
import "./session.css";
import "./workbench.css";

export async function mountWorkbench(onUncaughtError: (error: unknown) => void) {
  applyWorkbenchTheme(readWorkbenchTheme());
  const [language, initial] = await Promise.all([
    initialLanguage(standaloneLanguages),
    getInitialSession(true),
  ]);
  const root = createRoot(document.getElementById("root")!, { onUncaughtError });
  root.render(
    <LanguageProvider initial={language} languages={standaloneLanguages}>
      <WorkbenchSession initial={initial} standalone>
        <ProductApp standalone />
      </WorkbenchSession>
    </LanguageProvider>,
  );
}
