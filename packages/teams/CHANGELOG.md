# Changelog

## [Unreleased]

## [0.80.0] - 2026-12-18

- Suppress automatic repeats of uncertain activity creation, including Stop and fallback replies. Inspect unresolved older deliveries before resending.
- Claim a shared answer once when preparing delivery, including when a steering input settles before its turn catches up.
- Check cancellation during inbox transfer so a late lookup cannot start a turn after Stop.

## [0.73.1] - 2026-12-16

- Add `teamsThreadConfig` to scope a multi-route `TeamsConfig` down to a single assigned thread, tenant, and agent so single-agent workers only validate and see their own route.

## [0.66.0] - 2026-12-14

- Add `TeamsApi.sendTyping` (and optional `sendTyping` on `TeamsRelayApi`) to emit Microsoft Teams Bot Framework `typing` activities.

## [0.56.0] - 2026-12-11

- Add `@dispatch/teams`: Microsoft Teams Bot Framework v3 transport for Dispatch Runner and Cloud Workers with zero external runtime dependencies, RS256 JWKS bearer token verification, SSRF-guarded Bot Connector REST API client and zero-secret relay, per-conversation and per-tenant fail-closed routing, `@mention` stripping, durable Pi tasks, editable working/stop status updates, and standalone HTTP webhook listener.
