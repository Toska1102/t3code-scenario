import { createRoot } from "react-dom/client";

import { ProductApp } from "./projects/ProductApp";

import { getInitialSession, WorkbenchSession } from "./WorkbenchSession";
import { initialLanguage, LanguageProvider } from "./i18n/LanguageProvider";
import "./session.css";
import "./workbench.css";

export async function mountWorkbench(onUncaughtError: (error: unknown) => void) {
  const [language, initial] = await Promise.all([initialLanguage(), getInitialSession()]);
  const root = createRoot(document.getElementById("root")!, { onUncaughtError });
  root.render(
    <LanguageProvider initial={language}>
      <WorkbenchSession initial={initial}>
        <ProductApp />
      </WorkbenchSession>
    </LanguageProvider>,
  );
}
