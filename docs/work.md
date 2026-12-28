# Work: one inbox for work across your tools

Work is an optional Quarterdeck area that gathers messages, reviews, builds, alerts, and meetings in one inbox. It shows what needs your attention, prepares AI suggestions on request, and turns an item into a normal Quarterdeck task. It is off by default. Design and safety rules: [Work spec](work-assistant-plan.md).

**Nothing outside Quarterdeck changes until you approve that exact action.** AI suggestions are read-only. Posting a comment, approving a PR, moving a Jira issue, or replying in Slack always goes through **Review and approve**, which shows exactly where it goes, as whom, and the final text.

## Turn it on

1. Open **Settings → Work** and switch on **Enable Work**, then **Save changes**.
2. Click **New profile** and give it a name, such as "Day job". A profile holds one complete setup; you can create several and switch between them in the Work view.
3. Under **Connections**, add the sources you use and click **Save profile**. Then save the credentials or sign in. Where offered, use **Test connection** to check access and confirm the account.
4. Under **What to watch**, choose which items to bring into Work. Set a **Quarterdeck project** on a repository, Jira route, or Jenkins job to route **Start task** there.

Credentials are saved in macOS Keychain or Windows Credential Manager, per profile. They are never shown again, written to settings files, logs, or diagnostics, or passed to agents. Changing where a credential is sent or removing its connection clears it.

### Connect Git, Jira, and Slack

- **Git host:** Select Bitbucket Server / Data Center or GitHub and enter its base URL and your username. Use a token with read access for watching and write access only for approved comments or reviews. Add repositories under **What to watch**.
- **Jira:** Enter the base URL and authentication type. Jira Cloud uses your email and an API token. Jira Server / Data Center uses a personal access token and your Jira username to confirm your identity before posting. Add Jira boards or filters under **What to watch**.
- **Slack:** Enter the workspace URL, your Slack user ID (`U…`), and any user-group IDs (`S…`) whose pings should count as mentions. Save a user token (`xoxp-…`) from an app created in your workspace. Slack heavily rate-limits history reads for apps distributed outside the Slack Marketplace. Choose which conversations to watch and add channel groups as needed.

### Connect Jenkins, PagerDuty, and Datadog

- **Jenkins:** Add each controller’s URL and your Jenkins user ID, then save an API token for that user. Under **Commit authors that are you**, list emails or names Jenkins may not match to your user ID. Track jobs by full folder/job path (for example, `team/service`), choose a build scope, and list branches to always watch. Select the Git repository to group pull request builds under their pull requests. **Rebuild** proposes a rebuild; the approval preview lists the parameters it will use. Rebuild jobs that take passwords or other secret parameters in Jenkins itself. Work can read a local HTTP Jenkins controller, but it displays HTTP links as text rather than opening them.
- **PagerDuty:** Enter the API URL for your region, your account's web URL, and the email for your PagerDuty login. Save a user API token belonging to that account. A user token can write to PagerDuty, but Work writes only after you approve the exact action. Choose whether to watch your assigned incidents and on-call shifts, and add team or service IDs to watch incidents beyond your own. You can propose acknowledging or resolving incidents assigned to you, or adding a note to an open incident.
- **Datadog:** Select your site. Save an organization API key and an application key scoped to `monitors_read` only, then test the connection. Watch by tag or monitor search query, choose which states to show, and set the lowest priority that counts as **Needs you** (`1` is highest). Choose separately where alerts without a priority go. Datadog is read-only in Work.

### Connect Outlook mail and calendar

1. Use a Microsoft Entra **public-client app registration** that your tenant allows. Under **Authentication**, add the **Mobile and desktop applications** platform with redirect URI `http://127.0.0.1` (any port is accepted for this loopback address). For code sign-in, also turn on **Allow public client flows**. The app needs delegated `Mail.Read`, `Calendars.Read`, `User.Read`, and `offline_access` permissions, not a client secret. Your tenant may require administrator consent. Government and China clouds are not supported.
2. In **Connections**, add Outlook and review the directory (tenant) ID or domain and the application (client) ID, including any IDs imported from a template. Save the profile before signing in.
3. Select **Sign in with Microsoft** and finish signing in in your system browser. To use a code instead, select **Use a code instead**, open the verification page, and enter the code shown in Work. Quarterdeck displays the account it connected. **Sign out** removes the saved credential.
4. Under **What to watch**, choose whether to watch mail, calendar, or both. Mail rules match a From address (exact address or `@domain`) or a subject phrase. You can also include flagged messages. For calendar, choose how far ahead to show meetings and when they move to **Needs you**. You can skip solo meetings, all-day events, and events shown as free. Declined invitations are always skipped. Work does not send mail or modify invitations.

Turning **Enable Work** off hides the Work area, stops background checks, and cancels queued AI runs. Your profiles and items are kept. **Delete all Work data** (under **Data**, with typed confirmation) removes profiles, items, AI notes, review checkouts, and saved Work tokens.

## Use the Work view

Open **Work** from the sidebar toolbar. The badge shows how many items need you.

The first item can appear as a preview without being marked read. Opening the queue, changing filters, or receiving an update leaves unread items unread. Select an item or interact with its details to mark that version read in Quarterdeck.

| Tab | Shows |
| --- | --- |
| **Needs you** | Direct questions, review requests, and things blocking your PRs. |
| **Messages** | Slack conversations and Outlook mail that matches your rules or is flagged. |
| **Pull requests** | Needs my review, My pull requests, Waiting for replies, Needs verification, Tracked, Excluded, Recently closed. Filter by repository without changing what Work watches. |
| **Jira** | Your boards and filters, in board column order. |
| **Builds** | Watched Jenkins builds, with failed stages or tests and a console tail when available. |
| **Alerts** | PagerDuty incidents and on-call shifts, plus Datadog monitor alerts. |
| **Calendar** | Upcoming Outlook meetings. Select **Join** when the invitation has a secure meeting link. |
| **Waiting** | Things you asked others for, with follow-up dates. |
| **Hidden** / **Done** | Items filtered by a noise rule (with the rule) and items you closed. Done only closes the item in Quarterdeck. |

Source tabs only appear when the profile has a corresponding connection and, for Outlook, that feed is enabled. Select an item to see why it is here, its content, AI notes, proposed actions, and linked tasks. Each source shows when it was last checked and what to do if a check failed, for example "connect to the VPN" or "credentials rejected". An unreachable source never looks like an empty inbox.

Keyboard: `j`/`k` move through the list; in an open item, `e` marks it done, `s` snoozes, `t` starts a task, `o` opens it in the source app.

## Find Bitbucket pull requests you can help review

By default, **Needs my review** shows PRs where you're a reviewer and haven't approved the current commit. To include PRs where you weren't assigned, open **Settings → Work → What to watch → Pull requests**, select the Bitbucket host, enable its review policy and choose **My approval could help**. Save the profile and refresh Work. GitHub and hosts without a policy keep their existing behavior.

Work checks each watched repository. An unrestricted missing approval or a requirement naming you can put a PR in **Needs my review** even if builds or tasks still block the merge. A requirement naming only somebody else, an ambiguous group rule or incomplete evidence goes to **Needs verification**. **Waiting for replies** shows discussions where you're waiting on someone else, even if you weren't assigned as a reviewer. A reply to you takes priority over another unanswered thread. With a policy enabled, the main PR list puts waiting items last.

- **Excluded** explains why a PR is outside your review queue. The default policy excludes your own PRs, drafts, approvals you've already given on this commit, satisfied requirements and do-not-merge titles. Your own PRs can still appear in **My pull requests** with their blockers. This is separate from hiding an item with a noise rule.
- **Automatic first-pass reviews** still require the repository and AI opt-ins. On hosts with a policy, only PRs in **Needs my review** qualify. Excluded and unverified PRs don't trigger automatic suggestions. Automatic reviews of drafts also require **Include drafts**.
- **Excluded terms** match the title or repository name. Description-only matches need verification. Choose substring matching for compound names or whole words for standalone terms. Add repository exceptions per term.
- **Deployment repositories** require both a listed author and allowed paths for every file, including both sides of a move or copy. Use concrete, case-sensitive files or directories relative to the repository root. Empty lists, incomplete changes or an outside path require verification.
- **CODEOWNERS fallback** is optional. When conflicts obscure all merge requirements, Work can compare the target branch's global group rule and overall minimum with a trusted bot's Code Owners report and current approvals. It supports a narrow rule format, not arbitrary CODEOWNERS files. Ambiguous reports and applicable path-specific rules need verification. Counts are advisory by default. Only enable **Use Code Owners counts to decide review eligibility** if your approval counts in every listed repository and the global minimum covers all required approvals. Otherwise even a known count goes to **Needs verification**. A queue decision is not permission to merge.

### Import a local dashboard

1. Under **Bitbucket review policy**, choose the destination host and open **Import dashboard settings**. Select a Markdown repository list with rows like ``- [x] `TEAM/service` `` and optionally a dashboard settings JSON file. Only checked rows are included. Work doesn't read dashboard code, credentials or cached scans.
2. Select **Preview import**. Review removals carefully: this replaces the selected host's repository list and, if you supply JSON, its policy. Other hosts are unchanged. Matching repositories keep their project and automatic review settings. New repositories have automatic first-pass review off. The account comes from the Work connection.
3. Select **Apply to draft** and inspect the rules. **Go to Save profile** takes you to the profile's save button without saving. Choose **Save profile**, then refresh Work. Import is a one-time copy; Work doesn't update either file.

Without JSON, Work keeps the existing policy for that host or uses neutral defaults if it has none. Review any filters or ownership rules your dashboard supplies in code rather than in its settings.

The JSON can supply `excludedTerms`, `singlesRepos`, `deploymentRepos`, `mmAuthors`, `servicePaths` and exclusion switches. Omitted lists start empty. In the preview, **Match inside words** selects which terms also match compound names and use the `singlesRepos` exceptions.

For repeat imports, use a **separate copy** of the JSON. The dashboard rejects extra fields in its live settings. In the copy, `compoundTerms` lists the subset of `excludedTerms` to match inside words. `codeOwnersRepositories` and `codeOwnersBot` configure the optional conflict fallback.

Work profile templates omit deployment authors and the bot username. Restore those after importing a template. Neither a template nor a dashboard file can confirm that Code Owners counts are sufficient for your account.

## Turn an item into a task

Click **Start task** and pick a template. By default, the prefilled editor lets you review and edit the prompt before you click **Start task** to create the task and launch its agent. The task is linked to the Work item and carries its PR or Jira link, so its card shows PR, CI, and Jira status through the [existing integrations](integrations.md). The card also shows **From work item**. If Quarterdeck creates the task but cannot complete or confirm the handoff, check the existing task before trying again.

- PR tasks use the exact commit shown in the item when Quarterdeck can prepare it. Otherwise, verify and select a base ref in the editor. The task keeps its PR link either way.
- Failed-build tasks start from the build's commit when that commit is already in the project's local repository. Otherwise, the editor says the commit is missing and asks you to choose a base. Work never fetches it for you.
- Templates can opt in to one-click starts. Quarterdeck still opens the editor if the prompt includes untrusted outside content or the project or base ref needs review. Older templates that skipped the editor without starting the agent now open the editor.
- **Link to task** attaches an item to an existing task instead.

Configure templates under **Start task templates**: target project, base branch, branch name pattern, isolated worktree, prompt, agent, and whether to allow a one-click start. Older templates that saved a task without starting now open the editor for confirmation. Existing linked tasks are unchanged.

## AI suggestions

Under **AI**, choose a default agent, model, and effort, then set each feature to **Off**, **When I click**, or **Prepare automatically**:

triage, summary, reply draft, first-pass PR review, suggested task, waiting detection, follow-up questions, daily summary, and meeting prep.

- From a calendar item, select **Prepare for meeting** to generate a brief and questions to bring.

- Runs are one-off and read-only. Claude gets no tools, or only file reading inside a PR review checkout. Codex and Pi only receive text and are used only when Quarterdeck can verify that their tools and plugins are turned off; otherwise Work explains why they are unavailable.
- AI suggestions send item content to the model provider you chose.
- **First-pass PR review** can use the diff only (default) or a temporary read-only checkout for repositories that are also Quarterdeck projects. Checkouts never run hooks, installs, builds, or scripts, and are removed when the PR closes or goes idle.
- A note based on an older PR commit or message is labeled out of date.
- **Ask a follow-up** continues the conversation about an item without keeping an agent running.
- Daily caps and a cost cap (under **Schedule & limits**) stop automatic runs for the day. Runs you start yourself still work. Providers that do not report cost count only toward the run cap.
- Automatic runs skip items found during a profile's first sync or a catch-up after a long gap.

## Approve actions

Proposed actions come from AI drafts or from buttons such as **Reply**, **Comment**, or **Approve**. You can edit them first.

- **Review and approve** shows the destination, the acting account, and the exact text. Messages that would notify a whole channel or team are flagged.
- If the source changed after drafting, open **View latest source content** before confirming **Send anyway**. For a waiting item, review the original conversation. Approval is for that version and destination only. Work checks again just before sending, even after waiting for sign-in or a queued request. If another update arrives, review it again. PR approvals are blocked if the PR has a new commit.
- If Quarterdeck cannot tell whether an action went through, for example after a timeout, it is marked **unknown outcome** and never resent automatically. Check the destination and mark it sent or failed.
- **Action history** lists everything sent on your behalf with links.
- **Practice mode** turns approved PR comments into pending (unpublished) review comments where the host supports it, and blocks actions that have no safe draft form.

## Noise, schedules, and notifications

- **Noise rules** can also hide Outlook senders by email or domain, and builds, incidents, or alerts by service key (for example, `jenkins:team/service`, `pagerduty:EXAMPLE`, or `datadog:123`). **Not useful** and **Should have shown** on an item propose a rule; nothing changes until you add it.
- **Schedule & limits** sets how often each source is checked. Checks slow down when no window shows Work, and stop during **Quiet hours**. Quiet hours that cross midnight belong to the day they start.
- **Notifications** can show desktop notifications for chosen kinds, such as something blocking your PR, an assigned incident, a Datadog alert, a failed build, or an upcoming meeting. Each event notifies once, however many windows are open. Clicking opens the item.
- Checks and automatic AI runs happen only while the Quarterdeck runtime is running. Closing the macOS window does not stop it; quitting does.

## Share a setup

**Export template** saves a profile's watched repositories, templates, prompts, and rules without tokens, usernames, Slack IDs, or local project links. Imported templates start paused, with every AI feature off and every task template set to open the editor.

## Troubleshooting

- **A source shows "Credentials rejected":** save a new credential or check the configured account. For Outlook, sign out and sign in again. Checks restart after credentials change.
- **"Incomplete" on Pull requests or Slack:** a check hit its request budget or a rate limit. The next check continues where it stopped.
- **Codex or Pi is "unavailable" for a feature:** your installed version cannot turn off every tool or plugin Work requires. Use Claude for that feature or update the CLI.
- **Work data on disk:** `<Quarterdeck state home>/work/`. It is not included in project state backups.
