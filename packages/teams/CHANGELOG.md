# Changelog

## [Unreleased]

## [0.66.0] - 2026-12-14

- Add `TeamsApi.sendTyping` (and optional `sendTyping` on `TeamsRelayApi`) to emit Microsoft Teams Bot Framework `typing` activities.

## [0.56.0] - 2026-12-11

- Add `@dispatch/teams`: Microsoft Teams Bot Framework v3 transport for Dispatch Runner and Cloud Workers with zero external runtime dependencies, RS256 JWKS bearer token verification, SSRF-guarded Bot Connector REST API client and zero-secret relay, per-conversation and per-tenant fail-closed routing, `@mention` stripping, durable Pi tasks, editable working/stop status updates, and standalone HTTP webhook listener.
