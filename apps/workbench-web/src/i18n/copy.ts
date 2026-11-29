export type Translate = (
  chinese: string,
  english: string,
  values?: Readonly<Record<string, string | number>>,
) => string;

export const nativeCopy: Translate = (chinese, _english, values) =>
  chinese.replace(/\{(\w+)\}/g, (match, key) => String(values?.[key] ?? match));

export class LocalizedError extends Error {
  constructor(
    readonly messageFor: (t: Translate) => string,
    translate = nativeCopy,
  ) {
    super(messageFor(translate));
  }

  static from(cause: unknown, fallback: (t: Translate) => string): string | LocalizedError {
    if (cause instanceof LocalizedError) return cause;
    return cause instanceof Error ? cause.message : new LocalizedError(fallback);
  }
}
