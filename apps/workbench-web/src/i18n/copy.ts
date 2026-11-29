export type Translate = (
  chinese: string,
  english: string,
  values?: Readonly<Record<string, string | number>>,
) => string;

export const nativeCopy: Translate = (chinese, _english, values) =>
  chinese.replace(/\{(\w+)\}/g, (match, key) => String(values?.[key] ?? match));

type ErrorMessage = (t: Translate) => string;
export type LocalizedError = Error & { messageFor: ErrorMessage };

export const LocalizedError = {
  make(messageFor: ErrorMessage, translate = nativeCopy): LocalizedError {
    return Object.assign(new Error(messageFor(translate)), { messageFor });
  },
  is(cause: unknown): cause is LocalizedError {
    return (
      cause instanceof Error && "messageFor" in cause && typeof cause.messageFor === "function"
    );
  },
  from(cause: unknown, fallback: ErrorMessage): string | LocalizedError {
    if (LocalizedError.is(cause)) return cause;
    return cause instanceof Error ? cause.message : LocalizedError.make(fallback);
  },
};
