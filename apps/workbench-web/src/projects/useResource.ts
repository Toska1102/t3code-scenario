import { useEffect, useState } from "react";

export type Resource<Value> =
  | { status: "loading" }
  | { status: "ready"; value: Value }
  | { status: "failed"; message: string };

export function useResource<Value>(
  load: (signal: AbortSignal) => Promise<Value>,
  refresh: number | string = 0,
) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    load: typeof load;
    attempt: number;
    refresh: number | string;
    resource: Resource<Value>;
  }>();
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted)
          setResult({ load, attempt, refresh, resource: { status: "ready", value } });
      },
      (error: unknown) => {
        if (!controller.signal.aborted)
          setResult({
            load,
            attempt,
            refresh,
            resource: {
              status: "failed",
              message: error instanceof Error ? error.message : "无法加载，请重试。",
            },
          });
      },
    );
    return () => controller.abort();
  }, [load, attempt, refresh]);
  const resource: Resource<Value> =
    result?.load === load && result.attempt === attempt ? result.resource : { status: "loading" };
  const pending = result?.load !== load || result.attempt !== attempt || result.refresh !== refresh;
  return { resource, pending, retry: () => setAttempt((value) => value + 1) };
}
