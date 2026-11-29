import * as Data from "effect/Data";

export type Translate = (
  chinese: string,
  english: string,
  values?: Readonly<Record<string, string | number>>,
) => string;

export const nativeCopy: Translate = (chinese, _english, values) =>
  chinese.replace(/\{(\w+)\}/g, (match, key) => String(values?.[key] ?? match));

export class LocalizedError extends Data.TaggedError("LocalizedError")<{
  readonly message: string;
  readonly messageFor: (t: Translate) => string;
}> {
  constructor(messageFor: (t: Translate) => string, translate = nativeCopy) {
    super({ message: messageFor(translate), messageFor });
  }

  static from(cause: unknown, fallback: (t: Translate) => string): string | LocalizedError {
    if (cause instanceof LocalizedError) return cause;
    return cause instanceof Error ? cause.message : new LocalizedError(fallback);
  }
}
