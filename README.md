# Runtime Context MCP

## What it is

Runtime Context MCP is an Atlassian Forge app that uses the `rovo:mcp` module to give AI agents the live state of Jira work: what moved, what is stuck, and for how long. It exposes four read-only tools. Every successful call returns the same compact shape, `{ summary, items, truncated, total_matched, narrowing_hints, generated_at }`: `summary` is always present, `items` is capped, and when `truncated` is true, `narrowing_hints` tells the agent how to narrow the query. Every failure returns `{ error, hint }`: what went wrong and what to try next.

Demo video (3 min): https://youtu.be/rOcCW1YiY6s

## Tools

| Tool (action key) | Inputs | Returns |
| --- | --- | --- |
| `summarize-change-volume` | `project` (required)<br>`days`: default 7, max 90 | Numbers only: issues created, updated, resolved, reassigned and moved into each status (first 15 statuses), plus open and in-progress counts now. `items` is always empty. |
| `get-recent-activity` | `project` (required)<br>`assignee`: optional<br>`hours`: default 24, max 720<br>`limit`: default 10, max 25 | Totals for the window, plus the most recently updated issues with their field changes: from, to, who and when. |
| `find-stalled-work` | `project` (required)<br>`assignee`: optional<br>`minDays`: default 5, min 1<br>`maxDays`: optional, no default<br>`limit`: default 10, max 25 | In-progress issues whose status has not changed for at least `minDays` days, longest stuck first: how long, in which status and who holds each one. Totals by age and by assignee. |
| `get-issue-timeline` | `issueKey` (required)<br>`maxComments`: default 5, max 20 | One issue's time in each status and status path, plus its latest 40 events: status changes, reassignments, parent changes and recent comments (clipped to 200 characters). |

`project` is a project key such as `KAN`; `issueKey` is an issue key such as `KAN-12`. `assignee` is a display name, or `unassigned`. Numbers outside the limits are adjusted to the nearest allowed value.

## Install and test

You must be an admin of a Jira Cloud site. The installer only lists sites where you are an admin.

1. **Install the app.** Open the [install link](https://developer.atlassian.com/console/install/88d6b850-2f2c-46fd-aa93-ef22f9a8a407?signature=AYABeHpqd5MhZTHdGqazWSFJTKAAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBvQes81urGvDPIUmn0grpZwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDEYrUQpF8c3Ef1ST9gIBEIA7%2BYV3TXhThDuZEKEnIrNoBgZmk1W7VV9pkfv78sNbOnNDLvH2ED1quOC6LDpMaX6qXjFzoHLyrHZi4igAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGCWEkNVdJTv8eO5DvIXh1VAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMmdtO9swdu4eIxdIzAgEQgDvtsUatA4zFCa9rq5JaLMoDWEfMZRzujuzwCnf8LaMnOSHHJaGK3TMbaS5LWwE1yp4MOkyA1mDnvWrrOQAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEATEmRcWd3Ih%2B8b6%2FH9KITugAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxXzD26gg0crmcfKP8CARCAO9OZTF0idpXINluWb2FKorARCAUlbWNBnq7KBWPNPHLwQxW2FhiUFYGJVBew%2BcIiz1%2BFDAZ9eXrNFQRnAgAAAAAMAAAQAAAAAAAAAAAAAAAAALj4mVCqvfXLM%2FsXIKZ6qm7%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADL6Aat3BDYn0pD9nql1dV345oJ5e7R3O5Dq5DERmbfbjST4%2BKkmOOn0dILfpB3dq3mC8IZazKCf33hyDjaLX7CeaKg%3D&product=jira) and choose your site.
   - The installer shows "by Independent developer" and a warning to only install apps from developers you trust. Both are expected.
   - It lists two permissions: "View Jira issue data" (`read:jira-work`) and "View user profiles" (`read:jira-user`).

2. **Enable the tools.** In [admin.atlassian.com](https://admin.atlassian.com), go to **Apps → Sites → \<your site\> → Connected apps → runtime-context-mcp → Details → TOOLS → Enable tools**, then confirm. This setting is at site level, not in the organization overview.

3. **Connect an MCP client.** With Claude Code:

   ```sh
   claude mcp add --transport http --scope user runtime-context-mcp https://mcp.atlassian.com/forge/88d6b850-2f2c-46fd-aa93-ef22f9a8a407
   ```

   Then run `/mcp` in Claude Code, select the server and choose **Authenticate**.
   - **Check the account and site.** Authenticate opens your default browser. If that browser is logged into another Atlassian account, it can preselect the wrong site. Press `c` to copy the URL, open it in the right browser or profile, and check the avatar and site before you click **Accept**.
   - **The consent screen asks for more than this app uses.** It says "Read, Write, and Search" and lists extra scopes. These come from the Atlassian MCP gateway and the client, not from this app. The app's own two scopes are read-only, and every tool is declared with `actionVerb: GET`.

4. **Ask questions.** You don't need to name a tool. Replace `<KEY>` with a project key and `<KEY-1>` with an issue key from your site:
   - "How much changed in \<KEY\> this week?"
   - "What work is stuck in \<KEY\>?"
   - "Why is \<KEY-1\> taking so long?"
   - "What happened in \<KEY\> in the last 24 hours?"

## Agent skill

[`skills/runtime-context/SKILL.md`](skills/runtime-context/SKILL.md) is an open-source agent skill ([MIT](LICENSE)) for this server. It tells an AI agent which tool to use for which question, in what order, and how to read the results without overstating them. It contains instructions only, so the MCP server must be installed and connected as described above.

To use it with Claude Code, copy the folder into your personal skills directory from the root of this repository:

```sh
mkdir -p ~/.claude/skills
cp -r skills/runtime-context ~/.claude/skills/
```

## Access and privacy

- **Every call is checked against the calling user.** The app asks Jira whether that user can browse the project, and checks each issue it returns. `get-issue-timeline` checks the issue directly.
- **Checks fail closed.** If the user can't be identified, or the project check is denied or unclear, the call is refused. In lists, an issue whose check is denied or unclear is left out and counted in `summary.hidden_items`.
- **Restricted comments are dropped.** Comments limited to a role or group are never returned, even to users who could read them in Jira. `summary.restricted_comments_hidden` counts those left out.
- **Nothing is stored.** The app has no database or cache, and makes no calls outside Atlassian.
- **Logs contain the tool name and inputs, plus error codes and code locations when something fails.** An assignee filter is logged only as "(set)". Account IDs, names, email addresses and Jira content are not logged.
- **The developer can see those logs by default.** New sites have Logs access and Analytics access enabled by default.

See [PRIVACY.md](PRIVACY.md) for the full policy.

## Known limitations

- `find-stalled-work` scans at most the 300 least recently updated in-progress issues. `summary.scan_complete` says whether that covered them all.
- Counts use Jira's approximate-count API and can lag a few seconds behind live data.
- Totals are checked at project level only, so they can include issues hidden from the user by issue-level security.
- `comments_total` still counts restricted comments. Only the count is exposed, not the content.
- Assignee matching is prefix-based: it matches the start of a display name or email address. If several users match, the tool returns an error listing the candidates.
- Jira's user search for browse permission only looks at a limited number of users (up to the thousandth), so on very large sites a user who does have access could be refused.
- The denied-access path is covered by stub tests only, not by a test against a live site.

## Development

```sh
npm install
npm test
forge lint
```

Deploy to both environments:

```sh
forge deploy --non-interactive -e development
forge deploy --non-interactive -e production
```
