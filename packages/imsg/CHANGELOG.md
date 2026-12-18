# Changelog

## [Unreleased]

## [0.80.0] - 2026-12-18

- Hold conflicting timed and channel replies from older hosts across restarts, without blocking later answers or Stop.
- Support parked recovery from a verified existing cursor. Start delivery before admitting new messages and seal intake at a complete page.

## [0.46.0] - 2026-12-06

- Support ordered multi-agent `routes` on one Messages connection (matching direct vs. group chats, exact `chatGuid`, exact `participants`, `participantsIn`, and `includes` by roster user ID or raw handle, plus `agent: null` yield rules for multi-host sharing).
- Add opt-in `sendEnabled` proactive outbound tools (`imsg_send`, `imsg_history`, `imsg_status`) enforced against the calling agent's configured routes.

## [0.40.0] - 2026-11-19

- Deliver the turn's text when request-status bookkeeping closes it after the reply was written.
- Works with the runner's per-chat stores: each turn is created in its chat's store and per-thread state lives there. Messages has not yet run against its live channel in this layout.

## [0.27.0] - 2026-11-16

- Receive photos and screenshots as native image input, with or without accompanying text, in local and remote Messages chats.

## [0.26.0] - 2026-11-16

- Send each Markdown table as a PNG in its original chat, with ordered text and tappable links. The bundled remote helper stages images on the Messages Mac.

## [0.25.1] - 2026-11-16

- Render replies for phone screens, with readable table rows, lists and links. Match recovered deliveries against the text sent to Messages.

## [0.23.0] - 2026-11-16

- Admit a rostered sender and group participants for the configured agent, retaining per-message identity.

## [0.22.0] - 2026-11-16

- Add a Messages text adapter with direct and group replies, resumable intake and delivery receipts.
