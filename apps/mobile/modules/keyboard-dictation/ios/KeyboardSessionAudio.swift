import AVFoundation
import Foundation

/// The microphone: the engine behind a session, what it hears, and what interrupts it.
extension KeyboardDictationSession {
  static func recordingAllowed() -> Bool {
    AVAudioApplication.shared.recordPermission == .granted
  }

  func startEngine() throws {
    let session = AVAudioSession.sharedInstance()
    if preferredMicrophone == "system" {
      try session.setCategory(
        .playAndRecord, mode: .default,
        options: [.mixWithOthers, .allowBluetoothHFP, .allowBluetoothA2DP, .defaultToSpeaker]
      )
      try? session.setPreferredInput(nil)
    } else {
      // Mixed with what else plays, from the phone's own microphone, so music
      // in headphones keeps playing and a headset never switches to call audio.
      try session.setCategory(
        .playAndRecord, mode: .default,
        options: [.mixWithOthers, .allowBluetoothA2DP, .defaultToSpeaker]
      )
      if let builtIn = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
        try? session.setPreferredInput(builtIn)
      }
    }
    try session.setActive(true)
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw KeyboardDictationError.noInput
    }
    input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, _ in
      self?.receive(buffer)
    }
    engine.prepare()
    try engine.start()
    self.engine = engine
    self.format = format
    observeAudio(engine: engine)
  }

  /// Leaves the audio session active unless asked, so a restart in the
  /// background may still record: iOS lets an app start recording there
  /// only while its session stays active.
  func stopEngine(deactivate: Bool) {
    for observer in observers {
      NotificationCenter.default.removeObserver(observer)
    }
    observers = []
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
    format = nil
    if deactivate {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }

  /// On the audio thread: writes the buffer while a dictation records.
  private func receive(_ buffer: AVAudioPCMBuffer) {
    guard buffer.frameLength > 0 else { return }
    let now = KeyboardDictationBridge.now()
    let result = writerLock.withLock { write(buffer, at: now) }
    if let jobId = result.failed {
      queue.async { [weak self] in self?.startFailed(jobId: jobId) }
    } else if result.wasCut {
      queue.async { [weak self] in self?.handOverCut() }
    } else if result.publishLevel {
      queue.async { [weak self] in
        guard let self, self.active, self.audioState.phase == .recording else { return }
        self.publish(notify: true)
      }
    }
  }

  /// What a buffer calls for once the lock is released.
  private struct Heard {
    var wasCut = false
    var publishLevel = false
    /// The dictation whose first buffer could not be written.
    var failed: String?
  }

  /// Under `writerLock`.
  private func write(_ buffer: AVAudioPCMBuffer, at now: Int64) -> Heard {
    guard let current = writer else {
      return Heard()
    }
    if let decibels = KeyboardCaptureWriter.level(of: buffer) {
      let clamped = min(max((decibels + 55) / 47, 0), 1)
      latestAudioLevel = latestAudioLevel * 0.45 + clamped * 0.55
    }
    let pieces = current.append(buffer)
    if firstAudioAt == nil {
      guard current.hasFrames else {
        writer = nil
        return Heard(failed: current.jobId)
      }
      firstAudioAt = now
    }
    if pieces.contains(where: \.last) {
      writer = nil
    }
    cut.append(contentsOf: pieces)
    let shouldPublishLevel =
      pieces.isEmpty && now - lastLevelPublishAt >= Self.levelPublishIntervalMs
    if shouldPublishLevel {
      lastLevelPublishAt = now
    }
    return Heard(wasCut: !pieces.isEmpty, publishLevel: shouldPublishLevel)
  }

  /// On the queue: hands over what the audio thread cut, unless a stop
  /// already took it along.
  private func handOverCut() {
    let pieces = writerLock.withLock { () -> [KeyboardCapturePiece] in
      let pieces = cut
      cut = []
      return pieces
    }
    if !pieces.isEmpty {
      handOver(pieces)
    }
  }

  private func observeAudio(engine: AVAudioEngine) {
    let center = NotificationCenter.default
    observers = [
      center.addObserver(
        forName: AVAudioSession.interruptionNotification, object: nil, queue: nil
      ) { [weak self] notification in
        let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        let options = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt
        self?.queue.async {
          self?.interrupted(
            type: raw.flatMap(AVAudioSession.InterruptionType.init(rawValue:)),
            resume: options
              .map { AVAudioSession.InterruptionOptions(rawValue: $0).contains(.shouldResume) }
              ?? false
          )
        }
      },
      // A new route (headphones in or out) stops the engine and may change
      // the input's format, so it starts again from the top.
      center.addObserver(
        forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
      ) { [weak self] _ in
        self?.queue.async { self?.restart() }
      },
    ]
  }

  /// A call or Siri takes the microphone: a recording that holds words is
  /// kept and transcribed, a mere tap is dropped, and the session goes on
  /// afterwards when iOS says it may.
  private func interrupted(type: AVAudioSession.InterruptionType?, resume: Bool) {
    guard active else {
      return
    }
    switch type {
    case .began:
      guard let jobId = captureJobId else { return }
      let began = writerLock.withLock { firstAudioAt }
      if let began, KeyboardDictationBridge.now() - began >= Self.shortestKeptMs {
        _ = finishCapture(jobId: jobId)
      } else {
        _ = dropCapture(jobId: jobId)
      }
    case .ended:
      let resumed = resume && (try? AVAudioSession.sharedInstance().setActive(true)) != nil
        && (try? engine?.start()) != nil
      if resumed {
        publish(notify: true)
      } else {
        endSession()
      }
    default:
      break
    }
  }

  func restart() {
    guard active else {
      return
    }
    if let jobId = captureJobId {
      _ = finishCapture(jobId: jobId)
      guard active else { return }
    }
    stopEngine(deactivate: false)
    do {
      try startEngine()
      publish(notify: true)
    } catch {
      endSession()
    }
  }
}
