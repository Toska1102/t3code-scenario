// @effect-diagnostics globalConsole:off -- The startup fallback must report failures before the runtime loads.
function showBootError(error: unknown) {
  console.error("Agent Team Workbench could not start.", error);
  const template = document.querySelector<HTMLTemplateElement>("#workbench-boot-failure")!;
  const fallback = document.importNode(template.content, true);
  fallback.querySelector("button")!.onclick = () => window.location.reload();
  document.getElementById("root")!.replaceChildren(fallback);
}

void import("./main")
  .then(({ mountWorkbench }) => mountWorkbench(showBootError))
  .catch(showBootError);
