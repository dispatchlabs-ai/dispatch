# Dispatch Voice for Wear OS

Tap the agent on your watch face and speak when the watch vibrates. You can start talking while GPT-Live connects. The same live voice handles conversation, questions and results. Speak to interrupt or ask a follow-up. Use **Mute** or **End** on the watch. The ongoing notification reopens the controls.

**Live captions** appear automatically as the agent speaks. Swipe down on the text or turn the crown to read earlier lines. Scroll back to the bottom to follow new words again. Captions show only the live voice's side of the conversation and clear when the call ends.

A call uses metered GPT-Live audio directly between the watch and OpenAI. The host exchanges the WebRTC offer and keeps the API key. The watch buffers opening audio in memory while connecting for up to 45 seconds. It drops buffered audio on mute or hangup and never writes audio to disk. It sends delegated requests to a private Dispatch conversation and supplies recent chat context to GPT-Live after you speak. On a lost acknowledgement it retries the same request ID once. Check the chat before repeating an unconfirmed request.

[GPT-Live](https://developers.openai.com/api/docs/guides/live-delegation) can acknowledge a request while the agent assigns work. Keep talking or start another topic. At pauses the watch offers each new public reply in order, including handoffs, progress, questions and results. The agent decides how to describe the work. Acknowledgment alone does not confirm a worker has started.

The watch uses request and submission IDs to connect results to their original delegations. It sends long answers in parts and leaves links and code in chat. Live can paraphrase or shorten what it says. An interrupted or unconfirmed part stays in chat without automatic replay.

To hear the saved wording, tap **Read text**. This separate action uses the device voice for the first 800 characters of the latest saved answer and pauses live audio and captions. Tap **Interrupt** to return to the call.

Tap **End** when you finish. The app keeps the call open through silence and sets no time limit. Lowering your wrist can leave the microphone active and metered audio running. Calls still end if you lock the watch, the connection stays down or the voice service closes the session.

Accepted work continues after the call ends. Tap the complication again to resume the same chat. Earlier replies stay quiet until you ask about them or tap **Read text**.

## Set up one watch

Use a Wear OS watch with API 33 or later, a microphone, speaker and an editable complication slot. **Read text** also needs an offline speech voice. The watch requests a direct Wi-Fi or cellular connection for the call. It needs Internet access and a route to your Dispatch HTTPS origin. For phone-free calls away from Wi-Fi, activate mobile data on the watch. If your origin is private, set up the optional gateway below.

Use [hosted Web](../ios/README.md#connect-your-agents-repo) with session sign-in, a linked user, private conversations and [GPT-Live enabled for that handle](../ios/README.md#voice-conversations). No phone app is required. Keep host credentials outside the project.

You can ask your coding agent to “Build [Dispatch Voice](https://github.com/dispatchlabs-ai/dispatch/tree/main/apps/wear) for my paired watch, verify the target and signing key, then provision my selected agent. Preserve my face and ask before replacing a shortcut.”

1. Install JDK 21, Gradle 9.7.1, Android SDK platform 37, Build Tools 36 and 37, platform tools and Python 3. Set `ANDROID_HOME` and put `adb` and `apksigner` on your path. [Pair the watch over Wi-Fi](https://developer.android.com/training/wearables/get-started/debug-wifi). Verify its model and serial with `adb devices -l` and `adb -s "$WATCH" shell getprop ro.serialno`. Set `WATCH` to the watch's ADB transport name.
2. Build from this directory. Sign with a private Android keystore outside the checkout. If you need a new key, run `keytool -genkeypair -keystore "$KEYSTORE" -alias dispatch -keyalg RSA -keysize 3072 -validity 10000` once. Keep the same key for upgrades.

   ```sh
   gradle assembleRelease lintRelease
   apksigner sign --ks "$KEYSTORE" --out build/voice.apk build/outputs/apk/release/DispatchWear-release-unsigned.apk
   apksigner verify --print-certs build/voice.apk
   adb -s "$WATCH" install -r build/voice.apk
   python3 provision.py "$WATCH" https://chat.example.com owner assistant
   ```

   To limit the APK to one CPU, pass `-PwearAbi=armeabi-v7a` or the value of `adb -s "$WATCH" shell getprop ro.product.cpu.abi` to Gradle. Substitute your origin, username and agent ID. The script prompts for the Web password. It verifies the owner and agent, creates one private chat, then pipes a new session to the watch via the authorized ADB shell. Android Keystore protects the session. For an existing chat, including after session expiry, add `--chat CHAT_ID`. App updates preserve setup.
3. Open **Dispatch Voice** on the watch, tap **Talk** and allow microphone, notifications and, if prompted, local network access. End the call. In the current face's editor assign **Dispatch Voice** to a text or icon slot. Choose a layout that keeps the slot visible when awake. Tap the slot and look for **Listening**, then end the call. Keep the owner's preferred debugging settings.

## Optional cellular gateway

For a private origin, use a trusted HTTPS reverse proxy reachable on mobile data. The proxy sees the Dispatch session cookie. Require mutual TLS before forwarding any traffic and keep session headers and bodies out of logs. Generate a key in Android Keystore and export only its public certificate.

```sh
SETUP=content://ai.dispatchlabs.wear.setup/session
adb -s "$WATCH" shell content call --uri "$SETUP" --method certificate
```

Decode the returned `certificate` from base64 DER and trust only that certificate on the proxy. For the provisioned chat, allow only `POST /api/chats/{id}/voice`, `POST /api/chats/{id}/messages` and `GET /api/chats/{id}/events`. Preserve the original Origin and Cookie headers, verify upstream HTTPS and stream events without buffering. Confirm a client without the certificate cannot connect. Then set the gateway origin on the watch.

```sh
python3 provision.py "$WATCH" https://chat.example.com owner assistant --chat CHAT_ID --gateway https://watch.example.com
```

The gateway is saved with that encrypted session. Cellular uses the gateway. Wi-Fi tries the original host first and falls back to the gateway if the connection fails before sending a request body. Repeat setup without `--gateway` to remove it. Revoke the certificate at the proxy if the watch is lost or reset.

## Optional voice selection

While paired, choose a [GPT-Live preset](https://developers.openai.com/api/docs/guides/live-conversations#voice-options) for subsequent calls on this watch. Other clients keep their own settings. For example, to use British English, run

```sh
adb -s "$WATCH" shell content call --uri content://ai.dispatchlabs.wear.setup/session --method voice --arg vesper
```

For the **Read text** button only, use the same command with `--method replyVoice` and the name of an installed offline Android speech voice. If unavailable, the app looks for a local voice in the system language. Omit `--arg` and its value to reset either choice.

## Private question alerts

For alerts outside calls, enable the [private inbox](../../packages/web/README.md#private-inbox)
and allow only the additional authenticated `GET /api/questions/events` on
your gateway. Grant notification permission, then run the following command
after provisioning.

```sh
adb -s "$WATCH" shell content call --uri content://ai.dispatchlabs.wear.setup/session --method questions --arg on
adb -s "$WATCH" shell am start-foreground-service -n ai.dispatchlabs.wear/.QuestionService
```

The watch keeps a read-only connection with a quiet ongoing notification.
Existing questions appear quietly on first connection. New questions use
the **Questions** notification channel. Expand one to read it and reply in
the original Dispatch chat on your phone. Reconnecting checks the current
list. Offline watches catch up when connectivity returns. The connection
uses battery and data even between calls. It never starts the microphone.

Repeat the first command without `--arg on` to check the connection, last snapshot time and pending
count. Use `--arg off` to stop alerts. Replacing the account disables alerts.
