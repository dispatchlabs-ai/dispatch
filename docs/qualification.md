# Verification and limits

Dispatch is pre-1.0 source-alpha software. This record separates public source,
built artifacts and observed behavior. A successful build is not production
installation, model-quality or security qualification.

## Interruption recovery — December 18, 2026

Manual checks on development builds used disposable PostgreSQL and SQLite
stores, real workers and synthetic model and channel peers. Interrupted
first opens retained the original chat identity. Repeated withdrawal after a
partial child cancellation preserved an earlier human question and later work.
New timed checks sharing an answer with a channel input produced one final
reply in Teams, Google Chat and Messages. A separate answer with identical
text remained deliverable. Older writers could already have queued two sends
for one answer. Reconcile existing deliveries and lost acknowledgments before
upgrading. These observations do not establish provider exactly-once delivery,
production compatibility or automatic repair of earlier external effects.

## Shared host integrations — December 13, 2026

Isolated applications installed the prepared package archives and exercised
private assignment intake, tool access and coordinator admission with disposable
PostgreSQL and synthetic clients. Manual Chromium checks of the native chat
example covered 1440×900, 1280×720, 768×1024 and 390×844. The conversation
survived reload and accepted a second message on mobile. These checks used
a synthetic model and did not exercise external workspaces.

## Role extension registration and v0.55.3 checks — December 9, 2026

On synthetic agent definitions built from `0.55.3`, `dispatch serve --demo` and `openAgent` rejected same-named application extensions registering different tool sets across root/delegate, sibling-delegate, and root/handoff roles before creating store directories, naming the extension and both conflicting roles. Shared extension references, same-named extensions with matching tool names in a different order, independent top-level agents, `options.extensions` host overrides, and same-role replay overrides started cleanly and completed synthetic turns.

An isolated `examples/chat` Web host rendered in headless Chromium across `1440×900`, `1280×720`, `768×1024`, and `390×844` viewports with no console or page errors: sent a message, observed the streaming synthetic reply, reloaded retained history, toggled and closed the mobile navigation drawer with `Escape`, and verified `Stop` during an active turn.

## Cloud conversation recovery — December 9, 2026

A local PostgreSQL coordinator ran real workers and durable submissions against
isolated Slack and ECS API fixtures. After a coordinator restart and an injected
worker launch failure, the original timer completed and its file contained one
line. Repeated Slack deliveries across a crash produced one native input. A
newer edit produced a separate correction. A user Stop survived a restart and
two subsequent messages completed once each. The legacy worker was also
drained while its coordinator could still serve storage before the upgrade.

A worker posted a completed result and its references in the thread before
waiting for a later check, including when progress updates were disabled.
These observations cover the exercised provider and storage paths. The ECS
fixture did not exercise an AWS service deployment.

## Slack corrections — December 9, 2026

A threaded edit retained the original message and thread IDs and produced a distinct correction input. A PostgreSQL coordinator accepted newer revisions once, rejected delayed revisions, and respected the original routing decision when an edit arrived before or after the original. A recorded conversation replay accepted the corrected wording after the original answer. Application writes ran against an isolated fixture.

## Chat workspace idle suspension — November 19, 2026 UTC

A `dispatch serve` host on macOS arm64 ran with a stand-in controller that
records requests and starts nothing, a scripted model and a three-second idle
period.

- Four seconds after a chat's last command the host asked the controller to
  suspend that chat's workspace and removed it from `workspaces.json`.
- The chat's next command bound and ensured the workspace again before running.
- No suspend was requested during an eight-second command.
- The host was killed while a workspace was listed as running. Restarted, with no
  chat activity, it asked for that workspace's suspension and cleared the list.

The same build then ran on an x86_64 Amazon Linux 2023 instance (8 vCPU,
64 GiB) with Docker 25, the gVisor and Cua packages pinned by Dispatch 0.39.2, a
published workspace image and a 30-second idle period. The model was scripted.
The host, Pi Durable, the controller, gVisor and the guests were real.

- A chat's guest was checkpointed and removed 42 seconds after its last command,
  and the host's memory use fell by about 260 MiB.
- The chat's next command restored the workspace in about 5 seconds. A file under
  `/workspace` was kept. A file under `/tmp` and a background process were gone.
- A 55-second command ran to its end with its guest in place.
- With one chat in use and another idle, only the idle chat's guest was removed.
  Each chat later read back its own file.
- The host was killed with two guests running. Restarted, with no chat activity,
  it removed both within 30 seconds, and each chat then restored its own files.
- A cleanly stopped host left its guest running; the next start removed it after
  the idle period.
- A delegated child restored its suspended parent chat's workspace and read the
  parent's file.
- A turn with no tool call in a chat whose workspace was suspended restored the
  workspace. It took 4.8 seconds where the same turn took 0.8 seconds before the
  chat had a workspace.
- With `suspendAfterMinutes` at `0` a guest was still running after 80 idle
  seconds. A negative value was refused at startup.

Desktop state, a Git repository in the workspace, a real model, a checkpoint of
more than a few bytes and concurrent load were not exercised.

## Slack and Google Chat on per-chat stores — November 19, 2026 UTC

A `dispatch serve` host at `fff4811` on macOS arm64 ran one agent with a scripted
model: once with the Slack adapter on a trial app in one channel, and once with
the Google Chat adapter on a trial Workspace add-on that publishes to Pub/Sub.

- Slack: two threads with two requests each. Every request got one reply in its
  own thread. The host was stopped and started again between the requests, with
  one follow-up admitted before the stop and the other sent after the start.
- Google Chat: two threads with two requests each. Every request got one reply
  in its own thread. The host was stopped after both first replies. A follow-up
  sent while it was stopped was answered in its thread by the next process.
- Each thread was one chat with its own store, and each store recorded two
  completed requests.

A host killed in the middle of a reply, two agents answering in one thread,
attachments and a real model were not exercised. Email and Messages have not run
in this layout.

## Per-chat stores — November 19, 2026 UTC

A `dispatch serve` host on macOS arm64 ran two agents with a scripted model and
the default SQLite stores.

- Each created chat had its own store under `<stateRoot>/<agent>/chats/<n>`. A
  delegated child conversation was saved in its parent chat's store.
- `message_agent` with `reply: true` delivered between two chats' stores and woke
  the sender with the reply.
- After 100 seconds without use, all three chat stores had closed and the chat
  lists marked none open. A follow-up reopened only its own chat's store.
- The host was killed in the middle of a turn. Restarted after its ownership
  lock expired, it reopened the marked chats and finished that turn with no new
  message.
- A state folder with a chat created by Dispatch 0.21.0 was refused with the
  message that names the folder.
- `dispatch-watch --session . --json` listed each agent's store and each chat's,
  the chats by their IDs with their titles, and a delegated child under its parent.
- Dispatch Web listed the chats, showed one chat's full history and delivered a
  new message typed in the browser.

Slack, Google Chat, email and Messages were converted and type-checked only;
none ran against its live channel. Remote SQLite, the workers package, Fleet and
the central PostgreSQL mode were not exercised. The last three refuse to
create a chat.

## Per-chat workspaces — November 19, 2026 UTC

A `dispatch serve` host with the unreleased `workspace: "chat"` option ran on an
x86_64 Amazon Linux 2023 instance (8 vCPU, 64 GiB) with Docker 25, the gVisor
and Cua packages pinned by Dispatch 0.39.2 and a published workspace image. The
model was scripted. The host, Pi Durable, the controller, gVisor and the guests
were real.

- A turn with no tool call created no container.
- Each of three chats got its own `runsc` container on its first shell command.
  Two chats wrote different contents to `/workspace/note.txt` and each read back
  its own. A delegated child read its parent chat's file.
- A guest could not reach instance metadata or another chat's guest, and saw no
  host paths.
- After a host restart the same containers served the same chats.
- The first workspace took 64 seconds including the image pull. Later ones took
  about 5 seconds from the request to the command's output. An idle workspace
  with its desktop held about 310 MiB.

On macOS arm64 the same build refused to start an agent that selects the option
when the host has no `workspace` setting. Desktop tools, suspension and
restoration, a real model, concurrent load and arm64 guests were not exercised.

A following change ran on macOS arm64 against a stand-in controller that records
requests and starts nothing. The host refused an agent that delegates to a
`workspace: "chat"` agent without selecting the option, and an embedding host
that supplies its own `env`. A guest reported as stopped was started again by
the next request: a refused file request was repeated and a refused shell
command was not. After a host restart, a chat that already had a workspace read
its repository instructions on its first request, and a new chat started
nothing. These three behaviors have not run against a real guest.

## Native iPhone personal builds — November 18, 2026 UTC

Xcode 27 built the checked-in project from a clean clone. An iOS 18.5 simulator
signed in over HTTPS to a separate agents repository using the v0.32.0 release
packages and the demo provider. The native app discovered the agent, created a
conversation, sent a message and displayed its reply. The conversation reappeared
after relaunch, and both messages were visible in Dispatch Web in Safari.
A development-signed Release build installed and launched on a physical iPhone
running iOS 27.2.1. The authenticated chat interaction was exercised on the simulator.

A second fresh quickstart application used the documented hosted Web commands
with its ordinary `dispatch serve` host. The generated login opened its agent
catalog over HTTPS. Anonymous access and reuse of the signed-out session returned 401.

## v0.30.0 Scheduled programs — November 17, 2026 UTC

Real macOS calendar runs covered literal command arguments, application working
directories, captured output, nonzero exits, launch errors and overlapping runs.
Graceful shutdown stopped running commands; recovery reused their native task
and occurrence identities. Disabling calendars prevented future admission while
admitted programs completed. A v0.29.0 prompt schedule retained its timer and
receipts after upgrade. Web chat, reload and retained run navigation passed at
all four required sizes with the synthetic provider.

The twelve [v0.30.0 package archives](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.30.0),
manifest and checksums matched reviewed source `d56efe1` and downloaded bytes.
Workspace checks, macOS arm64 flake/release builds, Linux x86_64 image builds,
five external package combinations and strict NodeNext imports passed. An
empty-cache Web URL install resolved Runner and Backend and ran a program-only
schedule through ordinary `npm start` on Node 24.22.1, without a model call.

Production consumer audits and package scans reported zero findings. Distribution
scan matches were reviewed upstream examples, constants and configuration paths.
The source development dependency audit still reports five high advisories in
the Vite/glob dependency chain. No full security review, external inference or
deployed application upgrade is claimed.

## v0.29.0 Agent avatars — November 17, 2026 UTC

A fresh nested application ran its ordinary `npm start` and `npm run web`
commands. Web displayed raster artwork beside root and child agent definitions
through an authenticated host connection. A separate Web process used the same
artwork without access to those definitions. Named installations, explicit
overrides, missing-image initials, malformed-image handling and reload passed.
Browser checks covered both desktop sizes, tablet, phone and keyboard navigation.
An existing application upgraded from the release URLs, retained its saved
conversations and displayed its original agent portrait after restart.

All 14 [release assets](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.29.0)
matched the reviewed files and GitHub digests. Workspace build/type checks,
macOS arm64 flake and release builds, Linux x86_64 Web/Workers image builds,
five external package combinations and strict NodeNext imports passed. Web
installed independently from the published URLs with an empty cache. External
production dependency audits and package scans reported zero findings.
Distribution scan matches were upstream examples, library constants and
configuration paths. These checks did not assess every deployed consumer or
constitute a comprehensive security review.

## v0.28.0 Reviewed reminders — November 16, 2026 UTC

An installed host polled an empty source without a model turn. A private review
approved one occurrence and skipped another. An occurrence removed before
delivery was withdrawn. After a host restart, the approved notice reached a
local recorder once at its deadline. A fresh consumer's owner preview read a
live source and rendered the review without delivery. Another user could not
retrieve the private reminder.

All 14 [release assets](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.28.0)
matched the reviewed files and published digests. The macOS arm64 flake and
release builds, x86_64 Linux Web and Workers image builds, and strict NodeNext
reminder imports passed. Web and MCP installed separately from release URLs
with empty caches. Package scans and the external production dependency audits
reported zero findings. Distribution scan matches were upstream examples,
library constants and configuration paths.

## v0.27.0 Incoming Messages photos — November 16, 2026 UTC

The Messages adapter passed two screenshots from a remote Mac to an image-capable
model in one turn. Replays with and without a caption preserved both original
file hashes and their order. The model distinguished the two screens; replies
were captured privately. A lookup with a different message GUID was rejected.

All 14 [GitHub release assets](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.27.0)
matched the reviewed files. macOS arm64 build and flake checks, Linux arm64 Web
and Workers OCI builds, external package installs and strict imports passed. A
clean install from the release URLs reconnected the application to Messages.

## v0.26.0 Messages table attachments — November 16, 2026 UTC

All 14 GitHub assets matched the inspected bytes and SHA-256 digests for
`5ec305bb61cc43690b57866ffffa0039c059a5de`. The workspace build and type
checks, macOS arm64 flake and release builds, and Linux arm64 Web and Workers
OCI builds passed. Five independent consumers installed the archives. Strict
NodeNext imports passed, the production dependency audit had zero findings,
and distribution scan matches were identical to the prior release.
[Release v0.26.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.26.0).

A native agent answered private direct and two-person group conversations.
The capture peer on a remote Messages Mac received one and two PNGs respectively
in the originating chats. Every PNG matched the corresponding saved table.
Intermediate text and a link preserved their order. A pre-send interruption
and missing acknowledgments recovered without duplicate parts. The installed
remote helper staged and removed a byte-identical PNG alongside the stock RPC.
The upgraded consumer host reconnected after a clean release-URL install.

An unaddressed iPhone simulator draft displayed the generated PNG. Web rendered
the saved Markdown at four viewport sizes and opened the table fullscreen on
mobile. These checks did not send a message over a carrier.

## v0.25.1 Messages formatting — November 16, 2026 UTC

All 14 downloaded release assets and their GitHub digests matched the clean
package source `d4fc7559c1796a86a069bd5d125767692ce68d0f`. Locked builds and
type checks, the macOS arm64 flake and distribution builds, and Linux arm64
Web and Workers OCI builds passed. Five external package combinations
installed, strict NodeNext imports passed, and the production npm audit
reported zero findings. Package scans found no known-pattern matches.
Distribution scan matches were the same upstream files as the previous checks.
[Release v0.25.1](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.25.1).

Direct and two-participant group conversations through the released adapter
kept their Markdown tables in native history. An isolated RPC peer received
readable text on the originating chat and omitted its send receipt. Both
deliveries recovered from the outgoing history without a second send.
Apple Messages displayed an unsent sample on an iPhone simulator. Web rendered
the saved Markdown as a table at all four supported review sizes, including the
phone fullscreen view. The application host reconnected to Messages after a
clean release-URL install. Carrier delivery was outside this private check.

## v0.25.0 live agent preview — November 16, 2026 UTC

All 14 downloaded files matched the release digests for
`c6ce943a087ef7395ade7ba0554eefe21f23b6cb`. Workspace build and type checks,
macOS arm64 flake and distribution builds, and both Linux arm64 OCI builds
passed. Five external npm combinations installed, strict NodeNext imports
compiled, and the production dependency audit returned zero findings.
[Release v0.25.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.25.0).

A preview with no agent-specific setup used its existing coding tool to read
a file from the configured project. Its local Dispatch MCP connector found a
peer, delivered a message and returned the automatic reply to the same preview.
A second agent used its installed data connection under the selected roster
identity. An explicit fixture opened without importing the regular bindings.
The terminal reopened a saved live history after reinstall. Signed-in Web and
terminal messages shared a history across clients, and selecting another person
opened their own history. Browser interactions covered both desktop sizes,
tablet and phone. A clean installation from the public release URLs started
with the consumer's regular preview command.

## v0.24.0 agent preview — November 16, 2026 UTC

All 14 published files and GitHub digests matched the inspected release for
`0b4f74851bc0ea79b3b92b8d6837bc3aca67568e`. The workspace build and type
checks, macOS arm64 flake checks and distribution builds, and Linux arm64 Web
and Workers OCI builds passed. Five external package combinations installed.
Strict NodeNext imports passed and the production npm audit returned zero
findings. The twelve package archives had zero known-pattern scan hits.
[Release v0.24.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.24.0).

A Runner-only application sent a terminal turn, reopened its history through
the connection file and retained it across a headless restart. A clean Web
application installed from the release URLs with `npm ci` and started its
configured agent with `npm run preview`. Terminal and signed-in Web turns
appeared in the same native conversation, with the same roster identity.
Switching identity opened a separate history. Browser checks included both
desktop sizes, tablet and phone navigation.

## v0.23.0 shared users — November 16, 2026 UTC

The twelve npm archives, manifest and checksums matched the published bytes
and GitHub digests for tag `ba7dda9195829c510338950133fffaa23bcd8f83`.
Workspace build and type checks, macOS arm64 flake and distribution builds,
and both Linux arm64 OCI builds passed. Five external package combinations
installed, all-package strict imports passed, and the production npm audit
reported zero findings. Archive scans returned zero known-pattern findings.
[Release v0.23.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.23.0).

A clean consumer ran `npm ci`, `npm start`, `npm run chat` and `npm run web`.
Pi chat and signed-in local Web recorded the same user ID in one conversation.
External inference used revised Markdown on the next turn without a restart.
A second authenticated Web identity received its own notes. The stored
transcript contained the speaker attribution and omitted the private Markdown.
An unauthenticated browser received HTTP 401. Browser checks covered the four
documented viewport sizes and phone navigation.

An existing installation upgraded in place, preserved every prior native entry
and completed turns through Pi chat and Web. A text from the same person was
recorded under the same user ID. The outgoing phone log showed exactly one
reply in the original Messages chat, matching the agent's completed answer.
The Slack adapter connected and an existing DM sender matched the roster.
An unlisted Messages handle had no match. A fresh Slack round trip and
group-device delivery remain open.

## v0.22.0 Messages channel — November 16, 2026 UTC

The [release](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.22.0)
contains twelve npm archives from clean source `2acbf5348696d1fc5b06e1a06dac46ac13f09a14`.
All remote asset digests matched the reviewed bytes. The locked workspace build,
type checks, arm64 macOS flake, frontend and portable application builds passed.
Both Linux arm64 OCI builds passed. External strict imports and package installs
passed, including an ordinary application install from the published URLs.

A fresh consumer ran `npm ci` and `npm start` with both Slack and Messages
connected. The live Messages adapter admitted a direct SMS, ran an agent using
external inference, and sent one final answer to the original Mac Messages chat
over SSH. The sender saw that answer in the same conversation. A separate
group-device test remains open. The web example retained its conversation on
reload and exposed its controls at all four documented viewport sizes.
The npm package archive scan produced zero hits. npm registry publication and a
comprehensive security review were outside this qualification.

## v0.21.1 inline tool history — November 15, 2026 UTC

[Release v0.21.1](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.21.1)
was prepared from clean source `d190e3f51fdeabaeef0b53160adfe733385d10b5`.
Source/type/build checks, macOS arm64 default/Runner/frontend/portable builds and
flake checks, and Linux arm64 Web/Workers OCI builds passed. Eleven npm archives
had no known-pattern scan hits; Linux image findings matched the previously
reviewed upstream files. Five external consumer combinations installed before
and after publication, passed dependency checks and reported no production
audit findings. The all-package consumer also passed strict declaration checks
and real imports. All thirteen published assets and installed lockfile
integrities matched the reviewed release bytes.

Real browser interaction verified tool-only entries, text with tools, follow-up
prompts, keyboard detail expansion, cancellation and reload at 1440×900,
1280×720, 768×1024 and 390×844, including phone navigation and focus restoration.
Local SQLite and PostgreSQL/outbound-worker histories preserved tool order.
A clean Web-only package installation used the ordinary explicit host and Web
commands, completed native tools and retained its history on reload. An existing
application upgraded normally and displayed its retained conversation inline;
all 435 prior native entries remained byte-identical and its stores passed
integrity checks. No automated tests were added or run. Windows, Linux x86_64,
hosted authorization and external model behavior were not newly qualified.

## v0.21.0 definition and messaging cleanup — November 15, 2026 UTC

The [v0.21.0 release](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.21.0)
archives were prepared from clean source
`f04d2d4f68d43e1618bef1a9eeab4b10d6f72a54`. Source builds and type checks passed,
as did macOS arm64 default, Runner, frontend, portable archive and flake checks
with the measured dependency hash, and Linux arm64 Web/Workers OCI builds in the
pinned Docker Nix builder. Known-pattern scans found no hits in the eleven npm
archives; image findings matched the upstream files reviewed for v0.20.0.

Before publication, five external installs (all packages, Web alone, MCP alone,
Runner/Backend without central peers, Fleet without Slack) resolved the reviewed
bytes at their release URLs and passed strict NodeNext declaration checking, real
imports and zero-finding production audits. After publication, all thirteen
downloads and GitHub asset digests matched the reviewed archives, manifest and
checksums, and empty-cache URL installs of the same five combinations repeated
those results with lockfile integrity matching the manifest. A demo host and Web
client installed from the release URLs passed keyboard send, reply, reload with
retained history and mobile navigation at 1440×900, 1280×720, 768×1024 and 390×844.

A clean application with real gateway models verified the changed behavior and
retained its native stores for review:

- An `AGENTS.md` file matching the definition's copy was sent once. After its
  second paragraph was deleted while the host ran, the next request showed the
  shortened file marked as replacing the copy, and the answer stopped following
  the deleted instruction. After restart the update applied and the file was again
  sent once.
- A native `wait_for_agent` call interrupted by a killed host recovered after
  `messageTools: false` was added, while the deferred update kept the saved
  definition. An idle restart then hid the four native tools in that existing
  conversation; removing the setting and restarting offered them again. An agent
  created with the setting messaged through MCP with an automatic reply.
- Unsupported frontmatter keys failed `dispatch catalog` with the documented
  guidance.

An existing personal application upgraded from 0.20.0 with idle stores: all prior
native entries stayed byte-identical, the definition update applied to every
retained conversation, Slack reconnected and a real two-agent MCP delegation
completed. No automated tests were added or run. Linux x86_64 images, Windows,
hosted Web and Google Chat or email channels were not newly qualified.

## Execution environments — November 15, 2026 UTC

The [v0.20.0 release](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.20.0)
archives were prepared from clean source
`6f83fb03f38a803b7e2a3d53795b4493172a448e`. Source builds and type checks passed,
as did macOS arm64 default, Runner, frontend, portable archive and flake checks,
and Linux arm64 Web/Workers OCI builds. External consumers passed strict NodeNext
declaration checking with upstream declarations enabled. Separate installs covered
Web alone, MCP alone, Runner/Backend without central peers and Fleet without Slack.
Production dependency audits reported zero findings.

After publication, all thirteen downloads and GitHub asset digests matched the
reviewed archives, manifest and checksums. Empty-cache GitHub URL installation
passed for all five consumer combinations above and a fresh application clone.
Every installed Dispatch archive's integrity matched the release manifest.
Strict declaration checking and real imports passed again from the published
packages. All six production dependency audits reported zero findings.

A clean application installed the exact candidate bytes through an isolated npm
cache at their intended release URLs. Its ordinary `npm start`, terminal client
and Web client used one host configuration. Desktop setup built through the
pinned Docker Nix builder without host Nix. The first Linux build exposed Docker's
nonstandard low-port permissions; the builder now restores the standard 1024
boundary. Final builds reused the already qualified, identical patched Node
closure from the Nix cache; a complete cold Node compilation was not repeated.

Real native agent tool calls verified the desktop, browser extension, export tool
and download directory. Adding a package and rebuilding retained a file, browser
bookmark and control identity. A discovered stale Chromium profile lock was fixed
in shared initialization; the rebuilt browser then opened its configured page.
Two agents reused one image with independent homes and control identities. An
existing Space attached successfully, and a plain container built and started
with Cua absent from PATH. Host startup refreshed the managed Space binding.

Complete native instructions, conversations, tool calls/results, submissions,
tasks and document state were inspected. All submissions finished, with no pending
tasks; retained entries survived restart unchanged. One GUI action reported
unsupported background delivery and recovered through the documented foreground
route. Host-bound Space arguments remained in native tool evidence while omitted
from model input. The terminal conversation and final result also appeared in Web.
Rendered interaction at 1440×900, 1280×720, 768×1024 and 390×844 covered keyboard
send, mobile navigation, reload and retained history.

Outgoing source, package contents, notices and built artifacts received scoped
review. Known-pattern scans found no hits in the eleven npm archives. Application
archive/image matches were inspected as upstream examples, parser strings, npm
configuration and SDK source paths. No automated repository tests were added or
run; this is not comprehensive security qualification.

The bundled desktop is Linux ARM64, qualified through Docker on Apple Silicon.
Other registered desktops, containers, sandboxes and VMs can be attached; fresh
VM disks and cloud provisioning are not supplied by this driver. Website sign-in,
financial retrieval, live channel delivery, Windows and Linux x86_64 desktop
operation were not newly qualified. Existing installed applications were not
upgraded. The [environment guide](../packages/runner/docs/environments.md) describes
the supported setup, customization and retained-state rebuild workflow.

## Generic provider setup — November 14, 2026

Provider setup uses Pi 1.5.2's native registry, authentication prompts, credential
store, model discovery and inference interfaces. On macOS arm64 / Node 24.22.1,
real browser sign-ins completed for ChatGPT and Claude. An isolated consumer of
the development Runner archive configured `openai/gpt-6.1-sol`,
`anthropic/claude-sonnet-5-5` and `apple-local/system` through `providers add`.
Each passed the live response check, then completed a real `read` tool call
through `npm run chat`. Both cloud providers used saved OAuth access with their
API-key environment variables unset. Native instructions, entries, tool results,
tasks and completed submissions were inspected. All three histories survived a
host restart. This qualifies the observed accounts and flows, not every plan.

Apple setup and the host started and stopped their own `fm serve` processes.
Manual checks covered restart on the next request after a server crash, cleanup
after host termination, startup cancellation, a missing executable, refusal to
claim an occupied endpoint, and leaving an externally managed server running.
A custom native provider with synthetic inference exercised its own secret
prompt, provider identity, model discovery and agent model switching without a
provider-specific CLI branch.

Source build/type checks, macOS Nix build/flake checks and the packed consumer's
strict NodeNext declaration check passed. The consumer dependency audit reported
zero findings. Source, documentation links and the Runner archive received scoped
privacy/secret review. No automated functional tests were added or run.

The commands and Apple integration are included in the v0.20.0 archives above;
they are absent from v0.19.0. No application or deployed service was upgraded. Live
Windows/Linux sign-in, token-expiry/concurrent refresh and long-context Apple
compaction quality were not newly qualified. The native compaction budgets fit
small contexts; that does not establish suitability for complex agent tasks.

## v0.19.0 subscription setup release — November 14, 2026

[Release v0.19.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.19.0)
contains eleven package archives from `5fd1fbce00309687e824615748bfa704465f475b`,
plus the source manifest and checksums. All thirteen public downloads matched the
reviewed bytes and GitHub asset digests. Empty-cache GitHub URL installs passed
for all packages together, Web alone, MCP alone, Runner with Backend without
central peers, and Runner with Fleet without Slack. Lockfile integrity matched
the release manifest. Strict NodeNext declaration checking, actual library and
`local-provider` imports, public export resolution and CLI usage checks passed.
Production dependency audits reported zero findings.

The README now starts with ChatGPT sign-in. A fresh application using the final
archives and the guide's literal definitions/configuration completed the
`gpt-6.1-sol` two-agent exercise with an environment API key: Developer used the
MCP-prefixed discovery/message tools, resumed on Researcher's automatic reply,
then completed `write`, `read`, `edit` and `bash`. No wait or polling tool was
needed. Native instructions, entries, tool results, tasks and completed
submissions were inspected. The same conversation appeared in the Pi terminal
and Web, accepted a browser follow-up, survived host restart and answered again.
The terminal intro, agent picker and expanded tool details worked. These simple
turns returned no provider thinking summaries.

Web was visually reviewed at 1440×900, 1280×720, 768×1024 and 390×844, including
keyboard sending, tool details, scrolling, mobile Chats/Runs navigation, reload
and host-disconnect recovery. No browser console or page errors were observed.
Source build/type checks and documentation links passed. macOS arm64 default,
frontend and portable archive builds and Linux x86_64 Web/Workers OCI builds
passed, as did the flake checks on both platforms. Actual archive/image inspection
and pattern scans found no private application inputs; image matches were the
same reviewed upstream examples and files as the previous release. This is scoped
release review, not comprehensive security qualification.

The earlier live ChatGPT sign-in verification below covers the unchanged auth
implementation. No new Claude, token-expiry/concurrent-refresh, Windows or Linux
sign-in qualification is claimed. No automated functional tests were run. The
release uses GitHub archives, not npm-registry publication, and changes no
installed agents or deployed services.

## Subscription sign-in verification — November 14, 2026

A packed Runner consumer on macOS arm64 / Node 24.22.1 completed Pi 1.5.2's
ChatGPT browser sign-in, saved private credentials and ran `gpt-6.1-sol` through
the public Responses API with `OPENAI_API_KEY` unset. Real `write`, `read`,
`edit` and `bash` calls completed. A restarted host using the explicit
`localProvider` binding resumed the same conversation and reused the saved
account. Native entries, tool results, tasks and completed submissions were
inspected. Cancelling a new login preserved the existing OAuth credential;
logout removed it, and startup without another credential failed with sign-in
guidance. Explicitly supplying an environment API key after logout completed a
separate live request. Another API account rejected inference despite listing
the model; catalog visibility does not prove account access. A personal-account
selection was necessary after the work account's organization policy rejected
subscription access.

Source build/type checks, Nix build/flake checks, the packed consumer's strict
NodeNext declaration check, package exports and local documentation links passed.
The fresh consumer's dependency audit reported zero findings. No automated
functional tests were added or run. This is scoped source and local interaction
review: live Claude login, token-expiry refresh/rotation, simultaneous refreshes,
Windows/Linux sign-in and provider revocation were not newly qualified.
This check preceded release preparation; the unchanged implementation is now
distributed in v0.19.0. Existing deployed applications remain unchanged.

## Human setup guides — November 14, 2026

The README and linked guides were checked using fresh applications installed from
the public v0.18.0 Runner, Web and MCP archives, with Pi Durable 1.5.2. No Dispatch
source checkout or application build was needed. Manual interaction on macOS
arm64 covered the credential-free demo, shared CLI/Web history, restart recovery
and separate demo/live stores. The final two-agent walkthrough used Node 24.22.1
and its documented OpenAI `gpt-5.4` option.

Developer used MCP-prefixed discovery and messaging with `reply: true`, finished
its first turn, then resumed automatically when Researcher answered. No wait tool
or second human input was needed. Stock `write`, `read`, `edit` and `bash` calls
produced the documented greeting. Thinking summaries, expandable tool results,
agent/conversation pickers and browser-to-terminal follow-up were observed.
Restarting with an added agent and enabled skill preserved all prior native
entries; the new agent appeared in the picker and `read_skill` loaded the example.
Native instructions, conversations, tool results, tasks and submissions were
inspected. The demo page was reviewed at all four required viewport sizes, with
keyboard sending, mobile navigation and no observed browser console errors.

Source build/type checks, the example's strict NodeNext check and documentation
links passed. No automated functional tests were added or run. This qualifies the
manual local setup, not every provider or integration: live Anthropic, external
wiki credentials, channel setup, hosted authentication, Linux/Windows interaction
and the exact fresh-agent setup prompt were not newly qualified. This documentation
change releases no packages and changes no deployed installation.

## v0.18.0 native messaging through MCP — November 13, 2026

[Release v0.18.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.18.0)
contains eleven archives from `398d5f5bacbff4d8e76442b210764c3cbacc9b6d`.
All thirteen public assets matched the reviewed bytes and GitHub digests.
Empty-cache public installs passed strict NodeNext declaration checks and actual
imports, including the four native messaging client methods. MCP-only and Web-only
installs resolved their transitive archives; minimal Backend and Fleet consumers
retained optional integrations. Selected production audits reported zero findings.
Node 24.22.1 source/type/build checks, Mac arm64 and Linux x86_64 Nix builds and
flake checks, frontend, portable Mac and both Linux images passed. npm archive
scans returned no findings; portable Mac and image matches remained the reviewed
upstream examples and constants.

Live agents used MCP discovery and native messaging to request research with
`reply:true`. The sender finished its initial turn; the recipient read a knowledge
base and original conversation evidence, and its answer automatically became a
new native input that resumed the sender. There was no result polling or second
human input. Native instructions, tools/results, tasks, submissions and final
answers were inspected. Manual stdio/HTTP checks covered all four new tools,
stable retries, conflicting requests, recipient scope and caller-host mismatch,
observation cancellation and compatible host recovery with retained work.

Web interaction with isolated synthetic state showed the automatic reply and
sender continuation, keyboard follow-up, retained reload and mobile navigation.
The whole page was reviewed at all four required sizes; no browser console errors
were observed. No automated functional tests were added or run. Caller binding
does not add per-user authorization. Abrupt crash boundaries, hosted TLS, OAuth,
Windows interaction and the exact fresh-agent setup prompt remain unqualified.
This is scoped implementation and artifact review, not a comprehensive security
assessment or qualification of every installation.

## v0.17.3 portable Slack Markdown — November 13, 2026

[Release v0.17.3](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.17.3)
contains eleven archives from `63f29f226916f51c2460f95c0a1cf35c3db529bf`.
All thirteen public assets matched the reviewed bytes and GitHub digests.
Empty-cache public installs passed strict NodeNext declaration checks, actual
imports and dependency resolution. Web-only and MCP-only installs resolved
their transitive archives; minimal Backend and Fleet consumers retained optional
integrations. Selected production audits reported zero findings. Source/type/build,
Mac arm64 and Linux x86_64 artifact/flake checks, frontend, portable Mac and both
Linux images passed. Artifact scans retained the same reviewed upstream matches.

An actual Web message and its agent reply showed headings, emphasis, lists,
links, a pipe table, quotation and literal code in Web, the Pi terminal and Slack.
Slack displayed a table inside a user blockquote as raw pipes; the corrected
adapter keeps complete tables outside its added quote under the same bold source
attribution. Both human and assistant tables then rendered in the live Slack
thread. Saved native Markdown remained unchanged. The shared client does not
provide a verified human display name, so the label identifies the user role and
source without inferring a name from the Slack recipient.

Web was inspected at all four required viewport sizes, with mobile navigation
and fullscreen table interaction. Native instructions, inputs, answers, submissions,
tasks and delivery state were inspected; prior entries remained byte-identical.
No automated functional tests were run. Existing channel, multi-user, attachment,
edit/delete and uncertain-delivery qualification limits remain. Oversized individual
Markdown blocks retain the documented literal chunk fallback. This is scoped
implementation and artifact review, not a comprehensive security assessment.

## v0.17.2 MCP tool deadlines — November 13, 2026

[Release v0.17.2](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.17.2)
contains eleven archives from `a3e73546f42e35934a81ad5e248e61996dbcbcb2`,
including the preceding Slack history change. All thirteen public assets matched
the reviewed files and GitHub digests. Empty-cache public imports, strict NodeNext
declaration checks, MCP-only and Web-only installs passed; selected audits found
zero vulnerabilities. Mac arm64 and Linux x86_64 build/flake checks, frontend,
portable Mac and both Linux images passed. Archive/image review retained the same
previously reviewed upstream examples, constants and directory matches.

Manual Runner/Pi MCP interaction kept a tool call pending beyond 37 seconds and
then returned its result. Explicit cancellation returned immediately, and a
configured one-second deadline still timed out. Unconfigured tool calls now have
no deadline; connection initialization and discovery retain Pi's existing
defaults. Cancellation ends observation; stopping recipient work remains explicit.
The implementation uses the released Pi 1.5.2 per-request options.

An installed two-agent application then completed one MCP result wait lasting
44.8 seconds while the recipient ran a 40-second shell task. There was one input
submission and one wait, without a retry or timeout. Both agents' native tasks,
tool results and completed submission receipts were inspected.

This patch changes no browser UI. The preceding four-size browser qualification
remains applicable; no automated functional tests were added or run. Hosted TLS,
OAuth, Windows interaction and fresh-agent setup limits remain unchanged.

## v0.17.1 shared Slack history — November 13, 2026

[Release v0.17.1](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.17.1)
contains eleven package archives from `1794a5c7c2b7b104088c04bdce16de21448a746a`.
All thirteen public downloads matched the reviewed archives, manifest, checksums
and GitHub digests. Empty-cache public installs passed strict NodeNext declaration
checks, actual imports, dependency resolution and selected production audits with
zero findings. Web-only and MCP-only installs resolved their transitive archives;
minimal Backend and Fleet consumers loaded without central peers or Slack.

An existing authorized Slack DM conversation was continued through the actual
npm terminal client and Web. Missing earlier human/assistant turns caught up in
Slack with source attribution. A live terminal Bash calculation and its reply
appeared in Slack; a live Web prompt and reply appeared in Slack and CLI. A Slack
follow-up recalled both clients' context and appeared in Web and CLI without an
input echo. A host restart retained the same Slack reply count and delivery
identities. Existing native entries remained byte-identical. Complete relevant
instructions, entries, tool results, submissions, tasks and delivery documents
were reviewed against the visible results. Web was reviewed at all four required
viewport sizes. The local runtime used Node 26.5.0 and one Pi Durable 1.5.2 install.

Source build/type checks, Mac arm64 and Linux x86_64 Nix builds and flake checks,
frontend, portable Mac and both Linux images passed with Node 24.22.1. Actual
archive/image matches were reviewed as upstream examples, parser strings, SDK
directories and empty npm configuration. No automated functional tests were run.

This qualifies additive message sync for one authorized DM participant. Older
missing turns append to the Slack thread. Edits/deletions and automatic attachment
byte replication are outside the change. Multi-user/channel authorization,
concurrent steering and an in-flight uncertain-delivery restart remain unverified.
This is scoped implementation and artifact review, not a comprehensive security
assessment or qualification of every deployment.

## v0.17.0 MCP conversation connector — November 13, 2026

[Release v0.17.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.17.0)
contains eleven npm archives from `f1c5369775aa6f835fadda431dd5aff2c2cacb1c`.
All thirteen public assets and GitHub SHA-256 digests matched the reviewed bytes.
Empty-cache public installs passed strict NodeNext declaration checks and actual
imports. MCP installed alone with its Runner archive; Web also resolved its
transitive archives. Minimal Backend and Fleet consumers loaded without central
peers and Slack. Selected audits reported zero findings, including before and
after the optional upstream declaration-checking peer.

Manual MCP checks used Pi MCP 1.5.2 (2025-11-25 protocol) over stdio and HTTP,
and the current SDK client 2.4.0 pinned to 2026-07-28 over HTTP. Discovery worked
before the host started and within a same-host agent connection. Native creation
and request identities reattached retained conversations/submissions. Snapshots
carried provider summaries, tool results, attachments and artifact metadata;
downloaded artifact bytes matched the prepared file. Cancellation/disconnection
left admitted work running and a second client retrieved completion. Explicit
Stop retained an unanswered/aborted receipt. Missing credentials, an untrusted
Origin and an untrusted Host were rejected; token rotation rejected the old token.

Web continued an MCP-created conversation, and MCP read the resulting Web reply.
Rendered review at 1440×900, 1280×720, 768×1024 and 390×844 covered that shared
history, retained summaries, keyboard send, reload and mobile navigation. No
browser warning/error logs were observed. These Web checks used synthetic data.

Node 24.22.1 source/build/type checks, Mac arm64 and Linux x86_64 Nix builds and
flake checks, frontend, portable Mac and both Linux images passed. Archives and
images retained upstream notices. Known-pattern matches were reviewed as upstream
examples, parser constants, SDK directories and empty npm configuration; scans
are supplementary evidence, not a comprehensive security assessment. No automated
functional tests were added or run. Hosted TLS/reverse-proxy deployment, OAuth,
Windows interaction and the exact fresh-agent setup prompt remain unqualified.

## v0.16.1 Slack DMs — November 13, 2026

The released Runner, Web and Slack archives were installed together in an
ordinary npm application on macOS. One explicit host loaded the Slack adapter
through `host.json` and a private options file; no factory configuration or
separate channel host was needed. The dependency tree retained one Pi Durable
1.5.2 installation. The npm audit reported zero findings.

Manual browser interactions with a real Slack app verified DM admission, a Bash
calculation, a contextual thread reply, the native working indicator, and Stop
during a running shell command. Slack acknowledged Stop; native tasks and the
submission recorded cancellation. Restarting the host preserved the thread and
allowed another reply. The actual npm terminal client's `/chats` picker and Web
opened the same history, including tool outcomes. A terminal follow-up retained
context and was visible to the next Slack turn. Native entries, submissions,
tasks and delivery documents were inspected alongside the visible replies.

This qualifies a single authorized DM participant with a local shared host.
Other-client turns on an idle thread were not mirrored into Slack. It does not
qualify multi-user authorization, channel mentions, attachments, concurrent
steering, in-flight restart or uncertain-delivery retries. No automated
functional tests were added or run.

## v0.16.1 thinking summaries and discovery — November 13, 2026

[Release v0.16.1](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.16.1)
contains ten npm archives from `a53b2cdd951246692ee3f1d52fa1103555c90f9e`.
All twelve public downloads and GitHub SHA-256 digests matched the reviewed
archives, manifest and checksums. Fresh public installs passed strict NodeNext
library checks and actual imports. Web installed by itself; minimal Backend and
Fleet consumers loaded without central peers or Slack. Selected npm audits
reported zero findings.

Manual Mac terminal checks at 100×28, 80×24 and 48×24 verified the intro shortcuts,
agent switching, live/retained thinking summaries and stock Pi Durable file/shell
tools. Native `write`, `read`, `edit` and `bash` results matched the resulting
local file. A second client saw the same summaries; reopening retained them.
A streaming response preserved the draft and scroll position, and explicit Stop
retained its emitted summary with an unanswered/aborted native turn. Redacted
thinking and opaque replay signatures were absent from the public chat snapshot.

Web checks at 1440×900, 1280×720, 768×1024 and 390×844 covered thinking disclosure
with the keyboard, native tool details, shared streaming, Stop, reload and mobile
navigation. The checks used an isolated synthetic provider with native tools.
No browser console errors were observed.

Node 24.22.1 source build/type checks, Mac arm64 and Linux x86_64 Nix builds and
flake checks, frontend, portable Mac and both Linux images passed. The Linux
builder reused the verified platform-independent fixed-output npm cache after
a network fetch stalled; its content address matched, and native builds and
checks then completed. No machine trust settings changed. Archive/image matches
were inspected as upstream examples, parser constants, SDK directories and empty
npm configuration. Notices were retained. Review was scoped, not an independent
security assessment; no automated functional tests were added or run. Linux and
Windows terminal interaction and hosted/channel deployments remain unverified.

## v0.16.0 Pi terminal client — November 13, 2026

[Release v0.16.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.16.0)
contains ten package archives from `3def3765d3a5dcbaf133dc83db4d8c1011105f7b`.
All twelve downloaded assets matched the reviewed archives, manifest and checksums,
including GitHub's SHA-256 digests. Fresh, empty-cache public URL installs passed
strict NodeNext declaration checks, real library imports and npm dependency checks.
Web also installed alone with its transitive Runner and Backend archives. Minimal
Backend and Fleet consumers loaded without central peers and Slack respectively.
Selected production audits reported zero findings; the full consumer audit also
reported zero before and after installing the documented MCP development peer.

Actual `npm run chat` interaction on macOS arm64, Node 26.5.0, covered streaming
Markdown, native tool progress/results/failure/cancellation, multiline input and
paste, retained history, command and conversation pickers, per-chat drafts and
scroll restoration. Layouts were inspected at 120×36, 80×24 and 48×24. A second
client's message appeared in the same conversation. Exiting during admitted work
left that work running; missing hosts, stalled initial connection, disconnect,
explicit reconnect and a different host identity were exercised. A dropped send
acknowledgement retained the original request. A subsequent rejection did not
erase that uncertainty; another explicit retry reattached to one submission.
Definite first-attempt rejection restored the draft. Plain prompt/history paths
retained their output behavior.

The released Web client continued a terminal conversation through the same host.
Keyboard send, incremental replies, native tool Stop, retained state after reload,
tool details and mobile navigation were exercised at 1440×900, 1280×720, 768×1024
and 390×844. These checks used isolated synthetic agents and the native runtime.

Workspace build/check, macOS arm64 and Linux x86_64 Nix builds and flake checks,
frontend, macOS portable and both Linux OCI builds passed with Node 24.22.1 and
Pi 1.5.2. Source, outgoing commits, package contents and notices were reviewed.
Supplementary package scans had no matches; application archive/image matches
were inspected as upstream examples, parser strings, SDK directories and empty
npm configuration. This was a scoped implementation and privacy review, not an
independent security assessment. No automated functional tests were added or run.
Linux and Windows terminal interaction, hosted deployments and live channels
were not qualified by this release. npm registry publication remains separate.

## v0.15.1 Web startup guidance — November 13, 2026

[Release v0.15.1](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.15.1)
contains ten package archives from `789969012010a5e6c000318e1fca2f9cc617e887`. Twelve GitHub asset downloads
matched the reviewed package bytes, source manifest and checksums.

Running `npm run web` before its local host was available printed a single line telling
the user to run `npm start` in another terminal and then retry `npm run web`. The command exited with status
1. After startup, CLI and Web connected to the same stored conversation. The
missing socket and stale socket cases were exercised with isolated local state.
The installed browser client reopened a CLI conversation, accepted a follow-up,
and left the same history accessible from the CLI after Web exited.

The workspace build and type checks, macOS arm64 and Linux x86_64 flake checks,
frontend, macOS portable and Linux image builds passed. External npm applications
installed the release URLs, checked strict library types, executed imports and
verified package integrity. Production audits of the checked installs reported
zero findings. Browser interaction used a synthetic agent at 1440×900, 1280×720,
768×1024 and 390×844. Hosted systems and channels were outside this check.

## v0.15.0 installable Web client — November 13, 2026

The [v0.15.0 release](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.15.0)
contains nine library archives and the Web client from commit
`27b2c6d2b8f1afec333dfb4a51e1a38c1f507af2`. All twelve published asset downloads
matched the reviewed archives, source manifest and checksums.

Fresh npm consumers installed Web from its versioned GitHub URL, both alone and
with Runner. The immutable dependency URLs and integrity hashes for Runner, Web
and Backend matched the release. An application started the owner and both clients
from outside its working directory with one `host.json`. Web returned the CLI's
saved conversation from that owner. The README quickstart also ran from a fresh
application with its default private socket, one Markdown agent and a synthetic
model. Web's browser assets and dependency licenses ship in its archive.

The workspace build and type checks, arm64 macOS and x86_64 Linux flake checks,
frontend and portable macOS builds and both Linux OCI builds passed. External
consumers installed the ten artifacts by URL, checked strict TypeScript imports
and executed libraries with Node 24.22.1 and 26.5.0. The selected production npm
audits reported zero findings. Scope covered local clients and local saved state.

The browser check followed a conversation from CLI to Web and back. Keyboard
send, streaming, explicit Stop, the retained partial answer after reload,
reconnection to the restarted owner and a follow-up completed. The four
required viewport sizes and mobile drawer were inspected. Browser diagnostics
were empty. The interactive check used the exact candidate packages and a
synthetic local model. The same bytes were verified after publication.

## v0.14.1 portable host settings — November 13, 2026

The [v0.14.1 release](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.14.1)
contains nine library archives from `a3699240f9212ecc871886dddb6d0d79ebb0d9d5`.
All published downloads matched the reviewed archives, manifest and checksums.

An external application installed Runner from its versioned GitHub URL. A local
host and CLI client launched from another directory used the same small
checked-in configuration. The host located the agent beside the settings file,
created private state and a socket, completed a synthetic model turn, and
returned the saved answer after a restart. Two named Markdown agents also reopened their distinct
saved conversations through a shared socket. Explicit HTTP-only settings and
existing service and watch commands were exercised with synthetic credentials.

The workspace build and type checks passed. macOS arm64 and Linux x86_64 flake
checks and builds passed, including frontend, portable macOS and both Linux
container images. External consumers checked public imports and strict types,
including the optional Backend and Fleet integrations. Production dependency
audits of the selected installations reported zero findings. The Web client used a
synthetic provider with the same portable host configuration and retained its conversation across a host
restart. Keyboard send, streaming, Stop, reload and mobile navigation were
exercised at the four required viewport sizes. Package and image contents were
reviewed.

## v0.14.0 native MCP tools — November 13, 2026

[v0.14.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.14.0)
ships nine library archives from `d7a8233f4287564a9c17739b3ee71c0f899ec93a`.
The downloaded archives, manifest and checksums matched the retained bytes. The
Runner archive installed by its versioned GitHub URL into a standalone application.
Pi MCP and Pi Durable are pinned to 1.5.2; the coding-agent runtime is not required.

One Markdown agent, a configured authenticated stdio MCP client, and a real
model routed through a shared inference gateway completed research with four
discovered tools. The resulting article and original conversation supported the
answer's citation anchors. The native store retained a 58,838-byte tool result;
the installed host reopened the same answer after restart without new work. A
separate live Streamable HTTP server returned a document through the released
connector. These checks qualify the transports and tools exercised, not arbitrary
servers, interactive OAuth or non-tool MCP features.

All nine archives passed external installation, public-file, integrity, strict
NodeNext type and runtime import checks; the selected production npm audits had
zero findings. Workspace build and type checks, arm64 macOS and x86_64 Linux
flake checks, frontend and portable macOS builds, and both Linux OCI builds
passed. Package and image contents were reviewed, including known-pattern scan
matches in upstream examples and library strings. Synthetic Web/CLI qualification
covered keyboard send, streaming, Stop, retained history, reload and reconnect;
Web was inspected at 1440×900, 1280×720, 768×1024 and 390×844. No hosted deployment
or live messaging channel was changed or qualified by this release.

## v0.13.1 one-file host — November 13, 2026

**Setup correction after release:** the initial instructions omitted `npm init`.
In a new directory nested beneath an existing npm project, installation selected
that parent project. The current instructions initialize a local package first.
The corrected commands were exercised in that nested layout: Runner was the
child application's only direct dependency, its audit reported zero findings,
and the parent manifest remained unchanged. Release archives and tags are unchanged.

[v0.13.1](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.13.1)
resolves to `29340ac0ff8bb5fb0daf9096572d720315a9cd2a`. All nine library archives,
their clean-source manifest and checksums were published and downloaded again;
all eleven assets match the reviewed originals, including every package's npm
SHA-512 integrity. This is a GitHub archive release, not npm registry publication.

A fresh directory installed Runner directly from its public GitHub URL with
ordinary npm. One root `agent.md`, `npx dispatch serve --demo` and `dispatch chat`
produced a saved conversation without application code, host JSON, a scaffold or
Nix. The final archive ran on macOS arm64 with ordinary Node 26.5.0 and an official
Node 24.22.1 download; history survived restarting the same host between them.
The same archive and one-file commands also ran on Linux x86_64 with Node 24.22.1.
Runtime and packages remain pinned to Pi Durable 1.5.2.

Actual CLI/Web use shared one conversation: keyboard send and incremental replies,
terminal disconnect without cancellation, explicit Stop with retained partial
text, host restart with automatic browser reconnection, follow-up, reload and
mobile navigation. Whole pages were reviewed at 1440×900, 1280×720, 768×1024 and
390×844, with no browser console errors. Root and named definitions coexist;
duplicate root/named IDs, missing credentials and absent or duplicate hosts
produce actionable errors. No live provider credentials were used.

Full source/type/build checks, measured dependency hashes and macOS/Linux Nix
flake checks passed, including frontend, portable macOS and both Linux OCI
artifacts. External consumers installed all nine archives, imported 22 library
subpaths and checked the worker executable's declarations/resolution. Strict
NodeNext declaration checking used the documented ES2024 types and optional
upstream MCP SDK dev dependency. Minimal Backend and Fleet consumers did not
require central-storage or Slack peers. Downloaded archives passed the same
import/type checks; imports ran on Node 24 and 26. Production audits reported zero findings.

Source, outgoing history, package contents, notices and image metadata were
reviewed. Nine package archives had no known-pattern scan matches. Application
artifact matches were reviewed upstream examples, parser strings, empty npm
configuration and SDK source directories; the images were qualified, not uploaded.
Scans are supplementary evidence, not comprehensive security clearance.

No automated functional tests were added or run. Live inference, channel delivery,
hosted TLS, multi-user authorization and other platforms were not requalified.
No fresh independent agent walkthrough or deployment was performed. Consumer
repositories and installed services were unchanged.

## v0.13.0 package release — November 13, 2026

[v0.13.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.13.0)
resolves to `6cb31cad047bdad54964c9602e9936d305accb7b`, with Node 24.22.1 and
Pi Durable 1.5.2. All nine reusable archives, their clean-source manifest and
`SHA256SUMS` are public release assets. Their uploaded digests and downloaded
bytes were verified against the original archives, including npm SHA-512
integrity. This is an archive release; the packages are not published to npm.

Full source builds and type checks passed. macOS arm64 qualification includes
Nix flake checks, the default application, frontend and portable build. Linux
x86_64 qualification includes Nix flake checks, the default application, Web OCI
and worker OCI builds. Linux arm64, Intel macOS and native Windows were not
requalified. The application images were inspected but are not release assets.

Fresh external consumers installed all nine archives together. Strict NodeNext
declaration checking used the documented ES2024 library types and optional MCP
SDK dev dependency. All 22 library subpaths imported; the worker CLI subpath
resolved and its declarations checked. That executable requires worker
configuration when run. Separate consumers verified Runner + Backend without
Remote/Postgres and Runner + Fleet without Slack. Full and production dependency
audits reported zero findings. The downloaded archives were installed and checked
again after publication.

The one-Markdown README example ran from installed archives on both platforms.
A fresh application also installed Runner alone from its public release URL;
the example ran and replayed the same retained entries. Actual Web interaction
on macOS covered streaming, keyboard send, explicit Stop with a retained partial
reply, automatic reconnection after the host restarted, continued conversation,
reload and mobile navigation. The whole page was reviewed at 1440×900,
1280×720, 768×1024 and 390×844. Temporary owners and browser sessions were closed.

Source and artifact content, metadata and license notices were reviewed.
Supplementary known-pattern scans found no matches in the nine package archives.
Application artifact matches were inspected as upstream SDK examples, parser
strings, documentation fixtures, empty npm configuration and SDK source
directories. These scans do not establish the absence of arbitrary secrets.

No automated functional tests were added or run. Live channel delivery,
real-model quality, hosted TLS and multi-user authorization were not requalified;
this was not a comprehensive security review or a fresh independent agent
walkthrough. No consumer repository or installed deployment was changed.

## Simple definitions and shared clients — November 13, 2026

Before v0.13.0, the host/client simplification was checked on macOS arm64, Node
24.22.1 and Pi Durable 1.5.2. Full source/type/build checks and the current
macOS Nix flake checks passed. Linux outputs were not executed for this change.

All nine reusable archives installed together outside the checkout and passed
real imports and strict NodeNext consumer type checking. Separate consumers
loaded and type-checked Runner + Backend without Remote/Postgres, and Runner +
Fleet without Slack. Full upstream declaration checking needed the documented
optional MCP SDK dev dependency. Dependency audits before and after it reported
zero findings. The archives included their licenses and declared exports, omitted
the removed owner/upgrade modules, and produced no known-pattern or sensitive-path
scan matches. Source and outgoing-change review accompanied those scans.

The Runner README example ran from an installed archive with just one `agent.md`
and application code. Repeating its request returned the same retained entries.
The CLI and Web used one explicit host and continued the same native conversation.
Observed behavior included streaming, keyboard send, explicit Stop with retained
cancellation, saved history after restart, and automatic Web reconnection after
the owner restarted. The browser recovery check exposed and fixed an HTTP error
that prevented EventSource from reconnecting. A CLI disconnect left its admitted
turn running, and its native receipt subsequently reached `done`.

Authenticated loopback HTTP accepted the client token and rejected missing
authentication. A changed owner expectation returned 409 before dispatch. A new
state directory exposed the same canonical owner identity before and after its
first restart; replaying the request kept the same conversation and submission.
The shared read-only CLI inspected the synthetic store without becoming its owner.
Rendered Web pages were reviewed at 1440×900, 1280×720, 768×1024 and 390×844;
mobile navigation and keyboard dismissal worked. Temporary services, stores and
browser sessions were removed after these observations.

No automated functional tests were added or run. This is source qualification,
not a package release, npm publication, deployment, new Linux qualification,
live Slack/Google Chat/email delivery check, hosted TLS or multi-user authorization
review, real-model quality evaluation, or comprehensive security assessment.
The revised walkthrough was exercised here; a fresh independent agent session
was not repeated. Existing deployed consumers remain on their selected releases.

## Complete application definitions — November 13, 2026

Before v0.13.0, removal of the starter kit was verified on macOS arm64 with Node
24.22.1 and Pi Durable 1.5.2. Package build/type checks, `nix flake check`, the
default application and the small agent-example build passed. The example's
packaged definition tree matches its source exactly; its catalog loads without
opening a conversation store. The release-preparation dry run includes the twelve
remaining workspaces and no kit inputs.

All five reusable archives installed together into a fresh external ESM project.
Strict NodeNext consumer type checking passed. The Runner README's synthetic
example produced a reply; the packaged CLI loaded its complete two-file definition.
A separate service owner accepted input from the CLI, a Backend client observed
the same native conversation, and stopping/restarting the owner preserved its
history. The clients disconnected without stopping the owner. Temporary owners
and synthetic stores were removed after verification.

Dependency audits reported no findings. Archive scans reported no known-pattern
or sensitive-path matches, accompanied by source/content review. This is a scoped
packaging check, not a new security certification, Linux execution qualification,
rendered Web review, real inference check or live channel deployment. No automated
functional tests were added or run.

## Earlier release baseline

[v0.12.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.12.0)
resolves to `5aba1696f9944175fd4ce6da87b44560a1eec970` and pins Pi Durable 1.5.2.

Recorded November 12, 2026 at that commit: full package build/type checks; macOS
arm64 Nix flake, default, frontend and portable builds; Linux x86_64 default, Web
OCI and worker OCI builds and Nix flake checks; external packed consumer strict
type checking with real imports; and production and full dependency audits with
zero findings. The five public reusable archives have a clean source manifest and
SHA-256 checksums, verified again after download. They are GitHub release assets,
not an npm registry publication. On Linux the kit command and the starter
template also built, and the template's catalog listed its seven agents. No
automated test suite was run, and no rendered browser review was repeated for
the release commit; the release changes no browser interface.

Artifact scans were accompanied by source/content review and reported no
known-pattern matches in the five archives. This is bounded privacy evidence,
not a security certification. [v0.11.2](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.11.2)
(`9707e09bc4a192425249f37a725bbc40f3e1ca18`) passed the same checks earlier the same day.

## Web walkthrough qualification — November 12, 2026

The [published prompt and manual walkthrough](web-quickstart.md) were exercised by two
fresh agent sessions using clean public clones and isolated synthetic state:

| Platform | Source | Observed result |
| --- | --- | --- |
| macOS 27.2.1 arm64 | `579c5f471c2b45b149b477bbccafa1dea3c68925` | Install/build, synthetic reply, reload, stop/restart, preserved conversation, follow-up and phone navigation passed. |
| Linux x86_64 | `579c5f471c2b45b149b477bbccafa1dea3c68925` | The same workflow passed, but process status exposed an undeclared `lsof` dependency. |
| Linux x86_64, fresh follow-up clone | `8d80691c741d890dd065e98e155e00a0d7eff175` | Install/build, synthetic reply, reload, restart/history, follow-up and mobile navigation passed; the process-status warning was absent. |

Both sessions reviewed the whole browser page at 1440×900, 1280×720, 768×1024 and
390×844 and exercised keyboard send and mobile navigation. Neither required user
intervention. They used the guide's existing-Nix-profile instructions and alternate
loopback port; Linux also used the documented per-command experimental-feature
flags. The Linux browser ran on Linux, with a private control tunnel supplied by
the verification harness. This does not establish compatibility with every agent
or browser. Both demos were stopped and their browser sessions closed.

The follow-up `8d80691c741d890dd065e98e155e00a0d7eff175` supplies `lsof` in the
development shell and Nix Web/Runner commands. The Linux repeat observed incremental
reply streaming; the macOS run observed the sending state and complete reply,
without independently verifying incremental streaming.

Additional observations:

- Full dependency installation, package builds and type checks passed. The final
  full npm audit reported zero findings after updating the affected HTTP,
  frontend-build and packaging dependencies. This is the audit database's result
  on this date, not a guarantee about undiscovered vulnerabilities.
- macOS Nix flake/default-package, frontend and portable builds passed. Linux
  Runner, Web OCI and worker OCI builds passed. The repaired Linux watcher also
  ran from its Nix package with a minimal PATH and returned no discovery issues.
- Kit catalog loading and the synthetic Eval example passed: three cases,
  twelve grading steps and zero failed steps. Kit composition retained the exact
  kit MIT notice; the Eval release retained its MIT notice. These synthetic
  graders do not measure a real model's quality or human agreement.
- All five reusable archives installed in an external ESM consumer; strict
  NodeNext type checking and real imports passed, with zero production audit
  findings. A release dry run included the OpenAPI version and changed no files.
- Manual HTTP checks observed unauthenticated denial, Host/Origin denial,
  successful login, idempotent replay of a message request, scoped Stop, logout,
  cookie revocation and closure of the authenticated event stream. This used a
  loopback fixture and synthetic identity, not a deployed HTTPS installation.
- Independent source/privacy review covered documentation, contracts, licensing,
  dependency changes, Nix packaging and CI entry points. Outgoing-commit secret
  scanning found no secrets. Artifact scan matches were reviewed as upstream
  examples, parser strings or SDK source paths; image content and metadata were
  reviewed separately. These checks are bounded evidence, not a penetration test.

The repository-owned CI entry points passed both source/type/build and Nix stages
on maintainer-owned Linux infrastructure for
[`8d80691`](https://github.com/dispatchlabs-ai/dispatch/commit/8d80691c741d890dd065e98e155e00a0d7eff175).
GitHub's `omarchy/linux` status was verified as successful. This uses no GitHub Actions.
No automated functional tests were added or run. This qualification publishes
source fixes only: it does not replace v0.11.1 assets, publish to npm or upgrade
any installation.

## Discovery observation — November 12, 2026

Before updating GitHub's description, topics and homepage, Dispatch was absent
from the first ten results for both `durable agents evaluation language:TypeScript`
and `agent starter kit evaluation`. Afterward, it appeared in the first ten for
the former query and remained absent for the latter. This is one dated GitHub
repository-search observation, not evidence of adoption or a stable ranking.
The public quickstart was also fetched anonymously with HTTP 200.

## Platform and capability boundaries

- The Nix flake defines macOS arm64, Linux x86_64 and Linux arm64. Declaring an
  output does not qualify every workflow on that architecture.
- This Nix walkthrough does not claim Intel macOS or native Windows support.
  Runner's separate [Windows guidance](../packages/runner/docs/windows.md) retains
  the scope and dates of its earlier observations.
- Synthetic examples exercise native execution, storage and client plumbing.
  They do not qualify external model quality, live tools, real channel accounts
  or production provider credentials.
- Hosted HTTPS, consumer-specific authorization, real channel delivery, fleet
  installation and each production recovery path remain installation-owned.
- The shared client protocol supports installation-wide authentication. Multi-human
  grants and machine-principal enrollment remain outside the current alpha contract.
  See the [interface inventory](interfaces.md).
- Source review and dependency scans are not a penetration test.

## Reproduce the permitted checks

Follow [CONTRIBUTING](../CONTRIBUTING.md) for source/type/build checks and the
[interactive verification guide](../.pi/skills/interactive-testing.md) for real
browser interaction. Dispatch does not add or run automated functional tests.
The public commands require no private repository or deployment configuration.

Keep private logs, machine identifiers and screenshots outside public source.
Publish only sanitized observations with revision, platform and explicit limits.

## v0.31.0 Attention monitors — November 18, 2026 UTC

Release source `7582c01f627ce931a47b60f2fec67530133de696` passed locked
build/type checks, the macOS flake and distribution builds, and Linux x86_64
Web/Workers OCI builds. Twelve package archives passed external consumer
installation and strict public-import checks; production audits reported zero
findings. All 14 GitHub assets matched retained bytes and published digests.
Package scans found no known-pattern matches. Distribution findings remained
reviewed upstream examples and library strings. No comprehensive audit is claimed.

Native interactions verified private review completion, distinct request
approvals, scheduled briefings, cancellation, exact-payload retries, restart,
source failure/recovery and owner Stop. Live read-only Slack checks covered
calendar boundaries, full pagination, unchanged results and an unavailable
workspace. A clean npm application ran its actual private review successfully.
Web submitted a status request, rendered the saved result at all four required
sizes, opened the phone table view and recovered it after reload. Delivery
qualification used a local sink; physical push display was outside this check.

[Release v0.31.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.31.0).

## v0.32.0 independent run reviews — November 18, 2026

Release `c3ccb1b` passed locked build and type checks, the macOS flake and distribution builds, and x86_64 Linux Web and Workers image builds. Clean npm consumers installed the published archives and passed strict public-import checks. The twelve package archives had no known-pattern scan findings. Distribution scan matches agreed with the previously reviewed dependencies. All fourteen published assets matched the prepared bytes and GitHub digests.

With real inference, a clean SQLite application answered with reviews disabled, then resumed the same chat with reviews enabled. A Web follow-up produced its answer and one saved independent assessment. The evaluator read the earlier context using its scoped tool. A tool-terminated run also queued one review, including the result entry after the tool call. The conversation remained usable after reload at phone and desktop sizes. A retained submission was reviewed through the published CLI alongside its active owner.

[Release v0.32.0](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.32.0).

## v0.34.0 application review actions — November 18, 2026

Release `4b42997` passed source builds and type checks, macOS flake and distribution builds, and x86_64 Linux Web and Workers image builds. Archive and distribution scans matched the reviewed baseline. Clean npm consumers verified public imports, real inference and all fourteen release assets.

A Web submission invoked the application’s completion handler once. Removing its policy and restarting the same host preserved evaluation and left the handler idle. A retained review prepared a patch and opened a native draft on a new branch of the selected repository. The notification service accepted the confirmed PR link. Replaying the request reused the branch, PR and delivery receipt.
