# Supported operations and interfaces

Clients use one Runner command/watch contract over embedded calls, Unix sockets
or authenticated HTTPS. Web adapts that contract to browser routes and SSE.
Durable channel delivery tasks are optional extensions in the same owner.

| Operation | Web / HTTP | Runner local service / CLI | Other packages |
| --- | --- | --- | --- |
| List agents and histories | Agent, chat and source routes | `agents`, `chats`; same owner catalog | The iPhone app uses the authenticated Web catalog |
| Agent artwork | Authenticated avatar route; automatic definition artwork with optional overrides | `agents` advertises availability; `avatars` returns approved raster bytes | Definition-relative discovery works over local and network host connections |
| Create | Stable conversation creation key | `create`, native Chats identity | Channels map external threads into native conversations |
| Live voice | Authenticated opt-in WebRTC offer at `POST /api/chats/{id}/voice` | Existing message admission and watches | iPhone and Wear OS handle microphone input and saved reply playback |
| Send and steer | Retained `requestId` | `send`, native admission receipt | Each channel preserves its admission and delivery identities |
| Observe | Snapshot, SSE and optional central input receipts | `snapshot`, `receipt`, native event stream | Channels publish their documented public response projection |
| Owner questions | Private catalog and `GET /api/questions/events` | Saved request questions and optional application decisions | iPhone conversation and Wear OS alerts |
| Schedule | Read-only `GET /api/schedules` for enrolled accounts; no editor | Agent-local declarations; `schedule-summary` projects visible timers and allows a scoped lookup for one current definition. Operator `schedules` returns full timer state and prompt/program admission receipts | Native program tasks retain exit status and output; configuration remains host administration |
| Stop | Selected conversation's stop route | `stop CHAT` | Channel controls are adapter-specific; independent recipients keep their own lifecycle |
| Files | Validated native input blocks and artifact routes | Native attachments and retained artifacts | MIME types and delivery receipts depend on the channel |
| Evaluate | Local host administration | `dispatch review` for a SQLite submission, `dispatch-eval` for a use-case package | Saved review, optional application handler or proposal, or package assessment |
| Upgrade | Application deployment | Bump the package and restart the explicit host | No runtime version takeover or machine migration command |

The native [iPhone app](../apps/ios/README.md) uses the authenticated Web agent, conversation, message, stop, artifact and event-stream routes. It shares the Web participant’s identity and discovers agents from that installation. Xcode signs the client for the owner’s device.

The [Wear OS app](../apps/wear/README.md) binds one complication to one private Web conversation during setup. It uses the same authenticated voice, message and event-stream routes. Ending audio leaves admitted work running.

The versioned [Web OpenAPI contract](../packages/web/openapi.yaml) defines exact
paths, schemas and errors. [Backend](../packages/backend/README.md) documents
in-process operations; the [service guide](../packages/runner/docs/service.md)
documents commands and receipts. [Remote](../packages/remote/README.md) owns the
separate storage transport contract.

[MCP](../packages/mcp/README.md) adapts the same conversation operations through
stdio and authenticated Streamable HTTP: `list_agents`, `list_conversations`,
`find_conversation`, `create_conversation`, `send_message`, `get_conversation`,
`get_result`, `get_artifact` and `stop_conversation`. Native request identities,
receipts, snapshots and artifact validation remain owned by the host. A model can
use this connector to ask another agent; it does not acquire that agent's tools.

Native messaging is also available through MCP's `agent_instances`,
`message_agent`, `message_status` and `wait_for_agent`. They call the same host
`agent-instances`, `message`, `message-status` and `message-wait` operations as
`AgentClient` and native tools. Recipient selection, attributed automatic replies,
durable tasks and independent cancellation remain owned by Runner/Pi Durable.
Runner binds its own calls to the executing top-level conversation; external
operators explicitly select a sender under their existing host-wide authority.
The caller context checks host identity; it is not an additional credential or
a per-agent authorization system.

The [Pi terminal client](../packages/runner/docs/service.md#interactive-terminal-ui)
uses the same catalog, conversation and watch operations for interactive chat.
Its pickers, draft retention, scrolling and tool expansion are client behavior;
no protocol or storage migration is introduced. One-shot and redirected commands
keep plain output. Available in Runner 0.16.0 and newer.

Provider setup (`providers add/list`, `models list/use`, sign-in and logout) is
local host administration, separate from conversation operations. It uses native
Pi providers and local file/credential authority; HTTP/MCP callers cannot install
provider modules or launch commands through this feature. Managed inference
servers belong to the explicit host, and client disconnect does not stop them.
See [provider setup](../packages/runner/docs/providers.md) for availability and
lifecycle details.

The [Messages adapter](../packages/imsg/README.md) admits attributed text and delivers the final answer to the same Messages chat. Its transport address is the connection and chat GUID.

## Authority

- **Local-first use:** CLI and local Web act with the local account's filesystem
  authority. A maintained Runner service owns stores behind a private Unix socket;
  clients use it rather than opening a second writer. Local Web also enforces
  exact Host, Origin and Fetch Metadata.
- **Hosted Web:** the installation supplies HTTPS and authorization. Supplied
  cookie and Basic adapters authorize one participant for all configured runs.
  Cookie revocation closes that session's streams. These are not per-user grants.
  Custom adapters must document and preserve their authority on every surface.
- **Channels:** account permissions and recipient routing belong to the adapter.
  A Slack token grants no Web or Unix-socket access. Operators bind shared agent
  identity deliberately; identical display names do not establish shared authority.
- **MCP:** stdio inherits its launching account's host access. HTTP requires a
  separate bearer token on every request and validates Host and Origin. That token
  authorizes the connected host's entire catalog, not a per-agent or per-user
  subset. Rotation revokes future requests; admitted work and existing waits
  continue. Network exposure requires installation-owned HTTPS termination.
- **Observation:** browsing, reconnecting and retained-record inspection do not
  submit, resume or cancel work. Reading records does not grant execution authority.
- **Administration:** upgrade, backup and offline repair are explicit host
  operations, not alternatives to ordinary service authorization.

The network client uses installation-level bearer authorization and HTTPS.
The optional [human roster](../packages/runner/docs/service.md#shared-human-identities) links authenticated Pi chat, Web, Slack and Messages senders, selects their agents and supplies Markdown for agent judgment. Machine-principal enrollment and per-human history or tool grants remain future work. MCP is an
optional connector package; WebMCP is not implemented.

## Errors and recovery

After an uncertain send, retain the original request ID and exact payload.
If `GET /api/me` advertises `inputReceipts`, check the selected central root
with `POST /api/chats/{chatId}/receipt` and `{"requestId":"…"}` from the app
origin. This reads committed admission without contacting the worker. A null
result, failed lookup or later 409 cannot rule out an earlier admission.
A receipt does not confirm the payload or any external delivery.

Reconnecting never resends. Central Send can resume work across the service
before checking for a duplicate. Reconcile the original owner and effects first.
Retry only with authority to execute, using the same request ID and payload.
Stop affects the selected ownership tree, not independent agents or completed
external effects.

The HTTP contract documents 400/401/403/404/409/415/500 outcomes. Status and native
receipts are stable categories; human-readable diagnostic text is not a separate
stable error-code API. CLI commands return structured native results and nonzero
exit status on failure. Provider errors, ownership and definition incompatibility
remain visible. No application-wide concurrency cap is imposed; provider,
platform and native ownership constraints still apply.

Browser sends have no revision-precondition parameter: native request IDs govern
admission and replay, and definitions update through the idle release procedure.
Document revision editing is not a supported Web operation.

The [verification record](qualification.md) separates source checks from observed
behavior. Production credentials, real tools and each channel installation need
their own acceptance evidence.
