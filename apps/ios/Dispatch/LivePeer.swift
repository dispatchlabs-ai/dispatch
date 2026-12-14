import AVFoundation
@preconcurrency import WebRTC

/// A native audio peer can keep its input route while another app is onscreen.
@MainActor final class LivePeer: NSObject {
  private static let factory: RTCPeerConnectionFactory = {
    RTCInitializeSSL()
    return RTCPeerConnectionFactory()
  }()

  private weak var call: VoiceCall?
  private var peer: RTCPeerConnection?
  private var channel: RTCDataChannel?
  private var audioActive = false
  private var mic: RTCAudioTrack?
  private var speaker: RTCMediaStreamTrack?
  private var heardInput = false
  private var reading = false
  private var reconnect: Task<Void, Never>?

  init(call: VoiceCall) {
    self.call = call
  }

  // Own the audio session while negotiating too. The caller can switch apps
  // while the host is still exchanging descriptions.
  private func activateAudio() throws {
    let session = RTCAudioSession.sharedInstance()
    session.lockForConfiguration()
    defer { session.unlockForConfiguration() }
    let audio = RTCAudioSessionConfiguration.webRTC()
    audio.categoryOptions.formUnion([.defaultToSpeaker, .allowBluetoothHFP])
    RTCAudioSessionConfiguration.setWebRTC(audio)
    try session.setCategory(.playAndRecord, with: audio.categoryOptions)
    try session.setMode(.voiceChat)
    try session.setActive(true)
    audioActive = true
  }

  func connect(client: DispatchClient, id: String) async throws {
    try activateAudio()
    let config = RTCConfiguration()
    config.sdpSemantics = .unifiedPlan
    let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    let factory = Self.factory
    guard let pc = factory.peerConnection(with: config, constraints: constraints, delegate: self) else {
      throw DispatchFailure(message: "Couldn’t start live audio.")
    }
    peer = pc
    let track = factory.audioTrack(withTrackId: "voice")
    mic = track
    guard pc.add(track, streamIds: ["dispatch"]) != nil,
      let events = pc.dataChannel(forLabel: "oai-events", configuration: RTCDataChannelConfiguration())
    else { throw DispatchFailure(message: "Couldn’t open the voice channel.") }
    channel = events
    events.delegate = self
    try await pc.setLocalDescription()
    try Task.checkCancellation()
    guard let offer = pc.localDescription?.sdp else {
      throw DispatchFailure(message: "Couldn’t prepare live audio.")
    }
    let answer = try await client.connectVoice(id, offer: offer)
    try Task.checkCancellation()
    try await pc.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: answer))
  }

  func setAudio(muted: Bool, reading: Bool) {
    self.reading = reading
    mic?.isEnabled = !muted && !reading
    speaker?.isEnabled = heardInput && !reading
  }

  private func allowPlayback() {
    heardInput = true
    speaker?.isEnabled = !reading
  }

  func send(_ event: [String: Any]) {
    guard let channel, channel.readyState == .open,
      let data = try? JSONSerialization.data(withJSONObject: event),
      channel.sendData(RTCDataBuffer(data: data, isBinary: false))
    else {
      call?.fail("The voice channel disconnected.")
      return
    }
    if event["type"] as? String == "session.commentary.append" { allowPlayback() }
  }

  func close() {
    call = nil
    reconnect?.cancel()
    pending?.cancel()
    setAudio(muted: true, reading: true)
    if channel?.readyState == .open { send(["type": "session.close"]) }
    channel?.delegate = nil
    peer?.delegate = nil
    channel?.close()
    peer?.close()
    channel = nil
    peer = nil
    mic = nil
    speaker = nil
    if audioActive {
      let session = RTCAudioSession.sharedInstance()
      session.lockForConfiguration()
      try? session.setActive(false)
      session.unlockForConfiguration()
      audioActive = false
    }
  }

  // A delegation can arrive just before the last words of its transcript.
  private struct Fragment {
    let start: Int
    let end: Int
    let text: String
  }
  private struct Request {
    let id: String
    let offset: Int
    let arrived = ContinuousClock.now
  }
  private var seen = Set<String>()
  private var fragments: [Fragment] = []
  private var requests: [Request] = []
  private var pending: Task<Void, Never>?
  private var lastEnd = -1

  private func submitWhenReady() {
    guard pending == nil else { return }
    pending = Task { [weak self] in
      while let request = self?.requests.first {
        do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
        guard let self, let call else { return }
        let words = fragments.prefix { $0.start <= request.offset + 200 }
        let text = words.map(\.text).joined().trimmingCharacters(in: .whitespacesAndNewlines)
        let elapsed = request.arrived.duration(to: .now)
        if text.isEmpty && elapsed < .milliseconds(1600) { continue }
        if (words.last?.end ?? -1) < request.offset && elapsed < .milliseconds(420) { continue }
        requests.removeFirst()
        if let end = words.last?.end { lastEnd = end }
        fragments.removeFirst(words.count)
        call.delegate(text, requestID: request.id)
      }
      self?.pending = nil
    }
  }

  private func receive(_ data: Data) {
    guard let call, let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let type = event["type"] as? String else { return }
    switch type {
    case "session.started":
      call.connected()
    case "session.input_transcript.delta":
      guard let start = event["start_ms"] as? Int, let end = event["end_ms"] as? Int,
        let delta = event["delta"] as? String, end > lastEnd else { return }
      if !reading && !delta.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { allowPlayback() }
      if requests.isEmpty, let last = fragments.last, start - last.end > 3200 { fragments.removeAll() }
      fragments.append(Fragment(start: start, end: end, text: delta))
      call.transcript("user", delta, start: start)
    case "session.delegation.created":
      guard let delegation = event["delegation"] as? [String: Any],
        delegation["target"] as? String == "client", let id = delegation["id"] as? String,
        let offset = event["offset_ms"] as? Int, seen.insert(id).inserted else { return }
      requests.append(Request(id: id, offset: offset))
      submitWhenReady()
    case "session.commentary.appended":
      if let id = event["client_event_id"] as? String {
        call.accepted(id, end: event["end_ms"] as? Int)
      }
    case "session.output_transcript.delta":
      if heardInput, !reading, let delta = event["delta"] as? String {
        call.transcript("assistant", delta, start: event["start_ms"] as? Int)
      }
    case "error":
      if let error = event["error"] as? [String: Any], let id = error["client_event_id"] as? String {
        call.declined(id)
      } else { call.fail("Live voice returned an error. Reopen the call to try again.") }
    case "session.closed":
      call.fail("Voice session ended. Your agent work remains in chat.")
    default: break
    }
  }
}

extension LivePeer: RTCDataChannelDelegate, RTCPeerConnectionDelegate {
  nonisolated func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    let data = buffer.data
    DispatchQueue.main.async { [weak self] in self?.receive(data) }
  }

  nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
    if dataChannel.readyState == .closed {
      DispatchQueue.main.async { [weak self] in self?.call?.fail("Voice disconnected. Reopen the call to resume.") }
    }
  }

  nonisolated func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCPeerConnectionState) {
    DispatchQueue.main.async { [weak self] in
      guard let self, let call else { return }
      reconnect?.cancel()
      switch state {
      case .failed, .closed: call.fail("Audio disconnected.")
      case .disconnected:
        reconnect = Task { [weak call] in
          do { try await Task.sleep(for: .seconds(8)) } catch { return }
          call?.fail("Audio disconnected.")
        }
      default: break
      }
    }
  }

  nonisolated func peerConnection(_ pc: RTCPeerConnection, didAdd receiver: RTCRtpReceiver,
    streams: [RTCMediaStream]) {
    guard let track = receiver.track else { return }
    // Rejoining a chat must not play old replies before a new turn.
    track.isEnabled = false
    DispatchQueue.main.async { [weak self] in
      guard let self, call != nil else { return }
      speaker = track
      track.isEnabled = heardInput && !reading
    }
  }

  nonisolated func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCSignalingState) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  nonisolated func peerConnectionShouldNegotiate(_ pc: RTCPeerConnection) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCIceConnectionState) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCIceGatheringState) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
}
