// The workbench dispatch form, as the 03.02 board lays it out: the confirmed version this
// dispatch runs, the form's fields, and the tasks already on the same version. Tickets 06–09
// mount this where the boards do; unknown network outcomes are the caller's to resolve by key.
import { Loader2Icon, PaperclipIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useId, useState, type FormEvent, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";

/** One field of the workflow's dispatch form, as the workflow version defines it. */
export interface DispatchFormField {
  /** Stable identifier; the value's key in `DispatchFormValues`. */
  readonly id: string;
  readonly label: string;
  readonly kind: "shortText" | "longText" | "file";
  readonly required?: boolean;
  readonly help?: string;
}

export type DispatchFormValues = Readonly<Record<string, string>>;

/** A task already dispatched on the same workflow version, as the board's table lists it. */
export interface SameVersionTask {
  readonly taskId: string;
  readonly number: string;
  readonly title: string;
  readonly status: "pending" | "inReview" | "completed" | "failed";
}

export interface WorkbenchDispatchFormProps {
  readonly title: string;
  readonly description?: string;
  /** The confirmed workflow version this dispatch runs, shown so it can be checked. */
  readonly versionLabel: string;
  readonly fields: ReadonlyArray<DispatchFormField>;
  readonly values: DispatchFormValues;
  readonly onValuesChange: (values: DispatchFormValues) => void;
  readonly sameVersionTasks?: ReadonlyArray<SameVersionTask>;
  readonly submitting?: boolean;
  /** Set while a previous submit's outcome is unknown, until the key was resolved. */
  readonly resolving?: boolean;
  readonly error?: string;
  readonly onSubmit: (values: DispatchFormValues) => void;
  readonly onCancel?: () => void;
  /** The actions beside the submit button, such as "confirm and dispatch". */
  readonly footerExtras?: ReactNode;
  readonly className?: string;
}

const statusBadge = (status: SameVersionTask["status"], gt: ReturnType<typeof useGT>) => {
  switch (status) {
    case "completed":
      return <Badge variant="success">{gt("Completed")}</Badge>;
    case "inReview":
      return <Badge variant="warning">{gt("Awaiting review")}</Badge>;
    case "failed":
      return <Badge variant="error">{gt("Failed")}</Badge>;
    default:
      return <Badge variant="info">{gt("Running")}</Badge>;
  }
};

/** Dispatches on this version, so the person dispatching sees what they are adding to. */
export function WorkbenchDispatchForm({
  title,
  description,
  versionLabel,
  fields,
  values,
  onValuesChange,
  sameVersionTasks,
  submitting = false,
  resolving = false,
  error,
  onSubmit,
  onCancel,
  footerExtras,
  className,
}: WorkbenchDispatchFormProps) {
  const gt = useGT();
  const formId = useId();
  const [localError, setLocalError] = useState<string | undefined>(undefined);
  const shownError = error ?? localError;
  const busy = submitting || resolving;

  const set = (id: string, value: string) => onValuesChange({ ...values, [id]: value });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const missing = fields.find(
      (field) => field.required === true && (values[field.id] ?? "").trim() === "",
    );
    if (missing !== undefined) {
      setLocalError(gt(`"${missing.label}" is required.`));
      return;
    }
    setLocalError(undefined);
    onSubmit(values);
  };

  return (
    <form
      onSubmit={submit}
      className={cn(
        "flex w-[560px] max-w-full flex-col gap-4 rounded-xl border border-border/60 bg-background p-6",
        className,
      )}
      aria-label={title}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-base font-semibold">{title}</h2>
          {description !== undefined && (
            <p className="text-sm text-muted-foreground">{description}</p>
          )}
        </div>
        {onCancel !== undefined && (
          <Button variant="ghost" size="icon" onClick={onCancel} aria-label={gt("Cancel")}>
            <XIcon className="size-4" />
          </Button>
        )}
      </div>

      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-4">
          <div className="text-sm font-medium">{gt("Input for this dispatch")}</div>
          {fields.map((field) => {
            const fieldId = `${formId}-${field.id}`;
            return (
              <div key={field.id} className="flex flex-col gap-1.5">
                <label htmlFor={fieldId} className="text-sm text-foreground/90">
                  {field.label}
                  {field.required === true && <span className="text-destructive"> *</span>}
                </label>
                {field.kind === "shortText" && (
                  <Input
                    id={fieldId}
                    value={values[field.id] ?? ""}
                    onChange={(event) => set(field.id, event.target.value)}
                    disabled={busy}
                  />
                )}
                {field.kind === "longText" && (
                  <Textarea
                    id={fieldId}
                    rows={3}
                    value={values[field.id] ?? ""}
                    onChange={(event) => set(field.id, event.target.value)}
                    disabled={busy}
                  />
                )}
                {field.kind === "file" && (
                  <div className="flex items-center gap-2 rounded-md border border-dashed border-border/60 px-3 py-2">
                    <PaperclipIcon className="size-4 text-muted-foreground" />
                    <span className="flex-1 truncate text-sm text-muted-foreground">
                      {values[field.id] ?? gt("No file chosen")}
                    </span>
                    {/* The file content itself is handed over by the host surface (ticket 08);
                        this form records the real file's name so the dispatch is inspectable. */}
                    <input
                      id={fieldId}
                      type="file"
                      className="hidden"
                      disabled={busy}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file !== undefined) set(field.id, file.name);
                      }}
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => document.getElementById(fieldId)?.click()}
                    >
                      {gt("Choose file")}
                    </Button>
                  </div>
                )}
                {field.help !== undefined && (
                  <p className="text-xs text-muted-foreground">{field.help}</p>
                )}
              </div>
            );
          })}
        </div>

        {sameVersionTasks !== undefined && sameVersionTasks.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="text-sm font-medium">
              {gt("Tasks on this version")}{" "}
              <span className="text-muted-foreground">{versionLabel}</span>
            </div>
            <div className="overflow-hidden rounded-md border border-border/60">
              <table className="w-full text-sm">
                <thead className="bg-muted/40 text-left text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-normal">{gt("Task")}</th>
                    <th className="px-3 py-2 font-normal">{gt("Role")}</th>
                    <th className="px-3 py-2 font-normal">{gt("Status")}</th>
                  </tr>
                </thead>
                <tbody>
                  {sameVersionTasks.map((task) => (
                    <tr key={task.taskId} className="border-t border-border/40">
                      <td className="px-3 py-2">{task.number}</td>
                      <td className="px-3 py-2">{task.title}</td>
                      <td className="px-3 py-2">{statusBadge(task.status, gt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {shownError !== undefined && (
          <div
            role="alert"
            className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {shownError}
          </div>
        )}
      </div>

      <div className="mt-1 flex items-center justify-end gap-2">
        {onCancel !== undefined && (
          <Button type="button" variant="secondary" onClick={onCancel} disabled={busy}>
            {gt("Cancel")}
          </Button>
        )}
        {footerExtras}
        <Button type="submit" disabled={busy}>
          {busy && <Loader2Icon className="size-4 animate-spin" />}
          {gt("Dispatch and run")}
        </Button>
      </div>
    </form>
  );
}
