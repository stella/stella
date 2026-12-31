import AVFoundation
import Foundation

enum KeyboardSessionStart: String {
  case started
  case denied
  case failed
}

/// The keyboard's microphone, kept open by the app. While the session runs,
/// the audio engine listens and drops what it hears, which keeps the app
/// running in the background, so a tap on the keyboard's microphone starts
/// a recording at once. Only between a start and a stop is audio written,
/// to pieces cut at pauses; each piece goes to JavaScript, which transcribes
/// it through stella and hands the text back. A session with nothing under
/// way closes when its warm time runs out.
///
/// Everything but the audio callback runs on `queue`; the callback and the
/// writer it feeds share `writerLock`.
final class KeyboardDictationSession {
  static let shared = KeyboardDictationSession()

  /// Pieces are waiting in `takeCaptures`.
  var onCapture: (() -> Void)?
  /// The session's state changed.
  var onStatus: (() -> Void)?

  /// A session started for one dictation stays this long before it starts.
  private static let oneShotGraceMs: Int64 = 30000
  /// A command older than this is not acted on.
  static let staleCommandMs: Int64 = 30000
  /// An interrupted recording shorter than this held no words.
  static let shortestKeptMs: Int64 = 300
  /// A running audio engine does not guarantee that its input tap fires.
  static let firstAudioTimeout: DispatchTimeInterval = .seconds(4)

  let queue = DispatchQueue(label: "app.stll.keyboard-dictation")
  let writerLock = NSLock()

  var store: KeyboardDictationStore?
  var engine: AVAudioEngine?
  var format: AVAudioFormat?
  private var timer: DispatchSourceTimer?
  var observers: [NSObjectProtocol] = []
  var observedGroup: String?

  private var practiceOnly = false
  private var practiceUntil: Int64 = 0
  var readyUntil: Int64 { max(warmUntil, practiceUntil) }
  var active = false
  var sessionId = UUID()
  var preferredMicrophone = "built-in"
  var warmMs: Int64 = 0
  var warmUntil: Int64 = 0
  var rules: KeyboardChunkRules?
  private var claimedHandoff: KeyboardHandoff?
  var captureJobId: String?
  var failedStartJobId: String?
  var transcribing: [String] = []
  var handledCommands: Set<String> = []
  var pending: [KeyboardCapturePiece] = []

  /// Guarded by `writerLock`.
  var writer: KeyboardCaptureWriter?
  /// Set under the same lock as the first successful write. A timeout or
  /// stop cannot discard that buffer while its notification is in flight.
  var firstAudioAt: Int64?
  /// Pieces the audio thread cut and `handOver` has yet to receive, in
  /// spoken order. Guarded by `writerLock`.
  var cut: [KeyboardCapturePiece] = []
  /// Latest normalized voice energy (`0...1`) while recording, and when it was last published.
  var latestAudioLevel: Float = 0
  var lastLevelPublishAt: Int64 = 0
  static let levelPublishIntervalMs: Int64 = 80

  /// Where recordings go. Emptied as the process's one session is made, before
  /// anything records, so all it removes is what an earlier process left.
  let folder: URL

  private init() {
    folder = FileManager.default.temporaryDirectory
      .appendingPathComponent("KeyboardDictation", isDirectory: true)
    try? FileManager.default.removeItem(at: folder)
  }

  func configure(group: String) -> Bool {
    queue.sync {
      if store?.group != group {
        store = KeyboardDictationStore(group: group)
        if let store {
          // A keyboard grant belongs to the current signed-in app session.
          _ = store.clearPins()
          observeCommands(group: group)
        }
      }
      return store != nil
    }
  }

  func start(
    warmSeconds: Int, handoffJobId: String?, rules: KeyboardChunkRules, practiceSeconds: Int? = nil
  ) -> KeyboardSessionStart {
    queue.sync {
      guard store != nil else {
        return .failed
      }
      if let handoffJobId {
        guard claimedHandoff?.jobId == handoffJobId, !withdrawn(handoffJobId) else {
          return .failed
        }
      }
      guard Self.recordingAllowed() else {
        return .denied
      }
      // Borrow a warm session without changing its own expiry or the saved preference.
      if let practiceSeconds {
        let seconds = min(max(practiceSeconds, 0), 180)
        practiceUntil = KeyboardDictationBridge.now() + Int64(seconds) * 1000
        if active {
          publish(notify: true)
          return .started
        }
      }
      practiceOnly = practiceSeconds != nil
      self.rules = rules
      warmMs = Int64(warmSeconds) * 1000
      if !active {
        do {
          try startEngine()
        } catch {
          practiceUntil = 0
          practiceOnly = false
          stopEngine(deactivate: true)
          return .failed
        }
        active = true
        sessionId = UUID()
        handledCommands.removeAll()
        startTimer()
      }
      let now = KeyboardDictationBridge.now()
      warmUntil = max(warmUntil, now + max(warmMs, Self.oneShotGraceMs))
      publish(notify: true)
      return .started
    }
  }

  func endPractice() {
    queue.sync {
      store?.clearInsertion()
      guard practiceUntil != 0 else { return }
      practiceUntil = 0
      let shouldEnd = practiceOnly ||
        (audioState.phase == .ready && warmUntil <= KeyboardDictationBridge.now())
      if shouldEnd {
        endSession()
      } else {
        publish(notify: true)
      }
    }
  }

  /// Closes the session and forgets every dictation under way and the
  /// text the keyboard has not inserted yet: the person turned the
  /// microphone off or signed out. A transcription still running is
  /// refused when it delivers, and pieces not yet taken are deleted unread.
  func end() {
    queue.sync {
      claimedHandoff = nil
      failedStartJobId = nil
      endSession()
      transcribing.removeAll()
      for piece in pending {
        Self.remove(piece.uri)
      }
      pending.removeAll()
      store?.remove(KeyboardDictationBridge.resultsKey)
      publish(notify: true)
    }
  }

  /// Whether the keyboard left this dictation in the App Group within the
  /// handoff window; a match is consumed, so it is claimed once.
  func claimHandoff(jobId: String, language: String) -> Bool {
    queue.sync {
      guard let store,
            let handoff = store.pending(KeyboardHandoff.self, for: .microphone),
            handoff.jobId == jobId, handoff.language == language,
            store.consume(.microphone) else { return false }
      let age = KeyboardDictationBridge.now() - handoff.sentAt
      guard age >= 0, age <= KeyboardDictationBridge.handoffWindowMs else { return false }
      claimedHandoff = handoff
      return true
    }
  }

  func startCapture(jobId: String, language: String, modelId: String? = nil) -> Bool {
    queue.sync {
      // Permission prompts can complete out of order. Only the latest claim
      // can start, and the model must match the keyboard's original selection.
      guard let claimedHandoff, claimedHandoff.jobId == jobId else { return false }
      guard claimedHandoff.language == language, claimedHandoff.modelId == modelId,
            !withdrawn(jobId), beginCapture(jobId: jobId, language: language, modelId: modelId)
      else {
        if warmMs == 0, captureJobId == nil, transcribing.isEmpty { endSession() }
        return false
      }
      self.claimedHandoff = nil
      return true
    }
  }

  func stopCapture(jobId: String) -> Bool {
    queue.sync { finishCapture(jobId: jobId) }
  }

  func cancelCapture(jobId: String) -> Bool {
    queue.sync { dropCapture(jobId: jobId) }
  }

  // MARK: - On the queue

  struct AudioState {
    let phase: KeyboardPhase
    var startedAt: Int64?
    var level: Float?
  }

  var audioState: AudioState {
    guard captureJobId != nil else {
      return AudioState(phase: transcribing.isEmpty ? .ready : .transcribing)
    }
    return writerLock.withLock {
      guard let firstAudioAt else { return AudioState(phase: .starting) }
      return AudioState(phase: .recording, startedAt: firstAudioAt, level: latestAudioLevel)
    }
  }

  private var currentJob: String? {
    captureJobId ?? transcribing.first
  }

  func endSession() {
    store?.clearInsertion()
    guard active else {
      return
    }
    active = false
    practiceUntil = 0
    practiceOnly = false
    timer?.cancel()
    timer = nil
    if let jobId = captureJobId {
      _ = dropCapture(jobId: jobId)
    }
    stopEngine(deactivate: true)
    warmUntil = 0
    // Text already inserted, or past its offer, is not kept beyond the session.
    if let store {
      store.write(
        keptResults(store: store, now: KeyboardDictationBridge.now()),
        KeyboardDictationBridge.resultsKey
      )
    }
    publish(notify: true)
  }

  private func tick() {
    guard active else {
      return
    }
    // A Darwin notification can arrive before App Group defaults propagate.
    // Reconcile on the heartbeat too. Command IDs prevent duplicate captures.
    handleCommands()
    if active { publish(notify: false) }
  }

  func publish(notify: Bool) {
    guard let store else {
      return
    }
    let now = KeyboardDictationBridge.now()
    let audio = audioState
    store.write(
      KeyboardSnapshot(
        sessionId: sessionId, phase: audio.phase,
        heartbeatAt: active ? now : 0,
        warmUntil: active ? readyUntil : 0,
        jobId: currentJob,
        recordingStartedAt: audio.startedAt,
        audioLevel: audio.level
      ),
      KeyboardDictationBridge.snapshotKey
    )
    if notify {
      KeyboardDictationBridge.post(KeyboardDictationBridge.snapshotNotification(group: store.group))
      DispatchQueue.main.async { [weak self] in self?.onStatus?() }
    }
  }

  private func startTimer() {
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + 1, repeating: 1)
    timer.setEventHandler { [weak self] in self?.tick() }
    timer.resume()
    self.timer = timer
  }
}

extension KeyboardDictationSession {
  func status() -> [String: Any] {
    queue.sync {
      let audio = audioState
      var value: [String: Any] = [
        "active": active,
        "phase": audio.phase.rawValue,
        "keepWarmSeconds": store?.read(Int.self, KeyboardDictationBridge.keepWarmKey) ?? 0,
        "haptics": store?.haptics.rawValue ?? KeyboardHapticsChoice.off.rawValue,
      ]
      value["language"] = store?.read(String.self, KeyboardDictationBridge.languageKey)
      value["layout"] = store?.read(String.self, KeyboardDictationBridge.layoutKey)
        ?? KeyboardLayoutChoice.fallback.rawValue
      if let selectedModelId = store?.selectedCloudModelId {
        value["selectedModelId"] = selectedModelId
      }
      if active {
        value["warmUntil"] = readyUntil
      }
      value["audioLevel"] = audio.level
      value["failedStartJobId"] = failedStartJobId
      if let jobId = currentJob {
        value["jobId"] = jobId
      }
      if let receipt = store?.read(KeyboardInsertion.self, KeyboardDictationBridge.insertionKey) {
        value["inserted"] = ["jobId": receipt.jobId, "at": receipt.insertedAt] as [String: Any]
      }
      if let seen = store?.read(Int64.self, KeyboardDictationBridge.keyboardSeenKey) {
        value["keyboardSeenAt"] = seen
      }
      return value
    }
  }
}

enum KeyboardDictationError: Error {
  case noInput
}
