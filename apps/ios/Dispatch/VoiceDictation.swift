import Accelerate
import AVFoundation
import Speech
import SwiftUI

/// Dictation capture bound to the target chat so switching layouts or chats mid-finish
/// appends to the originating draft rather than dropping text.
@MainActor final class VoiceDictation: ObservableObject {
  enum Phase { case idle, authorizing, downloading, starting, recording, finishing }

  @Published private(set) var phase: Phase = .idle
  private var transcript = ""
  private(set) var liveMic = false
  private(set) var keepAudio = false
  let waveform = VoiceWaveform()
  @Published var error: String?

  private static weak var activeOwner: VoiceDictation?
  private var recordingID: UUID?
  private var engine: AVAudioEngine?
  private var listening: Task<Void, Never>?
  private var finishInput: (() -> Void)?
  private var sendWhenFinal = false
  private var recognizer: SFSpeechRecognizer?
  private var recognition: SFSpeechRecognitionTask?
  private var observers: [NSObjectProtocol] = []
  private var timeout: Task<Void, Never>?
  private var completion: ((String, Data?, Bool) -> Void)?

  var isActive: Bool { phase != .idle }

  func start(
    context: [String], liveToken: (@MainActor ([String]) async throws -> String)?,
    keepAudio: Bool, completion: @escaping (String, Data?, Bool) -> Void
  ) {
    guard phase == .idle else { return }
    Self.activeOwner?.stop()
    Self.activeOwner = self
    let id = UUID()
    recordingID = id
    self.completion = completion
    liveMic = liveToken != nil
    self.keepAudio = liveMic && keepAudio
    transcript = ""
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
      if let liveToken {
        let live = LiveTranscriber(keepAudio: self.keepAudio)
        do {
          try beginListening(id, makeTap: live.audioTap)
          finishInput = live.finish
          let token = try await liveToken(context)
          guard recordingID == id else { return }
          let text = try await live.transcribe(token: token) { partial in
            guard self.recordingID == id else { return }
            self.waveform.preview = partial
          }
          guard recordingID == id else { return }
          transcript = text
          if self.keepAudio && live.recording?.isEmpty != false {
            self.waveform.preview = text
            end(error: "Couldn’t attach audio. Review the text before sending.")
          } else {
            end(error: nil, recording: live.recording)
          }
        } catch {
          guard recordingID == id else { return }
          end(error: error.localizedDescription)
        }
        return
      }
      if #available(iOS 26, *),
        let transcriber = try? await MessageTranscriber.prepare(context: context, downloading: {
          if self.recordingID == id { self.phase = .downloading }
        })
      {
        guard recordingID == id else { return }
        do {
          try beginListening(id, makeTap: transcriber.audioTap)
          finishInput = transcriber.finish
          try await transcriber.transcribe { segment, final in
            guard self.recordingID == id else { return }
            self.waveform.preview = self.transcript + segment
            if final { self.transcript += segment }
          }
          guard recordingID == id else { return }
          end(error: transcript.isEmpty ? "No speech recognized." : nil)
        } catch {
          guard recordingID == id else { return }
          end(error: error.localizedDescription)
        }
        return
      }
      guard recordingID == id else { return }
      phase = .authorizing
      let authorization = await Self.speechPermission()
      guard recordingID == id else { return }
      guard authorization == .authorized else {
        end(error: "Allow Speech Recognition for Dispatch in Settings to dictate.")
        return
      }
      do { try beginRecognition(id, context: context) } catch { end(error: error.localizedDescription) }
    }
  }

  private nonisolated static func speechPermission() async -> SFSpeechRecognizerAuthorizationStatus {
    await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
    }
  }

  private func beginListening(
    _ id: UUID, makeTap: (AVAudioFormat) throws -> AVAudioNodeTapBlock
  ) throws {
    phase = .authorizing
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
    let tap = try makeTap(format)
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

  private func beginRecognition(_ id: UUID, context: [String]) throws {
    guard let recognizer = SFSpeechRecognizer(locale: .current), recognizer.isAvailable else {
      end(error: "Speech recognition is unavailable for the current language.")
      return
    }
    self.recognizer = recognizer
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.taskHint = .dictation
    request.contextualStrings = context
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    try beginListening(id) { _ in Self.audioTap(request) }
    finishInput = request.endAudio
    recognition = recognizer.recognitionTask(
      with: request,
      resultHandler: Self.resultHandler { [weak self] text, final, failure in
        guard let self, self.recordingID == id else { return }
        if let text, !text.isEmpty {
          self.transcript = text
          self.waveform.preview = text
        }
        if let failure {
          self.end(error: failure)
        } else if final {
          self.end(error: text?.isEmpty == false ? nil : "No speech recognized.")
        }
      })
  }

  private nonisolated static func audioTap(_ request: SFSpeechAudioBufferRecognitionRequest)
    -> AVAudioNodeTapBlock
  {
    { buffer, _ in request.append(buffer) }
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

  private nonisolated static func resultHandler(
    _ update: @escaping @MainActor @Sendable (String?, Bool, String?) -> Void
  ) -> @Sendable (SFSpeechRecognitionResult?, Error?) -> Void {
    { result, error in
      let text = result?.bestTranscription.formattedString
      let final = result?.isFinal ?? false
      let failure = (error as NSError?)?.code == 1110 ? "No speech recognized." : error?.localizedDescription
      Task { @MainActor in update(text, final, failure) }
    }
  }

  func stop(send: Bool = false) {
    sendWhenFinal = send && phase == .recording
    switch phase {
    case .idle, .finishing: return
    case .authorizing, .downloading, .starting: cancel()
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
    transcript = ""
    end(error: nil)
  }

  private func releaseAudio() {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers.removeAll()
    if let engine {
      engine.stop()
      if phase != .authorizing && phase != .downloading { engine.inputNode.removeTap(onBus: 0) }
      self.engine = nil
      if Self.activeOwner === self {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
      }
    }
    finishInput?()
    finishInput = nil
    if Self.activeOwner === self { Self.activeOwner = nil }
  }

  private func end(error: String?, recording: Data? = nil) {
    guard phase != .idle else { return }
    if error != nil && !waveform.preview.isEmpty { transcript = waveform.preview }
    recordingID = nil
    timeout?.cancel()
    timeout = nil
    listening?.cancel()
    releaseAudio()
    listening = nil
    recognition?.cancel()
    recognition = nil
    recognizer = nil
    phase = .idle
    self.error = error
    let finish = completion
    completion = nil
    finish?(transcript, recording, sendWhenFinal && error == nil)
  }
}

/// Use finalized segments so pauses and corrections stay part of the same message.
@available(iOS 26, *)
private final class MessageTranscriber {
  private let module: SpeechTranscriber
  private let analyzer: SpeechAnalyzer
  private let format: AVAudioFormat
  private let input = AsyncThrowingStream<AnalyzerInput, Error>.makeStream()

  private init(module: SpeechTranscriber, format: AVAudioFormat) {
    self.module = module
    self.format = format
    analyzer = SpeechAnalyzer(modules: [module])
  }

  static func prepare(
    context: [String], downloading: @MainActor () -> Void
  ) async throws -> MessageTranscriber? {
    guard SpeechTranscriber.isAvailable,
      let locale = await SpeechTranscriber.supportedLocale(equivalentTo: .current)
    else { return nil }
    let module = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
    if let assets = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
      try Task.checkCancellation()
      await downloading()
      try await assets.downloadAndInstall()
    }
    try Task.checkCancellation()
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module])
    else { return nil }
    let transcriber = MessageTranscriber(module: module, format: format)
    let hints = AnalysisContext()
    hints.contextualStrings[.general] = context
    try await transcriber.analyzer.setContext(hints)
    try await transcriber.analyzer.prepareToAnalyze(in: format)
    return transcriber
  }

  func audioTap(from source: AVAudioFormat) throws -> AVAudioNodeTapBlock {
    let continuation = input.continuation
    return try convertedTap(from: source, to: format) { buffer in
      continuation.yield(AnalyzerInput(buffer: buffer))
    } failure: { continuation.finish(throwing: $0) }
  }

  func finish() {
    input.continuation.finish()
  }

  func transcribe(_ segment: @escaping @MainActor (String, Bool) -> Void) async throws {
    try await withTaskCancellationHandler {
      async let results: Void = readResults(segment)
      do {
        if let lastSample = try await analyzer.analyzeSequence(input.stream) {
          try await analyzer.finalizeAndFinish(through: lastSample)
        } else {
          await analyzer.cancelAndFinishNow()
        }
        try await results
      } catch {
        await analyzer.cancelAndFinishNow()
        throw error
      }
    } onCancel: {
      self.finish()
      Task { await self.analyzer.cancelAndFinishNow() }
    }
  }

  private func readResults(_ segment: @MainActor (String, Bool) -> Void) async throws {
    for try await result in module.results {
      await segment(String(result.text.characters), result.isFinal)
    }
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

  private var status: String {
    switch voice.phase {
    case .downloading: "Downloading speech model…"
    case .finishing: "Transcribing…"
    default: "Preparing mic…"
    }
  }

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
            Text(voice.keepAudio ? "OpenAI · Sends audio" : voice.liveMic ? "OpenAI" : "Apple")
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
          Text(status)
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
