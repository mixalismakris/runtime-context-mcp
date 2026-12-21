---
name: runtime-context
description: Use when a question is about the live state of Jira work, such as what changed in a project, what moved recently, what is stuck and for how long, or why one issue is late. Requires the Runtime Context MCP server.
---

# Runtime Context

Runtime Context MCP gives you four read-only tools for the live state of Jira work. Pick a tool below, follow the workflow, and report only what the results support.

`project` is a project key such as `KAN`, not a project name. `issueKey` is an issue key such as `KAN-12`. Numbers outside the limits are adjusted to the nearest allowed value, so check the window echoed in `summary`.

## When to use which tool

**`summarize-change-volume`**: how much changed in a project. Returns numbers only: issues created, updated, resolved, reassigned and moved into each status (first 15 statuses), plus open and in-progress counts now. The numbers are in `summary`; `items` is always empty and `total_matched` is always 0, which does not mean nothing changed. Counts are issues, not events.
Inputs: `project` (required), `days` (default 7, max 90).

**`get-recent-activity`**: what moved in the last N hours. Returns totals, plus the most recently updated issues with their field changes: from, to, who and when.
Inputs: `project` (required), `assignee` (optional), `hours` (default 24, max 720), `limit` (default 10, max 25).

**`find-stalled-work`**: in-progress issues whose status has not changed for at least `minDays` days, longest stuck first. Returns how long each is stuck, in which status and who holds it, plus totals by age and by assignee.
Inputs: `project` (required), `assignee` (optional), `minDays` (default 5, min 1), `maxDays` (optional, no default), `limit` (default 10, max 25).

**`get-issue-timeline`**: the history of one issue. Returns its status path and time in each status, plus its latest 40 events: status changes, reassignments, parent changes and recent comments (clipped to 200 characters).
Inputs: `issueKey` (required), `maxComments` (default 5, max 20).

`assignee` filters by who holds the issue now, not who made the change. Pass a display name such as `Jennifer Evans`, or `unassigned`. It matches the start of a display name or email address.

## Recommended workflow

Start at the step that fits the question. For a broad question, go in order.

1. **Get the scale.** Call `summarize-change-volume` first for a general "how is this project doing" question.
2. **Find stuck work.** Call `find-stalled-work`. Check `summary.stalled_by_age`: if most results are very old, call it again with `maxDays` (for example 30) to separate work that is really stuck from long-abandoned issues. Report the two groups separately.
3. **Explain one issue.** Call `get-issue-timeline` on its key. Build the explanation from the status path, time in status, reassignments and comments. If they do not show a reason, say where the time went and that the cause is not recorded there.
4. **See what moved.** Call `get-recent-activity`. If the window is empty, call it again with larger `hours` (for example 168 for a week) and state the window you used.

If you already have an issue key and the question is about that issue, go straight to step 3.

## Reading results

Every successful call returns the same shape:

| Field | Meaning |
| --- | --- |
| `summary` | Totals and context. Always present. Read it first. |
| `items` | The detailed entries, capped. |
| `truncated` | `true` means `items` is only a sample. |
| `total_matched` | How many entries matched in total. |
| `narrowing_hints` | How to narrow the query. Empty when not truncated. |
| `generated_at` | When the result was produced. |

- **If `truncated` is true**, say you saw a sample, give `total_matched`, and narrow the query using `narrowing_hints`. Do not claim the list is complete.
- **If `summary.hidden_items` is above 0**, some issues were left out because access was denied or could not be confirmed. Say so. Narrowing the query does not bring them back.
- **Say "about" for approximate counts.** All counts in `summarize-change-volume`, the issue totals in `get-recent-activity` and `in_progress_total` in `find-stalled-work` come from Jira's approximate-count API and can lag a few seconds behind live data.
- **Times are UTC.** Say so when you quote one, or convert it if you know the user's time zone.

Every failure returns `{ error, hint }`. Follow the `hint`:

- **"You don't have access to project ..."** means either no access or an unknown project. The tool does not tell you which, so give the user both possibilities. The same applies to an issue that "was not found, or you have no access to it".
- **An ambiguous or unknown assignee** may come with a list of candidate names. Use the exact display name of the right one, and ask the user if it is unclear who they meant.
- **Never guess data** to fill in for a failed call.

## Limits

- **Read-only.** The tools cannot create, edit, move, assign or comment on issues.
- **`find-stalled-work` scans at most 300 in-progress issues**, the least recently updated ones. If `summary.scan_complete` is false, its totals cover only the scanned issues, so say that.
- **Results are limited to what the calling user can see.** Project access is checked before anything is returned, and each returned issue is checked too. Totals are checked at project level only, so they can include issues hidden from the user by issue-level security.
- **Restricted comments are never returned**, even to users who could read them in Jira. `summary.restricted_comments_hidden` in `get-issue-timeline` counts those left out of the comments it fetched.

## Setup

If the tools are not available, see the [README](https://github.com/mixalismakris/runtime-context-mcp#install-and-test) for how to install the app and for the MCP endpoint.
