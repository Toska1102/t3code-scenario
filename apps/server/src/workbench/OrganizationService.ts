import * as NodeSqlite from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isWorkbenchHidden } from "../../../../packages/workbench-adapters/src/sqlite/tombstones.ts";

import { OrganizationFailure } from "@t3tools/contracts/workbenchOrganization";
import { openOrganizationRepository } from "../../../../packages/workbench-adapters/src/sqlite/organizationRepository.ts";
import { readConfigurationImpact } from "../../../../packages/workbench-adapters/src/sqlite/configurationImpact.ts";
import type {
  ConfigurationImpact,
  ConfigurationImpactTarget,
} from "@t3tools/contracts/workbenchOrganization";
import {
  createOrganizationService,
  OrganizationInvalidError,
  RevisionConflictError,
  type SaveOrganizationCommand,
  type StoredOrganization,
} from "../../../../packages/workbench-core/src/teams/organization/SaveOrganization.ts";
import {
  RolePromptConflictError,
  RolePromptRequestConflictError,
  saveRolePrompt,
  type SaveRolePromptCommand,
} from "../../../../packages/workbench-core/src/teams/application/SaveRolePrompt.ts";
import * as ServerConfig from "../config.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";

export class OrganizationRequestError extends Schema.TaggedError<OrganizationRequestError>()(
  "OrganizationRequestError",
  {
    status: Schema.Number,
    error: OrganizationFailure.fields.error,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrganizationService extends Context.Service<
  OrganizationService,
  {
    readonly load: (
      teamId: string,
      actor: string,
    ) => Effect.Effect<StoredOrganization, OrganizationRequestError>;
    readonly save: (
      command: SaveOrganizationCommand,
      actor: string,
    ) => Effect.Effect<{ revision: number }, OrganizationRequestError>;
    readonly saveRolePrompt: (
      command: SaveRolePromptCommand,
      actor: string,
    ) => Effect.Effect<StoredOrganization, OrganizationRequestError>;
    readonly impact: (
      target: ConfigurationImpactTarget,
    ) => Effect.Effect<ConfigurationImpact, OrganizationRequestError>;
  }
>()("t3/workbench/OrganizationService") {}

const isOrganizationRequestError = Schema.is(OrganizationRequestError);

const failure = (cause: unknown) => {
  if (isOrganizationRequestError(cause)) return cause;
  if (cause instanceof OrganizationInvalidError) {
    return new OrganizationRequestError({
      status: 400,
      error: { code: "validation_failed", message: cause.message, issues: cause.issues },
    });
  }
  if (cause instanceof RolePromptConflictError) {
    return new OrganizationRequestError({
      status: 409,
      error: {
        code: "prompt_conflict",
        message: cause.message,
        currentRevision: cause.currentRevision,
        ...(cause.currentPrompt === undefined ? {} : { currentPrompt: cause.currentPrompt }),
      },
    });
  }
  if (cause instanceof RolePromptRequestConflictError) {
    return new OrganizationRequestError({
      status: 409,
      error: { code: "request_conflict", message: cause.message },
    });
  }
  if (cause instanceof RevisionConflictError) {
    return new OrganizationRequestError({
      status: 409,
      error: {
        code: "revision_conflict",
        message: cause.message,
        expectedRevision: cause.expectedRevision,
        currentRevision: cause.currentRevision,
      },
    });
  }
  return new OrganizationRequestError({
    status: 500,
    error: { code: "internal_error", message: "The organization could not be read or saved." },
    cause,
  });
};

const notFound = () =>
  new OrganizationRequestError({
    status: 404,
    error: { code: "not_found", message: "The team was not found." },
  });

const make = Effect.gen(function* () {
  yield* SqlClient.SqlClient;
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const database = new NodeSqlite.DatabaseSync(dbPath);
      database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 0");
      return database;
    }),
    (database) => Effect.sync(() => database.close()),
  );
  const service = (actor: string) =>
    createOrganizationService({ repository: openOrganizationRepository(db, actor) });
  const busyRetry = {
    while: (error: OrganizationRequestError) => isSqliteBusy(error.cause),
    schedule: Schedule.spaced("25 millis"),
    times: 200,
  };
  const load = Effect.fn("OrganizationService.load")((teamId: string, actor: string) =>
    Effect.tryPromise({
      try: async () => {
        const stored = await service(actor).loadOrganization(teamId);
        if (!stored) throw notFound();
        return stored;
      },
      catch: failure,
    }).pipe(Effect.retry(busyRetry)),
  );
  const save = Effect.fn("OrganizationService.save")(
    (command: SaveOrganizationCommand, actor: string) =>
      Effect.tryPromise({
        try: async () => {
          const organization = service(actor);
          if (!(await organization.loadOrganization(command.teamId))) throw notFound();
          try {
            return await organization.saveOrganization(command);
          } catch (cause) {
            if (isWorkbenchHidden(db, "team", command.teamId)) throw notFound();
            throw cause;
          }
        },
        catch: failure,
      }).pipe(Effect.retry(busyRetry)),
  );
  const publishPrompt = Effect.fn("OrganizationService.saveRolePrompt")(
    (command: SaveRolePromptCommand, actor: string) =>
      Effect.tryPromise({
        try: async () => {
          const stored = await saveRolePrompt(openOrganizationRepository(db, actor), command);
          if (!stored) throw notFound();
          return stored;
        },
        catch: failure,
      }).pipe(Effect.retry(busyRetry)),
  );
  const impact = Effect.fn("OrganizationService.impact")((target: ConfigurationImpactTarget) =>
    Effect.try({ try: () => readConfigurationImpact(db, target), catch: failure }).pipe(
      Effect.retry(busyRetry),
    ),
  );
  return OrganizationService.of({ load, save, saveRolePrompt: publishPrompt, impact });
});

export const layer = Layer.effect(OrganizationService, make);
