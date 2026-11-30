import { expect, it } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { createNativeFixtures } from "../../test/visual/nativeFixtures";
import { mountWorkflowEditor } from "./mountWorkflowEditor";

function mountFixture(
  container: HTMLElement,
  fixture: Awaited<ReturnType<typeof createNativeFixtures>>,
  draft = fixture.draft,
) {
  return mountWorkflowEditor({
    container,
    project: { teamName: fixture.graph.teamName },
    agentSummary: { total: 0, available: 0 },
    draft,
    teamGraph: fixture.graph,
    operations: {
      saveDraft: fixture.workflows.saveDraft,
      confirmDraft: (draft) => fixture.workflows.confirmDraft(draft.id),
      generateSteps: (draft) => fixture.workflows.generateSteps(draft.id),
      listHistory: fixture.workflows.listHistory,
      startRevision: fixture.workflows.startRevision,
    },
  });
}

it("keeps the native Chinese IME composition and commits it to both workflow fields", async () => {
  const fixture = await createNativeFixtures();
  await using screen = await render(<div />);
  const editor = mountFixture(screen.container.firstElementChild as HTMLElement, fixture, {
    ...fixture.draft,
    status: "draft",
  });
  try {
    const session = cdp();
    for (const [selector, key, word] of [
      [".wb-form-grid input", "name", "研究"],
      [".wb-form-grid textarea", "description", "分析"],
    ] as const) {
      const field = screen.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        selector,
      )!;
      field.focus();
      field.select();
      for (const text of ["y", "yan"]) {
        await session.send("Input.imeSetComposition", {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        });
        expect(document.activeElement).toBe(field);
        expect(field.value).toBe(text);
      }
      await session.send("Input.insertText", { text: word });
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      expect(editor.controller.getState().draft[key]).toBe(word);
      expect(screen.container.querySelector<HTMLInputElement>(selector)?.value).toBe(word);
    }
  } finally {
    editor.destroy();
  }
});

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
  const editor = mountFixture(screen.container.firstElementChild as HTMLElement, fixture, {
    ...fixture.draft,
    steps,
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
