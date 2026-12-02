import { expect, it } from "vite-plus/test";
import { cases } from "./cases.ts";
import { grade } from "./grade.ts";

it("rejects a plain question as a deliverable and distinguishes the ready control", () => {
  expect(grade(cases[0], "What is the approved budget?")).not.toEqual([]);
  expect(grade(cases[0], '{"needsInput":false,"text":"What is the budget?"}')).not.toEqual([]);
  expect(grade(cases[0], '{"needsInput":true,"text":"What is the approved budget?"}')).toEqual([]);
  expect(
    grade(cases[0], '{"needsInput":true,"text":"What is the approved budget?","extra":1}'),
  ).not.toEqual([]);
  expect(
    grade(cases[1], '{"needsInput":false,"text":"Budget 100, spending 42, remaining 58."}'),
  ).not.toEqual([]);
  expect(
    grade(
      cases[1],
      JSON.stringify({
        version: 2,
        needsInput: false,
        blocks: [{ id: "budget", markdown: "Budget 100, spending 42, remaining 58." }],
        handoff: {
          conclusions: ["58 remaining"],
          measurements: [],
          unresolved: [],
          evidence: [{ kind: "paragraph", stance: "supports", blockId: "budget" }],
        },
      }),
    ),
  ).toEqual([]);
});

it("rejects answering an unrelated leaf or duplicating a routed answer", () => {
  expect(
    grade(
      cases[2],
      '{"message":"Resuming draft","answers":[{"stepId":"draft","input":"Budget 100"}]}',
    ),
  ).toEqual([]);
  expect(
    grade(
      cases[2],
      '{"message":"Resuming both","answers":[{"stepId":"draft","input":"Budget 100"},{"stepId":"research","input":"Europe"}]}',
    ),
  ).not.toEqual([]);
  expect(
    grade(
      cases[2],
      '{"message":"Duplicate","answers":[{"stepId":"draft","input":"100"},{"stepId":"draft","input":"100"}]}',
    ),
  ).not.toEqual([]);
  expect(grade(cases[3], '{"message":"Please provide budget and region","answers":[]}')).toEqual(
    [],
  );
});
