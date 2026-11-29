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
  const review = {
    page: "task",
    projectId: "project/a",
    taskId: "task/b",
    destination: { section: "review", stepId: "review/a?b", attempt: 2 },
  } as const;
  expect(parseProductRoute(routeHref(review))).toEqual(review);
  const result = {
    page: "goal-task",
    projectId: "project/a",
    taskId: "task/b",
    destination: { section: "results" },
  } as const;
  expect(parseProductRoute(routeHref(result))).toEqual(result);
});

it("distinguishes the unassigned scope from all projects and preserves its create route", () => {
  const unassigned = { page: "projects", teamId: null, unassigned: true } as const;
  expect(parseProductRoute(routeHref(unassigned))).toEqual(unassigned);
  const create = { ...unassigned, page: "create" } as const;
  expect(parseProductRoute(routeHref(create))).toEqual(create);
  const project = {
    page: "project",
    projectId: "project/a",
    sourceScope: { teamId: null, unassigned: true },
    section: "tasks",
    focusTaskId: "task/b",
  } as const;
  expect(parseProductRoute(routeHref(project))).toEqual(project);
  expect(parseProductRoute("#/projects")).toEqual({ page: "projects", teamId: null });
});

it("preserves the home origin on the empty-state creation link", () => {
  const route = { page: "create", teamId: null, fromHome: true } as const;
  expect(parseProductRoute(routeHref(route))).toEqual(route);
});
