# Changelog

## [Unreleased]

- Bound fleet inference, storage, workspace, and command-result requests to 64 MiB and company/control relay requests to 1 MiB across the worker proxy, coordinator controller, company relay, and storage server before buffering them.

## [0.46.1] - 2026-12-07

- Allow `metadata` on relayed `chat.stopStream` calls.

## [0.42.0] - 2026-12-05

- Upgrade to Pi Durable 1.8.0 and convert fleet storage routing to `layout: 2` per-chat stores (`/storage/<role>/chats/<n>`).

## [0.40.0] - 2026-11-19

- Refuses a chat before anything is saved for it.
- Not converted to the runner's per-chat stores: creating a chat in a fleet run fails with a message.

## [0.38.0] - 2026-11-18

- Confine receipt-file access to the private state directory and construct inference requests from the configured origin and validated route components, rejecting dot-segment connection IDs.

## [0.13.0] - 2026-11-13

- Prepare a public reusable package. Move Slack integration to the explicit /slack subpath and make the Slack peer optional.

## [0.12.2] - 2026-11-13

- Keep workers available after restart when all retained runs have completed release, preserving their fencing receipts without repeating workspace shutdown.

## [0.11.1] - 2026-11-12

- Add opt-in idle release selection after worker closure, preserving native identity, cancellation and EFS state; unfinished work may retain only a compatible Pi runtime.

## [0.8.0] - 2026-11-12

- Align shared Pi dependencies with Runner at 1.5.2 for native Fable 5.2 support; existing installations remain pinned.

## [0.7.0] - 2026-11-09

- Add immutable native run adapters, coordinator-owned Pi storage and run-bound
  relays for replaceable EC2 execution workers.
- Preserve source and artifact bytes across fenced worker handoffs using an
  exact EFS workspace bind and private DynamicUser artifact ownership.
- Add pressure placement, graceful retirement, durable cancellation intent,
  watchdog recovery, and a token-free Slack execution bridge.
- Keep staged Nix closures unchanged when root fleet processes import Python
  modules by disabling runtime bytecode writes.
- Allow the trusted root worker to verify its workspace firewall without
  changing native agent or computer-service permissions.
- Use the operating system's socket backlog for fleet control and run relays
  so bursts of native storage connections can wait for acceptance.
- Finish suspended runs through their cleanup assignment before releasing
  retained workspace and artifact files.
- Render Slack service working directories and credential paths with systemd's
  scalar syntax so the installed units load correctly.

## [0.6.0]

Repository lockstep development version; no standalone fleet release published.
