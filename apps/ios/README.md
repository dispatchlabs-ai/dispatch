# Dispatch for iPhone

Use your iPhone to interact with agents, inspect tool runs, and continue conversations from Dispatch Web. The SwiftUI app adapts across collapsed, expanded, portrait, and landscape layouts—including three-pane review on iPhone Duo—while keeping agent definitions, tools, and model credentials on your host.

## Review and reply

When your host generates short titles, the list and open conversation update together. Search also matches the original title. Chats with the same title show a number, agent and activity details to help distinguish them. A title update alone keeps a reviewed chat marked as reviewed.

In split view, Dispatch opens the newest chat that accepts messages. Tap a title on the left to switch conversations. The **Dispatch** menu opens **Overview** and **Settings**. On narrow layouts, look for the menu icon instead. The magnifying glass searches chats and runs. Use the filter beside the tabs to narrow the list by agent or status.

Choose **Dispatch → Daily recap** for a few highlights from chats and runs started on the selected day. Filter by agent, expand the other updates, or tap a report to open its source. Dispatch uses excerpts from the latest agent replies. It groups repeated checks and separates work in progress. Reading the recap leaves review status unchanged.

Swipe across the tabs to reveal more sections on narrow screens. Tap **+** above the chat list to start a conversation in the detail pane. The first available agent in the host’s list is selected. Tap the name above the draft to choose another agent. Switching agents keeps your text and attachments. If you leave an unsent draft, tap **+** to resume it.

Dispatch creates the chat on the first send. If it cannot confirm creation, tap **Finish opening chat** to recover the draft, then send it. An unconfirmed message has a separate **Retry the same message** action.

Tap the microphone at the right end of the message field and speak when the waveform appears. Tap the waveform to show or hide live text. Tap **■** to review and edit the transcript, **↑** to finish and send the whole draft, or **×** to discard just the recording. Switching chats stops dictation and keeps the text in the original draft. If recognition fails, check the draft before sending.

When your [Web host enables dictation](../../packages/web/README.md#iphone-dictation) for your account and Dispatch is connected, the mic uses **GPT-Live-Transcribe**. Audio streams directly to OpenAI as you speak. Dispatch supplies the device language, app and agent names, and iOS as hints. It requests more audio context before displaying words. The chat history stays out of the transcription request. Usage is metered, including audio already streamed before you cancel. The API key stays on the host.

The recording bar shows **OpenAI** once microphone samples arrive. **OpenAI · Sends audio** means your host has enabled recording attachments. The original audio goes to everyone who can read the chat, including words removed from the transcript. Use **■** to review, play the M4A file or remove it before sending. Tap the recording in a sent message to replay it. The agent receives the submitted text. Canceling discards the recording. Voice calls do not attach recordings.

Tap **↑** while recording to see your message in the chat as transcription finishes. The recording appears with the final text if audio is enabled.

Typed messages, dictation and attachments automatically steer active work. **Sending…** means the app is waiting for a receipt. **Sent** confirms the host accepted the message. **Steering…** means the message is waiting to join the current run. The agent can finish a tool call before reading it. The saved message replaces the preview when it enters the conversation.

The message mic uses only GPT-Live-Transcribe. If you are offline or your account lacks live dictation, the mic appears crossed out. Tap it for details. You can still type. If the OpenAI connection fails during recording, Dispatch keeps available partial text for review and won’t send it automatically.

The **+** in the message field offers attachments and a larger editor. The **…** above the chat opens conversation actions, including the inspector.

Share and Copy below a reply use its message text. Copy briefly changes to a checkmark. When an agent sends a message between conversations, tap the linked chat title to see the other side and use Back to return. Dispatch links only to chats listed for this account. If it can’t locate the exact message, it opens the conversation at its usual position. The info button shows the routing details.

For a delay of at least a minute, **Sent** is the time of the sending tool call and **Added** is when the message appeared in this conversation. Dispatch can read the listed source chat to match those times without marking it reviewed. If the sending time is unavailable, only the local message time appears.

Replies can show [published images](../../packages/runner/docs/artifacts.md) inline with `![Description](artifact:ID)` and link to files with `[Open file](artifact:ID)`. Tap the image or link to open the original in Quick Look. Only images published in this conversation load automatically. External images stay links.

## Projects and forks

Tap **Projects** beside **Runs**, or choose **Dispatch → Projects**. Tap a project to open its page. On wide screens, the project list stays beside the page. Open a linked conversation and use Back to return. Search by project, outcome, notes, linked conversation or agent.

Use **Write brief** or **Edit brief** to describe the end state, definition of done, current situation, next step and decisions. Choose **Ongoing improvement** to describe how you measure progress over time. Saving a draft leaves tracking unchanged.

**Sessions** combines linked conversations, their runs and dated session notes, newest first. Related forks stay separate until you link them. Tap a conversation to continue it or **Add note** to capture work from another app with an optional HTTPS link. Notes are local snapshots. The app reads available session reports and published files from your host without marking them reviewed. Expand **Decisions**, **Files** or **References** for details.

Tap **Chat with** the agent named on the project page. The first available agent that accepts files is selected. Tap the agent’s name to switch. Expand **Project context** to see the exact text that will accompany your first message, including the brief, decisions, tracked and suggested outcomes, session notes, available report excerpts and reference and file names. The app leaves source files and full transcripts in place. Each project keeps its own draft. Sending creates a private conversation in **Sessions**. Use Back to return to the project.

Use **Ask for a brief update** to choose an agent, inspect the message and edit the text attachment containing the brief, outcomes, notes and available excerpts. **Send** starts a linked private conversation. For replies using the requested five headings, tap **Review brief** to compare each field, keep the current wording or edit before saving. Other replies remain available as ordinary chat messages.

Tap **+** in Projects to create one with just a name. On its page, use **…** to add a suggestion, rename the project or link chats and runs directly. Conversations linked to outcomes also appear on the project page. To unlink those, edit the outcome. You can remove an empty project from the same menu.

A suggestion stays optional when you edit its wording, notes or links. Tap **Track outcome** to start following it. In **Edit**, **Stop tracking** returns it to suggestions. Removing an outcome leaves the conversations intact. These changes stay on this iPhone for the current server and account. Tracking does not schedule work or notify the agent.

In a chat or run, choose **… → Link to project** to add the conversation to an existing project without choosing an outcome. Use **… → Track outcome** to describe a result and optionally name a project. **Link to outcome** connects another chat or run. You can also select multiple conversations under **Edit → Chats and runs**. Search the sidebar for a tracked result or project and use the existing agent filter to narrow the matches.

An agent can end a chat reply with **Suggested outcome** in bold on its own line followed by a single line describing the result. Tap **Track outcome** to review and edit it before saving, or **Keep exploring** to dismiss the offer.

In your own private chat with an agent that accepts attachments, use the branch icon beside Copy to fork at that reply. **… → Fork from here** uses the latest exchange. Review the conversation text and enter a new message. Sending creates a separate private chat with the same agent and attaches the quoted dialogue. Files, tool calls, ongoing work and outcomes stay behind. **+** above the list restores an unsent fork. Use **…** to move between the original and its forks on this iPhone.

## Schedules

Tap **Schedules** to see the schedules your account can view, soonest first. Next and last run times use your phone’s time zone. The repeating times use the schedule’s own zone. For more complex rules, Dispatch shows the original cron expression. Schedules without a next run appear at the end.

Tap the schedule name or timing to read its current definition. A **Prompt** shows the full selectable assignment and whether each run starts a new chat. A **Command** runs directly and shows the executable and arguments when shared. On a wide screen, details appear beside the list. Older hosts may only show timing and results.

Tap a linked last run to open its conversation, even in **Archive**. **Answered** means the scheduled request received a reply, not that the goal was achieved. **Completed** refers to a finished program.

Viewing schedules never starts, pauses or changes work. Inbox filters don’t hide schedules. The magnifying glass still searches chats and runs.

The list refreshes when you open it, return to the app or pull down, and every 30 seconds while visible. It requires an enrolled account on a Web host with [schedule summaries](../../packages/web/README.md#upcoming-schedules). Older hosts can still show chats and runs.

## Archive

Swipe left on an idle chat or run and tap **Archive**, or swipe all the way left. Swipe left in Archive to **Restore** it. The choice is saved for this account on this phone. Filing a thread keeps its history and any pending voice retry. Live work, explicit questions, drafts, pending text sends and new voice requests stay visible. Swipe right to change review status separately.

**Archive** combines chats and runs. Each row in Archive and search results shows **Chat** or **Run** and the original start date and time in your phone’s time zone. Reopening the conversation or sending a follow-up keeps its original start time.

When your host enables the private inbox, completed chats and runs move to **Archive**. Search covers open and archived work. Open an archived chat to read it or send a follow-up. A new request brings it back. Drafts and pending sends stay in the normal list. **Needs input** opens the current question above the message field. Expand **Recommendation** for context when available. Reply in the same chat. **Waiting** means a request has an external dependency without a posted question.

On iPhone, automatic archiving gives chats 30 minutes after the latest activity the phone sees. An open chat stays in **Chats** while you read or dictate. Leaving it or ending a call starts a fresh 30 minutes. Just reading an archived chat doesn’t restore it. You can still swipe to archive an idle chat immediately. Runs have no delay.

To focus on work that is running or needs a reply, open the filter menu beside the tabs and turn on **Active work and questions**. This phone remembers the setting for each account. Live tasks, explicit questions, calls, drafts and pending sends stay visible, including work in a nested conversation. The same 30-minute delay applies to chats. Other idle work, including stopped runs and external waits, appears in **Archive**. Search still covers everything. The setting leaves server history and schedules unchanged.

Questions written only in the transcript do not set **Needs input**. Turn off **Active work and questions** to restore the full inbox.

## Capabilities

- Choose **Dispatch → Compare agents** and select two agents. A shared composer sends your text to two independent conversations. Unfold the phone to follow both replies side by side. Reopen saved comparisons under **Dispatch → Saved pairs**. Numbers distinguish repeated pairs.
- **Chats** and **Runs** separate interactive conversations from scheduled and delegated work. Expand workers or swipe right on an idle row to change its review status.
- The **Inspector** shows tool calls (arguments, outputs, live progress, and errors), runtime task inputs, thinking summaries, artifacts, parent/worker hierarchy, and run metadata in a side pane on wide layouts or a sheet on compact screens.
- Use the **message field** to send or steer work, attach photos or UTF-8 files and dictate messages. Preview artifacts with Quick Look and retry uncertain sends safely.

## Voice conversations

In **Chats**, tap the waveform above the list and select an agent to start a new GPT-Live call. Inside a conversation, tap the waveform above the conversation and choose **New voice chat** or **Continue this chat**. If a previous creation is unconfirmed, use **Finish opening chat** in Chats to recover it before starting another.

**GPT-Live** streams audio directly to OpenAI, shares recent chat context with the live model when you speak and submits delegated transcripts to the same agent. It uses metered API billing. To enable it, serve Web over HTTPS with authenticated user handles. Set `DISPATCH_VOICE_USER` to the allowed handle and `DISPATCH_VOICE_KEY_FILE` to the absolute path of a private file containing the API key on the Web host. Restart Web. Only that account can negotiate a call.

To continue from another device, find the same conversation in **Chats** by title or chat ID. Open it and choose **Continue this chat** from the waveform menu. Starting a new voice chat creates a different conversation.

GPT-Live defaults to Vesper and keeps listening during replies. Keep talking or start another topic while work runs. At pauses, the app offers new public handoffs, progress, questions and results to the live voice in order. Long replies go in parts. Live can paraphrase or shorten them. It can acknowledge a request before a worker starts. Earlier messages stay in chat, including interrupted answers.

Tap **Read text** to hear the first 800 characters of the saved reply in the device voice. The microphone pauses during playback. Tap **Interrupt** to return to GPT-Live.

A voice call stays with the chat where you started it. You can browse other conversations, use another app or lock the phone while you listen. Spoken requests and agent replies stay in the call’s chat. Typed messages go to the conversation you’re viewing. The microphone stays live in the background unless muted, and GPT-Live usage remains metered.

Tap **Return to call** to go back. Use the microphone on the call bar to mute or unmute. To talk in a different chat, tap the red hang-up button, open that chat and choose **Continue this chat**. Ending the call leaves accepted work running. An audio interruption, a lost connection, signing out or force-quitting can end a call. Retry an uncertain send with its original ID. Ordinary message dictation stops when you leave the app.

### Choose a GPT-Live voice for an agent

For a development install, put an optional JSON file in the app's data container under `Library/Application Support/Dispatch/`. If the account cache is `<key>.json`, name the separate file `<key>.voices.json`. Map agent IDs to [built-in voice names](https://developers.openai.com/api/docs/guides/live-conversations#voice-options), for example `{"assistant":"cedar"}`. The key is the lowercase SHA-256 hex digest of the normalized Web origin, a zero byte and the username, encoded in UTF-8.

Use `xcrun devicectl device copy to` with the app's bundle ID and the `appDataContainer` domain. Preserve any existing entries for other agents. The next GPT-Live connection reads the file. Remove an entry to restore Vesper for that agent. Device speech and other accounts keep their own settings.

## Preview the interface

Open [ComponentGallery.swift](Dispatch/ComponentGallery.swift) in Xcode’s canvas, or open **Settings → Components** in a Debug build. To start directly in the gallery without signing in, pass the `-component-gallery` launch argument to the Debug app. Try Copy, the linked conversation and the details button. The gallery uses local examples and the same SwiftUI components as the app. Release builds omit the gallery.

## Run on your iPhone

1. On a Mac with Xcode and the iOS SDK for your device, get the app source. Xcode resolves the pinned [WebRTC package](https://github.com/stasel/WebRTC) for native GPT-Live audio. The project includes the [license](Dispatch/WebRTC-LICENSE.txt) and uses the audio background mode for ongoing calls.

   ```sh
   git clone https://github.com/dispatchlabs-ai/dispatch.git
   cd dispatch
   open apps/ios/Dispatch.xcodeproj
   ```

2. In Xcode, add your Apple Account under **Xcode → Settings → Accounts**. Select the **Dispatch** project, the **Dispatch** app target, then **Signing & Capabilities**. Leave **Automatically manage signing** enabled, select your team and replace `com.example.DispatchPhone` with a unique bundle identifier you control. Keep these choices in your checkout.
3. Connect your iPhone (iOS 18 or later), select it as the run destination for the **Dispatch** scheme and choose **Product → Run**. Follow Xcode’s pairing or Developer Mode prompts if they appear. Xcode installs this development build directly on your phone. [Running on a device](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices)
4. Tap **Connect to Dispatch**, enter the root HTTPS address and the username and password for your Dispatch Web installation, then tap **Connect to Dispatch**. If you normally use a private network or VPN to reach the site, connect the phone to it first.
5. Tap **+** above the chat list, check the agent in the header and send a message. Open the same conversation in Dispatch Web to continue it from your browser. Agent changes on the host also appear on your iPhone.

The app keeps its sign-in credential in the iPhone Keychain. Saved conversations, drafts and pending sends are scoped to the server and username. **Settings** lets you sign out or connect to another installation. Reopening a conversation observes ongoing work. If a send loses its acknowledgement, **Retry the same message** reuses the original request identity.

## Connect your agents repo

If you already use Dispatch Web with its hosted username/password sign-in and a trusted HTTPS address reachable from your iPhone, use that address in step 4. Each user can build this same project and point it at their own installation.

For a new agents repo, follow the [Dispatch quickstart](../../README.md#quickstart) to install the host and Web packages. Keep using your usual host command (`npx dispatch serve` in the quickstart). The default Web address, `127.0.0.1`, reaches only the machine running Web. To make your private Web installation reachable from a phone:

1. Use a DNS name that resolves from the iPhone and a TLS reverse proxy with a certificate the iPhone trusts. For example, have `https://chat.example.com` proxy to `127.0.0.1:4319` on the Web machine. Preserve the original Host and Origin and forward event streams without buffering.
2. Create the shipped session module’s credential file once. Run this from your agents repo as the user that runs Web. It creates a private directory and a login named `owner`, then prints a generated password once. Save that password in your password manager. Keep `.state/` out of Git.

   ```sh
   node --input-type=module <<'JS'
   import { mkdirSync, writeFileSync } from 'node:fs';
   import { randomBytes, scryptSync } from 'node:crypto';
   const dir = '.state/web-auth';
   mkdirSync(dir, { recursive: true, mode: 0o700 });
   const password = randomBytes(24).toString('base64url');
   const salt = randomBytes(16);
   const hash = scryptSync(password, salt, 64).toString('hex');
   writeFileSync(dir + '/login.json', JSON.stringify({
     username: 'owner', salt: salt.toString('hex'), hash
   }), { flag: 'wx', mode: 0o600 });
   console.log(password);
   JS
   ```

3. Start Web from the same agents repo, using your real HTTPS origin. Hosted Web needs an explicit connection to the running host. If you already pass `--config host.json` to your host, pass that same file to Web. For the single-agent quickstart, create `web-client.json` beside `agent.md` with this content:

   ```json
   { "stateRoot": ".state" }
   ```

   Keep these environment settings with your private deployment and substitute your configuration filename if it differs.

   ```sh
   export DISPATCH_ORIGIN=https://chat.example.com
   export DISPATCH_HOST=127.0.0.1
   export DISPATCH_PORT=4319
   export DISPATCH_AUTH_MODULE="$PWD/node_modules/@dispatch/web/dist/server/server/session-auth.js"
   export DISPATCH_SESSION_AUTH_FILE="$PWD/.state/web-auth/login.json"
   export DISPATCH_SESSION_STATE_FILE="$PWD/.state/web-auth/sessions.json"
   npx dispatch-web --config web-client.json
   ```

4. If your agents repo uses a user roster, link the verified Web username to its person with a Web channel identity such as `{"channel":"web","scope":"https://chat.example.com","handle":"owner"}`, then restart the host. Open the HTTPS site in Safari on the iPhone and sign in to confirm the address and credentials. Use the same values in the app. [Hosted Web configuration](../../packages/web/docs/usage-guide.md#configuration) · [Shared human identities](../../packages/runner/docs/service.md#shared-human-identities)
