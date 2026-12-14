import AVFoundation
import SwiftUI

struct LiveVoiceBar: View {
  @ObservedObject var client: DispatchClient
  @ObservedObject var call: VoiceCall
  let returnToCall: (() -> Void)?

  private var localSpeech: Bool { call.local }
  private var title: String {
    let chat = client.chatsById[call.id] ?? client.snapshot(call.id)?.chat
    return chat?.displayTitle ?? "Voice chat"
  }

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
        if let returnToCall {
          Button(action: returnToCall) {
            VStack(alignment: .leading, spacing: 2) {
              Text(title).font(.subheadline.weight(.semibold)).lineLimit(1)
              Text(call.stopped ? "Voice ended · Open chat" : "Return to call · \(call.status)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
          }
          .accessibilityIdentifier("return-to-voice")
        } else {
          VStack(alignment: .leading, spacing: 1) {
            Text(localSpeech ? "iPhone Voice" : "GPT-Live").font(.caption).foregroundStyle(.secondary)
            Text(call.status).font(.subheadline.weight(.semibold)).lineLimit(2)
          }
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
            if returnToCall == nil && call.replay != nil {
              Button { call.repeatUpdate() } label: {
                ViewThatFits(in: .horizontal) {
                  Label(localSpeech ? "Replay" : "Read text", systemImage: localSpeech ? "arrow.counterclockwise" : "text.bubble")
                    .font(.footnote.weight(.semibold)).fixedSize().padding(.horizontal, 10)
                  Image(systemName: localSpeech ? "arrow.counterclockwise" : "text.bubble").frame(width: 44)
                }
                .frame(height: 44).background(Color.secondary.opacity(0.12), in: Capsule())
              }.accessibilityLabel(localSpeech ? "Replay agent reply" : "Read the saved text with the device voice")
            }
            Button { call.toggleMute() } label: {
              Image(systemName: call.muted ? "mic.slash.fill" : "mic.fill")
                .frame(width: 44, height: 44)
                .background(call.muted ? Color.orange.opacity(0.18) : Color.secondary.opacity(0.12), in: Circle())
            }.accessibilityLabel(call.muted ? "Unmute" : "Mute")
          }
        }
        Button { client.endVoice() } label: {
          Image(systemName: "phone.down.fill").foregroundStyle(.white)
            .frame(width: 52, height: 44).background(.red, in: Capsule())
        }.accessibilityLabel("End voice call")
      }
      if let warning = call.warning {
        Text(warning).font(.footnote).foregroundStyle(.secondary)
      } else if returnToCall == nil && !call.caption.isEmpty {
        Text(call.caption).font(.footnote).lineLimit(3).truncationMode(.head)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      if returnToCall == nil, call.ready, let pending = client.pendingVoice(call.id).first, !call.sending {
        Button("Retry voice request") { call.submit(pending) }
      }
    }
    .buttonStyle(.plain)
    .padding(.horizontal, 12).padding(.vertical, 6)
    .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 16))
  }
}

@MainActor final class VoiceCall: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
  @Published var status = "Connecting…"
  @Published var caption = ""
  @Published var ready = false
  @Published var muted = false
  @Published var warning: String?
  @Published var replay: String?
  @Published var sending = false
  private weak var client: DispatchClient?
  let id: String
  let local: Bool
  private(set) var stopped = false
  private var peer: LivePeer?
  private var timer: Task<Void, Never>?
  private var exchange: Task<Void, Never>?
  private var queue: [DispatchPending] = []
  private var current: DispatchMessage?
  private let dictation = VoiceDictation()
  private var speaker = AVSpeechSynthesizer()
  private var speechTimeout: Task<Void, Never>?
  private var speakingID: ObjectIdentifier?
  @Published var speaking = false
  private var restarting: Task<Void, Never>?
  private var capturing = false
  private var lastSpeaker = ""
  private var conversationActive = false
  private var contextPending = true
  private var quiet: Task<Void, Never>?
  private var deferred = Set<String>()
  private let token = UUID().uuidString
  private var delegations: [Int: String] = [:]
  private var liveCursor = 0
  private var callStart = 0
  private var parts: ArraySlice<String> = []
  private var partDelegation: String?
  private var announcement: String?
  private var acceptedAt: Int?
  private var announcementTimeout: Task<Void, Never>?

  init(client: DispatchClient, id: String, localSpeech: Bool) {
    self.client = client
    self.id = id
    local = localSpeech
  }

  func start() {
    guard let client else { return }
    if local {
      do { try client.beginVoice(id) } catch { return fail(error.localizedDescription) }
    } else {
      liveCursor = client.snapshot(id)?.messages.compactMap { Int($0.entryIdPrefix) }.max() ?? 0
      callStart = liveCursor
    }
    replay = client.snapshot(id)?.transcriptMessages.reversed().lazy.compactMap {
      self.local ? $0.voiceReply : $0.liveReply
    }.first
    exchange = Task { [weak self] in
      guard let self else { return }
      guard await AVAudioApplication.requestRecordPermission() else {
        return fail("Enable microphone access in Settings for Dispatch.")
      }
      guard !stopped, !Task.isCancelled else { return }
      if local {
        do {
          // Hold the same input and output route across turns, including between
          // stopping recognition and reading a reply while the phone is locked.
          let session = AVAudioSession.sharedInstance()
          try session.setCategory(.playAndRecord, mode: .voiceChat,
            options: [.defaultToSpeaker, .allowBluetoothHFP])
          try session.setActive(true)
        } catch { return fail("Couldn’t start iPhone Voice.") }
        ready = true
        refresh()
        listen()
        return
      }
      let peer = LivePeer(call: self)
      self.peer = peer
      timer = Task { [weak self] in
        do { try await Task.sleep(for: .seconds(30)) } catch { return }
        self?.fail("Voice couldn't connect. End the call and try again.")
      }
      do { try await peer.connect(client: client, id: id) }
      catch { fail(error.localizedDescription) }
    }
  }

  func connected() {
    guard !stopped else { return }
    timer?.cancel()
    ready = true
    remember("The caller can keep talking and start another topic immediately. " +
      "Independent assignments can run in parallel and finish in any order. " +
      "The agent confirms each actual handoff and result.")
    refresh()
  }

  func accepted(_ eventID: String, end: Int?) {
    if eventID == announcement { acceptedAt = end }
  }

  func declined(_ eventID: String) {
    if eventID == announcement { finishAnnouncement(uncertain: true) }
  }

  func transcript(_ type: String, _ value: String, start: Int?) {
    guard !stopped, !speaking, let client else { return }
    if type == "assistant", let acceptedAt, let start, start >= acceptedAt,
      !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      finishAnnouncement(uncertain: false)
    }
    // History can itself prompt live speech. Send it only with a new spoken turn.
    if type == "user", contextPending, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      contextPending = false
      if let history = client.snapshot(id)?.liveHistory, !history.isEmpty {
        remember("Saved history only. Never repeat prior actions or read this aloud.\n" + history)
      }
    }
    if !conversationActive || lastSpeaker != type { caption = ""; lastSpeaker = type }
    conversationActive = true
    quiet?.cancel()
    quiet = Task { [weak self] in
      // Leave more room for a pause inside a spoken request.
      do { try await Task.sleep(for: .milliseconds(type == "user" ? 1000 : 500)) } catch { return }
      self?.conversationActive = false
      self?.refresh()
    }
    caption = String((caption + value).suffix(240))
  }

  func delegate(_ text: String, requestID: String) {
    guard !text.isEmpty else {
      warning = "Request not captured. Please ask again."
      return
    }
    submit(DispatchPending(requestId: "voice-\(token)-\(requestID)",
      draft: DispatchDraft(text: "[Live voice] " + text)))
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
    if local { pauseListening() }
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
    peer?.setAudio(muted: muted, reading: true)
    speaker.speak(utterance)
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
    peer?.setAudio(muted: muted, reading: false)
    guard ready else { return }
    if let current {
      if completed { played(current.id) } else { interrupted(current.id) }
    } else { refresh() }
    restartListening()
  }

  func submit(_ request: DispatchPending) {
    guard !stopped, let client else { return }
    queue.append(request)
    guard !sending else { return }
    sending = true
    let account = client.account
    Task {
      defer { sending = false; refresh() }
      while !queue.isEmpty && client.account == account {
        let item = queue.removeFirst()
        do {
          let submission = try await client.sendVoice(self, request: item)
          warning = nil
          if !local, item.requestId.hasPrefix("voice-" + token + "-") {
            delegations[submission] = String(item.requestId.dropFirst(token.count + 7))
          }
        } catch {
          warning = "Request unconfirmed. Retry here using the original request."
          if ready && local { speak("Dispatch didn't confirm this request. Check the chat.") }
        }
      }
    }
  }

  func refresh() {
    guard ready, let client else { return }
    if speaking || (capturing && !dictation.transcript.isEmpty) { return }
    status = !client.connected ? "Reconnecting to chat…" : muted ? "Muted"
      : client.snapshot(id)?.isBusy == true ? "Listening · Working" : "Listening"
    if !local, !muted, client.connected, let snapshot = client.snapshot(id),
      let last = snapshot.messages.last(where: { $0.isUser || $0.liveReply != nil }), last.isUser,
      let entry = Int(last.entryIdPrefix), entry > callStart,
      let receipt = snapshot.toolCalls?.last(where: {
        $0.turnId == last.entryIdPrefix && $0.name == "message_agent" && $0.status == "completed"
          && $0.details?.stringField("messageId") != nil
      }) {
      status = "Queued · " + (receipt.input?.stringField("title") ?? "Agent assignment")
    }
    if sending, client.snapshot(id)?.processingAgentReply == true, !muted {
      status = "Listening · Finishing agent reply"
    }
    guard !conversationActive, current == nil else { return }
    if !local {
      if !muted, let snapshot = client.snapshot(id), !sending || snapshot.processingAgentReply {
        offerReply(snapshot)
      }
      return
    }
    guard let next = client.voiceUpdates(id).first(where: { !deferred.contains($0.id) }) else { return }
    current = next
    replay = next.voiceReply
    contextPending = true
    repeatUpdate()
  }

  // Silent context during a delegation would cancel Live's own acknowledgments.
  private func remember(_ text: String) {
    sendContext("session.thinking.append", text: text, id: UUID().uuidString)
  }

  private func sendContext(_ type: String, text: String, id: String, delegation: String? = nil) {
    let event: [String: Any] = ["type": type, "event_id": id,
      "delegation_id": delegation as Any? ?? NSNull(), "content": text]
    peer?.send(event)
  }

  private func offerReply(_ snapshot: DispatchSnapshot) {
    guard snapshot.chat.id == id, announcement == nil else { return }
    if parts.isEmpty {
      guard let next = snapshot.transcriptMessages.first(where: {
        (Int($0.entryIdPrefix) ?? 0) > liveCursor && $0.liveReply != nil
      }), let entry = Int(next.entryIdPrefix), let text = next.liveReply else { return }
      liveCursor = entry
      replay = text
      partDelegation = snapshot.liveDelegation(for: next, in: delegations)
      parts = LiveProse.parts(text)[...]
    }
    guard let part = parts.popFirst() else { return }
    let eventID = UUID().uuidString
    announcement = eventID
    sendContext("session.commentary.append", text: part, id: eventID, delegation: partDelegation)
    // Acceptance confirms context injection only. Never replay uncertain speech automatically.
    announcementTimeout = Task { [weak self] in
      do { try await Task.sleep(for: .seconds(8)) } catch { return }
      guard let self, announcement == eventID else { return }
      finishAnnouncement(uncertain: true)
    }
  }

  private func finishAnnouncement(uncertain: Bool) {
    announcementTimeout?.cancel()
    announcement = nil
    acceptedAt = nil
    if uncertain {
      warning = "Reply saved in chat."
      refresh()
    }
  }

  func repeatUpdate() {
    if speaking || (capturing && !dictation.transcript.isEmpty) { return }
    if local, current == nil, let retry = client?.voiceUpdates(id).first(where: { deferred.contains($0.id) }) {
      current = retry
      replay = retry.voiceReply
    }
    guard let replay else { return }
    if !local {
      finishAnnouncement(uncertain: false)
      parts.removeAll()
    }
    warning = nil
    speak(replay)
  }

  func toggleMute() {
    muted.toggle()
    if local {
      if muted { pauseListening() } else { listen() }
    } else { peer?.setAudio(muted: muted, reading: speaking) }
    refresh()
  }

  func fail(_ error: String) {
    guard !stopped else { return }
    stop()
    status = "Voice ended"
    warning = error
    client?.watchSelected()
  }

  func stop() {
    guard !stopped else { return }
    stopped = true
    ready = false
    timer?.cancel()
    exchange?.cancel()
    quiet?.cancel()
    announcementTimeout?.cancel()
    speaker.delegate = nil
    if speaking { interrupt() }
    if local {
      pauseListening()
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    peer?.close()
    peer = nil
  }
}

private extension DispatchSnapshot {
  var liveHistory: String {
    let recent = transcriptMessages.lazy.filter {
      ($0.isUser || $0.liveReply != nil) && !$0.text.isEmpty
    }.suffix(4)
    return recent.map { message in
      let role = message.isUser ? "User" : "Agent"
      let prose = LiveProse.clean(String(message.text.prefix(800)))
      return role + ": " + LiveProse.prefix(prose, bytes: 90)
    }.joined(separator: "\n")
  }
}

private enum LiveProse {
  static func clean(_ text: String) -> String {
    text.replacingOccurrences(of: #"(?s)```.*?(?:```|$)"#, with: " ", options: .regularExpression)
      .replacingOccurrences(of: #"!?\[([^\]\n]*)\]\([^)]+\)"#, with: "$1", options: .regularExpression)
      .replacingOccurrences(of: #"(?i)<?(?:https?://|www\.)\S+"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"(?m)^[ \t]*[#>]+\s*|\*\*|__|`"#, with: "", options: .regularExpression)
      .split(whereSeparator: \.isWhitespace).joined(separator: " ")
  }

  // Live accepts 500 tokens per append. Bound UTF-8 bytes even for dense text.
  static func prefix(_ text: String, bytes: Int) -> String {
    var prefix = text.utf8.prefix(bytes)
    while String(validating: prefix, as: UTF8.self) == nil {
      prefix = prefix.dropLast()
    }
    return String(decoding: prefix, as: UTF8.self)
  }

  static func parts(_ text: String) -> [String] {
    let prose = clean(text)
    guard !prose.isEmpty else { return ["See the saved reply in chat."] }
    var result: [String] = []
    var remaining = prose[...]
    while !remaining.isEmpty {
      let chunk = prefix(String(remaining.prefix(480)), bytes: 480)
      let end = remaining.utf8.index(remaining.startIndex, offsetBy: chunk.utf8.count)
      if end == remaining.endIndex {
        result.append(String(remaining))
        break
      }
      let candidate = remaining[..<end]
      let sentence = candidate.range(of: #"(?:[?!。？！]|(?<!\d)\.)(?=\s)"#,
        options: [.regularExpression, .backwards])?.upperBound
      let split = sentence ?? candidate.lastIndex(of: " ") ?? end
      result.append(String(remaining[..<split]))
      remaining = remaining[split...].drop(while: \.isWhitespace)
    }
    return result
  }
}
