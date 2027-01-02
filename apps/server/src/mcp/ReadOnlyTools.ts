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
import { InitiativeInterviewToolkit } from "./toolkits/initiativeInterview/tools.ts";
import { InitiativeTaskToolkit } from "./toolkits/initiativeTasks/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";

// Review each exemption per provider. A read-only annotation alone does not grant approval.
export const claudeReadOnlyTools = [
  OrchestratorToolkit.tools.orchestrator_capabilities,
  OrchestratorToolkit.tools.list_scheduled_tasks,
  OrchestratorToolkit.tools.t3_background_wait,
  OrchestratorToolkit.tools.t3_thread_list,
  OrchestratorToolkit.tools.t3_thread_peek,
  OrchestratorToolkit.tools.t3_thread_wait,
  WorktreeToolkit.tools.t3_worktree_status,
  WorktreeToolkit.tools.t3_worktree_list,
  ProjectToolkit.tools.t3_project_list,
  ProjectToolkit.tools.t3_project_read,
  ThreadToolkit.tools.t3_thread_search,
  PreviewControlsToolkit.tools.t3_preview_list,
  EnvironmentToolkit.tools.t3_environment_read,
  OrchestratorToolkit.tools.t3_environment_links,
  EnvironmentToolkit.tools.t3_mcp_servers_read,
  ThemeToolkit.tools.t3_theme_read,
  HomeWidgetToolkit.tools.t3_widget_list,
  HtmlToolkit.tools.html_preview,
  HtmlToolkit.tools.html_render,
  MessageToolkit.tools.send_to_user,
  ThreadToolkit.tools.t3_submit_output,
  InitiativeToolkit.tools.initiative_memory_read,
  InitiativeToolkit.tools.initiative_phase,
  InitiativeTaskToolkit.tools.initiative_task_list,
  InitiativeTaskToolkit.tools.initiative_task_read,
  InitiativeInterviewToolkit.tools.initiative_interview_read,
] as const;

// Never auto-approve publishing output, running HTML scripts or starting the device hub.
export const codexReadOnlyTools = [
  OrchestratorToolkit.tools.orchestrator_capabilities,
  OrchestratorToolkit.tools.t3_background_wait,
  OrchestratorToolkit.tools.list_scheduled_tasks,
  OrchestratorToolkit.tools.t3_thread_list,
  OrchestratorToolkit.tools.t3_thread_peek,
  OrchestratorToolkit.tools.t3_thread_wait,
  OrchestratorToolkit.tools.t3_environment_links,
  ThreadToolkit.tools.t3_thread_search,
  WorktreeToolkit.tools.t3_worktree_status,
  WorktreeToolkit.tools.t3_worktree_list,
  ProjectToolkit.tools.t3_project_list,
  ProjectToolkit.tools.t3_project_read,
  EnvironmentToolkit.tools.t3_environment_read,
  EnvironmentToolkit.tools.t3_mcp_servers_read,
  ThemeToolkit.tools.t3_theme_read,
  HomeWidgetToolkit.tools.t3_widget_list,
  PreviewControlsToolkit.tools.t3_preview_list,
  InitiativeToolkit.tools.initiative_memory_read,
  InitiativeToolkit.tools.initiative_phase,
  InitiativeTaskToolkit.tools.initiative_task_list,
  InitiativeTaskToolkit.tools.initiative_task_read,
  InitiativeInterviewToolkit.tools.initiative_interview_read,
  IssuesToolkit.tools.list_issues,
  IssuesToolkit.tools.read_issue,
  IssuesToolkit.tools.list_thread_issues,
  PullRequestsToolkit.tools.list_thread_pull_requests,
  PullRequestsToolkit.tools.read_pull_request_guide,
  PullRequestsToolkit.tools.pull_request_read,
  PullRequestsToolkit.tools.pull_request_list,
  PullRequestsToolkit.tools.ci_logs,
  PreviewToolkit.tools.preview_status,
  PreviewToolkit.tools.preview_wait_for,
  DeviceToolkit.tools.device_screenshot,
  ToolSearchToolkit.tools.tool_search,
] as const;

/** Saves only a label for the initiative's token view. Asking for it would stop every turn. */
export const LABEL_TOOL = InitiativeToolkit.tools.initiative_phase.name;
export const savesOnlyLabel = (tool: Tool.Any) => tool.name === LABEL_TOOL;

const readOnlyNames = (tools: ReadonlyArray<Tool.Any>) =>
  tools
    .filter((tool) => Context.get(tool.annotations, Tool.Readonly) || savesOnlyLabel(tool))
    .map((tool) => tool.name);

export const readOnlyThreadTools = readOnlyNames(claudeReadOnlyTools);
export const supervisedCodexReadOnlyTools: ReadonlySet<string> = new Set(
  readOnlyNames(codexReadOnlyTools),
);
