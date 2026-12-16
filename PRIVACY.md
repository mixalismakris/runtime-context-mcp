# Privacy Policy: Runtime Context MCP

Last updated: 16 December 2026

Runtime Context MCP is a read-only Atlassian Forge app. It uses two scopes, `read:jira-work` and `read:jira-user`. It runs entirely on Atlassian Forge infrastructure and makes no calls outside Atlassian.

## Data access and storage

Each tool call reads Jira through the Forge API and returns the result only to the MCP client the user connected. Results can include issue details, change history, comment excerpts and user display names.

The app has no database or cache and does not keep copies of Jira data or personal data, other than what appears in the logs described below.

## Logs

The app writes the following to its Forge function logs:

- The request payload of each tool call. This contains the tool inputs (such as project key, issue key and assignee name or email address) and any context Forge adds to the request, such as site and issue identifiers.
- Error details when a call fails. These can include tool inputs, Jira error messages, Jira account IDs and the display names of users who match an assignee search.

Logs are kept by Atlassian under Forge's log retention.

## Contact

For questions or support, open an issue: https://github.com/mixalismakris/runtime-context-mcp/issues
