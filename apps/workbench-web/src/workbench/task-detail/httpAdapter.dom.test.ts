import { expect, it, vi } from "vite-plus/test";

import { createTaskDetailClient } from "./httpAdapter";

it("reads one bounded scoped history page at a time and never sends to internal conversations", async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        messages: [{ id: "message-1", role: "assistant", text: "first", status: "sent" }],
        nextCursor: { stepIndex: 2, afterPosition: 5, binding: "exact-thread" },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        messages: [
          { id: "message-1", role: "assistant", text: "first", status: "sent" },
          { id: "message-2", role: "assistant", text: "second", status: "sent" },
        ],
        nextCursor: null,
      }),
    );
  const client = createTaskDetailClient("project /one", transport);
  const scope = { taskId: "task/two", kind: "step-thread" as const, stepId: "draft/one" };
  const controller = new AbortController();
  const first = await client.ports.conversations.readHistoryPage(
    scope,
    undefined,
    controller.signal,
  );
  expect(first.messages.map((message) => message.id)).toEqual(["message-1"]);
  expect(transport).toHaveBeenCalledTimes(1);
  const second = await client.ports.conversations.readHistoryPage(
    scope,
    first.nextCursor!,
    controller.signal,
  );
  expect(second.messages.map((message) => message.id)).toEqual(["message-1", "message-2"]);
  expect(transport.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  expect(transport.mock.calls.map(([url]) => String(url))).toEqual([
    "/api/workbench/projects/project%20%2Fone/tasks/task%2Ftwo/messages?kind=step-thread&stepId=draft%2Fone",
    "/api/workbench/projects/project%20%2Fone/tasks/task%2Ftwo/messages?kind=step-thread&stepId=draft%2Fone&stepIndex=2&afterPosition=5&binding=exact-thread",
  ]);
  await expect(client.ports.conversations.sendMessage(scope, "continue")).rejects.toThrow("只读");
  expect(transport).toHaveBeenCalledTimes(2);
});

it("rejects non-advancing history and foreign workflow snapshots while accepting an absent result", async () => {
  const cursor = { stepIndex: 0, afterPosition: 1, binding: "thread" };
  const transport = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    if (String(input).endsWith("/execution/result")) return Response.json(null);
    if (String(input).endsWith("/workflow-version"))
      return Response.json({ projectId: "other-project" });
    return Response.json({ messages: [], nextCursor: cursor });
  });
  const client = createTaskDetailClient("project-a", transport);
  await expect(client.result("manual")).resolves.toBeNull();
  await expect(client.version("manual")).rejects.toThrow("不属于当前项目");
  await expect(
    client.ports.conversations.readHistoryPage(
      { taskId: "manual", kind: "observer", stepId: null },
      cursor,
    ),
  ).rejects.toThrow("分页未前进");
});

it("reconnects authenticated desktop event streams and cancels streams and listeners on close", async () => {
  const originalWindow = window;
  vi.stubGlobal("window", {
    desktopBridge: {
      getLocalEnvironmentBootstraps: () => [
        { id: "primary", httpBaseUrl: "http://127.0.0.1:4773/" },
      ],
      getLocalEnvironmentBearerToken: async () => "test-session",
    },
    addEventListener: originalWindow.addEventListener.bind(originalWindow),
    removeEventListener: originalWindow.removeEventListener.bind(originalWindow),
  });
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const cancelled = vi.fn();
  using transport = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new TypeError("disconnected"))
    .mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              stream = controller;
            },
            cancel: cancelled,
          }),
        ),
    );
  const handlers = { onGap: vi.fn(), onEvent: vi.fn(), onTransportError: vi.fn() };
  const subscription = createTaskDetailClient("project-a").ports.events.subscribe(
    "manual",
    handlers,
  );
  using _connection = { [Symbol.dispose]: subscription.close };
  await vi.waitFor(() => expect(handlers.onTransportError).toHaveBeenCalledOnce());
  originalWindow.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(handlers.onGap).toHaveBeenCalledOnce());
  const encode = (text: string) => new TextEncoder().encode(text);
  stream!.enqueue(encode("event: resync\r"));
  stream!.enqueue(encode("\ndata: {}\r\n\r\n"));
  await vi.waitFor(() => expect(handlers.onGap).toHaveBeenCalledTimes(2));
  const [url, options] = transport.mock.calls[1]!;
  expect(url).toBe("http://127.0.0.1:4773/api/workbench/projects/project-a/tasks/manual/events");
  expect(options?.credentials).toBe("omit");
  expect(new Headers(options?.headers).get("authorization")).toBe("Bearer test-session");
  expect(new Headers(options?.headers).get("accept")).toBe("text/event-stream");
  subscription.close();
  await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
  expect(options?.signal?.aborted).toBe(true);
  originalWindow.dispatchEvent(new Event("online"));
  expect(transport).toHaveBeenCalledTimes(2);
});
