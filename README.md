# Runtime Context MCP

Runtime Context MCP is a read-only Atlassian Forge app that gives AI agents the live state of Jira work through MCP: what moved, what is stuck, and for how long. It computes this from Jira issues and their change history, and returns compact, size-limited answers.

## Tools

- `summarize-change-volume`: counts of issues created, updated, resolved, reassigned and moved into each status in a project over the last N days.
- `get-recent-activity`: field changes per issue in a project over the last N hours, with who made them and when.
- `find-stalled-work`: in-progress issues whose status has not changed for at least N days, with how long each has been stuck.
- `get-issue-timeline`: the history of one issue, including time spent in each status, reassignments and recent comments.

## Access control

Every tool checks in Jira that the calling user can browse the project or issue before returning data. Without a verified user, or if the project check fails, the call is refused. Single issues are removed from the results, and counted in `summary.hidden_items`, when the user cannot browse them or Jira gives no clear answer. Comments restricted to a role or group are never returned; `summary.restricted_comments_hidden` says how many were left out.

## Known limitations

- The check relies on Jira's search for users with browse permission. Atlassian documents that it only looks at a limited number of users (up to the thousandth), so on very large sites a user who does have access could be refused.
- Totals are checked at project level only. Issue-level security (security schemes) is not applied to counts, so they can include issues the user cannot open.
- Restricted comments are hidden from everyone, including users who could read them in Jira. `comments_total` still counts them.

## Privacy

See [PRIVACY.md](PRIVACY.md).
