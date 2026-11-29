import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { createNativeFixtures } from "../../test/visual/nativeFixtures";
import { mountWorkflowEditor } from "./mountWorkflowEditor";

it("fits every node of a large workflow inside the measured canvas viewport", async () => {
  const fixture = await createNativeFixtures();
  const template = fixture.draft.steps[0]!;
  const steps = Array.from({ length: 10 }, (_, index) => ({
    ...template,
    id: `node-${index}`,
    title: `Step ${index}`,
    dependsOn: index === 0 ? [] : [`node-${index - 1}`],
    position: { x: (index - 4) * 320, y: (index - 4) * 130 },
  }));
  await using screen = await render(<div />);
  const editor = mountWorkflowEditor({
    container: screen.container.firstElementChild as HTMLElement,
    project: { teamName: fixture.graph.teamName },
    agentSummary: { total: 0, available: 0 },
    draft: { ...fixture.draft, steps },
    teamGraph: fixture.graph,
    operations: {
      saveDraft: fixture.workflows.saveDraft,
      confirmDraft: (draft) => fixture.workflows.confirmDraft(draft.id),
      generateSteps: (draft) => fixture.workflows.generateSteps(draft.id),
      listHistory: fixture.workflows.listHistory,
      startRevision: fixture.workflows.startRevision,
    },
  });
  try {
    const canvas = () => screen.container.querySelector<HTMLElement>(".wb-canvas")!;
    const nodes = () => [...canvas().querySelectorAll<HTMLElement>(".wb-node")];
    expect(nodes().at(-1)!.getBoundingClientRect().right).toBeGreaterThan(
      canvas().getBoundingClientRect().right,
    );
    await userEvent.click(screen.getByRole("button", { name: "适应画布" }));
    const viewport = canvas().getBoundingClientRect();
    for (const node of nodes()) {
      const bounds = node.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThan(viewport.left);
      expect(bounds.top).toBeGreaterThan(viewport.top);
      expect(bounds.right).toBeLessThan(viewport.right);
      expect(bounds.bottom).toBeLessThan(viewport.bottom);
    }
    expect(editor.controller.getState().draft.steps).toEqual(steps);
    expect(editor.controller.getState().dirty).toBe(false);
  } finally {
    editor.destroy();
  }
});
