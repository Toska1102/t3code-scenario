import { createRoot } from "react-dom/client";

import { ProductApp } from "./projects/ProductApp";

import { getInitialSession, WorkbenchSession } from "./WorkbenchSession";
import { initialLanguage, LanguageProvider } from "./i18n/LanguageProvider";
import "./session.css";
import "./workbench.css";

const root = createRoot(document.getElementById("root")!);
void Promise.all([initialLanguage(), getInitialSession()]).then(([language, initial]) => {
  root.render(
    <LanguageProvider initial={language}>
      <WorkbenchSession initial={initial}>
        <ProductApp />
      </WorkbenchSession>
    </LanguageProvider>,
  );
});
