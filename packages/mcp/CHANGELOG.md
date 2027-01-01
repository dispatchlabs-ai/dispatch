# Changelog

## [Unreleased]

## [0.86.0] - 2027-01-01

- Expand `@dispatch/mcp/github` security automation policies and tools: track `substantivePassed` check runs in `verifyPullRequest`, add `list_open_neo_prs`, support opt-in `allowAgentDependencyPrs` and `allowDevMajor` (`isDevDependenciesOnlyPackageJsonChange`) in `merge_dependabot_pr`, add human-approval-gated `merge_approved_pr` and `dismiss_code_scanning_alert` tools (with `isValidHumanApprover` audit guardrails), and support optional permissions (such as `packages: read` with 422 fallback) plus sibling `additionalRepos` in `scoped_git_token`.

## [0.85.0] - 2026-12-26

- Parse Dependabot versions and trim configured API URLs in linear time, so long runs of delimiters or slashes cannot stall the process.

## [0.81.1] - 2026-12-18

- Add GitHub Code Scanning / CodeQL tools (`codeScanningTools`, `list_org_code_scanning_alerts`, `list_code_scanning_alerts`, `get_code_scanning_alert`, plus alert-dismissal guardrails on raw `api`) to `@dispatch/mcp/github`.

## [0.81.0] - 2026-12-18

- Add Dependabot triage/alert/verification/policy-gated merge tools (`dependabotTools`, `evaluateDependabotPrMerge`, `verifyPullRequest`, `Link`-header cursor pagination) to `@dispatch/mcp/github`, channel-allowlisted `slackPostTools` to `@dispatch/mcp/slack`, and `wikiCurationTools` (`wiki_inventory_cluster`) to `@dispatch/mcp/wiki`.

## [0.80.1] - 2026-12-18

- Distinguish retained message outcomes, explicit waits and automatic replies in the messaging tools.

## [0.77.0] - 2026-12-17

- Add the dispatch-exa search and contents server, automatic ElevenLabs speech and video music observations, and a usage helper for other stdio tools.

## [0.62.0] - 2026-12-13

- Share Slack inspection tools, signed Agent Wiki headers and timestamped narration across applications.

## [0.59.0] - 2026-12-13

- Expose SDK-backed stdio tools and a GitHub App connector with opt-in write and repository grant tools.

## [0.42.0] - 2026-12-05

- Enforce bounded HTTP request body limits (`maxRequestBodySize`) and header timeouts on the MCP HTTP server.

## [0.25.0] - 2026-11-16

- Route a preview agent's connection to its own Dispatch host to the selected person's preview instances.

## [0.19.0] - 2026-11-14

- Link complete application setup and a manual automatic-reply exercise that identifies the MCP-prefixed tools explicitly.

## [0.18.0] - 2026-11-13

- Expose native agent discovery, messaging, status and work waits through the shared host contract. Automatic replies return as new inputs to the sending conversation.
- Bind Runner callers to their executing conversation and stable native tool identity, preserving recipient selection, recovery and independent cancellation.

## [0.17.0] - 2026-11-13

- Add an optional MCP connector over the existing AgentClient contract: discover agents, create/find conversations, send input, inspect progress and results, retrieve artifacts and stop work.
- Support stdio and authenticated Streamable HTTP without starting a second host; defer host connection until tool invocation so agents in the same host can call one another.
- Preserve durable request identities, native receipts and observation-only cancellation.
