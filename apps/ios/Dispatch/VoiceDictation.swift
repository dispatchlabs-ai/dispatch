import AVFoundation
import Speech
import SwiftUI

/// Dictation capture bound to the target chat so switching layouts or chats mid-finish
/// appends to the originating draft rather than dropping text.
@MainActor final class VoiceDictation: ObservableObject {
  enum Phase { case idle, authorizing, recording, finishing }

  @Published private(set) var phase: Phase = .idle
  @Published private(set) var transcript = ""
  @Published private(set) var startedAt = Date.now
  @Published var error: String?

  private static weak var activeOwner: VoiceDictation?
  private var handsFree = false
  private var pause: Task<Void, Never>?
  private var recordingID: UUID?
  private var engine: AVAudioEngine?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var recognizer: SFSpeechRecognizer?
  private var recognition: SFSpeechRecognitionTask?
  private var observers: [NSObjectProtocol] = []
  private var timeout: Task<Void, Never>?
  private var completion: ((String) -> Void)?

  var isActive: Bool { phase != .idle }

  func start(handsFree: Bool = false, completion: @escaping (String) -> Void) {
    guard phase == .idle else { return }
    Self.activeOwner?.stop()
    Self.activeOwner = self
    let id = UUID()
    recordingID = id
    self.handsFree = handsFree
    self.completion = completion
    transcript = ""
    error = nil
    phase = .authorizing
    Task {
      let mic = await AVAudioApplication.requestRecordPermission()
      guard recordingID == id else { return }
      guard mic else {
        end(error: "Allow microphone access for Dispatch in Settings to dictate.")
        return
      }
      let authorization = await Self.speechPermission()
      guard recordingID == id else { return }
      guard authorization == .authorized else {
        end(error: "Allow Speech Recognition for Dispatch in Settings to dictate.")
        return
      }
      do { try beginListening(id) } catch { end(error: error.localizedDescription) }
    }
  }

  private nonisolated static func speechPermission() async -> SFSpeechRecognizerAuthorizationStatus {
    await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
    }
  }

  private func beginListening(_ id: UUID) throws {
    guard let recognizer = SFSpeechRecognizer(locale: .current), recognizer.isAvailable else {
      end(error: "Speech recognition is unavailable for the current language.")
      return
    }
    self.recognizer = recognizer
    let session = AVAudioSession.sharedInstance()
    if !handsFree {
      try session.setCategory(.record, mode: .measurement, options: .allowBluetoothHFP)
      try session.setActive(true)
    }
    let audio = AVAudioEngine()
    self.engine = audio
    let input = audio.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      end(error: "Microphone input is unavailable.")
      return
    }
    let request = SFSpeechAudioBufferRecognitionRequest()
    if handsFree {
      guard recognizer.supportsOnDeviceRecognition else {
        end(error: "iPhone Voice needs on-device speech recognition for this language.")
        return
      }
      request.requiresOnDeviceRecognition = true
    }
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    self.request = request
    input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.audioTap(request))

    func finishOn(_ name: Notification.Name, from object: AnyObject?) {
      let token = NotificationCenter.default.addObserver(forName: name, object: object, queue: .main)
      { [weak self] _ in
        Task { @MainActor in
          guard self?.recordingID == id else { return }
          if self?.handsFree == true {
            self?.transcript = ""
            self?.end(error: "Voice was interrupted. Reopen the call to continue.")
          } else { self?.stop() }
        }
      }
      observers.append(token)
    }
    finishOn(AVAudioSession.interruptionNotification, from: session)
    finishOn(.AVAudioEngineConfigurationChange, from: audio)
    finishOn(AVAudioSession.mediaServicesWereResetNotification, from: nil)

    recognition = recognizer.recognitionTask(
      with: request,
      resultHandler: Self.resultHandler { [weak self] text, final, failure in
        guard let self, self.recordingID == id else { return }
        if let text, !text.isEmpty, text != self.transcript {
          self.transcript = text
          if self.handsFree {
            self.pause?.cancel()
            self.pause = Task { [weak self] in
              do { try await Task.sleep(for: .milliseconds(1650)) } catch { return }
              if self?.recordingID == id { self?.stop() }
            }
          }
        }
        if final || failure != nil {
          self.end(error: self.transcript.isEmpty ? (failure ?? "No speech recognized.") : nil)
        }
      })
    audio.prepare()
    try audio.start()
    phase = .recording
    startedAt = .now
  }

  private nonisolated static func audioTap(_ request: SFSpeechAudioBufferRecognitionRequest)
    -> AVAudioNodeTapBlock
  {
    { buffer, _ in request.append(buffer) }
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

  func stop() {
    switch phase {
    case .idle, .finishing: return
    case .authorizing: cancel()
    case .recording:
      phase = .finishing
      releaseAudio()
      let id = recordingID
      timeout = Task { [weak self] in
        try? await Task.sleep(for: .seconds(3))
        guard !Task.isCancelled, let self, self.recordingID == id else { return }
        self.end(error: self.transcript.isEmpty ? "No speech recognized." : nil)
      }
    }
  }

  func cancel() {
    transcript = ""
    end(error: nil)
  }

  private func releaseAudio() {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers.removeAll()
    if let engine {
      engine.stop()
      if request != nil { engine.inputNode.removeTap(onBus: 0) }
      self.engine = nil
    }
    request?.endAudio()
    request = nil
    if Self.activeOwner === self {
      Self.activeOwner = nil
      if !handsFree, recognizer != nil {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
      }
    }
  }

  private func end(error: String?) {
    guard phase != .idle else { return }
    pause?.cancel()
    recordingID = nil
    timeout?.cancel()
    timeout = nil
    releaseAudio()
    recognition?.cancel()
    recognition = nil
    recognizer = nil
    phase = .idle
    self.error = error
    let finish = completion
    completion = nil
    finish?(transcript)
  }
}

struct VoiceRecordingBar: View {
  @ObservedObject var voice: VoiceDictation

  var body: some View {
    if voice.phase != .idle {
      HStack(spacing: 10) {
        Button {
          voice.cancel()
        } label: {
          Image(systemName: "xmark").frame(width: 44, height: 44)
        }
        .accessibilityLabel("Cancel dictation")

        Image(systemName: "waveform")
          .foregroundStyle(.tint)
          .symbolEffect(.variableColor.iterative, isActive: voice.phase == .recording)
          .accessibilityHidden(true)

        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(
              voice.phase == .recording
                ? "Listening"
                : voice.phase == .authorizing ? "Preparing mic…" : "Finishing…")
            if voice.phase == .recording {
              Text(voice.startedAt, style: .timer).monospacedDigit().foregroundStyle(.secondary)
            }
          }
          .font(.caption.weight(.semibold))
          if !voice.transcript.isEmpty {
            Text(voice.transcript).font(.caption).foregroundStyle(.secondary).lineLimit(2)
          }
        }
        Spacer(minLength: 0)
        if voice.phase == .recording {
          Button {
            voice.stop()
          } label: {
            Image(systemName: "checkmark.circle.fill")
              .font(.title3)
              .frame(width: 44, height: 44)
          }
          .accessibilityLabel("Insert dictated text")
        }
      }
      .buttonStyle(.borderless)
      .padding(.horizontal, 4)
      .padding(.vertical, 2)
      .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 24))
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
