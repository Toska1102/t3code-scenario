export function adjustmentChatMessage(
  anchor: { projectId: string; taskId: string },
  snapshot: {
    kind: "request" | "confirmed" | "clarification" | "failed";
    text: string;
    step: { id: string; attempt: number };
    scope: {
      readonly requestId: string;
      readonly action: "retry" | "redo" | "replan";
      readonly nodeId: string;
      readonly planVersionId: string;
      readonly affectedStepIds: readonly string[];
      readonly resultingPlanVersionId?: string;
    };
  },
  actor: { id: string; name?: string },
) {
  const { kind, text, step, scope } = snapshot;
  return {
    projectId: anchor.projectId,
    taskId: anchor.taskId,
    id: JSON.stringify([anchor.taskId, "adjustment", scope.requestId, kind]),
    kind: `adjustment_${kind}` as const,
    actorId: actor.id,
    ...(actor.name && { actorName: actor.name }),
    text,
    step,
    adjustment: scope,
  };
}

type GoalChatState = {
  readonly taskId: string;
  readonly projectId: string;
  readonly status: string;
  readonly result: { readonly id: string } | null;
  readonly planSaved: boolean;
  readonly round: number;
  readonly message: string;
  readonly messages: readonly unknown[];
  readonly chatRoot?: { readonly id: string; readonly name: string };
  readonly steps: readonly {
    readonly id: string;
    readonly attempt: number;
    readonly status: string;
  }[];
  readonly executionContext?: {
    readonly organization: {
      readonly rootNodeId: string | null;
      readonly nodes: readonly { readonly id: string; readonly name: string }[];
    };
  };
  readonly conversation?:
    | readonly {
        readonly id: string;
        readonly role: "user" | "assistant";
        readonly actorId: string;
        readonly text: string;
        readonly step?: { readonly id: string; readonly attempt: number } | undefined;
        readonly preview?: { readonly planVersionId: string } | undefined;
      }[]
    | undefined;
};

function rootActor(task: GoalChatState) {
  const organization = task.executionContext?.organization;
  return organization?.nodes.find((node) => node.id === organization.rootNodeId) ?? task.chatRoot;
}

export function legacyDeliveryResultId(taskId: string, chatId: string) {
  try {
    const id: unknown = JSON.parse(chatId);
    if (
      Array.isArray(id) &&
      id[0] === taskId &&
      id[1] === "conversation" &&
      typeof id[2] === "string"
    )
      return id[2];
  } catch {
    return undefined;
  }
  return undefined;
}

export function goalChatMessages(
  previous: GoalChatState | undefined,
  current: GoalChatState,
  includeBlocker = true,
) {
  const actorName = rootActor(current)?.name;
  const messages = (current.conversation ?? [])
    .slice(previous?.conversation?.length ?? 0)
    .map((message) => {
      const kind =
        message.role === "user"
          ? "user"
          : message.actorId === "workbench" || (current.planSaved && !previous?.planSaved)
            ? "workbench"
            : current.result?.id === message.id
              ? "delivery"
              : current.status === "waiting_input"
                ? "clarification"
                : "root_reply";
      const waiting =
        kind === "clarification"
          ? current.steps.filter((step) => step.status === "waiting_input")
          : [];
      const step = waiting.length === 1 ? waiting[0] : undefined;
      return {
        id: JSON.stringify([current.taskId, "conversation", message.id]),
        projectId: current.projectId,
        taskId: current.taskId,
        kind,
        actorId: kind === "workbench" ? "workbench" : message.actorId,
        ...(message.role === "assistant" && kind !== "workbench" && actorName && { actorName }),
        text: message.text,
        ...(kind === "delivery" && { resultId: message.id }),
        ...(message.preview && {
          action: { kind: "preview", planVersionId: message.preview.planVersionId } as const,
        }),
        ...(message.step ? { step: message.step } : step && { step }),
      } as const;
    });
  const blocker = includeBlocker && goalBlockerNotice(previous, current);
  return blocker ? [...messages, goalChatNotice(current, blocker)] : messages;
}

export function goalBlockerNotice(previous: GoalChatState | undefined, current: GoalChatState) {
  if (
    previous &&
    current.status !== previous.status &&
    current.status === "failed" &&
    !current.steps.some((step) => step.status === "failed")
  ) {
    return {
      kind: "blocked",
      text: current.message,
      eventId: [current.round, current.status, current.messages.length],
    } as const;
  }
}

type GoalChatNotice =
  | {
      readonly kind: "blocked" | "review";
      readonly text: string;
      readonly step: { readonly id: string; readonly attempt: number };
    }
  | {
      readonly kind: "blocked";
      readonly text: string;
      readonly eventId: readonly [number, string, number];
    };

export function goalChatNotice(
  task: Pick<GoalChatState, "taskId" | "projectId">,
  event: GoalChatNotice & {
    readonly actor?: { readonly id: string; readonly name: string } | undefined;
  },
) {
  return {
    id: JSON.stringify([
      task.taskId,
      event.kind,
      ...("step" in event ? [event.step.id, event.step.attempt] : event.eventId),
    ]),
    projectId: task.projectId,
    taskId: task.taskId,
    kind: event.kind,
    ...(event.actor
      ? { actorId: event.actor.id, actorName: event.actor.name, composed: true }
      : { actorId: "workbench" }),
    text: event.text,
    ...("step" in event && { step: event.step }),
  };
}
