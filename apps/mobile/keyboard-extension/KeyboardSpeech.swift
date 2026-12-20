import AVFoundation
import Speech

/// On-device dictation. Only model installation can need a connection.
/// The caller supplies mono Float32 PCM after start succeeds.
@MainActor
final class KeyboardSpeech {
  enum Outcome {
    case transcription(String)
    case silence
    case failed
  }

  private static let finishTimeout: Duration = .seconds(3)
  private var stream: Stream?

  /// The result sequence can outlive a cancellation. Each callback checks
  /// ownership before touching the keyboard or a newer dictation.
  private final class Stream {
    let onResult: (Outcome) -> Void
    let input = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingOldest(128))
    var installation: Progress?
    var analyzer: SpeechAnalyzer?
    var format: AVAudioFormat?
    var converter: AVAudioConverter?
    var reader: Task<Void, Never>?
    var finalizer: Task<Void, Never>?
    var timeout: Task<Void, Never>?
    var confirmed = ""
    var pending = ""

    init(onResult: @escaping (Outcome) -> Void) {
      self.onResult = onResult
    }

    func cancel() {
      installation?.cancel()
      input.continuation.finish()
      reader?.cancel()
      finalizer?.cancel()
      timeout?.cancel()
      if let analyzer {
        self.analyzer = nil
        Task { await analyzer.cancelAndFinishNow() }
      }
    }

    deinit { cancel() }
  }

  /// "auto" uses the preferred system language. Neither module detects
  /// the language from audio. A failed start never invokes onResult.
  func start(language: String, onResult: @escaping (Outcome) -> Void) async -> Bool {
    guard stream == nil, !Task.isCancelled else { return false }
    let current = Stream(onResult: onResult)
    stream = current
    let requested = language == "auto"
      ? Locale.current : Locale(identifier: Locale.Language(identifier: language).maximalIdentifier)
    if SpeechTranscriber.isAvailable,
      let locale = await SpeechTranscriber.supportedLocale(equivalentTo: requested),
      await prepare(SpeechTranscriber(locale: locale, preset: .progressiveTranscription),
                    for: current, text: { String($0.text.characters) })
    {
      return true
    }
    if stream === current, !Task.isCancelled,
      let locale = await DictationTranscriber.supportedLocale(equivalentTo: requested),
      await prepare(DictationTranscriber(locale: locale, preset: .progressiveLongDictation),
                    for: current, text: { String($0.text.characters) })
    {
      return true
    }
    if stream === current { cancel() }
    return false
  }

  private func prepare<Module: SpeechModule>(
    _ module: Module, for current: Stream, text: @escaping (Module.Result) -> String
  ) async -> Bool {
    guard stream === current, !Task.isCancelled else { return false }
    let modules: [any SpeechModule] = [module]
    let analyzer = SpeechAnalyzer(modules: modules)
    do {
      if let request = try await AssetInventory.assetInstallationRequest(supporting: modules) {
        guard stream === current, !Task.isCancelled else { return false }
        current.installation = request.progress
        defer { current.installation = nil }
        try await request.downloadAndInstall()
      }
      guard stream === current, !Task.isCancelled,
        let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules)
      else { return false }
      try await analyzer.prepareToAnalyze(in: format)
      guard stream === current, !Task.isCancelled else { return false }
      let results = module.results
      try await analyzer.start(inputSequence: current.input.stream)
      guard stream === current, !Task.isCancelled else {
        await analyzer.cancelAndFinishNow()
        return false
      }
      current.format = format
      current.analyzer = analyzer
      current.reader = Task { [weak self, weak current] in
        do {
          for try await result in results {
            guard let current, self?.stream === current else { return }
            if result.isFinal {
              current.confirmed += text(result)
              current.pending = ""
            } else {
              current.pending = text(result)
            }
          }
        } catch {
          guard let current, self?.stream === current else { return }
          self?.finish(current, .failed)
          return
        }
        guard let current, self?.stream === current else { return }
        self?.complete(current)
      }
      return true
    } catch {
      await analyzer.cancelAndFinishNow()
      return false
    }
  }

  func append(samples: [Float], sampleRate: Double) {
    guard let stream, let format = stream.format, stream.finalizer == nil, !samples.isEmpty else { return }
    guard sampleRate.isFinite, (8_000...96_000).contains(sampleRate),
      let count = AVAudioFrameCount(exactly: samples.count), samples.allSatisfy(\.isFinite),
      let source = stream.converter?.inputFormat ?? AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
      source.sampleRate == sampleRate,
      let buffer = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: count),
      let channel = buffer.floatChannelData?[0],
      let converter = stream.converter ?? AVAudioConverter(from: source, to: format)
    else {
      finish(stream, .failed)
      return
    }
    samples.withUnsafeBufferPointer { source in
      if let base = source.baseAddress { channel.update(from: base, count: source.count) }
    }
    buffer.frameLength = count
    stream.converter = converter
    if !convert(buffer, with: converter, into: stream) { finish(stream, .failed) }
  }

  /// The analyzer often needs 16 kHz Int16. Reuse one resampler for the
  /// utterance and drain its remaining frames before closing the input.
  private func convert(_ buffer: AVAudioPCMBuffer?, with converter: AVAudioConverter, into stream: Stream) -> Bool {
    var supplied = false
    while let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: 4096) {
      let status = converter.convert(to: output, error: nil) { _, flag in
        guard let buffer else {
          flag.pointee = .endOfStream
          return nil
        }
        guard !supplied else {
          flag.pointee = .noDataNow
          return nil
        }
        supplied = true
        flag.pointee = .haveData
        return buffer
      }
      if output.frameLength > 0 {
        guard case .enqueued = stream.input.continuation.yield(AnalyzerInput(buffer: output)) else { return false }
      }
      switch status {
      case .haveData:
        if output.frameLength == 0 { return false }
      case .inputRanDry, .endOfStream:
        return true
      case .error:
        return false
      @unknown default:
        return false
      }
    }
    return false
  }

  func stop() {
    guard let stream, stream.finalizer == nil else { return }
    guard let analyzer = stream.analyzer else {
      cancel()
      return
    }
    if let converter = stream.converter, !convert(nil, with: converter, into: stream) {
      finish(stream, .failed)
      return
    }
    stream.input.continuation.finish()
    stream.finalizer = Task { [weak self, weak stream] in
      do {
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        // The reader owns completion so the last result cannot be lost.
      } catch {
        guard let stream, self?.stream === stream else { return }
        self?.finish(stream, .failed)
      }
    }
    stream.timeout = Task { [weak self, weak stream] in
      try? await Task.sleep(for: Self.finishTimeout)
      guard !Task.isCancelled, let stream, self?.stream === stream else { return }
      self?.finish(stream, .failed)
    }
  }

  func cancel() {
    stream?.cancel()
    stream = nil
  }

  private func complete(_ current: Stream) {
    let text = (current.confirmed + current.pending).trimmingCharacters(in: .whitespacesAndNewlines)
    finish(current, text.isEmpty ? .silence : .transcription(text))
  }

  private func finish(_ current: Stream, _ outcome: Outcome) {
    cancel()
    current.onResult(outcome)
  }
}
