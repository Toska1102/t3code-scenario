import { boardOrganization } from "../../../../packages/workbench-core/src/teams/organization/organization.fixture.ts";

export function nativeOrganization() {
  const organization = boardOrganization();
  const root = organization.nodes.find((node) => node.id === "hr")!;
  root.assignee = { kind: "person", personId: "hr-lead" };
  const recruiting = organization.nodes.find((node) => node.id === "recruit")!;
  recruiting.responsibility = "负责招聘需求、简历初审和候选人沟通";
  recruiting.reviewRules = [
    { id: "resume-review", taskType: "简历审核", reviewerNodeId: "hr", required: true },
  ];
  recruiting.prompt = "根据岗位要求审核简历，列出匹配依据和待核实项，交由 HR 总管复核。";
  recruiting.tools = ["读取文件"];
  recruiting.tokenLimit = 8000;
  recruiting.models = ["GPT-5.4"];
  return organization;
}
