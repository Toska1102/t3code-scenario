import { useEffect, useRef } from "react";

import { mountWorkflowEditor, type WorkflowEditorMountOptions } from "./mountWorkflowEditor";

export function WorkflowEditor({
  options,
}: {
  options: Omit<WorkflowEditorMountOptions, "container">;
}) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const editor = mountWorkflowEditor({ ...options, container: container.current! });
    return () => editor.destroy();
  }, [options]);
  return <div ref={container} />;
}
