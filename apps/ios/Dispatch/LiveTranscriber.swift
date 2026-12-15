import AVFoundation
import Foundation

/// One recording is one manually committed turn, even across pauses.
final class LiveTranscriber {
  private let keepAudio: Bool
  private(set) var recording: Data?

  init(keepAudio: Bool) {
    self.keepAudio = keepAudio
  }

  // Keep the opening words while the host issues a token. Fail on overflow to avoid sending a gap.
  private let input = AsyncThrowingStream<AVAudioPCMBuffer, Error>.makeStream(bufferingPolicy: .bufferingOldest(240))

  func audioTap(from source: AVAudioFormat) throws -> AVAudioNodeTapBlock {
    guard let format = AVAudioFormat(
      commonFormat: .pcmFormatInt16, sampleRate: 24_000, channels: 1, interleaved: false
    ) else { throw DispatchFailure(message: "Unsupported dictation format.") }

    let continuation = input.continuation
    return try convertedTap(from: source, to: format) { buffer in
      if case .dropped = continuation.yield(buffer) {
        continuation.finish(throwing: DispatchFailure(message: "Dictation connection is too slow."))
      }
    } failure: { continuation.finish(throwing: $0) }
  }

  func finish() {
    input.continuation.finish()
  }

  func transcribe(token: String, preview: @escaping @MainActor (String) -> Void) async throws -> String {
    let url = URL(string: "wss://api.openai.com/v1/realtime?intent=transcription")!
    var request = URLRequest(url: url, timeoutInterval: 12)
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    let socket = URLSession.shared.webSocketTask(with: request)
    return try await withTaskCancellationHandler {
      try Task.checkCancellation()
      socket.resume()
      return try await withThrowingTaskGroup(of: String?.self) { group in
        defer {
          group.cancelAll()
          socket.cancel(with: .normalClosure, reason: nil)
        }
        let hello = try await receive(socket)
        guard hello.type == "session.created",
          hello.session?.audio.input.transcription?.model == "gpt-live-transcribe"
        else { throw DispatchFailure(message: "Couldn’t start GPT-Live-Transcribe.") }

        group.addTask {
          try await self.stream(to: socket)
          return nil
        }
        group.addTask { try await self.readTranscript(from: socket, preview: preview) }
        var transcript: String?
        for try await value in group {
          if let value { transcript = value }
        }
        guard let transcript, !transcript.isEmpty else {
          throw DispatchFailure(message: "No speech recognized.")
        }
        return transcript
      }
    } onCancel: {
      socket.cancel(with: .goingAway, reason: nil)
    }
  }

  private func stream(to socket: URLSessionWebSocketTask) async throws {
    // Encode the same samples off the microphone thread. A failed copy must not lose the text.
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".m4a")
    var file: AVAudioFile?
    defer {
      file?.close()
      if keepAudio { try? FileManager.default.removeItem(at: url) }
    }
    var hasAudio = false
    for try await buffer in input.stream {
      try Task.checkCancellation()
      guard let samples = buffer.int16ChannelData?[0] else {
        throw DispatchFailure(message: "Couldn’t read microphone audio.")
      }
      if keepAudio && !hasAudio {
        file = try? AVAudioFile(forWriting: url, settings: [
          AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 24_000,
          AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 48_000
        ], commonFormat: .pcmFormatInt16, interleaved: false)
      }
      do { try file?.write(from: buffer) } catch { file = nil }
      let chunk = Data(bytes: samples, count: Int(buffer.frameLength) * 2)
      hasAudio = true
      try await socket.send(.string(#"{"type":"input_audio_buffer.append","audio":"\#(chunk.base64EncodedString())"}"#))
    }
    try Task.checkCancellation()
    guard hasAudio else { throw DispatchFailure(message: "No speech recognized.") }
    try await socket.send(.string(#"{"type":"input_audio_buffer.commit"}"#))
    if let output = file {
      output.close()
      file = nil
      recording = try? Data(contentsOf: url)
    }
  }

  private struct Event: Decodable {
    struct Session: Decodable {
      struct Audio: Decodable {
        struct Input: Decodable {
          struct Transcription: Decodable { let model: String }
          let transcription: Transcription?
        }
        let input: Input
      }
      let audio: Audio
    }
    let type: String
    let session: Session?
    let item_id: String?
    let delta: String?
    let transcript: String?
  }

  private func receive(_ socket: URLSessionWebSocketTask) async throws -> Event {
    let data: Data
    switch try await socket.receive() {
    case .data(let bytes): data = bytes
    case .string(let text): data = Data(text.utf8)
    @unknown default: throw DispatchFailure(message: "Unexpected dictation response.")
    }
    let event = try JSONDecoder().decode(Event.self, from: data)
    if event.type == "error" || event.type == "conversation.item.input_audio_transcription.failed" {
      throw DispatchFailure(message: "OpenAI couldn’t finish dictation. Check the draft before sending.")
    }
    return event
  }

  private func readTranscript(
    from socket: URLSessionWebSocketTask, preview: @MainActor (String) -> Void
  ) async throws -> String {
    var committed: String?
    var completed: Event?
    var partial = ""
    while true {
      let event = try await receive(socket)
      switch event.type {
      case "input_audio_buffer.committed": committed = event.item_id
      case "conversation.item.input_audio_transcription.delta":
        partial += event.delta ?? ""
        await preview(partial)
      case "conversation.item.input_audio_transcription.completed": completed = event
      default: continue
      }
      if let committed, completed?.item_id == committed {
        return completed?.transcript?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      }
    }
  }
}

private func convertedTap(
  from source: AVAudioFormat, to format: AVAudioFormat,
  receive: @escaping (AVAudioPCMBuffer) -> Void, failure: @escaping (Error) -> Void
) throws -> AVAudioNodeTapBlock {
  guard let converter = AVAudioConverter(from: source, to: format) else {
    throw DispatchFailure(message: "Unsupported microphone format.")
  }
  converter.primeMethod = .none
  let scale = format.sampleRate / source.sampleRate
  return { buffer, _ in
    let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * scale))
    guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else {
      failure(DispatchFailure(message: "Couldn’t process microphone audio."))
      return
    }
    var supplied = false
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, state in
      guard !supplied else {
        state.pointee = .noDataNow
        return nil
      }
      supplied = true
      state.pointee = .haveData
      return buffer
    }
    if status == .error {
      failure(error ?? DispatchFailure(message: "Couldn’t convert microphone audio."))
    } else if output.frameLength > 0 {
      receive(output)
    }
  }
}
