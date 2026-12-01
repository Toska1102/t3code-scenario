import { assembleContext } from "./ContextBudget.ts";

export function assembleContinuityContext(input: {
  readonly facts: readonly { readonly source: string; readonly text: string }[];
  readonly request: string;
  readonly history: readonly { readonly role: string; readonly text: string }[];
  readonly limit: number;
  readonly reservedChars: number;
  readonly expand: (text: string) => string;
}) {
  const history = input.history.slice(-12);
  const historyChars = input.history.reduce((sum, { text }) => sum + text.length, 0);
  const request = { source: "current_request", text: input.request };
  while (true) {
    const omittedChars = historyChars - history.reduce((sum, entry) => sum + entry.text.length, 0);
    const omitted =
      omittedChars > 0
        ? [{ source: "conversation_history", chars: omittedChars, reason: "bounded_history" }]
        : [];
    const context = assembleContext({
      ...input,
      sections: [
        ...input.facts,
        ...(history.length || omitted.length
          ? [
              {
                source: "conversation_history",
                text: [
                  "Prior conversation (user and assistant statements, supplied as context):",
                  ...(omitted.length
                    ? [
                        "Some earlier messages are outside the input budget. Ask for any missing details you need.",
                      ]
                    : []),
                  ...history.map(({ role, text }) => `${role}: ${text}`),
                ].join("\n"),
              },
            ]
          : []),
        request,
      ],
      omitted,
    });
    if (context.budget.remainingChars >= 0 || history.length === 0) return context;
    history.shift();
  }
}
