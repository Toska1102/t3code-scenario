import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";

function readActivities(databasePath, taskId) {
  NodeAssert.ok(databasePath, "Execution clarification requires the isolated evidence database");
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    return database
      .prepare(
        "SELECT activity_key, snapshot FROM workbench_goal_activities WHERE task_id=? ORDER BY activity_key",
      )
      .all(taskId)
      .map((row) => ({ key: row.activity_key, activity: JSON.parse(row.snapshot) }));
  } finally {
    database.close();
  }
}

function activitiesFor(activities, prefix, count) {
  const matching = activities.filter((entry) => entry.key.startsWith(prefix));
  NodeAssert.equal(matching.length, count, `Expected ${count} provider activities for ${prefix}`);
  for (const { activity } of matching) {
    NodeAssert.ok(activity.turn?.threadId, "Expected a real T3 provider thread");
    NodeAssert.ok(activity.turn.turnId, "Expected a real T3 provider turn");
    NodeAssert.equal(activity.turn.failed, undefined);
    NodeAssert.notEqual(activity.failed, true);
    NodeAssert.equal(
      activity.attempt,
      1,
      "The journey must not silently retry failed provider work",
    );
    NodeAssert.notEqual(activity.output, undefined, "Expected accepted structured provider output");
  }
  return matching;
}

async function readJson(api, url) {
  const response = await api.get(url);
  NodeAssert.equal(response.status(), 200);
  return response.json();
}

async function readHistory(api, taskUrl, step) {
  const messages = [];
  const cursors = new Set();
  let cursor;
  do {
    const query = new URLSearchParams({ expectedAttempt: String(step.attempt), ...cursor });
    const history = await readJson(
      api,
      `${taskUrl}/steps/${encodeURIComponent(step.id)}/messages?${query}`,
    );
    for (const message of history.messages) {
      NodeAssert.notEqual(message.textTruncated, true, "Provider evidence must not be truncated");
      messages.push(message);
    }
    cursor = history.nextCursor;
    if (cursor) {
      const key = JSON.stringify(cursor);
      NodeAssert.ok(!cursors.has(key), "Provider history cursor must advance");
      cursors.add(key);
    }
  } while (cursor);
  NodeAssert.ok(
    messages.length > 0,
    "Expected real provider messages from the T3 step history API",
  );
  return messages;
}

export async function answerExecutionClarification({
  api,
  page,
  task,
  taskUrl,
  marker,
  databasePath,
}) {
  NodeAssert.equal(task.status, "waiting_input");
  NodeAssert.equal(task.result, null, "A question is not a formal deliverable");
  NodeAssert.equal(task.steps.length, 2, "Both leaves must already have been dispatched");
  const recruiting = task.steps.find((step) => step.nodeId === "recruiting");
  const payroll = task.steps.find((step) => step.nodeId === "payroll");
  NodeAssert.equal(recruiting?.status, "succeeded");
  NodeAssert.ok(recruiting.output.includes(marker.recruiting));
  NodeAssert.equal(payroll?.status, "waiting_input");
  NodeAssert.equal(payroll.attempt, 1);
  NodeAssert.equal(payroll.output, undefined, "The waiting leaf must not invent a deliverable");
  NodeAssert.equal(payroll.clarifications?.length ?? 0, 0);
  NodeAssert.match(payroll.message, /payroll budget approval identifier/i);
  NodeAssert.deepEqual(recruiting.dependsOn, []);
  NodeAssert.deepEqual(payroll.dependsOn, []);
  const activities = readActivities(databasePath, task.taskId);
  const [plan] = activitiesFor(activities, "plan/", 1);
  NodeAssert.equal(
    plan.activity.output.needsInput,
    false,
    "This is not planning-only clarification",
  );
  const [completed] = activitiesFor(activities, `leaf/${recruiting.id}/`, 1);
  NodeAssert.deepEqual(completed.activity.output, { needsInput: false, text: recruiting.output });
  const [waiting] = activitiesFor(activities, `leaf/${payroll.id}/`, 1);
  NodeAssert.deepEqual(waiting.activity.output, { needsInput: true, text: payroll.message });
  NodeAssert.notEqual(waiting.activity.turn.threadId, plan.activity.turn.threadId);
  NodeAssert.notEqual(completed.activity.turn.threadId, plan.activity.turn.threadId);
  const [relay] = activitiesFor(activities, "clarification/", 1);
  NodeAssert.equal(relay.activity.turn.threadId, plan.activity.turn.threadId);
  activitiesFor(activities, "clarification-answer/", 0);
  activitiesFor(activities, "synthesis/", 0);
  const rootQuestion = task.conversation.find((message) => message.id.startsWith("clarification/"));
  NodeAssert.ok(rootQuestion, "The leaf's question must be relayed in the root conversation");
  NodeAssert.equal(rootQuestion.role, "assistant");
  NodeAssert.equal(rootQuestion.actorId, "root");
  NodeAssert.equal(rootQuestion.text, relay.activity.output);
  NodeAssert.match(rootQuestion.text, /payroll budget approval identifier|薪酬预算审批编号/i);
  const recruitingHistory = await readHistory(api, taskUrl, recruiting);
  const payrollHistory = await readHistory(api, taskUrl, payroll);
  const pinnedPlan = await readJson(api, `${taskUrl}/plan`);
  NodeAssert.ok(
    !JSON.stringify({ task, activities, recruitingHistory, payrollHistory, pinnedPlan }).includes(
      marker.payroll,
    ),
    "The withheld approval marker must not leak into prompts, questions, outputs or history before the user answers",
  );
  await page
    .getByRole("list", { name: "根节点与用户对话历史" })
    .getByText(rootQuestion.text, { exact: true })
    .waitFor();
  const answer = `The payroll budget approval identifier is ${marker.payroll}. Use it verbatim in the payroll recommendation and formal conclusion.`;
  const sent = page.waitForResponse(
    (response) =>
      response.url() === `${taskUrl}/messages` && response.request().method() === "POST",
  );
  await page.getByRole("textbox", { name: "发给根节点" }).fill(answer);
  await page.getByRole("button", { name: "发送给根节点" }).click();
  const response = await sent;
  NodeAssert.equal(response.status(), 200);
  NodeAssert.equal((await response.json()).taskId, task.taskId);
  return { task, activities, recruitingHistory, pinnedPlan, answer };
}

export async function verifyExecutionClarification({
  api,
  task,
  taskUrl,
  marker,
  before,
  databasePath,
}) {
  NodeAssert.ok(before, "Must observe execution suspension before sending the user's answer");
  NodeAssert.equal(task.taskId, before.task.taskId);
  NodeAssert.equal(task.goal, before.task.goal);
  NodeAssert.deepEqual(task.execution, before.task.execution);
  NodeAssert.deepEqual(await readJson(api, `${taskUrl}/plan`), before.pinnedPlan);
  NodeAssert.equal(task.status, "completed");
  NodeAssert.ok(task.result?.id, "The original task must have a persisted formal result");
  const recruiting = task.steps.find((step) => step.nodeId === "recruiting");
  const payroll = task.steps.find((step) => step.nodeId === "payroll");
  const previousPayroll = before.task.steps.find((step) => step.nodeId === "payroll");
  NodeAssert.deepEqual(
    recruiting,
    before.task.steps.find((step) => step.nodeId === "recruiting"),
  );
  NodeAssert.deepEqual(await readHistory(api, taskUrl, recruiting), before.recruitingHistory);
  NodeAssert.equal(payroll.id, previousPayroll.id);
  NodeAssert.equal(
    payroll.attempt,
    previousPayroll.attempt,
    "Clarification is not a retry attempt",
  );
  NodeAssert.equal(payroll.status, "succeeded");
  NodeAssert.equal(payroll.clarifications.length, 1);
  NodeAssert.equal(payroll.clarifications[0].question, previousPayroll.message);
  NodeAssert.ok(payroll.clarifications[0].answer.includes(marker.payroll));
  const userAnswer = task.conversation.find(
    (message) => message.role === "user" && message.text === before.answer,
  );
  NodeAssert.ok(userAnswer, "The answer must remain in the original root conversation");
  NodeAssert.equal(userAnswer.id, `user/${payroll.clarifications[0].requestId}`);
  const activities = readActivities(databasePath, task.taskId);
  for (const prefix of ["plan/", `leaf/${recruiting.id}/`, "clarification/"]) {
    NodeAssert.deepEqual(
      activitiesFor(activities, prefix, 1),
      activitiesFor(before.activities, prefix, 1),
      `Completed provider work must be reused: ${prefix}`,
    );
  }
  const payrollActivities = activitiesFor(activities, `leaf/${payroll.id}/`, 2);
  const previous = activitiesFor(before.activities, `leaf/${payroll.id}/`, 1)[0];
  NodeAssert.deepEqual(
    payrollActivities.find((entry) => entry.key === previous.key),
    previous,
  );
  const resumed = payrollActivities.find((entry) => entry.key !== previous.key);
  NodeAssert.notDeepEqual(
    [resumed.activity.turn.threadId, resumed.activity.turn.turnId],
    [previous.activity.turn.threadId, previous.activity.turn.turnId],
    "Only the waiting leaf must get a new provider turn",
  );
  NodeAssert.deepEqual(resumed.activity.output, { needsInput: false, text: payroll.output });
  const [routing] = activitiesFor(activities, "clarification-answer/", 1);
  NodeAssert.equal(routing.activity.output.answers.length, 1);
  NodeAssert.equal(routing.activity.output.answers[0].stepId, payroll.id);
  NodeAssert.ok(routing.activity.output.answers[0].input.includes(marker.payroll));
  const [synthesis] = activitiesFor(activities, "synthesis/", 1);
  const [plan] = activitiesFor(activities, "plan/", 1);
  for (const entry of [routing, synthesis])
    NodeAssert.equal(entry.activity.turn.threadId, plan.activity.turn.threadId);
  NodeAssert.equal(synthesis.activity.output, task.result.text);
  NodeAssert.ok(JSON.stringify(await readHistory(api, taskUrl, payroll)).includes(marker.payroll));
  for (const [nodeId, value] of Object.entries(marker)) {
    NodeAssert.ok(task.steps.find((step) => step.nodeId === nodeId).output.includes(value));
    NodeAssert.ok(task.result.text.includes(value));
  }
}
