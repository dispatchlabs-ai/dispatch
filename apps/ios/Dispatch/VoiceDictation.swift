import Accelerate
import AVFoundation
import SwiftUI

/// Dictation capture bound to the target chat so switching layouts or chats mid-finish
/// appends to the originating draft rather than dropping text.
@MainActor final class VoiceDictation: ObservableObject {
  enum Phase { case idle, authorizing, starting, recording, finishing }

  @Published private(set) var phase: Phase = .idle
  private(set) var keepAudio = false
  let waveform = VoiceWaveform()
  @Published var error: String?

  private static weak var activeOwner: VoiceDictation?
  private var recordingID: UUID?
  private var engine: AVAudioEngine?
  private var listening: Task<Void, Never>?
  private var finishInput: (() -> Void)?
  private var sendWhenFinal = false
  private var chatId: String?
  private var observers: [NSObjectProtocol] = []
  private var timeout: Task<Void, Never>?
  private var completion: ((String, Data?, Bool) -> Void)?

  var isActive: Bool { phase != .idle }

  func submitting(to id: String) -> Bool {
    phase == .finishing && sendWhenFinal && chatId == id
  }

  func start(
    in chatId: String, context: [String], liveToken: @escaping @MainActor ([String]) async throws -> String,
    keepAudio: Bool, completion: @escaping (String, Data?, Bool) -> Void
  ) {
    guard phase == .idle else { return }
    Self.activeOwner?.stop()
    Self.activeOwner = self
    let id = UUID()
    recordingID = id
    self.chatId = chatId
    self.completion = completion
    self.keepAudio = keepAudio
    waveform.reset()
    sendWhenFinal = false
    error = nil
    phase = .authorizing
    listening = Task {
      let mic: Bool
      if AVAudioApplication.shared.recordPermission == .granted {
        mic = true
      } else {
        mic = await AVAudioApplication.requestRecordPermission()
      }
      guard recordingID == id else { return }
      guard mic else {
        end(error: "Allow microphone access for Dispatch in Settings to dictate.")
        return
      }
      let live = LiveTranscriber(keepAudio: keepAudio)
      do {
        try beginListening(id, live: live)
        finishInput = live.finish
        let token = try await liveToken(context)
        guard recordingID == id else { return }
        let text = try await live.transcribe(token: token) { partial in
          guard self.recordingID == id else { return }
          self.waveform.preview = partial
          if self.sendWhenFinal { self.objectWillChange.send() }
        }
        guard recordingID == id else { return }
        if keepAudio && live.recording?.isEmpty != false {
          end(error: "Couldn’t attach audio. Review the text before sending.", text: text)
        } else {
          end(error: nil, text: text, recording: live.recording)
        }
      } catch {
        guard recordingID == id else { return }
        end(error: error.localizedDescription)
      }
    }
  }

  private func beginListening(_ id: UUID, live: LiveTranscriber) throws {
    let session = AVAudioSession.sharedInstance()
    var options: AVAudioSession.CategoryOptions = .allowBluetoothHFP
    if #available(iOS 26, *) { options.insert(.bluetoothHighQualityRecording) }
    try session.setCategory(.record, mode: .default, options: options)
    try session.setActive(true)
    let audio = AVAudioEngine()
    self.engine = audio
    let input = audio.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw DispatchFailure(message: "Microphone input is unavailable.")
    }
    let tap = try live.audioTap(from: format)
    let metered = Self.meteredTap(tap) { [weak self] level in
      guard let self, self.recordingID == id else { return }
      if self.phase == .starting { self.phase = .recording }
      if self.phase == .recording { self.waveform.append(level) }
    }
    phase = .starting
    input.installTap(onBus: 0, bufferSize: 1024, format: format, block: metered)

    func finishOn(_ name: Notification.Name, from object: AnyObject?) {
      let token = NotificationCenter.default.addObserver(forName: name, object: object, queue: .main)
      { [weak self] _ in
        Task { @MainActor in
          guard self?.recordingID == id else { return }
          self?.stop()
        }
      }
      observers.append(token)
    }
    finishOn(AVAudioSession.interruptionNotification, from: session)
    finishOn(.AVAudioEngineConfigurationChange, from: audio)
    finishOn(AVAudioSession.mediaServicesWereResetNotification, from: nil)

    audio.prepare()
    try audio.start()
  }

  private nonisolated static func meteredTap(
    _ tap: @escaping AVAudioNodeTapBlock, update: @escaping @MainActor @Sendable (Float) -> Void
  ) -> AVAudioNodeTapBlock {
    { buffer, time in
      tap(buffer, time)
      guard buffer.frameLength > 0 else { return }
      var rms: Float = 0
      if let samples = buffer.floatChannelData?[0] {
        vDSP_rmsqv(samples, 1, &rms, vDSP_Length(buffer.frameLength))
      }
      Task { @MainActor in update(rms) }
    }
  }

  func stop(send: Bool = false) {
    sendWhenFinal = send && phase == .recording
    switch phase {
    case .idle, .finishing: return
    case .authorizing, .starting: cancel()
    case .recording:
      phase = .finishing
      releaseAudio()
      let id = recordingID
      timeout = Task { [weak self] in
        try? await Task.sleep(for: .seconds(20))
        guard !Task.isCancelled, let self, self.recordingID == id else { return }
        self.end(error: "Dictation timed out. Check the draft before sending.")
      }
    }
  }

  func cancel() {
    sendWhenFinal = false
    end(error: nil)
  }

  private func releaseAudio() {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers.removeAll()
    if let engine {
      engine.stop()
      if phase != .authorizing { engine.inputNode.removeTap(onBus: 0) }
      self.engine = nil
    }
    finishInput?()
    finishInput = nil
    if Self.activeOwner === self {
      Self.activeOwner = nil
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }

  private func end(error: String?, text: String? = nil, recording: Data? = nil) {
    guard phase != .idle else { return }
    let transcript = text ?? (error == nil ? "" : waveform.preview)
    recordingID = nil
    chatId = nil
    timeout?.cancel()
    timeout = nil
    listening?.cancel()
    releaseAudio()
    listening = nil
    phase = .idle
    self.error = error
    let finish = completion
    completion = nil
    finish?(transcript, recording, sendWhenFinal && error == nil)
  }
}

/// Keep level changes local to the meter, out of the conversation's view updates.
@MainActor final class VoiceWaveform: ObservableObject {
  @Published private(set) var levels: [CGFloat] = []

  @Published var preview = ""

  func reset() {
    levels = []
    preview = ""
  }

  func append(_ rms: Float) {
    let decibels = 20 * log10(max(rms, 0.0001))
    levels.append(CGFloat(min(1, max(0, (decibels + 54) / 52))))
    if levels.count > 160 { levels.removeFirst() }
  }
}

private struct RecordingWaveform: View {
  @ObservedObject var waveform: VoiceWaveform
  @State private var showText = false

  var body: some View {
    Button { showText.toggle() } label: {
      Group {
        if showText {
          Text(waveform.preview.isEmpty ? "Listening…" : waveform.preview)
            .lineLimit(2).truncationMode(.head)
            .font(.subheadline)
        } else {
          bars
        }
      }
      .frame(maxWidth: .infinity, minHeight: 44)
      .contentShape(Rectangle())
    }
    .accessibilityLabel(showText ? "Show recording waveform" : "Show live transcript")
    .accessibilityValue(showText ? waveform.preview : "Recording")
  }

  private var bars: some View {
    let levels = waveform.levels
    return Canvas { context, size in
      let count = max(1, Int(size.width / 5))
      let spacing = size.width / CGFloat(count)
      var bars = Path()
      for i in 0..<count {
        let index = levels.count - count + i
        let level = index < 0 ? 0 : levels[index]
        let height = 3 + level * (size.height - 3)
        let x = (CGFloat(i) + 0.5) * spacing
        bars.move(to: CGPoint(x: x, y: (size.height - height) / 2))
        bars.addLine(to: CGPoint(x: x, y: (size.height + height) / 2))
      }
      context.stroke(bars, with: .color(.secondary), style: StrokeStyle(lineWidth: 2, lineCap: .round))
    }
    .frame(height: 24)
  }
}

struct VoiceRecordingBar: View {
  @ObservedObject var voice: VoiceDictation
  let canSend: Bool

  var body: some View {
    if voice.isActive {
      HStack(spacing: 2) {
        Button(action: voice.cancel) {
          Image(systemName: "xmark").font(.body.weight(.medium))
            .frame(width: 34, height: 34)
            .background(Color(.tertiarySystemFill), in: Circle())
            .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .accessibilityLabel("Cancel dictation")

        if voice.phase == .recording {
          VStack(spacing: 0) {
            RecordingWaveform(waveform: voice.waveform)
            Text(voice.keepAudio ? "OpenAI · Sends audio" : "OpenAI")
              .font(.caption2).foregroundStyle(.secondary)
          }
          .padding(.horizontal, 6)
          Button { voice.stop() } label: {
            Image(systemName: "stop.fill").font(.system(size: 13))
              .frame(width: 34, height: 34)
              .background(Color(.tertiarySystemFill), in: Circle())
              .frame(width: 44, height: 44).contentShape(Rectangle())
          }
          .accessibilityLabel("Stop and review dictation")
          .accessibilityIdentifier("dictation-stop")

          Button { voice.stop(send: true) } label: {
            Image(systemName: "arrow.up").font(.body.weight(.semibold))
              .frame(width: 36, height: 36)
              .foregroundStyle(canSend ? Color.white : Color.secondary)
              .background(canSend ? Color.accentColor : Color(.tertiarySystemFill), in: Circle())
              .frame(width: 44, height: 44).contentShape(Rectangle())
          }
          .disabled(!canSend)
          .accessibilityLabel("Transcribe and send message")
          .accessibilityIdentifier("dictation-send")
        } else {
          ProgressView().controlSize(.small).padding(.horizontal, 8)
          Text(voice.phase == .finishing ? "Transcribing…" : "Preparing mic…")
            .font(.subheadline).foregroundStyle(.secondary)
          Spacer(minLength: 0)
        }
      }
      .buttonStyle(.plain)
      .modifier(ComposerBackground())
      .accessibilityIdentifier("voice-recording-bar")
    }
    if let error = voice.error {
      HStack(spacing: 8) {
        Label(error, systemImage: "mic.slash").font(.caption)
        Spacer()
        Button("Dismiss") { voice.error = nil }.font(.caption.weight(.medium))
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
    }
  }
}
