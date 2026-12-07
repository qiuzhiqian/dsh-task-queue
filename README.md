# Task queue

A workspace-level queue for multi-turn tasks across DeepSeek Harness conversations. Tasks belong to
a workspace; each task names a target conversation (an existing one, or one created when the task
starts) and an ordered list of messages. The queue sends one message per turn and waits for the turn
to finish before sending the next. Each workspace runs one task at a time.

## Where it lives

A **Task queue** row in the left sidebar opens the management panel. The panel groups tasks by
workspace; each workspace has its own pause/resume state and queue order. There is no per-conversation
queue button: the queue is not owned by one conversation.

## Using the queue

1. Open **Task queue** in the left sidebar.
2. Press **New task**, choose a workspace, then choose the target conversation or **New conversation**.
3. Give the task an optional title and add up to 10 messages, one per turn.
4. Press **Add to queue**. The workspace's queue is suspended by default; press **Start** in that
   workspace's header when you are ready to run it.

Task cards show the target conversation, status, message progress, and the individual messages with
their own state. Use the workspace header's **Pause**, **Resume**, **Clear finished**, and **New task**
actions, and each row's move, edit, retry, delete, and open-conversation actions.

## Behavior

- **Workspace scope.** Each workspace has an independent queue. Different workspaces may run at the
  same time; tasks within one workspace run in order, one at a time.
- **Explicit start.** A new queue is suspended when its first tasks are added. **Start** turns the
  queue on; **Pause** turns it off and **Resume** continues it. While the queue is on, newly added
  tasks join the run; pause the queue first if a later batch should wait for a manual start.
- **Target conversations.** A task may target an existing conversation or create a new one in its
  workspace at start. The created conversation is recorded on the task and can be opened from the row.
- **Waiting for idle.** Before each message the queue waits until the target conversation is idle and
  has no queued input or pending approval/question. A busy conversation delays the workspace queue; it
  is never interrupted by a queued message.
- **Turn by turn.** The next message starts only after the previous turn ends. A target that asks for
  approval pauses progress until the person answers.
- **Failure.** A send failure, a failed conversation creation, or a message that never starts a turn
  pauses the workspace queue and marks the task failed. **Retry** clears the failed message and resumes;
  a failed task is skipped on resume until it is retried or deleted.
- **Pause.** Pausing stops new sends. A turn already running is allowed to finish; resuming reconciles
  it before continuing.
- **Persistence.** Queues are stored in this browser's `localStorage` under `dsh.taskQueue.v2`. An
  earlier per-session store (`dsh.taskQueue.v1`) is migrated into workspace queues when its sessions
  still belong to a workspace. The queue runs while the page is open: closing the page pauses it, and
  reopening resumes from the last recorded step.

## Limitations

- The queue is orchestrated by the page, not by the Host process. A crash between accepting a prompt
  and recording its request identity can drop that message from the queue; a turn that already started
  still finishes.
- Tabs synchronize through this browser's storage, and the panel warns when another page changes the
  queue. Each open page runs its own scheduler, so run the queue from one page at a time; concurrent
  edits or starts in two pages can send the same message twice.
- Messages must be text; attachments, images, and slash commands are not supported.
- Deleting or pausing a task whose message already started a turn cannot stop that turn; the turn
  finishes and the queue moves on.
- A workspace queue waits for its current target conversation. If that conversation stays busy, later
  tasks in the same workspace wait even when their own targets are idle.
