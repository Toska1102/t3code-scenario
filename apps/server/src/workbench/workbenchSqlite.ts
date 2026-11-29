import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { isSqlError } from "effect/sql/SqlError";

export const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error && "errcode" in cause && cause.errcode === 5;

export const isSqliteContention = (cause: unknown) =>
  isSqliteBusy(cause) || (isSqlError(cause) && cause.reason._tag === "LockTimeoutError");

export const sqliteEffect = Effect.fn("workbenchSqlite.operation")(<Value>(action: () => Value) =>
  Effect.try({
    try: action,
    catch: (cause) => ({ _tag: "WorkbenchSqliteError" as const, cause }),
  }).pipe(
    Effect.retry({
      while: (error) => isSqliteBusy(error.cause),
      schedule: Schedule.spaced("25 millis"),
      times: 200,
    }),
    Effect.catch((error) => Effect.die(error.cause)),
  ),
);
