import Foundation

/// One dictation at a time: its writer, its pieces, and how it ends. On the queue.
extension KeyboardDictationSession {
  func beginCapture(jobId: String, language: String, modelId: String?) -> Bool {
    guard active, captureJobId == nil, let format, let rules,
          !transcribing.contains(jobId),
          UUID(uuidString: jobId) != nil,
          KeyboardDictationBridge.languages.contains(language)
    else {
      return false
    }
    let resolvedModelId: String? = if let modelId, !modelId.isEmpty {
      modelId
    } else {
      store?.selectedCloudModelId
    }
    let folder = FileManager.default.temporaryDirectory
      .appendingPathComponent("KeyboardDictation", isDirectory: true)
    guard
      (try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)) !=
      nil,
      let created = try? KeyboardCaptureWriter(
        jobId: jobId, language: language, modelId: resolvedModelId, folder: folder, format: format,
        rules: rules
      )
    else {
      return false
    }
    writerLock.withLock {
      writer = created
      firstAudioAt = nil
      latestAudioLevel = 0
      lastLevelPublishAt = 0
    }
    captureJobId = jobId
    failedStartJobId = nil
    queue.asyncAfter(deadline: .now() + Self.firstAudioTimeout) { [weak self, weak created] in
      guard let self, let created, self.captureJobId == jobId else { return }
      let timedOut = self.writerLock.withLock {
        guard self.writer === created, self.firstAudioAt == nil else { return false }
        created.discard()
        self.writer = nil
        return true
      }
      if timedOut { self.startFailed(jobId: jobId) }
    }
    publish(notify: true)
    return true
  }

  func startFailed(jobId: String) {
    guard captureJobId == jobId else { return }
    captureJobId = nil
    failedStartJobId = jobId
    _ = saveResult(jobId: jobId, outcome: .failed, text: nil)
    endSession()
  }

  func finishCapture(jobId: String) -> Bool {
    guard captureJobId == jobId else {
      return false
    }
    // The pieces cut before the stop go first, so the last piece never
    // overtakes one still on its way. No last piece when the writer ended
    // by itself at the dictation's limit: it is then among the cut ones.
    let pieces = writerLock.withLock { () -> [KeyboardCapturePiece]? in
      guard firstAudioAt != nil else {
        writer?.discard()
        writer = nil
        return nil
      }
      var pieces = cut
      cut = []
      if let last = writer?.finish() {
        pieces.append(last)
      }
      writer = nil
      return pieces
    }
    guard let pieces else {
      captureJobId = nil
      _ = saveResult(jobId: jobId, outcome: .cancelled, text: nil)
      closeIfOneShot()
      return true
    }
    if !pieces.isEmpty {
      handOver(pieces)
    }
    return true
  }

  private func closeIfOneShot() {
    if active, warmMs == 0, captureJobId == nil, transcribing.isEmpty {
      endSession()
    } else {
      publish(notify: true)
    }
  }

  func dropCapture(jobId: String) -> Bool {
    if captureJobId == jobId {
      let discarded = writerLock.withLock {
        writer?.discard()
        writer = nil
        let discarded = cut
        cut = []
        return discarded
      }
      for piece in discarded { Self.remove(piece.uri) }
      captureJobId = nil
    } else if transcribing.contains(jobId) {
      transcribing.removeAll { $0 == jobId }
    } else {
      return false
    }
    // Pieces JavaScript has not taken yet are deleted unread.
    for piece in pending where piece.jobId == jobId {
      Self.remove(piece.uri)
    }
    pending.removeAll { $0.jobId == jobId }
    if active {
      _ = saveResult(jobId: jobId, outcome: .cancelled, text: nil)
      closeIfOneShot()
    }
    return true
  }

  func handOver(_ pieces: [KeyboardCapturePiece]) {
    for piece in pieces {
      guard captureJobId == piece.jobId else {
        Self.remove(piece.uri)
        continue
      }
      pending.append(piece)
      if piece.last {
        captureJobId = nil
        transcribing.append(piece.jobId)
      }
    }
    publish(notify: true)
    DispatchQueue.main.async { [weak self] in self?.onCapture?() }
  }

  static func remove(_ uri: String?) {
    guard let uri, let url = URL(string: uri) else {
      return
    }
    try? FileManager.default.removeItem(at: url)
  }
}
