/**
 * What a complete read of a Linear project changes in an initiative's tasks. It never decides
 * anything about a task: not its worker, place or resolution, nor whether it exists once added.
 */
import {
  type InitiativeTaskOutcome,
  INITIATIVE_TASK_DESCRIPTION_MAX_CHARS,
  INITIATIVE_TASK_TITLE_MAX_CHARS,
  type InitiativeTaskIssue,
} from "@t3tools/contracts/initiativeTask";
import type {
  LinearProjectIssue,
  LinearProjectRefresh,
} from "@t3tools/issue-tracker-linear/server/LinearProjectReader";
import { LINEAR_KIND } from "@t3tools/issue-tracker-linear/shared/issueUrl";

import { isSameIssue, type LinearPresence } from "./InitiativeTaskService.ts";

/** A row of `initiative_linear_issues`, without its initiative. */
export interface LinearIssueRow {
  readonly issue_id: string;
  /** The issue as last read, without its description. */
  readonly issue_json: string;
  /** `unlinked` rows only keep `reopened_at`, for when the project is linked again. */
  readonly presence: LinearPresence | "unlinked";
  readonly outcome: InitiativeTaskOutcome | null;
  readonly task_id: string | null;
  /** The task text last derived from Linear; null without a task that shows the issue. */
  readonly linear_title: string | null;
  readonly linear_description: string | null;
  /** 1 while a refresh may overwrite the task's text, unless it was edited since the last. */
  readonly follows_title: number;
  readonly follows_description: number;
  /** When the user reopened the task although its issue is closed. */
  readonly reopened_at: string | null;
}

interface SavedTask {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly issue: InitiativeTaskIssue | null;
}

/** Made from the issue's permanent id, so an issue can't be imported twice. */
export const LINEAR_TASK_ID_PREFIX = "linear:";

const cut = (text: string, max: number, note: string) => {
  if (text.length <= max) return text;
  const end = max - note.length;
  // Never between the two halves of one character.
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end) + note;
};

const taskText = (issue: LinearProjectIssue) => ({
  title: cut(
    issue.title.trim() || issue.identifier,
    INITIATIVE_TASK_TITLE_MAX_CHARS,
    "… (rest in Linear)",
  ),
  description: cut(
    issue.description ?? "",
    INITIATIVE_TASK_DESCRIPTION_MAX_CHARS,
    "\n\nThe rest is in Linear.",
  ),
});

/** Null for an open issue, and for a kind of state T3 doesn't know. */
const outcomeOf = ({ state }: LinearProjectIssue): InitiativeTaskOutcome | null => {
  switch (state.type) {
    case "completed":
      return "done";
    case "canceled":
    case "duplicate":
      return "canceled";
    default:
      return null;
  }
};

const encodeIssue = ({ description: _description, ...issue }: LinearProjectIssue) =>
  JSON.stringify(issue);

const isSameRow = (left: LinearIssueRow | undefined, right: LinearIssueRow) =>
  left !== undefined &&
  (Object.keys(right) as Array<keyof LinearIssueRow>).every((key) => left[key] === right[key]);

const oldestFirst = (left: LinearProjectIssue, right: LinearProjectIssue) =>
  left.createdAt.localeCompare(right.createdAt) ||
  left.identifier.localeCompare(right.identifier, "en", { numeric: true });

/** Only what differs from what is saved, so an unchanged project changes nothing. */
export function reconcileLinearIssues({
  read,
  rows,
  tasks,
  room,
}: {
  readonly read: Pick<LinearProjectRefresh, "issues" | "removed">;
  readonly rows: ReadonlyArray<LinearIssueRow>;
  readonly tasks: ReadonlyArray<SavedTask>;
  /** How many tasks the initiative can still take. */
  readonly room: number;
}) {
  const saved = new Map(rows.map((row) => [row.issue_id, row]));
  const taskIds = new Set(tasks.map(({ id }) => id));
  const byIssueId = new Map<string, SavedTask>();
  /** Those that don't have the issue's permanent id yet. */
  const byKey = new Map<string, SavedTask>();
  for (const task of tasks) {
    if (task.issue?.tracker !== LINEAR_KIND) continue;
    if (task.issue.externalId === undefined) byKey.set(task.issue.key.toLowerCase(), task);
    else byIssueId.set(task.issue.externalId, task);
  }

  const changedRows: Array<LinearIssueRow> = [];
  const removedRows: Array<string> = [];
  const changedTasks: Array<Pick<SavedTask, "id"> & Partial<SavedTask>> = [];
  const newTasks: Array<SavedTask & { readonly issue: InitiativeTaskIssue }> = [];
  let notAdded = 0;

  const save = (row: LinearIssueRow) => {
    if (!isSameRow(saved.get(row.issue_id), row)) changedRows.push(row);
  };

  const readOne = (issue: LinearProjectIssue, presence: LinearPresence) => {
    const row = saved.get(issue.id);
    const text = taskText(issue);
    const outcome = outcomeOf(issue);
    const reference: InitiativeTaskIssue = {
      tracker: LINEAR_KIND,
      key: issue.identifier,
      url: issue.url,
      externalId: issue.id,
    };
    const importedId = `${LINEAR_TASK_ID_PREFIX}${issue.id}`;
    const facts = {
      issue_id: issue.id,
      issue_json: encodeIssue(issue),
      presence,
      outcome,
    };
    const withoutText = {
      linear_title: null,
      linear_description: null,
      follows_title: 0,
      follows_description: 0,
      reopened_at: null,
    };

    const sameKey = byKey.get(issue.identifier.toLowerCase());
    const task =
      byIssueId.get(issue.id) ??
      (sameKey?.issue && isSameIssue(sameKey.issue, reference) ? sameKey : undefined);
    if (task !== undefined) {
      const followed =
        row !== undefined &&
        row.presence !== "unlinked" &&
        row.task_id === task.id &&
        task.issue?.externalId === issue.id
          ? row
          : undefined;
      // A copy kept by an unlink follows again where nobody edited it. A task made by hand keeps
      // its text.
      const follows = (field: "title" | "description") =>
        followed !== undefined
          ? followed[`follows_${field}`] === 1 && task[field] === followed[`linear_${field}`]
          : (row === undefined || row.presence === "unlinked") &&
            task.id === importedId &&
            task[field] === text[field];
      const followsTitle = follows("title");
      const followsDescription = follows("description");
      const change = {
        ...(followsTitle && task.title !== text.title ? { title: text.title } : {}),
        ...(followsDescription && task.description !== text.description
          ? { description: text.description }
          : {}),
        ...(task.issue?.externalId === reference.externalId &&
        task.issue?.key === reference.key &&
        task.issue?.url === reference.url
          ? {}
          : { issue: reference }),
      };
      if (Object.keys(change).length > 0) changedTasks.push({ id: task.id, ...change });
      save({
        ...facts,
        task_id: task.id,
        linear_title: text.title,
        linear_description: text.description,
        follows_title: followsTitle ? 1 : 0,
        follows_description: followsDescription ? 1 : 0,
        // Once the issue is open again, its next closing counts.
        reopened_at: outcome !== null && row?.task_id === task.id ? row.reopened_at : null,
      });
      return;
    }

    const earlierTask = taskIds.has(importedId) ? importedId : (row?.task_id ?? null);
    if (earlierTask !== null) {
      // The user took the issue off its task, so it isn't imported again.
      save({ ...facts, ...withoutText, task_id: earlierTask });
      return;
    }
    if (presence !== "in-project") {
      removedRows.push(issue.id);
      return;
    }
    const isOpen = outcome === null && issue.archivedAt === null && !issue.trashed;
    if (isOpen && newTasks.length < room) {
      newTasks.push({ id: importedId, ...text, issue: reference });
      save({
        ...facts,
        task_id: importedId,
        linear_title: text.title,
        linear_description: text.description,
        follows_title: 1,
        follows_description: 1,
        reopened_at: null,
      });
      return;
    }
    if (isOpen) notAdded += 1;
    save({ ...facts, ...withoutText, task_id: null });
  };

  for (const issue of read.issues.toSorted(oldestFirst)) readOne(issue, "in-project");
  for (const removal of read.removed) {
    if (removal.reason === "moved") {
      readOne(removal.after, "moved");
      continue;
    }
    const row = saved.get(removal.before.id);
    if (row === undefined) continue;
    if (row.task_id === null) removedRows.push(row.issue_id);
    else save({ ...row, presence: "not-visible" });
  }
  return { changedRows, removedRows, changedTasks, newTasks, notAdded };
}
