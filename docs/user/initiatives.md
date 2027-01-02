# Initiatives

An initiative gives one big effort its own coordinator chat. You talk to the coordinator, it proposes how to split the work, and you approve what should run. Other threads, called workers, do the work and share the initiative's instructions and memory.

Use an ordinary thread for a single task. Start an initiative when the work splits into several tasks that follow the same rules.

## Start one

1. Open **Initiatives** from the sidebar footer or the command palette, on web or desktop.
2. Select **New initiative**, then choose a project, a name, a goal and a model. The coordinator runs only on Claude or Codex, because T3 Code can't make other providers wait for your approval; workers can use any provider you have set up.
3. Send the coordinator its first message. Nothing runs until you do.

If the project's repository is still being cloned, wait for it to finish. If the clone failed or was cancelled, select **Retry clone** in the dialog.

The coordinator can't start new work by itself. It [proposes tasks for you to approve](#approve-work), and T3 Code starts a worker for each one you approve.

In the mobile app, the coordinator and its workers open as ordinary threads. Create and manage initiatives on web or desktop.

## Follow the work

The **Overview** panel beside the coordinator chat groups the workers by what they need: waiting on you, ready for review, working, done or settled. Select a worker to open its thread. **Settled** starts closed; select it to see the workers in it.

When a worker asks a question or needs an approval, answer it right in the panel or on the [board](#board). Requests are queued with the longest waiting first. Once your answer is accepted, the next one opens by itself. Requests that arrive in the meantime join the end of the queue. Drag the panel's left edge to make room for long questions. To attach a file to an answer, open the worker's thread; anything you typed in the panel is there too. An answer with files attached is sent from there. If a question doesn't give you enough to decide, select **Explain**: a [side chat](./thread-sidebar.md#side-chats) with the background, each option's pros and cons, and a recommendation opens as a tab next to **Overview**, below the question, so you can answer while you read.

If an agent stops with a question it only wrote in the chat, it shows up here too. T3 Code uses your [text generation model](./text-generation.md) to notice it, so it can miss one or show one that isn't needed; dismiss it if so. Where a question isn't clear alone, a line under it says what it is about and what the agent does if you don't know. A coordinator's question shows while its workers go on. It stays until you answer or dismiss it, write to the coordinator, or T3 Code notices that a later reply has settled it. A question a worker asked before its pull requests were merged or closed goes away by itself once they all are.

Some questions only need the coordinator, such as whether another worker's pull request is open yet or who changes a file first. T3 Code gives those to the coordinator first, and they don't show up here. If the coordinator passes one on, ends its turn without an answer, can't act or takes longer than ten minutes, the question shows here like any other. The worker's own chat shows it all along, and you can answer it there.

A helper's old question can still show while its worker is open. Receiving the report doesn't tell T3 Code whether the worker answered the question. When you settle, archive or delete a worker, T3 Code clears questions it found in that worker's helpers' chat replies, unless you've ever written to the helper yourself. This rule doesn't clear explicit requests for input or approval.

In the sidebar, the target icon marks coordinator chats, so you can tell them from ordinary threads.

A worker counts as settled once all its pull requests are merged, or when you select **Settle**. **Reopen** undoes either one. A pull request that T3 Code added only because it is in the same stack counts only if the worker has none of its own.

### Test queues

When a worker's only active command is waiting for tests, you can see how long it has waited and how many jobs are ahead. The label disappears when the tests start or the command ends.

To report a wait, a test runner must print `T3_TEST_QUEUE 2` as its first line, replacing 2 with the number of jobs ahead. Print a new line whenever the count changes. Zero means next in line. Print `T3_TEST_RUNNING` when execution starts. Flush each line immediately and keep other output quiet until then. This works with providers that stream command output to T3 Code.

## Approve work

The coordinator proposes tasks, and nothing starts until you approve them, except in [autonomous mode](#autonomous-mode). They wait under **Waiting for your approval** above the coordinator's message box, in the **Tasks** tab and under **Needs you** on the [board](#board). Each one shows its description, the model, what it waits for, the files it is expected to change and any other task that is expected to change the same ones.

To remove the banner above the message box in all your initiatives, select **Hide** on it. The tasks still wait in the **Tasks** tab and on the board. To bring it back, select **Show approval banner** in the **Tasks** tab, or turn on **Approval banner** under **Settings → Chat**. The coordinator's questions, workers' approval requests and autonomous mode still show above the message box; when a worker asks a question, only a notice with its name shows there, and you answer in the panel.

- **Approve** one task, or select **Approve all**. The tasks become **Queued**, or [**Blocked**](#blocked-tasks) while something else has to come first. You approve exactly what is on your screen: if a task changed in the meantime, it shows the new text and waits for your approval again.
- **Send back** declines a proposal. Choose the tasks, add a note if you want, then select one of these:
  - **Ask for changes** sends the note to the coordinator, which changes the tasks and proposes them again.
  - **Put on hold** sets the tasks aside. The coordinator gets no message, and the note stays on the task for you. It can see in its task list that the task is on hold, and it can't propose it again until you bring it up in its chat.
- **Take off hold** lets a task wait for your approval again. Tasks on hold are under **On hold** in the **Tasks** tab and in **To do** on the board. You can also approve one directly.
- **Withdraw** takes a task out of the queue, as long as its worker hasn't started.

You can also approve a task that nobody proposed, such as one you added or one from Linear, from its menu, its page, or by dragging it to **Queued** on the board. If an agent or Linear changes an approved task, it needs approval again. Your own edits don't.

**A go-ahead in chat doesn't count.** Neither does one saved in the instructions or in memory, such as "work through all the stages without asking". The coordinator can still propose the tasks, but it can't approve them. You do that in the app, or T3 Code does it for the goal you set in autonomous mode. Without approval, the coordinator can write to workers it already has, for example to ask for test results, and start workers that review existing work. A review worker that belongs to no task is marked **Not in the plan**.

### Ask the coordinator to merge

After you review the work, tell the coordinator which pull requests to merge. For example, write "Merge #12 and #13" or "Merge all ready PRs in my fork". You only need to ask in the coordinator chat. For wording like "merge them", T3 Code asks your [text generation model](./text-generation.md) to check what you meant. If it can't tell or the model is unavailable, name the pull requests in a new message.

The instruction lasts 24 hours. You can withdraw it in the same chat before T3 Code sends the merge. If the reviewed commit or target changes, send a new instruction after reviewing the change. The coordinator verifies dependencies, holds, CI results and reviews for each pull request. Finishing the interview alone never authorizes a merge.

This works for the project's origin on github.com without a merge queue. If the host is unsupported or your provider refuses, review the pull request in the app.

### The queue

T3 Code starts queued tasks in order, also while you're away, as long as the server runs. **Workers at once** in the **Tasks** tab sets how many may run: 3 at first, and up to 10. At 0, nothing new starts. Lowering it stops no one. A worker that waits for your answer doesn't count, and your own messages and reviews always go through.

In a Git repository, each worker gets its own worktree and branch. It starts from the newest code on `origin` or in your project folder. If the two have gone separate ways, it starts from `origin`, and the task says how many of your commits aren't in it. In a folder without Git, one queued task at a time runs in the folder.

A worktree and its dependencies need disk space, so T3 Code starts a worker only when 4 GiB fits beside the workers already being set up and 5 GiB stays free (5% on a disk under 100 GiB). A task without enough space says so and starts by itself once there is room. The same goes for agents' helpers that get their own worktree. Threads you start yourself don't wait. T3 Code deletes nothing to make room.

A queued task says what it waits for. A task that waits for another one starts once that one is done, which usually means that its pull request is merged; in autonomous mode it starts earlier. If the other task's worker failed or hit a usage limit, settling, archiving or deleting that worker is not enough, because its work may be incomplete. Closing its Linear issue is not enough either: mark the task done to let the next one start. If the other task is canceled, the task keeps waiting until you or the coordinator change it.

The coordinator can slow its own queue down, for example while you're low on disk space or usage. It can hold new tasks, until a time or until it resumes, and run fewer workers at once than your limit. Workers that run already go on. The **Tasks** tab shows the hold or limit with the coordinator's reason, and your own limit stays as you set it. Select **Lift** to end both. Changing **Workers at once**, resuming the initiative and continuing a stopped queue also end them. **Queue history** lists what the coordinator did or tried, and your changes since.

The coordinator can't undo what you set: a pause, a Stop, an archive or your limit. It can continue the queue by itself only after two workers in a row failed, and only once. After that, only you can until you select **Continue** yourself.

#### Blocked tasks

An approved task is **Blocked** when a free worker alone wouldn't start it. It says what it waits for and what ends that. **Automatic** means that it starts without you. **Needs you** means that you have to do something first. If the other task is blocked too, it also names the task where the chain starts, which is the one to look at. Select a name to open that task.

If workers are free but no approved task can start, the board says so above the columns, with what you can do and which tasks wait behind it.

To stop waiting for another task, open the blocked task's menu and select **Start without waiting for** that task. This also approves the task as you see it. It still waits for its other tasks and for a free worker. **This dependency may be out of date** means that the two tasks don't expect to change the same files, and the coordinator gave no other reason to wait. T3 Code removes nothing by itself.

If something goes wrong:

- **A task could not start**, for example because its provider is signed out. The task says why. Fix the cause, then select **Try again**. T3 Code never switches to another model. Usage limits that reset and failed downloads from `origin` are tried again by themselves.
- **A worker's workspace could not be set up.** Select **Try again** on its task. Messages to the worker wait, and are sent once setup works.
- **The queue stopped.** This happens when two workers in a row fail right after they start, when you stop the coordinator, or when you archive the initiative. The **Tasks** tab and the board say why. Select **Continue** to let queued tasks start again.

When you update from a version without approvals, running workers carry on and count as workers at once. No task is approved, so nothing starts until you approve it.

## Tasks

The **Tasks** tab lists the pieces of work in the initiative, in the order you want them done. Each task shows where it stands, taken from its worker and that worker's pull requests. The coordinator proposes a task for each change you ask for, and marks it done once you accept the result. You can also add, edit, reorder, finish and cancel tasks yourself. The open issues of a [linked Linear project](#link-a-linear-project) are tasks here too. Marking a task done or canceling it does not stop its worker.

A task also counts as done once its worker is settled, which includes having all its pull requests merged. To put such a task back on the list, select **Unlink worker**. If its Linear issue is closed too, also select **Reopen**. It needs your approval again before another worker starts.

## Board

The board shows the same tasks in columns: **To do**, **Queued**, **Blocked**, **Working**, **Needs you**, **In review** and **Done**. **Blocked** shows only while it has a task. Open it from the top of the **Overview** panel, from the **Initiatives** page, or with **Open initiative board** in the command palette while you are in the coordinator's chat.

- Drag a card from **To do** to **Queued** to approve it at that place, and back to withdraw it. Before you let go, **Queued** says whether it would start now or what it would wait for. Drag inside **To do**, **Queued** or **Blocked** to change the order of the work. The other columns fill by themselves as workers, pull requests and linked Linear issues change, so you can't drag a card there. A card's menu can move it too, and marks its task done or cancels it.
- **Queued** holds approved tasks that wait only for a free worker. **Blocked** holds approved tasks that something else holds back, such as another task, the coordinator's hold, a usage limit or a full disk, and tasks that changed since you approved them. See [Blocked tasks](#blocked-tasks).
- Select a card's title to open its task beside the board, where you can edit it, mark it done or cancel it. **New task** adds one. What you type is also there in the **Tasks** tab until you save it. Back closes the task first, and then leaves the board.
- **Needs you** holds everything that waits for you, longest wait first: tasks, workers without a task, and the coordinator. Answer questions and approvals there without opening a thread. **Explain** on a question opens the explanation beside the board, and the question stays there to answer. No other question can be answered next to it until you close it or select **Answer** on another card. Back closes it.
- **In review** holds only work with an open pull request that still waits for a review or checks. Other stopped work is listed above the columns with the reason: it's ready to merge, it has no open pull request, or its pull request can't be read. Select a title to open the task.
- **Done** shows the five latest completions. The older ones are together under **Show older completions**, and tasks without a recorded completion time come last.
- The board leaves out what needs nothing from you: the failure of a worker whose task is finished or whose replacement succeeded on the same pull requests, and unstarted copies of a task with the same issue. The copies stay in the **Tasks** tab, and the workers in the **Overview** panel.
- Workers without a task are otherwise not on the board. The line above the columns says how many there are and opens them in the **Overview** panel.
- Select **Mark as seen**, and the board says above the columns what has changed since then, such as "2 finished, 3 new", until you select it again. Select a count to see its tasks. Everyone who is signed in to the same server shares this, on all their devices.

## Autonomous mode

In autonomous mode an initiative works toward a goal while you are away. T3 Code approves the tasks that belong to the goal and starts them, and the agents decide what they would otherwise ask you. They save what they decide, and every pull request stays a draft until you have gone through those decisions. If you stay available, you can have it [ask you instead](#answer-the-questions-yourself).

### Turn it on

1. Turn on **Autonomous mode** in the **Overview** panel, or select **Turn on autonomous mode** in the command palette.
2. Check the goal. Only tasks that belong to it start by themselves, so say what should be done and what shouldn't. You can also set an end time, and have a second model agree before a task is approved. With a goal such as "Finish all tasks on the board", T3 Code tells that model which tasks were open on the board when the run first started, also after you continue the run or change its goal. A new run counts the board again. Without a second model, the coordinator alone judges which tasks belong to the goal.
3. Tick the waiting tasks you approve now, then select **Turn on**.
4. Stay for the first questions. The coordinator asks what it has to know before it starts, and nothing starts until you have answered. After 15 minutes without an answer, or when you select **Skip questions**, it goes on without you.

The server has to keep running, so leave the computer on. An agent whose [permission mode](./permission-modes.md) asks before it acts still waits for you: T3 Code never gives a permission for you.

### Answer the questions yourself

Turn on **Ask me when a question comes up** before you select **Turn on**. T3 Code then never answers for you, no matter how long a question waits, and neither can the coordinator or another agent. The coordinator still answers what a worker asks only it, such as the order of two tasks.

- Work starts at once, without a separate time for first questions. Questions appear where they do outside autonomous mode, under **Needs you** on the board and in the initiative's chat.
- Only the work that needs your answer waits. Other tasks that belong to the goal go on and start by themselves, and the waiting work goes on when you answer.
- The run stays on while a question, a permission request or a proposed task waits for you, or while a task is on hold. It still ends at the end time, when workers keep failing, or when you turn it off.
- Agents still make choices that are easy to undo by themselves. You go through those at the end, and the pull requests stay drafts until then.

To change this during a run, turn autonomous mode off, then on again with the other choice. If you turn the setting off, agents also decide the questions that are still open. A worker that is in the middle of a turn follows the new choice from its next turn.

### While you are away

- When an agent asks something, T3 Code tells it to decide by itself and saves the question for you. A question that may be about a password or key waits for you, and so does the next one after an agent has asked many in a row.
- A task that doesn't clearly belong to the goal waits for your approval, and the rest goes on.
- A task that needs the work of another one starts on that task's branch, and its pull request is stacked on top.
- Agents are told to prepare steps that can't be undone, such as releases, migrating real data and messages to other people, and to leave the step itself to you.
- A step that can be undone but that an agent isn't allowed to take, such as editing a skill outside its worktree, is prepared too. You find it under **Actions awaiting permission** in the interview.

The run ends when the goal is reached, when there is nothing more to do, at the end time, when workers keep failing, when a question comes up that most of the remaining work depends on, or when you archive the initiative. T3 Code notifies you when it ends by itself. You can turn it off at any time. Workers that are running then finish, and no new task starts. If you press Stop on the coordinator instead, the run waits until you write to it or continue the queue.

### Go through the decisions

When the run has ended, select **Open interview**. An agent that built nothing first checks the pull requests for decisions nobody wrote down. Answer each decision that is hard to undo: approve what the agent chose or say what you want instead. Then select **Finish…** and confirm with **Finish interview**.

Select **Keep all** to keep every unanswered two-way choice. Your existing answers stay as they are. One-way doors and rework still need individual review, and it allows no action. You can edit any answer before you confirm **Finish**. Keep all leaves pull requests in draft.

Each decision that needs your answer shows its number and the total. **One-way door** marks one that is hard to undo later, so keeping it is your approval. Its card says first what can't be undone. If an agent didn't say whether it can be undone, it counts as a one-way door. Questions that stopped the run and finished rework need your answer too.

**Two-way door** marks a decision you can still change later at little cost. Those are under **Optional decisions**. You can keep or change them until you finish, or skip them. T3 Code never counts a skipped one as approved.

**Actions awaiting permission** lists steps that agents prepared and weren't allowed to take, such as installing a skill on this computer. Each shows what is prepared and why.

- Select **Allow** for a step you want done. Steps that serve one purpose can be in a named group, which you can allow together with **Allow all**.
- Select **Take back** to change your mind before you finish.
- When you finish, the coordinator is told to do exactly the steps you allowed. The others stay undone, and you can finish without allowing any.
- T3 Code refuses to list a step here when the agent says it can't be undone or can't tell. That is a one-way door with its own answer.

If you mark a pull request ready or merge it yourself before you finish, T3 Code lists the one-way doors it rests on, and going on approves them. If a new one-way door affects a pull request after you finish, T3 Code returns it and the pull requests stacked on it to draft and turns off auto-merge. Answer the question and choose **Finish interview** again to release them. T3 Code can't undo a merge that the host already has by then.

- Pull requests that no changed answer affects are marked ready. T3 Code doesn't merge them.
- Pull requests that a changed answer affects, and those stacked on them, stay drafts. The coordinator proposes the rework, and it starts only once you approve it. A short interview about it follows.
- If you change a decision of a task without a pull request, such as research, the pull requests of the tasks that waited for it stay drafts too. If no task waited for it, you pick which pull requests to hold, or that you hold none, before you can finish.

Not sure about a decision? Select **Explain**: the explanation opens beside the interview, where you can ask more while you answer. Drag its left edge to resize it. In a narrow window it covers part of the interview until you close it.

To see one question at a time instead of one long page, turn on **Show interview questions one at a time** under **Settings → Appearance**. Saving an answer then takes you to the next question without one, and you can skip a question and return to it. **Overview** has the goal and any problems. **Summary** has your answers, the optional decisions, the actions awaiting permission, what is left for you and the pull requests, and is where you finish. An open explanation follows you: it closes when the next question has none. You can switch at any time without losing answers or your place.

After you finish, T3 Code checks the pull requests once more, which can take a while with many of them. You can leave the page. Nothing is settled or marked ready until that check is over. If an agent added something in the meantime, the interview opens again with your answers and the reason.

You can stop halfway and come back; saved answers stay. If a decision was answered somewhere else while you were writing your own answer, you choose which one to keep.

### What T3 Code can't stop

What agents leave to you, which decisions they save and whether they call a step reversible are instructions and not a lock. The independent check looks for steps that were wrongly called reversible, but it can miss one.

T3 Code refuses when an agent uses its tools to merge a run's pull request, turn on auto-merge or mark it ready. An agent with full access can still do these things in a terminal, for example with `gh` or `git push`. If T3 Code notices, it ends the run and shows you what happened. To rule it out, protect your default branch on your Git host so that changes need your approval.

## Instructions and memory

- **Instructions** are your rules for the initiative, up to 16,000 characters. Only you change them.
- **Memory** is a `MEMORY.md` file of lasting decisions, preferences and pitfalls. The coordinator and its workers add to it, and you can edit it. Tell the coordinator to remember something and it goes here.

Every worker starts with both. Workers that are already running keep the instructions they started with. A session starts with the first 8,000 characters of memory, and the agent can read the rest when it needs it.

Both are stored with T3 Code's data on that environment, not in your repository, so they are never committed. Agents in other initiatives and ordinary threads don't get them.

## Scheduled tasks

Tasks you add in the **Scheduled tasks** tab send their prompt to the coordinator chat. They also appear in **Settings → Scheduled tasks**. See [Scheduled tasks and webhooks](./project-settings.md#scheduled-tasks-and-webhooks).

## See where the tokens go

The **Tokens** tab in the **Overview** panel adds up what the coordinator, its workers and their helpers used: by kind of work, by task and worker, and by model. New input, cached input and output are counted apart. Select **Refresh** to include turns that ended since you opened the tab. The cost is an estimate at API prices, not a bill.

Agents can label a turn as planning, implementation, review, testing, fixing, research or other work. **Mixed** means the agent recorded several phases for the same run. T3 Code keeps the run together because providers don't report a separate count for each phase. A helper follows the run it worked on when T3 Code can identify it.

When a phase is missing, T3 Code uses a specific assignment, including reviews outside the task board. It can recover older assignments from the role T3 Code sent with the first message. That message describes only the first run. A builder's later turns could involve planning, coding or fixes. Without a specific phase or assignment, they count as **Unattributed**. Older servers group those turns under **Mixed**. The coordinator's chat counts as **Coordination** and side chats count as **Other**.

The numbers cover only what providers report to T3 Code. The tab lists what is missing, such as turns that ended without a count. A deleted worker stays in the total. Work of an agent's built-in subagents, and older work, can be without a cost when T3 Code doesn't know at which speed it ran.

## Link a Linear project

An initiative can follow one Linear project, so its open issues become the initiative's tasks. You need a Linear API key saved in **Settings** first. See [Issues](./source-control.md#issues).

1. Open the **Linear** tab in the **Overview** panel and select **Link a project**.
2. Choose the project. If you saved several Linear accounts, choose the account first.

Linking and refreshing only read from Linear. T3 Code checks the project again when you open the tab, when you select **Refresh**, and about every 10 minutes while the server runs, also when the computer is locked. An issue closed or archived in Linear when you link isn't added until it reopens or is restored.

- **Text** follows Linear until someone edits it in T3 Code. After that, T3 Code keeps your text and lists the task in the **Linear** tab. Select **Use Linear's text** to follow Linear again.
- **Closed issues** count as done or canceled only while a task has no worker and no decision of yours. A worker or your own decision always wins. To put such a task back on the list, select **Reopen** in the **Tasks** tab or on the board.
- **Issues that leave the project**, or are archived or deleted in Linear, keep their task. The task's page says so, and the **Linear** tab lists them, except closed issues that were archived. An issue that comes back isn't added twice.

An initiative holds 500 tasks. If the project has more open issues, the **Linear** tab says how many weren't added. A later refresh adds them when there is room.

All initiatives in the same repository, including its other worktrees and clones, have to follow the same Linear project. Two folders count as the same repository when their `origin` remote is the same; a folder without one counts by itself. T3 Code follows the host aliases in your SSH config. To switch projects, unlink first.

T3 Code reads `origin` addresses that start with `https://`, `http://`, `ssh://` or `git://`, ones like `git@github.com:acme/web.git`, and folders on the same computer. If it can't tell which repository a folder is in, because `origin` has another kind of address or Git is set to use a custom SSH command, it won't link a project there and won't let agents in that folder change Linear. Set `origin` to the HTTPS or SSH address your Git host shows for cloning, then try again. With a custom SSH command, use the HTTPS address, or move the command's options to your SSH config.

**Unlink** shows how many tasks it will remove before you confirm. It removes only tasks from Linear that nobody edited, started or decided on, and linking the project again brings back the ones that are still open. A task stays if its issue left the project, or was deleted or hidden in Linear. If the project itself is gone from Linear, or hidden from your key, all tasks stay until T3 Code can read it again.

## Suggested updates

When a task with a Linear issue is finished, the coordinator can draft a comment for that issue. Ask it when you want an update on the whole project. Drafts wait under **Suggested updates** in the **Linear** tab, and the tab's button shows how many there are. Nothing reaches Linear until you post it.

1. Select a suggestion to open it. T3 Code asks Linear whose key it is and where the post would go, and shows both.
2. Change the text if you want to, and the health of a project update. Your edits save themselves.
3. Select **Post to Linear**.

Posts appear in Linear under your name, and Linear may notify people. Check the text for anything private first. T3 Code can't edit or delete a post afterwards.

There is one waiting suggestion for each issue, and one for the project. A new one replaces it unless you changed the text. **Dismiss** moves a suggestion to **Posted and dismissed**, and **Restore** brings it back. That list keeps the newest 50.

If the connection fails during a post, the suggestion says **This may already be in Linear** and its text is locked. **Check and try again** looks for the post first and sends the same text only if it isn't there. If the Linear key now belongs to someone else, T3 Code can't look for the post: check in Linear, then copy the text or dismiss it.

Suggestions belong to the project they were written for. If you unlink it, they stay but can't be posted until you link the same project again. In an archived initiative you can only read and copy them.

## Changes to Linear

An initiative's coordinator and workers can read Linear issues but can't create, change or comment on them through T3 Code. The coordinator can [suggest comments and project updates](#suggested-updates) for you to post. Any other change, and what a worker suggests, goes in the agent's reply. To allow changes, turn on **Let agents change Linear** in the initiative's **Linear** tab. Only you can change this setting, and it applies from the next change on.

While a project is linked and the setting is off, the same goes for every other agent, workflow and outside client in that repository, and for agents elsewhere that name one of that project's issues. An archived initiative doesn't block them. Without a linked project, the setting covers only the coordinator and its workers, not separate threads or workflows they start outside the initiative.

What you do yourself in T3 Code, such as commenting on the **Issues** screen, is never blocked. T3 Code can't block an agent's own Linear connection or its use of a terminal.

## Pause, archive or delete

- **Pause** stops the coordinator and its workers. New messages are refused and scheduled tasks that come due are skipped. You can still approve tasks. After **Resume**, queued tasks start again, also those the coordinator held, but stopped workers stay stopped until you or the coordinator write to them. A linked Linear project keeps refreshing.
- **Archive** also stops the work, and moves the initiative to the **Archived** list. **Unarchive** brings back its chat, workers, tasks, instructions, memory and scheduled tasks. Queued tasks then wait until you select **Continue**. A linked Linear project isn't refreshed while the initiative is archived.
- **Delete** permanently removes the chat, workers, tasks, instructions, memory, scheduled tasks, suggested updates and the link to a Linear project. Nothing changes in Linear. Git branches and pull requests stay. Worktrees stay too, unless your [storage cleanup](./project-settings.md#storage-cleanup) settings remove them.

If a pause or archive does not finish, the **Overview** panel says what state the initiative is in and links the workers that are in the way. An archive waits up to 30 seconds for workers to stop. A worker that keeps running blocks it, and a message queued for a worker can block it too: T3 Code never deletes your messages, so remove it yourself. Then select **Try again**.

## What T3 Code does not enforce

The coordinator is told to leave file changes to workers, to split work so that workers don't change the same files, and to save lasting rules, but these are instructions to a model, not limits. The approval holds for T3 Code's own tools and for the coordinator's built-in helpers. It is not a lock: an agent with full access to your computer could still get around it in a terminal, call a building job a review, or send work to an existing thread outside the initiative. To restrict what it can do, choose a stricter [permission mode](./permission-modes.md); workers never get more permissions than their coordinator.
