import { useLayoutEffect, useRef, type ReactNode } from "react";

export function TaskDestinationSection({
  active,
  label,
  className,
  children,
}: {
  active: boolean;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const section = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (active) section.current?.focus();
  }, [active]);
  return (
    <section ref={section} tabIndex={-1} aria-label={label} className={className}>
      {children}
    </section>
  );
}
