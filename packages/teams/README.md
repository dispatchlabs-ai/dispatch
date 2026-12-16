# Dispatch Microsoft Teams

Expose an existing Dispatch agent through a Microsoft Teams Bot Framework app.
The adapter owns Microsoft Entra / Bot Framework JWT verification, OAuth2 token
exchange, webhook intake, conversation/thread routing, presentation, and
delivery. Agent definitions and their command-line operation remain independent.

## Package and host contract

Install the matching prepared package archive beside Runner. `createAdapter(options)`
returns the adapter accepted by `run({ adapters })`, and `prepareTeams(runner, options)`
supports both standalone webhook hosting and zero-secret Cloud Workers (with a
Coordinator-relayed `TeamsRelayApi`).

## Host integration

```ts
import { readFile } from "node:fs/promises";
import { run } from "@dispatch/runner";
import { teams } from "@dispatch/teams";

const connection = teams({
  credentials: JSON.parse(await readFile(process.env.TEAMS_BOT_CREDENTIALS!, "utf8")),
  config: {
    appId: "00000000-0000-0000-0000-000000000000",
    displayName: "Assistant",
    allowedTenants: ["11111111-1111-1111-1111-111111111111"],
    conversations: {
      "19:example@thread.v2": {
        agent: "assistant",
        tenantId: "11111111-1111-1111-1111-111111111111",
        requireMention: true,
      },
    },
  },
  webhook: { host: "127.0.0.1", port: 3978, path: "/api/messages" },
});
const service = await run({ root: "./agents", models, adapters: [connection] });
// On host shutdown: await service.close().
```

## Cloud Coordinator integration

`startCloudCoordinator` in `@dispatch/workers/cloud` accepts `teamsConnections`
and `teamsWebhook`. The Coordinator terminates Microsoft Bot Framework webhooks
behind your HTTPS load balancer, verifies the Microsoft JWT, validates
`serviceUrl`, deduplicates activities in PostgreSQL, returns HTTP `200` within
Teams' webhook window, scopes each worker's `TeamsConfig` to its assigned
thread and agent via `teamsThreadConfig`, and relays scoped Bot Connector API
calls for zero-secret ECS workers. Workers never hold the Azure Bot
`clientSecret` or OAuth tokens, never receive unrelated tenants' or
conversations' routes, and cannot send messages outside their assigned
`conversationId` and `serviceUrl`.

## Security model

- Every inbound webhook request requires a valid `RS256` Microsoft Bot Framework
  or Entra JWT verified against Microsoft's published OpenID Connect JWKS keys,
  matching `aud === credentials.clientId`, a trusted issuer, active `nbf`/`exp`
  window, and matching `serviceurl` claim when present.
- `activity.serviceUrl` must be `https://` on an official Microsoft Bot
  Framework / Teams hostname (`*.botframework.com`, `*.trafficmanager.net`,
  `*.teams.microsoft.com`, `*.botframework.azure.us`, `*.botframework.azure.cn`),
  preventing SSRF from untrusted activity payloads.
- Routing is fail-closed: only configured `conversations`, `tenants`, or
  `personalChats` (further constrained by `allowedTenants` and `allowedUsers`)
  are admitted. Group chats and channels require an explicit `@mention` of the
  bot by default.
- Hosts enforce company permissions from native verified Entra identity and
  explicit per-tenant/per-conversation agent mappings, never from display names
  or message text.

See [use cases](USE_CASES.md) and [changes](CHANGELOG.md).
