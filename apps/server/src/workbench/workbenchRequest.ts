import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as ServerHttp from "../http.ts";

export const decodeWorkbenchBody = Effect.fn("WorkbenchHttp.decodeBody")(function* <A, I>(
  schema: Schema.Codec<A, I>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return yield* request.json.pipe(
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(ServerHttp.API_MAX_BODY_BYTES),
    ),
    Effect.flatMap(Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })),
  );
});
