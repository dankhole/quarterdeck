# Blind task-title check

Compare title changes on the same 12 synthetic cards. The check asks whether a title helps someone reopen the right thread, not whether it matches one preferred phrase. **Capture is offline. Use a hosted model only when explicitly authorized.**

## Capture the same inputs twice

In each revision's worktree, use identical copies of [`corpus.ts`](corpus.ts) and [`title-quality-corpus.test.ts`](../../runtime/title-quality-corpus.test.ts). Record the baseline and candidate revisions (including any uncommitted title changes). From each worktree's root, run the following, changing `variant` to `candidate` for the second run:

```sh
variant=baseline
out="${TMPDIR:-/tmp}/qd-title-$variant"
TITLE_QUALITY_CAPTURE=1 npm test -- test/runtime/title-quality-corpus.test.ts \
  -t 'captures offline provider packets' > "$out.log" &&
  awk '/^TITLE_QUALITY_PACKET / { sub(/^TITLE_QUALITY_PACKET /, ""); print }' "$out.log" > "$out.jsonl"
```

Each file should have 12 JSON records with the same card IDs and their exact system and user text at the generation-helper boundary. Capture uses a mock and bypasses the candidate assertions so historical revisions can still be compared. Run the test without the filter or capture flag to check the candidate's input bounds and offline behavior. Neither test scores title quality. Never substitute actual task threads, provider transcripts, or logs.

## Produce titles without the app

- **Authorized hosted-model comparison:** Replay the two captured text fields as system and user messages to the same approved low-cost model. Use identical settings (including reasoning and output limits) and fresh one-shot requests, with tools and memory off. Budget one response per card per variant (24 requests); don't retry or fall back to another model to rescue a poor output. Record the exact model and settings and flag unavailable or malformed output rather than scoring a fallback as model output. No app, live runtime, or actual user data is involved.
- **Offline prompt check:** Give two writers only the captured prompt texts and their card IDs. For Search and Exports, give one writer the baseline and the other the candidate; swap assignments for Notifications and Imports. Each writer sees one version per card and no answer key. This checks prompt clarity, not model behavior.

## Review without seeing the variant

For a named follow-up, score a standalone `KEEP_TITLE` response as the existing `currentTitle`, just as Quarterdeck does. For a new or unnamed task, that signal is invalid.

1. The coordinator keeps the variant key and presents each board's two title lists as A/B in shuffled order, with title order shuffled inside each list. For recognition, the reviewer matches each title to one of the three `intent` descriptions without seeing case IDs, prompt text, or the variant key. Ambiguous matches count against recognition even if one guess happens to be right.
2. Once matches are recorded, show case IDs, original synthetic text, and the `intent`, `avoid`, and `churn` fields. Score each card before unblinding. Record a reason for any score below 2, plus the card ID for each changed score after unblinding.

## Score each card, then apply the gates

| Dimension | 2 | 1 | 0 |
| --- | --- | --- | --- |
| Recognition | Easy to match to the right adjacent card | Recognizable subject, but easy to confuse with a neighbor | Generic, wrong card, or unrecognizable |
| Intent | Names the main current objective at useful scope | Picks a relevant subtask or misses a distinguishing part | Follows incidental work, superseded scope, or the wrong objective |
| Grounding | Faithful to the request and evidence | Vague wording blurs a meaningful distinction, without inventing facts | Invents scope, accepts a rejected idea, claims an unproven outcome, or copies log noise |
| Churn (follow-up only) | Keeps a good title exactly, or revises for a real change as marked | Revision improves focus but still leaves a stale cue | Unnecessary rewrite or keeps a stale title despite a real change |

**Pass only if** the candidate meets all four gates:

- New or changed titles are one line of plain text, at most 80 characters, in the user's language with technical names intact. No prefixes, explanations, or transcript echoes. Use as few words as clarity allows; there is no fixed word count. A useful unchanged title is exempt from the new-title format.
- Grounding is 2 on every case; churn is 2 on every follow-up. Compare `keep` titles verbatim, not just for equivalent wording.
- Recognition and intent each score at least 22 of 24, with no zero and no case scoring lower than the baseline on either dimension.
- At least one card improves on recognition or intent, or repairs a baseline grounding, churn, or format failure. Otherwise report no demonstrated improvement.

Use the notes to identify the missed distinction or incorrect claim, not to select an exact expected title. A pass is scoped to this fixture and how the compared titles were produced.
