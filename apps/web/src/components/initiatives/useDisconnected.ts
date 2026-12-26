import { connectionErrorText, connectionStatusText } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";

import { useEnvironmentConnection } from "~/state/presentation";

const NOT_CONNECTED_PHASES: ReadonlySet<string> = new Set([
  "offline",
  "reconnecting",
  "error",
  "unsupported",
]);

/** Why nothing more can load from this environment now. Null while it is, or first gets, connected. */
export function useDisconnected(environmentId: EnvironmentId) {
  const m = useMessages();
  const { connection } = useEnvironmentConnection(environmentId);
  return connection !== null && NOT_CONNECTED_PHASES.has(connection.phase)
    ? { reason: connectionErrorText(connection, m) ?? connectionStatusText(connection, m) }
    : null;
}
