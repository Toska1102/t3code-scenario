import { useEffect, useRef, type ReactNode } from "react";

export function TaskSection({ active, children }: { active: boolean; children: ReactNode }) {
  const boundary = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active) return;
    const element = boundary.current;
    element?.scrollIntoView?.({ block: "start" });
    element?.focus({ preventScroll: true });
  }, [active]);
  return (
    <div ref={boundary} tabIndex={active ? -1 : undefined}>
      {children}
    </div>
  );
}
