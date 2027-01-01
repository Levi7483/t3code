import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { InitiativeWorkerToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(InitiativeWorkerToolkit, {
  initiative_worker_retry_setup: McpToolAccess.writesThreads(
    ({ worker }) => [worker],
    () => new OrchestratorMcpFailure({ code: "orchestration_error", message: "Not built yet." }),
  ),
});
