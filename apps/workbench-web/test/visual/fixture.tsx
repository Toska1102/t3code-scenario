import { createRoot } from "react-dom/client";
import { ProductApp } from "../../src/projects/ProductApp";
import { WorkbenchSession } from "../../src/WorkbenchSession";
import "../../src/session.css";
import "../../src/workbench.css";

createRoot(document.getElementById("root")!).render(
  <WorkbenchSession
    initial={{ authenticated: true, sessionId: "isolated-visual-fixture", scopes: ["*"] }}
  >
    <ProductApp />
  </WorkbenchSession>,
);
