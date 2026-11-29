import { expect, it } from "vite-plus/test";
import { parseProductRoute, routeHref } from "./productRoutes";

it("keeps goals and manual tasks distinct, including escaped project and task IDs", () => {
  expect(parseProductRoute("#/projects/project%2Fa/goals/task%2Fb")).toEqual({
    page: "goal-task",
    projectId: "project/a",
    taskId: "task/b",
  });
  expect(routeHref({ page: "goal-task", projectId: "project/a", taskId: "task/b" })).toBe(
    "#/projects/project%2Fa/goals/task%2Fb",
  );
  expect(parseProductRoute("#/projects/project%2Fa/tasks/task%2Fb")).toEqual({
    page: "task",
    projectId: "project/a",
    taskId: "task/b",
  });
  expect(parseProductRoute("#/projects/project-a/goals/")).toEqual({ page: "not-found" });
});
