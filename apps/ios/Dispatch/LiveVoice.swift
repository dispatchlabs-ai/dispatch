import AVFoundation
import SwiftUI
import WebKit

struct LiveVoiceBar: View {
  @ObservedObject var client: DispatchClient
  let chatID: String
  let localSpeech: Bool
  let end: () -> Void
  @Environment(\.scenePhase) private var phase
  @StateObject private var call = VoiceCall()

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        if !call.ready && call.warning == nil {
          ProgressView().controlSize(.small)
        } else {
          Image(systemName: call.speaking ? "speaker.wave.2.fill" : call.muted ? "mic.slash.fill" : "waveform")
            .foregroundStyle(call.muted || !call.ready ? Color.secondary : Color.accentColor)
            .symbolEffect(.variableColor.iterative, isActive: call.ready && (!call.muted || call.speaking))
        }
        VStack(alignment: .leading, spacing: 1) {
          Text(localSpeech ? "iPhone Voice" : "GPT-Live").font(.caption).foregroundStyle(.secondary)
          Text(call.status).font(.subheadline.weight(.semibold)).lineLimit(2)
        }
        Spacer(minLength: 2)
        if call.ready {
          if call.speaking {
            Button { call.interrupt() } label: {
              Label("Interrupt", systemImage: "stop.fill")
                .font(.footnote.weight(.semibold)).padding(.horizontal, 10)
                .frame(height: 44).background(Color.secondary.opacity(0.12), in: Capsule())
            }
          } else {
            if call.replay != nil {
              Button { call.repeatUpdate() } label: {
                ViewThatFits(in: .horizontal) {
                  Label("Replay", systemImage: "arrow.counterclockwise")
                    .font(.footnote.weight(.semibold)).fixedSize().padding(.horizontal, 10)
                  Image(systemName: "arrow.counterclockwise").frame(width: 44)
                }
                .frame(height: 44).background(Color.secondary.opacity(0.12), in: Capsule())
              }.accessibilityLabel("Replay agent reply")
            }
            Button { call.toggleMute() } label: {
              Image(systemName: call.muted ? "mic.slash.fill" : "mic.fill")
                .frame(width: 44, height: 44)
                .background(call.muted ? Color.orange.opacity(0.18) : Color.secondary.opacity(0.12), in: Circle())
            }.accessibilityLabel(call.muted ? "Unmute" : "Mute")
          }
        }
        Button { call.stop(); end() } label: {
          Image(systemName: "phone.down.fill").foregroundStyle(.white)
            .frame(width: 52, height: 44).background(.red, in: Capsule())
        }.accessibilityLabel("End voice call")
      }
      if let warning = call.warning {
        Text(warning).font(.footnote).foregroundStyle(.secondary)
      } else if !call.caption.isEmpty {
        Text(call.caption).font(.footnote).lineLimit(3).frame(maxWidth: .infinity, alignment: .leading)
      }
      if let pending = client.pendingVoice(chatID).first, !call.sending {
        Button("Retry voice request") { call.submit(pending) }
      }
    }
    .buttonStyle(.plain)
    .padding(.horizontal, 12).padding(.vertical, 6)
    .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 16))
    .background(VoiceMedia(call: call).frame(width: 2, height: 2))
    .task { await call.start(client, id: chatID, localSpeech: localSpeech) }
    .onChange(of: client.snapshot(chatID)?.messages.last?.id) { call.refresh() }
    .onChange(of: client.snapshot(chatID)?.running) { call.refresh() }
    .onChange(of: client.connected) { call.refresh() }
    .onChange(of: client.account) { call.stop(); end() }
    .onChange(of: phase) { if phase == .background { call.stop(); end() } }
    .onDisappear { call.stop() }
  }
}

private struct VoiceMedia: UIViewRepresentable {
  let call: VoiceCall
  func makeUIView(context: Context) -> WKWebView { call.web }
  func updateUIView(_ view: WKWebView, context: Context) {}
}

@MainActor private final class VoiceCall: NSObject, ObservableObject, WKScriptMessageHandler,
  WKUIDelegate, WKNavigationDelegate, AVSpeechSynthesizerDelegate
{
  @Published var status = "Connecting…"
  @Published var caption = ""
  @Published var ready = false
  @Published var muted = false
  @Published var warning: String?
  @Published var replay: String?
  @Published var sending = false
  private weak var client: DispatchClient?
  private var id = ""
  private var stopped = false
  private var timer: Task<Void, Never>?
  private var exchange: Task<Void, Never>?
  private var queue: [DispatchPending] = []
  private var current: DispatchMessage?
  private let dictation = VoiceDictation()
  private var speaker = AVSpeechSynthesizer()
  private var speechTimeout: Task<Void, Never>?
  private var speakingID: ObjectIdentifier?
  private var local = false
  @Published var speaking = false
  private var restarting: Task<Void, Never>?
  private var capturing = false
  private var lastSpeaker = ""
  private var conversationActive = false
  private var contextPending = true
  private var quiet: Task<Void, Never>?
  private var deferred = Set<String>()
  private let token = UUID().uuidString

  let web: WKWebView = {
    let config = WKWebViewConfiguration()
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []
    config.websiteDataStore = .nonPersistent()
    return WKWebView(frame: .zero, configuration: config)
  }()

  func start(_ client: DispatchClient, id: String, localSpeech: Bool) async {
    self.client = client
    self.id = id
    local = localSpeech
    do { try client.beginVoice(id) } catch { return fail(error.localizedDescription) }
    guard await AVAudioApplication.requestRecordPermission() else {
      return fail("Enable microphone access in Settings for Dispatch.")
    }
    guard !stopped, !Task.isCancelled else { return }
    // Offer replay without automatically reading old chat history.
    replay = client.snapshot(id)?.transcriptMessages.last(where: { $0.voiceReply != nil })?.voiceReply
    if local {
      ready = true
      refresh()
      listen()
      return
    }
    web.uiDelegate = self
    web.navigationDelegate = self
    web.configuration.userContentController.add(self, name: "voice")
    web.loadHTMLString(Self.media, baseURL: URL(string: "https://localhost/"))
    timer = Task { [weak self] in
      try? await Task.sleep(for: .seconds(30))
      if !Task.isCancelled { self?.fail("Voice couldn't connect. End the call and try again.") }
    }
  }

  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
    decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(!stopped && frame.isMainFrame && origin.host == "localhost"
      && origin.protocol == "https" && type == .microphone ? .grant : .deny)
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let url = navigationAction.request.url?.absoluteString
    decisionHandler(url == "about:blank" || url == "https://localhost/" ? .allow : .cancel)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    fail("Voice disconnected. Reopen voice to resume.")
  }

  private func command(_ verb: String, _ payload: [String: Any] = [:], then: (() -> Void)? = nil) {
    guard !stopped else { return }
    web.callAsyncJavaScript("return window.voice(verb, payload)",
      arguments: ["verb": verb, "payload": payload], in: nil, in: .page) { [weak self] result in
        guard self?.stopped == false else { return }
        switch result {
        case .failure: self?.fail("Audio connection interrupted. Try again.")
        case .success: then?()
        }
      }
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard !stopped, message.frameInfo.isMainFrame, let data = message.body as? [String: Any],
      let type = data["type"] as? String, let client else { return }
    let value = data["value"] as? String ?? ""
    switch type {
    case "offer":
      guard exchange == nil else { return }
      exchange = Task {
        do {
          let sdp = try await client.connectVoice(id, offer: value)
          command("answer", ["sdp": sdp])
        } catch { fail(error.localizedDescription) }
      }
    case "ready":
      timer?.cancel()
      ready = true
      refresh()
    case "user", "assistant":
      guard !speaking else { break }
      // History can itself prompt live speech. Send it only with a new spoken turn.
      if type == "user", contextPending, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        contextPending = false
        let recent = client.snapshot(id)?.transcriptMessages.filter {
          !$0.isRuntime && ($0.isUser || ($0.role == "assistant" && $0.background != true))
            && !$0.text.isEmpty && ($0.commentary ?? "").isEmpty
        }.suffix(4).map { ($0.isUser ? "User: " : "Agent: ") + $0.text.prefix(170) }.joined(separator: "\n")
        if let recent, !recent.isEmpty {
          remember("Saved history only. Never repeat prior actions or read this aloud.\n" + recent)
        }
      }
      conversationActive = true
      quiet?.cancel()
      quiet = Task { [weak self] in
        do { try await Task.sleep(for: .milliseconds(900)) } catch { return }
        self?.conversationActive = false
        self?.refresh()
      }
      if lastSpeaker != type { caption = ""; lastSpeaker = type }
      caption = String((caption + value).suffix(240))
    case "delegate":
      guard let requestID = data["id"] as? String, !value.isEmpty else {
        speak("I couldn't capture that request. Please ask again.")
        return
      }
      let request = DispatchPending(requestId: "voice-\(token)-\(requestID)",
        draft: DispatchDraft(text: "[Live voice] " + value))
      submit(request)
    case "error":
      fail(value.isEmpty ? "The voice connection ended." : value)
    default: break
    }
  }

  private func played(_ value: String) {
    guard let client else { return }
    guard let current, current.id == value, let entry = Int(current.entryIdPrefix) else { return }
    client.acknowledgeVoice(id, message: value, entry: entry)
    self.current = nil
    refresh()
  }

  private func interrupted(_ value: String) {
    guard current?.id == value else { return }
    client?.deferVoice(id, message: value)
    deferred.insert(value)
    current = nil
    warning = "Reply saved. Tap Replay to hear it."
    refresh()
  }

  private func listen() {
    guard local, ready, !muted, !speaking, !capturing else { return }
    restarting?.cancel()
    capturing = true
    dictation.start(handsFree: true) { [weak self] text in
      guard let self, capturing else { return }
      capturing = false
      guard ready, !muted else { return }
      if let error = dictation.error, error != "No speech recognized." {
        return fail(error)
      }
      if !text.isEmpty {
        caption = text
        submit(DispatchPending(requestId: "voice-" + UUID().uuidString,
          draft: DispatchDraft(text: "[Live voice] " + text)))
      }
      refresh()
      restartListening()
    }
  }

  private func restartListening() {
    restarting?.cancel()
    restarting = Task { [weak self] in
      do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
      self?.listen()
    }
  }

  private func pauseListening() {
    restarting?.cancel()
    capturing = false
    dictation.cancel()
  }

  private func speak(_ text: String) {
    guard !speaking, dictation.transcript.isEmpty || !capturing else { return }
    if local {
      pauseListening()
      do {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio)
        try session.setActive(true)
      } catch { return fail("Could not play the update. It remains in chat.") }
    }
    let utterance = AVSpeechUtterance(string: String(text.prefix(800)))
    utterance.voice = AVSpeechSynthesisVoice(language: Locale.current.identifier.replacingOccurrences(of: "_", with: "-"))
    let identity = ObjectIdentifier(utterance)
    speakingID = identity
    speaking = true
    lastSpeaker = "agent"
    status = "Preparing reply…"
    caption = text
    speaker.delegate = self
    watchSpeech()
    if local {
      speaker.speak(utterance)
    } else {
      // Wait for WebRTC to silence the microphone before playing the saved reply.
      command("reading", ["active": true, "muted": muted]) { [weak self] in
        guard let self, speakingID == identity else { return }
        speaker.speak(utterance)
      }
    }
  }

  // Never strand a muted mic or acknowledge delivery if speech stalls.
  private func watchSpeech() {
    speechTimeout?.cancel()
    speechTimeout = Task { [weak self] in
      do { try await Task.sleep(for: .seconds(8)) } catch { return }
      self?.interrupt()
    }
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer,
    willSpeakRangeOfSpeechString range: NSRange, utterance: AVSpeechUtterance) {
    let identity = ObjectIdentifier(utterance)
    Task { @MainActor [weak self] in
      guard let self, identity == speakingID else { return }
      if status != "Reading reply" { status = "Reading reply" }
      watchSpeech()
    }
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    let identity = ObjectIdentifier(utterance)
    Task { @MainActor [weak self] in
      guard let self, identity == speakingID else { return }
      finishSpeech(completed: true)
    }
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    let identity = ObjectIdentifier(utterance)
    Task { @MainActor [weak self] in
      guard let self, identity == speakingID else { return }
      finishSpeech(completed: false)
    }
  }

  func interrupt() {
    guard speaking else { return }
    speaker.delegate = nil
    speaker.stopSpeaking(at: .immediate)
    if ready { speaker = AVSpeechSynthesizer() }
    finishSpeech(completed: false)
  }

  private func finishSpeech(completed: Bool) {
    guard speaking else { return }
    speechTimeout?.cancel()
    speakingID = nil
    speaking = false
    if local {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    } else {
      command("reading", ["active": false, "muted": muted])
    }
    guard ready else { return }
    if let current {
      if completed { played(current.id) } else { interrupted(current.id) }
    } else { refresh() }
    restartListening()
  }

  func submit(_ request: DispatchPending) {
    guard let client else { return }
    queue.append(request)
    guard !sending else { return }
    sending = true
    let account = client.account
    Task {
      defer { sending = false; refresh() }
      while !queue.isEmpty && client.account == account {
        let item = queue.removeFirst()
        do {
          try await client.sendVoice(id, request: item)
          warning = nil
          if !local, item.requestId.hasPrefix("voice-" + token + "-") {
            let key = String(item.requestId.dropFirst(token.count + 7))
            remember("Dispatch accepted this request. Work may still be pending.", delegation: key)
          }
        } catch {
          warning = "Request unconfirmed. Retry here using the original request."
          if ready { speak("Dispatch didn't confirm this request. Check the chat.") }
        }
      }
    }
  }

  func refresh() {
    guard ready, let client else { return }
    if speaking || (capturing && !dictation.transcript.isEmpty) { return }
    status = !client.connected ? "Reconnecting to chat…" : muted ? "Muted"
      : client.snapshot(id)?.isBusy == true ? "Listening · Working" : "Listening"
    guard !conversationActive, current == nil, let next = client.voiceUpdates(id).first(where: { !deferred.contains($0.id) }) else { return }
    current = next
    replay = next.voiceReply
    contextPending = true
    repeatUpdate()
  }

  private func remember(_ text: String, delegation: String? = nil) {
    guard ready, !local else { return }
    var payload: [String: Any] = ["type": "session.thinking.append",
      "event_id": UUID().uuidString, "content": String(text.prefix(800))]
    if let delegation { payload["delegation_id"] = delegation }
    else { payload["delegation_id"] = NSNull() }
    command("send", ["event": payload])
  }

  func repeatUpdate() {
    if speaking || (capturing && !dictation.transcript.isEmpty) { return }
    if current == nil, let retry = client?.voiceUpdates(id).first(where: { deferred.contains($0.id) }) {
      current = retry
      replay = retry.voiceReply
    }
    guard let replay else { return }
    warning = nil
    speak(replay)
  }

  func toggleMute() {
    muted.toggle()
    if local {
      if muted { pauseListening() } else { listen() }
    } else { command("mute", ["muted": muted]) }
    refresh()
  }

  private func fail(_ error: String) {
    guard !stopped else { return }
    stop()
    status = "Voice ended"
    warning = error
  }

  func stop() {
    guard !stopped else { return }
    stopped = true
    ready = false
    timer?.cancel()
    exchange?.cancel()
    quiet?.cancel()
    speaker.delegate = nil
    if speaking { interrupt() }
    if local {
      pauseListening()
      return
    }
    web.configuration.userContentController.removeScriptMessageHandler(forName: "voice")
    web.evaluateJavaScript("window.voice?.('close', {})", completionHandler: nil)
    web.setMicrophoneCaptureState(.none, completionHandler: nil)
    web.stopLoading()
    web.uiDelegate = nil
    web.navigationDelegate = nil
  }
  // Only bundled media code runs in this view. All authenticated requests use WebConnection.
  private static let media = #"""
    <!doctype html><meta name="viewport" content="width=device-width">
    <audio autoplay playsinline></audio>
    <script>
    const post = (type, value = "", id = "") =>
      webkit.messageHandlers.voice.postMessage({type, value, id});
    const audio = document.querySelector('audio');
    // Rejoining a chat must not trigger a second reading of old replies.
    audio.muted = true;
    let heardInput = false, reading = false;
    const pc = new RTCPeerConnection();
    const events = pc.createDataChannel('oai-events');
    const seen = new Set();
    let stream, closed = false, reconnect;
    let fragments = [], lastEnd = -1, requests = [], debounce;
    const end = () => {
      closed = true;
      clearTimeout(reconnect);
      clearTimeout(debounce);
      stream?.getTracks().forEach(t => t.stop());
      if (events.readyState === 'open') events.send(JSON.stringify({type:'session.close'}));
      pc.close();
      audio.srcObject = null;
    };
    function fail(reason) {
      if (closed) return;
      post('error', reason);
      end();
    }
    window.voice = async (verb, payload) => {
      if (verb === 'close') return end();
      if (verb === 'mute') stream.getAudioTracks().forEach(t => t.enabled = !payload.muted);
      if (verb === 'answer') await pc.setRemoteDescription({type:'answer',sdp:payload.sdp});
      if (verb === 'reading') {
        reading = payload.active;
        audio.muted = reading || !heardInput;
        stream.getAudioTracks().forEach(t => t.enabled = !reading && !payload.muted);
      }
      if (verb === 'send') events.send(JSON.stringify(payload.event));
    };
    function dispatch() {
      if (!requests.length) return;
      const request = requests[0];
      const matching = fragments.filter(f => f.start_ms <= request.offset_ms + 200);
      const text = matching.map(f => f.delta).join('').trim();
      if (!text && performance.now() - request.start < 1600) {
        debounce = setTimeout(dispatch, 150);
        return;
      }
      requests.shift();
      if (matching.length) {
        lastEnd = matching.at(-1).end_ms;
        fragments = fragments.slice(matching.length);
      }
      post('delegate', text, request.id);
      if (requests.length) debounce = setTimeout(dispatch, 150);
    }
    events.onmessage = ({data}) => {
      const e = JSON.parse(data);
      switch (e.type) {
        case 'session.started': post('ready'); break;
        case 'session.input_transcript.delta':
          if (e.end_ms > lastEnd) {
            if (!heardInput && !reading && e.delta.trim()) {
              heardInput = true;
              audio.muted = false;
            }
            if (!requests.length && fragments.length && e.start_ms - fragments.at(-1).end_ms > 3200) fragments = [];
            fragments.push(e);
            post('user', e.delta);
          }
          break;
        case 'session.delegation.created':
          if (e.delegation.target !== 'client' || seen.has(e.delegation.id)) break;
          seen.add(e.delegation.id);
          requests.push({id:e.delegation.id,offset_ms:e.offset_ms,start:performance.now()});
          if (requests.length === 1) debounce = setTimeout(dispatch, 420);
          break;
        case 'session.output_transcript.delta':
          if (audio.muted) break;
          post('assistant', e.delta);
          if (!requests.length && fragments.length && e.delta.trim().length > 3) {
            fragments = fragments.filter(f => f.end_ms >= e.start_ms - 1800);
          }
          break;
        case 'error': fail('Live voice returned an error. Reopen the call to try again.'); break;
        case 'session.closed': fail('Voice session ended. Your agent work remains in chat.'); break;
      }
    };
    events.onclose = () => fail('Voice disconnected. Reopen the call to resume.');
    pc.onconnectionstatechange = () => {
      clearTimeout(reconnect);
      if (pc.connectionState === 'failed') fail('Audio disconnected.');
      if (pc.connectionState === 'disconnected') reconnect = setTimeout(() => fail('Audio disconnected.'), 8000);
    };
    pc.ontrack = e => {
      audio.srcObject = e.streams[0] || new MediaStream([e.track]);
      audio.play().catch(() => fail('Audio playback failed.'));
    };
    (async () => {
      stream = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true}});
      if (closed) return end();
      for (const t of stream.getAudioTracks()) pc.addTrack(t,stream);
      await pc.setLocalDescription(await pc.createOffer());
      post('offer', pc.localDescription.sdp);
    })().catch(() => fail('Microphone unavailable. Check microphone permission and try again.'));
    </script>
    """#
}
