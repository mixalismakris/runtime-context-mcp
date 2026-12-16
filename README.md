# Runtime Context MCP

Runtime Context MCP is a read-only Atlassian Forge app that gives AI agents the live state of Jira work through MCP: what moved, what is stuck, and for how long. It computes this from Jira issues and their change history, and returns compact, size-limited answers.

## Tools

- `summarize-change-volume`: counts of issues created, updated, resolved, reassigned and moved into each status in a project over the last N days.
- `get-recent-activity`: field changes per issue in a project over the last N hours, with who made them and when.
- `find-stalled-work`: in-progress issues whose status has not changed for at least N days, with how long each has been stuck.
- `get-issue-timeline`: the history of one issue, including time spent in each status, reassignments and recent comments.

## Privacy

See [PRIVACY.md](PRIVACY.md).
