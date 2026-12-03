import { describe, expect, it } from "vite-plus/test";

import {
  actionsForStep,
  candidatesFor,
  detectTrigger,
  moveHighlight,
  readTaskDraft,
  type ComposerContext,
} from "./taskComposer.logic";

const context: ComposerContext = {
  rootRole: { name: "项目总监" },
  roles: [{ id: "research", name: "研究员" }],
  steps: [
    { id: "draft", title: "写初稿", attempt: 2, status: "done", nodeId: "node-draft" },
    { id: "review", title: "初审", attempt: 1, status: "failed", nodeId: "node-review" },
    { id: "later", title: "后续步骤", attempt: 1, status: "pending", nodeId: "node-later" },
  ],
  task: { taskId: "task-1", title: "招聘运营 #1" },
};

describe("task composer triggers", () => {
  it("opens the role list on @ and keeps the query after the caret", () => {
    expect(detectTrigger("@研", 2)).toEqual({ kind: "role", query: "研", start: 0 });
    expect(detectTrigger("请看 @研", 5)).toEqual({ kind: "role", query: "研", start: 3 });
  });

  it("opens step, action and task lists on their own characters", () => {
    expect(detectTrigger("/初", 2)).toEqual({ kind: "step", query: "初", start: 0 });
    expect(detectTrigger("=", 1)).toEqual({ kind: "task", query: "", start: 0 });
  });

  it("leaves an address or a closed word as plain text", () => {
    expect(detectTrigger("mail me at a@b", 14)).toBeNull();
    expect(detectTrigger("共 3 / 4", 6)).toBeNull();
    expect(detectTrigger("@研究员 你好", 8)).toBeNull();
  });
});

describe("task composer reading", () => {
  it("shows the real root role and message scope when nothing was mentioned", () => {
    expect(
      readTaskDraft(
        { text: "进度如何", roleId: null, step: null, taskScope: false, intent: "question" },
        context,
      ),
    ).toEqual({
      recipient: { kind: "root", name: "项目总监" },
      scope: { kind: "message" },
      step: null,
      correction: null,
      staleStep: false,
    });
  });

  it("keeps an addressed role on a question or explicit feedback", () => {
    const addressed = { roleId: "research", step: null, taskScope: false } as const;
    expect(
      readTaskDraft({ ...addressed, text: "这是谁负责", intent: "question" }, context),
    ).toMatchObject({
      recipient: { kind: "role", roleId: "research", name: "研究员" },
      scope: { kind: "question" },
      step: null,
    });
    expect(
      readTaskDraft({ ...addressed, text: "这个岗位要更细", intent: "feedback" }, context),
    ).toMatchObject({ scope: { kind: "feedback" }, step: null });
  });

  it("targets exactly the chosen step and its current attempt", () => {
    expect(
      readTaskDraft(
        {
          text: "按原要求再跑一次",
          roleId: null,
          step: { stepId: "review", attempt: 1, action: "retry" },
          taskScope: false,
          intent: "question",
        },
        context,
      ),
    ).toMatchObject({
      recipient: { kind: "root", name: "项目总监" },
      scope: { kind: "step" },
      step: { stepId: "review", title: "初审", attempt: 1, action: "retry" },
    });
  });

  it("drops a step that is not in the current run instead of guessing", () => {
    expect(
      readTaskDraft(
        {
          text: "重做",
          roleId: null,
          step: { stepId: "gone", attempt: 1, action: "redo" },
          taskScope: false,
          intent: "question",
        },
        context,
      ),
    ).toMatchObject({ scope: { kind: "message" }, step: null });
  });

  it("requires the root role when a step action is combined with a recipient", () => {
    expect(
      readTaskDraft(
        {
          text: "重试",
          roleId: "research",
          step: { stepId: "review", attempt: 1, action: "retry" },
          taskScope: false,
          intent: "question",
        },
        context,
      ),
    ).toMatchObject({ correction: "step-needs-root", scope: { kind: "step" } });
    expect(
      readTaskDraft(
        {
          text: "重试",
          roleId: null,
          step: { stepId: "review", attempt: 1, action: "retry" },
          taskScope: false,
          intent: "question",
        },
        context,
      ),
    ).toMatchObject({ correction: null });
  });

  it("requires the root role once the message is task-level", () => {
    expect(
      readTaskDraft(
        { text: "改流程", roleId: "research", step: null, taskScope: true, intent: "question" },
        context,
      ),
    ).toMatchObject({ correction: "replan-needs-root", scope: { kind: "task" } });
    expect(
      readTaskDraft(
        { text: "改流程", roleId: null, step: null, taskScope: true, intent: "question" },
        context,
      ),
    ).toMatchObject({ correction: null, scope: { kind: "task" } });
  });

  it("keeps the pinned step attempt and marks a moved one stale", () => {
    expect(
      readTaskDraft(
        {
          text: "重试",
          roleId: null,
          step: { stepId: "review", attempt: 1, action: "retry" },
          taskScope: false,
          intent: "question",
        },
        context,
      ),
    ).toMatchObject({ step: { stepId: "review", attempt: 1 }, staleStep: false });
    const moved = {
      ...context,
      steps: [
        {
          id: "review",
          title: "初审",
          attempt: 2,
          status: "failed" as const,
          nodeId: "node-review",
        },
      ],
    };
    expect(
      readTaskDraft(
        {
          text: "重试",
          roleId: null,
          step: { stepId: "review", attempt: 1, action: "retry" },
          taskScope: false,
          intent: "question",
        },
        moved,
      ),
    ).toMatchObject({ step: { attempt: 1 }, staleStep: true });
  });

  it("never falls back to the root for an unavailable explicit role", () => {
    expect(
      readTaskDraft(
        {
          text: "这是谁负责",
          roleId: "gone",
          step: null,
          taskScope: false,
          intent: "question",
        },
        context,
      ),
    ).toMatchObject({
      recipient: { kind: "unresolved", roleId: "gone" },
      correction: "role-unavailable",
    });
  });

  it("marks a stored action the step no longer accepts as stale", () => {
    const doneStep = {
      ...context,
      steps: [
        { id: "review", title: "初审", attempt: 1, status: "done" as const, nodeId: "node-review" },
      ],
    };
    expect(
      readTaskDraft(
        {
          text: "重试",
          roleId: null,
          step: { stepId: "review", attempt: 1, action: "retry" },
          taskScope: false,
          intent: "question",
        },
        doneStep,
      ),
    ).toMatchObject({ staleStep: true });
  });

  it("adopts the current attempt for a legacy draft stored without one", () => {
    expect(
      readTaskDraft(
        {
          text: "重试",
          roleId: null,
          step: { stepId: "review", attempt: 0, action: "retry" },
          taskScope: false,
          intent: "question",
        },
        context,
      ),
    ).toMatchObject({ step: { attempt: 1 }, staleStep: false });
  });

  it("flags a stored step that is no longer in the run", () => {
    expect(
      readTaskDraft(
        {
          text: "重做",
          roleId: null,
          step: { stepId: "gone", attempt: 1, action: "redo" },
          taskScope: false,
          intent: "question",
        },
        context,
      ),
    ).toMatchObject({ staleStep: true, step: null, scope: { kind: "message" } });
    expect(
      readTaskDraft(
        {
          text: "重做",
          roleId: null,
          step: { stepId: "review", attempt: 1, action: "redo" },
          taskScope: false,
          intent: "question",
        },
        context,
      ),
    ).toMatchObject({ staleStep: false });
  });

  it("still addresses the root role before its name is known", () => {
    expect(
      readTaskDraft(
        { text: "在吗", roleId: null, step: null, taskScope: false, intent: "question" },
        { ...context, rootRole: undefined },
      ),
    ).toMatchObject({ recipient: { kind: "root", name: undefined } });
  });
});

describe("task composer candidates", () => {
  it("offers only steps of this run that accept an action, filtered by the query", () => {
    expect(candidatesFor({ kind: "step", query: "审", start: 0 }, context)).toEqual([
      { key: "review", label: "初审" },
    ]);
    expect(candidatesFor({ kind: "step", query: "已删除的步骤", start: 0 }, context)).toEqual([]);
    // A pending step accepts nothing, so `/` never offers it and never leaks its name as text.
    expect(candidatesFor({ kind: "step", query: "后续", start: 0 }, context)).toEqual([]);
  });

  it("reports the actions that a chosen step actually accepts", () => {
    expect(actionsForStep("failed")).toEqual(["retry", "redo", "adjust"]);
    expect(actionsForStep("waiting-review")).toEqual(["adjust"]);
    expect(actionsForStep("blocked")).toEqual(["redo", "adjust"]);
    expect(actionsForStep("pending")).toEqual([]);
  });

  it("offers only the current task for =", () => {
    expect(candidatesFor({ kind: "task", query: "", start: 0 }, context)).toEqual([
      { key: "task-1", label: "招聘运营 #1" },
    ]);
  });

  it("walks the highlight and wraps at both ends", () => {
    expect(moveHighlight(-1, 1, 3)).toBe(0);
    expect(moveHighlight(2, 1, 3)).toBe(0);
    expect(moveHighlight(0, -1, 3)).toBe(2);
    expect(moveHighlight(0, 1, 0)).toBe(-1);
  });
});
