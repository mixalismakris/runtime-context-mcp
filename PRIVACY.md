# Privacy Policy: Runtime Context MCP

Last updated: 20 December 2026

Runtime Context MCP is a read-only Atlassian Forge app. It uses two scopes, `read:jira-work` and `read:jira-user`. It runs entirely on Atlassian Forge infrastructure and makes no calls outside Atlassian.

## Data access and storage

Each tool call reads Jira through the Forge API and returns the result only to the MCP client the user connected. Results can include issue details, change history, comment excerpts and user display names.

On each call, Forge gives the app the Atlassian account ID of the calling user. The app uses it only to ask Jira whether that user can browse the requested project or issues.

The app has no database or cache and does not keep copies of Jira data or personal data.

## Logs

The app writes the following to its Forge function logs:

- For each tool call with valid inputs: the tool name and the inputs, meaning the project key or issue key, time windows and limits. If an assignee filter is used, only that fact is logged, not the name or email address.
- When a call, or a single Jira request or access check within it, fails: an error code, usually with the tool name, and for unexpected errors the locations in the app's code where the error occurred.

The app does not write account IDs, display names, email addresses or Jira content to its logs.

Logs are kept by Atlassian under Forge's log retention. New sites have Logs access and Analytics access enabled by default, so the developer can see those logs.

## Contact

For questions or support, open an issue: https://github.com/mixalismakris/runtime-context-mcp/issues
