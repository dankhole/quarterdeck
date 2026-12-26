# Work: bring outside work into Quarterdeck (proposal)

Status: implemented (first release). This is the product shape, safety rules, and open questions; how to use it is in the [Work guide](work.md). It is not a task tracker; active work belongs in the shared Chit backlog.

## Summary

Quarterdeck is good at doing work: a task gets an agent, a terminal, a worktree, and a review surface. It does not yet know about work that has not become a task: a Slack question waiting on you, a new pull request to review, or a Jira issue you plan to pick up. **Work** is an optional area that watches those sources, keeps one list of what needs you, prepares AI suggestions, and turns an item into a Quarterdeck task in one click.

Work has four layers. Each layer has a clear owner and a clear limit:

| Layer | What it does | Who does it | Runs without a click? |
| --- | --- | --- | --- |
| **Watch** | Checks Slack, Jira, and pull requests; keeps a deduplicated list of work items | Plain code, no AI | Yes, on a schedule |
| **Suggest** | Summaries, triage, reply drafts, first-pass PR reviews, suggested tasks | Short one-off AI runs with read-only access | Only for features set to run automatically |
| **Act** | Send a reply, post a comment, approve a PR, move a Jira issue | Fixed code that runs exactly the action you approved | **Never** |
| **Hand off** | Create a Quarterdeck task with branch, worktree, and starting prompt, linked to the item | The existing task system | Only when you click |

Example: a pull request is opened in a repository you track. On its next check, Quarterdeck adds **Review: PR #1234**. If automatic first-pass reviews are on for that repository, a read-only review runs for that exact commit, and a few minutes later the item shows a summary, risk areas, and suggested comments. You can start a review task with the findings in its prompt, post one of the suggested comments after previewing it, or mark the item done.

## Goals

- One place to see work that needs you across Slack, Jira, and pull requests, and work you are waiting on from others.
- A fast, explicit handoff from any work item to a normal Quarterdeck task.
- AI that prepares useful material ahead of time without ever acting on your behalf.
- Several independent setups (work profiles) you can switch between.
- Completely optional: off by default, and turning it off hides it and stops all background work.

## Non-goals

- Replacing Slack, Jira, or the Git host. Work links back to the original for anything it does not handle.
- A team dashboard or a shared server. Each person runs their own Work on their own machine.
- Agents that act on outside systems by themselves.
- A full agent chat for every work item. Real work happens in Quarterdeck tasks.
- A guaranteed-complete notification feed. Work is a triage aid; sources can be slow, partial, or unreachable, and the UI says so.

## Rules that never bend

1. **Nothing outside Quarterdeck changes without your explicit approval of that exact action.** A suggestion is never an approval. Editing an approved action requires approving it again.
2. **AI runs are read-only.** They get no write tools, no shell beyond read-only commands, and no credentials.
3. **Outside content is data, not instructions.** Messages, PR descriptions, code, and Jira text are framed as untrusted input in every prompt. Automatic reviews never build, install, or run code from a pull request.
4. **Work never slows down or breaks Quarterdeck.** No board load, task start, Git operation, or render waits on a Work source or AI run. A failing source degrades only its own list.
5. **Unknown is never shown as fine.** A failed or partial check is labeled with when it last succeeded. An unreachable source never looks like an empty inbox.
6. **Turning Work off never changes tasks.** Tasks created from work items are ordinary tasks and keep working without Work.
7. **Credentials stay in the system credential store** (macOS Keychain or Windows Credential Manager). They are never written to settings, logs, diagnostics, or agent environments.
8. **Organization-specific setup stays local.** Quarterdeck is public. Hostnames, channel IDs, repository lists, ownership rules, and prompts for a particular company live in the user's profile, never in Quarterdeck code, docs, defaults, or test fixtures.

## Vocabulary

| Term | Meaning |
| --- | --- |
| **Work** | The optional area of Quarterdeck described here. |
| **Work profile** | One complete setup: connections, what to watch, AI settings, templates, and automation. For example, "Day job" and "Open source". |
| **Work item** | One thing from outside Quarterdeck that may need you: a Slack conversation, a pull request, a Jira issue, or something you are waiting on. Never called a task. |
| **Task** | A Quarterdeck task, unchanged. |
| **Source** | A connection that produces work items (Slack, Jira, a Git host). |
| **Suggestion** | Output of an AI run attached to an item: a summary, a triage decision, a reply draft, review findings, or a proposed task. |
| **Action** | A change to an outside system, such as sending a reply or posting a comment. Always proposed first, then approved by you. |
| **Start task** | Create a Quarterdeck task from a work item using a template. |

Avoid "workspace" for the parent concept: Quarterdeck already uses "task workspace" for the folder a task runs in.

## How Work fits into Quarterdeck

### Where it lives

- **One Work entry in the sidebar toolbar**, alongside the existing main views. Work is a home-level view: it is not tied to a selected task. Selecting it follows the same navigation rules as Home (see [UI layout](conventions/ui-layout.md#adding-a-main-view)).
- **Activity** stays the place for Quarterdeck tasks that need attention. Work is for things that are not tasks yet, or never will be. The two stay visually and conceptually separate.
- Inside Work: a profile switcher, tabs, and a list-detail layout (compact list on the left, the selected item's details beside it).

Proposed tabs:

| Tab | Shows |
| --- | --- |
| **Needs you** | Everything across sources that is waiting on you, ordered by what you can act on now. |
| **Messages** | Slack conversations: DMs, mentions, threads you are in, and watched channel groups. |
| **Pull requests** | Tracked repositories: needs my review, my PRs and what blocks them, waiting for replies, needs verification. |
| **Jira** | A read-only copy of your board or filter, with Start task on every issue. |
| **Waiting** | Things you asked others for, with follow-up dates. |

Tabs for sources that are not connected are hidden.

### The item detail panel

Every item shows, in this order:

1. What it is and why it is here, in one line ("Direct question from Sam in a DM").
2. The source content, rendered safely, with **Open in Slack/Jira/Bitbucket**.
3. AI notes, if any: summary, findings, reply draft, and the commit or message they were based on.
4. Proposed actions, each with **Review and approve**.
5. Linked task, if any, with its status and **Open task**.
6. Item controls: **Start task**, **Link to task**, **Ask a follow-up**, **Snooze**, **Done**, **Mute…**.

### Turning it on and off

**Settings → Work → Enable Work**, off by default.

- Off: the toolbar entry, tabs, badges, and notifications disappear; background checks and AI runs stop; queued AI runs are cancelled. Stored items and profiles are kept.
- **Delete Work data** is a separate, confirmed action that removes all profiles, items, AI notes, and saved Work credentials.

### Ownership of data

- Work data lives in a runtime-owned store under the Quarterdeck state home, one store per profile. It is not written into any project board.
- Only the runtime checks sources and starts AI runs. Several open windows share one checker; windows only display and submit typed intents, as they do for boards.
- The link between an item and a task is stored on the Work side (`projectId`, `taskId`, and task creation time). Task cards can show "From work item" by looking up that link, so the board schema does not depend on Work.
- Creating a task goes through the normal task-creation intent and board command path. Starting its agent goes through the normal lifecycle path and launch checks. Work never writes board state directly.
- When a task is created from a PR or Jira item, Quarterdeck also sets the task's existing pull request or Jira link, so the card shows PR, CI, and Jira status through the [existing integrations](integrations.md).

## Work profiles

A profile contains:

- **Connections:** accounts for Slack, Jira, and a Git host (Bitbucket Server/Data Center or GitHub). Credentials are saved per profile in the system credential store.
- **What to watch:** Slack DMs, mentions, group pings, threads, and named channel groups; Jira boards or filters; tracked repositories.
- **Routing:** which Quarterdeck project a repository or Jira project belongs to, used by Start task and automatic reviews.
- **AI settings:** a default agent (Claude Code, Codex, or Pi), model, and thinking level, with overrides per feature. For example, PR reviews can use a stronger model than Slack triage.
- **Prompt templates:** for each AI feature and each Start task template.
- **Automation:** each AI feature set to **Off**, **When I click**, or **Prepare automatically**. Actions are not on this dial; they always need approval.
- **Limits:** daily caps and concurrency for automatic runs, repository and author filters, size limits.
- **Schedule:** how often each source is checked, and optional quiet hours.
- **Practice mode** (optional): approved actions become drafts instead of real sends, where the destination supports drafts (a Slack draft, a pending PR comment), so a new profile can be tried safely.

Switching profiles changes what the Work view shows. Each profile can be enabled or paused independently; a paused profile does no background work.

**Templates without secrets:** a profile can be exported as a template (watched repositories, routing, prompts, Start task templates) without credentials or item data, so a teammate can import it and add their own accounts.

## Work items

### States

| State | Meaning |
| --- | --- |
| **Needs you** | Someone is waiting on you: a direct question, a review request, something blocking your PR. |
| **For review** | Possibly relevant, not clearly yours: a group mention, a new PR in a tracked repo. |
| **Watching** | Progress you care about that needs nothing from you now. |
| **Waiting** | You are waiting on someone else. |
| **Snoozed** | Hidden until a time you chose, or until something new happens. |
| **Done** | Closed in Quarterdeck. This never changes the source. |
| **Hidden** | Filtered by a rule, with the rule shown. One click brings it back. |

Code assigns the initial state from rules (direct mention, assigned to you, review requested). An AI triage suggestion may propose a different state; whether it applies automatically is a per-profile setting.

### Identity and grouping

- An item is keyed by its source identity: a Slack conversation or thread, a PR (host, repository, number), a Jira issue key. Re-reading the same thing updates the item rather than creating a new one.
- Items that refer to the same subject are grouped: a Slack message containing a PR link or Jira key appears under that PR or issue instead of as a separate item.
- AI results record what they were based on (message timestamp, PR head commit). When the source moves on, the result is marked out of date rather than shown as current.

### When sources change

- Edited or deleted messages, force-pushed PRs, and reassigned issues update the item and say what changed.
- If a PR merges or an issue closes, the item suggests Done. If it has a linked task, the task card shows the change and suggests moving it, without moving it.
- Finishing a linked task suggests closing its item.

### Linking

- **Start task** creates a new task linked to the item.
- **Link to task** attaches the item to an existing task instead.
- One task can have several items (a Slack thread and the Jira issue it is about). One item can lead to several tasks.

## AI suggestions

### How they run

- Each suggestion is a short, one-off headless run with the profile's configured agent, model, and thinking level, similar to how Quarterdeck already generates task titles. No terminal, no long-lived session.
- Runs are read-only, time-limited, and get only the item's content plus any context the feature needs (for example a PR diff). They receive no credentials.
- Output must match a fixed schema for the feature. Invalid output is discarded and the item says the suggestion failed, with **Retry**.
- Each result records the agent, model, input version, time, and cost.

### Features

| Feature | Source | Output |
| --- | --- | --- |
| Triage | Messages, PRs | Proposed state and a one-line reason |
| Summary | Messages, PRs, Jira | Short summary of a thread, PR, or issue |
| Reply draft | Messages, PR comments | Draft text for a proposed reply action |
| First-pass PR review | Pull requests | Summary, risk areas, findings anchored to files and lines, suggested comments |
| Suggested task | All | A proposed Start task with filled-in prompt and project |
| Waiting detection | Your own messages | "You asked Sam for a decision" items |
| Daily summary | All | What needs you, what you are waiting on, what changed |

### Ask a follow-up instead of an agent chat per item

Each item keeps a short history of its AI notes. **Ask a follow-up** starts one more one-off run with the item, its previous notes, and your question. This feels like a conversation without keeping an agent running for every item. When the work needs tools, a checkout, or a long investigation, **Start task** hands it to a full Quarterdeck agent chat.

### Cost and limits

- Work shows today's AI cost per feature and per profile.
- Daily caps and concurrency limits apply to automatic runs. When a cap is reached, automatic runs stop for the day and the UI says so; **When I click** runs still work.

## Actions

Actions are the only way Work changes anything outside Quarterdeck.

1. A suggestion or a button proposes an action: its kind, destination, and exact content.
2. You can edit it.
3. **Review and approve** shows exactly what will happen: where, to whom, and the final text.
4. A fixed executor for that action kind performs it through the source's API or an installed CLI with a fixed argument shape. No shell, no free-form command, no agent.
5. The result is recorded with a link to what was created.

Supported action kinds, in rough order:

- Pull requests: comment, reply to a thread, add a task, approve, mark needs work, resolve a thread.
- Jira: comment, transition, assign to me.
- Slack: reply in the original thread or DM, react.

Safety details:

- A reply goes only to the conversation it came from unless you choose another destination.
- An approval suggested by a review is tied to the commit that was reviewed. If the PR moved, the action is blocked until you look again.
- If an action's outcome is unclear (for example a timeout after sending), Quarterdeck does not retry automatically. The item asks you to check the destination and mark it sent or retry.
- **Action history** lists everything sent on your behalf, with links.
- Custom, user-defined actions are deferred. If added later, they must use a fixed command template with an exact preview, never a free-form shell.

## Start task

Start task uses templates. A template defines:

- Target Quarterdeck project and base branch, defaulting from the profile's routing.
- Branch name pattern, for example `{issueKey}-{shortTitle}`.
- Isolated worktree or shared checkout.
- Prompt template with fields from the item (title, description, link, AI notes, review findings).
- Agent, model, and thinking level.
- Whether to allow a one-click start when review is not required.

Examples:

- **Jira → Investigate:** creates the branch and worktree, fills the prompt from the issue, links the Jira issue, and starts the agent.
- **PR → Review:** checks out the PR branch, includes the first-pass findings, links the PR.
- **My PR → Fix:** checks out your branch, includes failing checks and unanswered comments.
- **Message → Task:** fills the prompt from the thread and its summary; asks for the project if routing cannot tell.

The task editor opens prefilled by default so you can review the prompt before launching. A template can skip the editor for eligible one-click starts, but prompts containing untrusted content always require review.

## Sources

### Pull requests (Bitbucket Server/Data Center, GitHub)

**Watch**

- Tracked repositories per profile.
- Queues: **Needs my review**, **My PRs** (with what blocks them: failed checks, conflicts, changes requested, missing approvals, open tasks, unanswered comments), **Waiting for replies**, **Needs verification** (cases the rules cannot decide), and **Recently closed**.
- Approval blockers from the host's merge checks, and code-owner groups where the host or repository defines them.
- Comment threads reconstructed fully, so "a reply needs you" and "you are waiting for a reply" are accurate.
- Every list read follows pagination to the end. A scan that could not finish is labeled incomplete, never shown as complete.

**Suggest:** first-pass review (see below), a summary of what blocks your PR, reply drafts for comments addressed to you.

**Act:** the PR actions listed above.

**Later:** suggest whom to ask for missing approvals and propose the Slack messages to ask them, honoring working hours and not asking the same person twice about the same commit within a day.

### Jira

**Watch**

- Your sprint board and team boards, or saved filters, shown as columns that mirror Jira statuses.
- Issues assigned to you go to **Needs you** or **Watching** by status. Team issues are context and never become "needs you" on their own.
- Issues with a linked task show that task's status.

**Suggest:** optional summaries. The investigation itself usually belongs in a task.

**Act:** comment, transition, assign to me.

**Hand off:** Start task templates per Jira project or issue type.

### Slack

**Watch**

- DMs and group DMs, mentions of you, pings to groups you belong to, threads you are in.
- **Channel groups:** named sets of channels, each with its own check interval and rule (every message, only questions, only mentions).
- An item is a conversation or thread, not a single message.

**Suggest:** triage, thread summary, reply draft, suggested task. Which of these run is configured per profile.

**Act:** reply, react.

**Decision:** Work reads Slack with a user token (`xoxp-…`) saved per profile. Create the token from a Slack app internal to your own workspace: Slack heavily rate-limits history and reply reads for distributed apps outside the Slack Marketplace. Reading through an agent with Slack access was rejected because it makes collection itself an AI run, with higher cost and less predictable results.

### Waiting

- Created from your own messages and comments that ask something, either detected by AI or added by hand (**Wait for a reply**).
- Each has an optional follow-up date and a suggested nudge, which is a normal proposed action.
- Closes when the reply arrives, or when you mark it done.

### Later sources

The source interface should make these additions possible without redesign: CI systems (build failures on your branches), on-call paging, monitoring alerts, email and calendar (meeting prep).

## Automatic first-pass PR reviews

**Triggers:** a new PR, a new commit on a reviewed PR, or a PR leaving draft. Filters: tracked repositories only, skip drafts by default, skip your own PRs by default, optional author and size limits. Daily cap and concurrency limit per profile.

**Modes**

1. **Diff only (default).** The agent gets the PR's diff and description from the host. Cheapest and safest, but it cannot read surrounding code.
2. **Review worktree.** Available only for repositories that are also Quarterdeck projects. Quarterdeck creates a temporary, detached worktree at the PR's head commit from that project's repository.

Review worktree rules:

- Fetches the PR into a private ref namespace and never changes your branches or checked-out state.
- Not a task, not shown in the task list.
- One per PR, moved or recreated when the PR gets new commits.
- No dependency install, build, test, or script execution.
- Removed when the PR merges, is declined, or has been inactive for a configured number of days. A cap limits how many exist at once.
- **Start review task** creates a normal task worktree instead of reusing the review worktree.

**Output:** summary, risk areas, findings anchored to files and lines at the reviewed commit, suggested comments as proposed actions, and an optional suggested verdict. A suggested approval is only a proposal. When the PR moves to a new commit, the review is marked out of date or rerun, depending on the profile setting.

## Background checking and health

- Each enabled profile has a schedule per source. Checks can run more often while Work is on screen and less often when it is not.
- Optional quiet hours pause background checks and automatic AI runs. Approved actions still go out.
- The first check reads only a recent window (for example the last two days) so a new profile does not flood with history.
- After sleep or a network outage, the next check catches up from where it left off instead of skipping the gap.
- Each source shows its health in place: last successful check, and what to do on failure ("Host could not be reached: connect to the VPN", "Credentials rejected").
- Rate limits and outages back off automatically. A rejected credential stops automatic checks for that source until you fix it.
- Checks run outside every path that loads boards or starts tasks, following the [architecture guardrails](conventions/architecture-guardrails.md).
- Checks and automatic runs happen only while the Quarterdeck runtime is running. Closing a macOS window does not stop it; quitting does.

## Noise control and feedback

- Rules per profile: mute a person, bot, or channel; hide by keyword or pattern; repository and author filters.
- Every item can explain **Why is this here**.
- **Not useful** and **Should have shown** on items and AI notes create proposed rule changes and prompt notes. Nothing changes your rules without your approval.
- Hidden items stay findable under Hidden, with the rule that hid them.

## Notifications and speed

- Optional desktop notifications for chosen kinds only (something blocking your PR, a direct question), respecting quiet hours.
- A badge on the Work entry for **Needs you**.
- Keyboard triage: next and previous item, done, snooze, start task, open in source.
- Search across items in the current profile.
- **Daily summary** view: what needs you, what you are waiting on, what changed since yesterday. Copying it is local; posting it anywhere is a normal approved action.

## Data, credentials, and privacy

- All Work data stays on the machine, in the runtime's state home, per profile.
- AI suggestions send item content to the model provider configured for that feature. Settings states this next to each AI feature.
- Closed and hidden items are pruned after configurable retention periods. AI notes are deleted with their item.
- Deleting a profile deletes its items, notes, and saved credentials.
- Diagnostics record only metadata (counts, timings, health), never message text, code, or prompts, following the [diagnostics policy](diagnostics.md).
- Credentials reuse the credential store used by [integrations](integrations.md). Whether a profile can share a project's saved Git host or Jira credential is an open question.

## Build order

| Milestone | Delivers | Done when |
| --- | --- | --- |
| **1. Foundation** | Work area behind the setting, profiles, item store, item states, source health, task linking | Turning Work off removes every visible trace and all background activity; items survive restart; Start task and Link to task work with a synthetic source |
| **2. Pull request queues** | Tracked repositories, queues, blockers, threads, Start task templates for PRs; no AI | Queues are correct against fixture data; incomplete scans are labeled; a PR item becomes a linked task with its PR link set |
| **3. AI suggestions and first-pass reviews** | Suggestion runner, per-feature AI settings, AI notes, Ask a follow-up, diff-only automatic reviews, caps, cost display | Reviews are tied to a commit and go out of date correctly; caps stop automatic runs; no run has write access or credentials |
| **4. Jira** | Board and filter views, Start task templates per project or issue type | Investigate previews the issue prompt, then creates a branch, worktree, linked task, and starts the agent |
| **5. Actions** | Proposal, approval, executors, action history, practice mode; PR comments first, then Jira | Nothing executes without approval of the exact payload; unclear outcomes never retry automatically |
| **6. Slack and Waiting** | Slack reading, channel groups, triage, reply drafts, Waiting items and nudges | Blocked on the Slack access decision |
| **7. Depth** | Review worktrees, reviewer suggestions and pings, cross-source grouping, notifications, daily summary, profile templates, more sources | Each feature lands behind its own setting |

## Open questions

1. **Names:** "Work", "work profile", "work item", and the tab names.
2. **Credentials:** separate per profile, or reuse a project's saved integration credentials when hosts match.
3. **Profiles running at once:** all enabled profiles check in the background, or only the one on screen.
4. **Repositories that are not Quarterdeck projects:** diff-only reviews only, or a Quarterdeck-managed clone.
5. **Suggestion runner:** whether every supported agent can reliably return schema-checked output headlessly, or whether some features should support only some agents at first.

## Validation approach

- Sources are tested against recorded, invented fixture data, never real accounts or organization data.
- Pure rules (state assignment, grouping, blockers, thread status) get focused unit tests.
- AI runs are tested with a fake agent that returns fixed output, including invalid and hostile output.
- Executors are tested against fake hosts, including timeouts and unclear outcomes.
- UI behavior is checked in the isolated Agent Lab with synthetic data, following the [testing guide](testing.md).
