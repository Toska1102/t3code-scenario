import { FirstDispatchRequest, ManualDispatchRequest } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { StagedMaterial } from "../files/materialsDraftController";
import type { FirstDispatchInput, ManualDispatchInput } from "../workflows/manualDispatchClient";
import type { ProductIdentity } from "./productMounts";
import { createPendingWorkflowStore, workflowReplayIdentity } from "./workflowReplay";

export type DispatchSubmission = FirstDispatchInput | ManualDispatchInput;

type PendingDispatch = {
  submission: DispatchSubmission;
  configured?: Readonly<Record<string, readonly string[]>>;
  uploads: Readonly<Record<string, readonly StagedMaterial[]>>;
};

const decodeSubmission = Schema.decodeUnknownSync(
  Schema.Union([FirstDispatchRequest, ManualDispatchRequest]),
);
const decodeConfigured = Schema.decodeUnknownSync(
  Schema.Record(Schema.String, Schema.Array(Schema.String)),
);
const decodeUploads = Schema.decodeUnknownSync(
  Schema.Record(
    Schema.String,
    Schema.Array(Schema.Struct({ materialId: Schema.String, name: Schema.String })),
  ),
);

export const pendingDispatches = createPendingWorkflowStore((value): PendingDispatch => {
  const envelope = value && typeof value === "object" && "submission" in value ? value : undefined;
  const submission = decodeSubmission(envelope ? envelope.submission : value);
  let uploads: PendingDispatch["uploads"] = {};
  try {
    if (envelope && "uploads" in envelope) uploads = decodeUploads(envelope.uploads);
  } catch {
    // Missing field metadata must not prevent replaying an otherwise valid request.
  }
  const configured =
    envelope && "configured" in envelope ? decodeConfigured(envelope.configured) : undefined;
  return { submission, uploads, ...(configured && { configured }) };
});

export function firstDispatchStorageKey(
  identity: ProductIdentity,
  projectId: string,
  workflowId: string,
) {
  const scope = workflowReplayIdentity(identity);
  return scope && `workbench:first-dispatch:${JSON.stringify([scope, projectId, workflowId])}`;
}

export function hasPendingFirstDispatch(
  identity: ProductIdentity,
  projectId: string,
  workflowId: string,
) {
  const key = firstDispatchStorageKey(identity, projectId, workflowId);
  return key !== undefined && pendingDispatches.read(key) !== undefined;
}
