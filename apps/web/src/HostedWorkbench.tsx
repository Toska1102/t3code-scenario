import { useState } from "react";
import { T, useGT, useMessages } from "gt-react";
import { connectionErrorText } from "@t3tools/client-runtime/connection";
import { EmbeddedWorkbench } from "@t3tools/workbench-web/embedded";

import { HostedEmptyState } from "./components/HostedEmptyState";
import { Button } from "./components/ui/button";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "./components/ui/select";
import { useEnvironments } from "./state/environments";
import { createHostedWorkbenchTransport } from "./rpc/workbench";
import { selectHostedWorkbenchEnvironment } from "./hostedWorkbench.logic";

const SELECTION_KEY = "t3code:workbench-environment";

export default function HostedWorkbench() {
  const gt = useGT();
  const messages = useMessages();
  const { isReady, environments } = useEnvironments();
  const [requestedId] = useState(() => window.sessionStorage.getItem(SELECTION_KEY));
  const enabled = environments.filter((environment) => environment.entry.enabled);
  const [binding, setBinding] = useState<{
    environmentId: string;
    transport: typeof fetch;
  } | null>(null);
  const selected = selectHostedWorkbenchEnvironment(
    enabled,
    requestedId ?? binding?.environmentId ?? null,
  );
  if (
    selected?.connection.phase === "connected" &&
    binding?.environmentId !== selected.environmentId
  ) {
    setBinding({
      environmentId: selected.environmentId,
      transport: createHostedWorkbenchTransport(selected.environmentId),
    });
  }
  const settings = (
    <Button render={<a href="/settings/connections" />} variant="outline">
      <T>Settings</T>
    </Button>
  );
  return (
    <>
      <div className="flex flex-wrap items-center justify-end gap-3 border-b px-4 py-2">
        <Select
          value={selected?.environmentId ?? null}
          items={enabled.map((environment) => ({
            value: environment.environmentId,
            label: environment.label,
          }))}
          onValueChange={(value) => {
            if (typeof value !== "string" || value === selected?.environmentId) return;
            window.sessionStorage.setItem(SELECTION_KEY, value);
            window.location.assign("/");
          }}
        >
          <SelectTrigger aria-label={gt("Environment")}>
            <SelectValue placeholder={gt("Environment")} />
          </SelectTrigger>
          <SelectPopup>
            {enabled.map((environment) => (
              <SelectItem key={environment.environmentId} value={environment.environmentId}>
                {environment.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {settings}
      </div>
      {!isReady ? (
        <p role="status">
          <T>Loading...</T>
        </p>
      ) : selected && binding?.environmentId === selected.environmentId ? (
        <div className="hosted-workbench">
          <EmbeddedWorkbench key={selected.environmentId} transport={binding.transport} />
        </div>
      ) : selected ? (
        <p role="status">
          {connectionErrorText(selected.connection, messages) ?? gt("Connecting...")}
        </p>
      ) : requestedId === null ? (
        <HostedEmptyState />
      ) : (
        <p role="status">
          <T>No environments connected.</T>
        </p>
      )}
    </>
  );
}
