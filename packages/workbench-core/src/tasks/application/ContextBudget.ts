interface ContextSection {
  readonly source: string;
  readonly text: string;
}

export type OutputCoverage = {
  readonly stepId: string;
  readonly attempt: number;
  readonly materialId?: string;
  readonly digest: string;
  readonly start: number;
  readonly end: number;
};

export type WorkbenchContextReceipt = {
  readonly version: number;
  readonly organizationRevision: number;
  readonly bindingRevision?: number;
  readonly recovery?: "cold_rebuild";
  readonly usage?: {
    readonly kind: "unknown" | "reported" | "partial";
    readonly inputTokens?: number | undefined;
    readonly outputTokens?: number | undefined;
  };
  readonly model: { readonly instanceId: string; readonly model: string } | null;
  readonly requestedSession: "new_thread" | "continue_thread" | "none";
  readonly nativeContext: "unknown";
  readonly attachmentCount: number;
  readonly citationCount: number;
  readonly budget: ReturnType<typeof assembleContext>["budget"];
  readonly sources: ReturnType<typeof assembleContext>["sources"];
  readonly omitted: ReturnType<typeof assembleContext>["omitted"];
  readonly failure?:
    | "input_budget"
    | "workspace"
    | "model_binding"
    | "agent_start"
    | "agent_result_unavailable"
    | "agent_turn_failed"
    | "invalid_agent_output"
    | "plan_validation"
    | "invalid_evidence"
    | undefined;
} & (
  | { readonly stage: "plan"; readonly planningRound: number }
  | { readonly stage: "clarification" | "clarification-answer" | "message" | "manual-message" }
  | {
      readonly stage: "execution" | "rework" | "verification" | "synthesis" | "synthesis-extract";
      readonly coverage: readonly OutputCoverage[];
      readonly step?: { readonly id: string; readonly attempt: number };
    }
);

const encoder = new TextEncoder();

export function assembleContext(input: {
  readonly sections: readonly ContextSection[];
  readonly omitted: readonly {
    readonly source: string;
    readonly chars: number;
    readonly reason: string;
  }[];
  readonly limit: number;
  readonly reservedChars: number;
  readonly expand: (text: string) => string;
}) {
  const text = input.sections.map((section) => section.text).join("\n");
  const expanded = input.expand(text);
  const availableChars = input.limit - input.reservedChars;
  const remainingChars = Math.min(input.limit - text.length, availableChars - expanded.length);
  const expandedBytes = encoder.encode(expanded).length;
  return {
    text,
    budget: {
      limitChars: input.limit,
      reservedChars: input.reservedChars,
      assembledChars: text.length,
      expandedChars: expanded.length,
      expandedBytes,
      estimatedTokens: Math.ceil(expandedBytes / 4),
      remainingChars,
    },
    sources: input.sections.map(({ source, text }) => ({ source, chars: text.length })),
    omitted: input.omitted,
  };
}
