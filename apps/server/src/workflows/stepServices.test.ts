import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import * as T3 from "./api.ts";
import { KeyValues, layerKeyValues } from "./stepServices.ts";
import { WorkflowInputError } from "./Workflows.ts";

const withStore = <A, E>(effect: Effect.Effect<A, E, KeyValues>) =>
  effect.pipe(
    Effect.provide(
      layerKeyValues.pipe(
        Layer.provide(
          Layer.effectDiscard(WorkflowsMigration).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
    ),
  );

const internalStoreKeys = [
  "workbench/",
  "workbench/task/forged",
  "workbench/by-key/forged",
  "workbench/manual-receipt/forged",
  "workbench/intent/forged",
  "workbench/result/forged",
  "workbench/future-internal-key",
] as const;

const assertRefused = (result: Result.Result<unknown, unknown>) => {
  assert.isTrue(Result.isFailure(result));
  if (Result.isFailure(result)) assert.instanceOf(result.failure, WorkflowInputError);
};

it.effect.each(internalStoreKeys)("public definition store cannot set internal key %s", (key) =>
  withStore(
    Effect.gen(function* () {
      const entry = T3.store.entry(key, T3.Schema.Json);
      const forged = { submittedBy: "forged" };
      assertRefused(yield* entry.set(forged).pipe(Effect.result));
      assert.deepStrictEqual(yield* T3.store.entries("workbench/", T3.Schema.Json), []);

      const keyValues = yield* KeyValues;
      yield* keyValues.set(key, '{"submittedBy":"trusted"}');
      assertRefused(yield* entry.set(forged).pipe(Effect.result));
      assert.deepStrictEqual(yield* entry.get, Option.some({ submittedBy: "trusted" }));
    }),
  ),
);

it.effect.each(internalStoreKeys)("public definition store cannot delete internal key %s", (key) =>
  withStore(
    Effect.gen(function* () {
      const keyValues = yield* KeyValues;
      yield* keyValues.set(key, '{"submittedBy":"trusted"}');
      const entry = T3.store.entry(key, T3.Schema.Json);
      assertRefused(yield* entry.delete.pipe(Effect.result));
      assert.deepStrictEqual(yield* entry.get, Option.some({ submittedBy: "trusted" }));
    }),
  ),
);

it.effect.each([
  { name: "create", existing: false, next: "forged" },
  { name: "overwrite", existing: true, next: "forged" },
  { name: "delete", existing: true, next: undefined },
  { name: "leave absent", existing: false, next: undefined },
])("public definition store cannot update internal state to $name", ({ existing, next }) =>
  withStore(
    Effect.gen(function* () {
      const key = "workbench/task/trusted";
      const keyValues = yield* KeyValues;
      if (existing) yield* keyValues.set(key, '"trusted"');
      const entry = T3.store.entry(key, T3.Schema.String);
      let changed = false;
      const result = yield* entry
        .update(() => {
          changed = true;
          return next;
        })
        .pipe(Effect.result);
      assertRefused(result);
      assert.isFalse(changed);
      assert.deepStrictEqual(yield* entry.get, existing ? Option.some("trusted") : Option.none());
    }),
  ),
);

it.effect.each(["switch", "workbench", "workbench-custom/task", "my/workbench/task"])(
  "public definition store retains normal mutations for %s",
  (key) =>
    withStore(
      Effect.gen(function* () {
        const entry = T3.store.entry(key, T3.Schema.Number);
        yield* entry.set(1);
        assert.deepStrictEqual(yield* entry.get, Option.some(1));
        yield* entry.set(2);
        assert.deepStrictEqual(
          yield* T3.store.transaction(
            entry.update((current) => Option.getOrElse(current, () => 0) + 1),
          ),
          Option.some(3),
        );
        assert.deepStrictEqual(yield* T3.store.entries(key, T3.Schema.Number), [{ key, value: 3 }]);
        assert.deepStrictEqual(yield* entry.update(() => undefined), Option.none());
        assert.deepStrictEqual(yield* entry.get, Option.none());
        assert.deepStrictEqual(yield* entry.update(() => 4), Option.some(4));
        yield* entry.delete;
        assert.deepStrictEqual(yield* entry.get, Option.none());
      }),
    ),
);

it.effect("raw KeyValues retains privileged internal dispatch mutations", () =>
  withStore(
    Effect.gen(function* () {
      const keyValues = yield* KeyValues;
      const key = "workbench/task/trusted";
      yield* keyValues.transaction(keyValues.set(key, '{"submittedBy":"trusted"}'));
      assert.deepStrictEqual(
        yield* T3.store.entry(key, T3.Schema.Json).get,
        Option.some({ submittedBy: "trusted" }),
      );
      yield* keyValues.set(key, '{"state":"running"}');
      assert.equal(yield* keyValues.get(key), '{"state":"running"}');
      yield* keyValues.delete(key);
      assert.deepStrictEqual(yield* T3.store.entries("workbench/", T3.Schema.Json), []);
    }),
  ),
);

it.effect("a refused public mutation rolls back its enclosing store transaction", () =>
  withStore(
    Effect.gen(function* () {
      const ordinary = T3.store.entry("ordinary", T3.Schema.Number);
      yield* ordinary.set(1);
      const result = yield* T3.store
        .transaction(
          Effect.gen(function* () {
            yield* ordinary.set(2);
            yield* T3.store.entry("workbench/task/forged", T3.Schema.String).set("forged");
          }),
        )
        .pipe(Effect.result);
      assertRefused(result);
      assert.deepStrictEqual(yield* ordinary.get, Option.some(1));
      assert.deepStrictEqual(yield* T3.store.entries("workbench/", T3.Schema.Json), []);
    }),
  ),
);
