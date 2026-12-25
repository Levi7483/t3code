import type { InitiativeStatus } from "@t3tools/contracts/initiative";
import { msg, useMessages } from "gt-react";

import { Badge } from "../ui/badge";

const STATUS_LABELS = {
  active: msg({ context: "initiative status" })`Active`,
  paused: msg({ context: "initiative status" })`Paused`,
  archived: msg({ context: "initiative status" })`Archived`,
} as const;

export function InitiativeStatusBadge({ status }: { readonly status: InitiativeStatus }) {
  const m = useMessages();
  return (
    <Badge variant={status === "active" ? "success" : "secondary"}>
      {m(STATUS_LABELS[status])}
    </Badge>
  );
}
