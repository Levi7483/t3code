import * as Context from "effect/Context";
import * as Tool from "effect/ai/Tool";

import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { HomeWidgetToolkit } from "./toolkits/homeWidgets/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { InitiativeToolkit } from "./toolkits/initiative/tools.ts";
import { InitiativeTaskToolkit } from "./toolkits/initiativeTasks/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";

const isReadOnly = (tool: Tool.Any) => Context.get(tool.annotations, Tool.Readonly);

export const readOnlyThreadTools = [
  ...Object.values(OrchestratorToolkit.tools),
  ...Object.values(ThreadToolkit.tools),
  ...Object.values(WorktreeToolkit.tools),
  ...Object.values(ProjectToolkit.tools),
  ...Object.values(EnvironmentToolkit.tools),
  ...Object.values(ThemeToolkit.tools),
  ...Object.values(HomeWidgetToolkit.tools),
  ...Object.values(PreviewControlsToolkit.tools),
  ...Object.values(HtmlToolkit.tools),
  ...Object.values(MessageToolkit.tools),
  ...Object.values(InitiativeToolkit.tools),
  ...Object.values(InitiativeTaskToolkit.tools),
]
  .filter(isReadOnly)
  .map((tool) => tool.name);

// Read-only tools can still publish output, run page scripts with network access
// (html_preview), or install and start the device hub (device_list).
const requiresApproval = new Set([
  "send_to_user",
  "t3_submit_output",
  "html_render",
  "html_preview",
  "device_list",
]);

const otherReadOnlyTools = [
  ...Object.values(IssuesToolkit.tools),
  ...Object.values(PullRequestsToolkit.tools),
  ...Object.values(PreviewToolkit.tools),
  ...Object.values(DeviceToolkit.tools),
  ...Object.values(ToolSearchToolkit.tools),
]
  .filter(isReadOnly)
  .map((tool) => tool.name);

export const supervisedCodexReadOnlyTools: ReadonlySet<string> = new Set(
  [...readOnlyThreadTools, ...otherReadOnlyTools].filter((name) => !requiresApproval.has(name)),
);
