# Pull request, CI, and Jira status on task cards

Link a task to its pull request and Jira issue to see what is blocking it without leaving Quarterdeck: checks running or failed, review requested or approved, the PR merged or closed, and the issue's Jira status. Integrations are optional and per project. When they are not set up, the host is unreachable (for example, the VPN is disconnected), or a token is missing, every other part of Quarterdeck works exactly as before; the card just shows the link and an honest "unavailable" or stale status.

These per-project integrations only read from GitHub, Bitbucket, and Jira. Linking never pushes, comments, approves, merges, moves a Jira issue, or moves the task. The separate, optional [Work](work-assistant-plan.md) area can post comments, approvals, Jira changes, and Slack replies, but only actions you approve one at a time, using its own per-profile tokens.

## Link a task

Open a card's **Manage task links** menu, or the task's Git view, and choose **Link pull request** or **Link Jira issue**. Paste the PR URL, or a Jira issue URL or key such as `APP-123`, check the preview, and confirm. Links persist across restarts, Trash, and restore. **Replace** and **Unlink** are in the same places.

Each task holds one pull request and one Jira issue. Quarterdeck does not match PRs to branches automatically.

## Read the card

A linked card shows a one-line summary, for example `PR #142 · Checks failed · Changes requested · APP-123 In Review`. The task's Git view shows the details: each failing check with a link to its run, reviewer counts on Bitbucket, **Last checked**, and **Refresh**.

- **Checks** describe the PR's current remote head commit. A newly pushed commit starts as pending; it never inherits the previous commit's results. "No checks reported" and "Unavailable" are never shown as passing.
- **Review** is exactly what the host reports. On GitHub this is the PR's review decision. On Bitbucket Server, "Approved" means every reviewer approved; any "Needs work" shows **Changes requested**.
- **Local changes:** "Uncommitted local changes not included in these checks" or "Local commit differs from the checked commit" means the worktree is not what the host tested.
- **Stale status:** when Quarterdeck cannot reach the host, the card keeps the last result and marks it stale with **Last checked**. It never turns green or blank on its own.

Links to hosts other than the project's configured repository host are kept as plain links without status.

Status refreshes when you link, when you click **Refresh**, and about once a minute while linked cards are on screen. Quarterdeck backs off automatically when a host is unreachable or rate-limits it, and stops automatic refresh after a rejected token until you update the token or click **Refresh** or **Test connection**.

## Set up a project

Open **Settings → Project → Integrations**.

1. **Repository host:** choose **GitHub** (github.com or GitHub Enterprise) or **Bitbucket Server or Data Center**, and enter its base URL, for example `https://github.com` or `https://bitbucket.example.com`. Include a context path if your server uses one.
2. **Jira:** enter the base URL. Choose **Jira Server/Data Center (personal access token)** or **Jira Cloud (email + API token)**; Cloud also needs your account email.
3. Click **Save settings**, then paste a token and click **Save token**. Token fields are write-only: Quarterdeck shows whether a token is saved but never displays it again.
4. Click **Test connection** to confirm. Saving settings does not require a successful test.

Hosts must use HTTPS; plain HTTP is accepted only for `localhost`.

For github.com and GitHub Enterprise, Quarterdeck uses your existing `gh` login when no token is saved (shown as **Using gh login**).

### Tokens

Use a read-only token:

- **GitHub:** a fine-grained token with read access to pull requests, commit statuses, and checks for the repositories you link, or a classic token with `repo` read scope. Without checks access, PR state still shows but checks show **Unavailable**.
- **Bitbucket Server or Data Center:** an HTTP access token or personal access token with repository read permission.
- **Jira Server / Data Center:** a personal access token. **Jira Cloud:** an API token from your Atlassian account, with your email.

Tokens are stored in your macOS Keychain or Windows Credential Manager, scoped to the project and host. They are never written to project files, settings files, logs, or diagnostics, never sent to the browser, and never passed to task agents. The system store protects tokens at rest but does not isolate them from other software running as your user account, including agents in task terminals, so prefer read-only tokens. Changing a project's host deletes the token saved for the old host; removing the project deletes its saved tokens.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| **Host could not be reached** | Connect to the VPN or network that reaches the host. Status resumes automatically. |
| **Certificate not trusted** | Your network uses a certificate the system does not trust. Install your organization's root certificate in the system keychain or certificate store, then restart Quarterdeck. |
| **Not signed in** / **Credentials rejected** | Save a new token (or run `gh auth login` for GitHub), then click **Test connection**. |
| **Couldn't read the system keychain** | Unlock your keychain or approve the system prompt, then click **Test connection**. |
| **Credential store unavailable** | This system has no supported credential store; status needs a `gh` login (GitHub) or is unavailable. |
| **Quarterdeck is already checking this host** | Wait a moment and try again. |
| Link shown without status | The link's host does not match the project's configured host or installation path, or the host type is unsupported. |

HTTP proxy environment variables (`HTTPS_PROXY`) are not used for integration requests.

Integration settings (`integrations.json`) and the last-known status cache live in the project's state directory, not the repository, and are not part of state backups. Downgrading Quarterdeck to a version without integrations removes task links on the next board change; tasks are unaffected.
