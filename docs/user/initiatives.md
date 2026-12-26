# Initiatives

An initiative gives one big effort its own coordinator chat. You talk to the coordinator, and it hands the work to other threads, called workers, that share the initiative's instructions and memory.

Use an ordinary thread for a single task. Start an initiative when the work splits into several tasks that follow the same rules.

## Start one

1. Open **Initiatives** from the sidebar footer or the command palette, on web or desktop.
2. Select **New initiative**, then choose a project, a name, a goal and a model. The coordinator runs on Claude or Codex; workers can use any provider you have set up.
3. Send the coordinator its first message. Nothing runs until you do.

If the project's repository is still being cloned, wait for it to finish. If the clone failed or was cancelled, select **Retry clone** in the dialog.

The coordinator starts workers without asking you first. In a Git repository, each worker is meant to get its own worktree and branch. In a folder without Git, workers share the folder.

In the mobile app, the coordinator and its workers open as ordinary threads. Create and manage initiatives on web or desktop.

## Follow the work

The **Overview** panel beside the coordinator chat groups the workers by what they need: waiting on you, ready for review, working, done or resolved. Select a worker to open its thread.

When a worker asks a question or needs an approval, answer it right in the panel. Requests are queued with the longest waiting first. Once your answer is accepted, the next one opens by itself. Requests that arrive in the meantime join the end of the queue. Drag the panel's left edge to make room for long questions. To attach a file to an answer, open the worker's thread; anything you typed in the panel is there too. An answer with files attached is sent from there.

In the sidebar, the target icon marks coordinator chats, so you can tell them from ordinary threads.

A worker counts as resolved once all its pull requests are merged, or when you select **Mark resolved**. **Reopen** undoes either one.

## Instructions and memory

- **Instructions** are your rules for the initiative, up to 16,000 characters. Only you change them.
- **Memory** is a `MEMORY.md` file of lasting decisions, preferences and pitfalls. The coordinator and its workers add to it, and you can edit it. Tell the coordinator to remember something and it goes here.

Every worker starts with both. Workers that are already running keep the instructions they started with. A session starts with the first 8,000 characters of memory, and the agent can read the rest when it needs it.

Both are stored with T3 Code's data on that environment, not in your repository, so they are never committed. Agents in other initiatives and ordinary threads don't get them.

## Scheduled tasks

Tasks you add in the **Scheduled tasks** tab send their prompt to the coordinator chat. They also appear in **Settings → Scheduled tasks**. See [Scheduled tasks and webhooks](./project-settings.md#scheduled-tasks-and-webhooks).

## Changes to Linear

An initiative's coordinator and workers can read Linear issues but can't create, change or comment on them through T3 Code. They put the change they suggest in their reply instead. To allow it, turn on **Let agents change Linear** in the initiative's **Linear** tab. Only you can change this setting, and it applies from the next change on.

What you do yourself in T3 Code, such as commenting on the **Issues** screen, is never blocked. T3 Code can't block an agent's own Linear connection or its use of a terminal.

## Pause, archive or delete

- **Pause** stops the coordinator and its workers. New messages are refused and scheduled tasks that come due are skipped. After **Resume**, stopped work stays stopped until you or the coordinator start it again.
- **Archive** also stops the work, and moves the initiative to the **Archived** list. **Unarchive** brings back its chat, workers, instructions, memory and scheduled tasks.
- **Delete** permanently removes the chat, workers, instructions, memory and scheduled tasks. Git branches and pull requests stay. Worktrees stay too, unless your [storage cleanup](./project-settings.md#storage-cleanup) settings remove them.

If a pause or archive does not finish, the **Overview** panel says what state the initiative is in and links the workers that are in the way. An archive waits up to 30 seconds for workers to stop. A worker that keeps running blocks it, and a message queued for a worker can block it too: T3 Code never deletes your messages, so remove it yourself. Then select **Try again**.

## What T3 Code does not enforce

The coordinator is told to leave file changes to workers, to use worktrees and to save lasting rules, but these are instructions to a model, not limits. To restrict what it can do, choose a stricter [permission mode](./permission-modes.md); workers never get more permissions than their coordinator.
