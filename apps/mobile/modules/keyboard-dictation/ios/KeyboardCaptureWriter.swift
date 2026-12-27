import AVFAudio
import Foundation

/// How a long dictation is cut into pieces, each short enough for one
/// transcription: the app's own rules (`state/dictation-chunks.ts`), handed
/// over at the session's start.
struct KeyboardChunkRules {
  let minimumMs: Int64
  let maximumMs: Int64
  let silenceDb: Float
  let pauseMs: Int64
  let totalMaxMs: Int64
}

/// One recorded piece of a keyboard dictation, waiting for JavaScript to
/// transcribe it. The last piece of a dictation may hold no audio, when the
/// person stopped right after a cut.
struct KeyboardCapturePiece {
  let jobId: String
  let index: Int
  let uri: String?
  let language: String
  let modelId: String?
  let durationMs: Int64
  let last: Bool
  /// The microphone went on past this point without a file, so something
  /// may have been said here that no audio holds.
  let lost: Bool

  var dictionary: [String: Any] {
    var value: [String: Any] = [
      "jobId": jobId, "index": index, "language": language,
      "durationMs": durationMs, "last": last,
    ]
    if let uri {
      value["uri"] = uri
    }
    if lost {
      value["lost"] = true
    }
    if let modelId, !modelId.isEmpty {
      value["modelId"] = modelId
    }
    return value
  }
}

/// Writes one dictation's audio, a piece at a time: a piece ends at the
/// first pause once it is long enough, or just before the transcription's
/// limit, and the next buffer starts the next piece, so no audio is lost
/// between them. When recording cannot go on, the last piece is marked `lost`
/// after those already recorded. Used only under the session's `writerLock`.
final class KeyboardCaptureWriter {
  let jobId: String
  var hasFrames: Bool { totalFrames > 0 }
  private let language: String
  private let modelId: String?
  private let folder: URL
  private let format: AVAudioFormat
  private let rules: KeyboardChunkRules
  /// The piece being written; nil once it is handed over or deleted.
  private var open: OpenPiece?
  private var index = 0
  private var pieceFrames: Int64 = 0
  private var totalFrames: Int64 = 0
  private var quietSinceMs: Int64?
  /// Consecutive buffers above `silenceDb` in the current piece (Hex #4098):
  /// a single key-click spike does not count as speech.
  private var consecutiveSpeechBuffers = 0
  private var heardSpeechInPiece = false
  private static let requiredSpeechBuffers = 3

  init(
    jobId: String, language: String, modelId: String?, folder: URL, format: AVAudioFormat,
    rules: KeyboardChunkRules
  ) throws {
    self.jobId = jobId
    self.language = language
    self.modelId = modelId
    self.folder = folder
    self.format = format
    self.rules = rules
    open = try OpenPiece(folder: folder, jobId: jobId, index: 0, format: format)
  }

  private struct OpenPiece {
    let file: AVAudioFile
    let url: URL

    /// AAC in an MP4 container, what the transcription takes from the phone.
    init(folder: URL, jobId: String, index: Int, format: AVAudioFormat) throws {
      url = folder.appendingPathComponent("\(jobId.lowercased())-\(index).m4a")
      file = try AVAudioFile(
        forWriting: url,
        settings: [
          AVFormatIDKey: kAudioFormatMPEG4AAC,
          AVSampleRateKey: format.sampleRate,
          AVNumberOfChannelsKey: format.channelCount,
        ],
        commonFormat: format.commonFormat, interleaved: format.isInterleaved
      )
    }
  }

  private func milliseconds(_ frames: Int64) -> Int64 {
    Int64(Double(frames) * 1000 / format.sampleRate)
  }

  /// The pieces this buffer ended: none, one cut at a pause, the last one at
  /// the dictation's limit, or what is recorded and a marked last one when no
  /// file takes the rest.
  func append(_ buffer: AVAudioPCMBuffer) -> [KeyboardCapturePiece] {
    guard let file = open?.file else {
      return []
    }
    do {
      try file.write(from: buffer)
    } catch {
      // No audio was committed. Do not enqueue a final piece for transcription.
      guard hasFrames else {
        discard()
        return []
      }
      return [piece(last: false), marked()]
    }
    pieceFrames += Int64(buffer.frameLength)
    totalFrames += Int64(buffer.frameLength)
    let quiet = isQuiet(level: Self.level(of: buffer))
    // Counted before any limit is checked, so a limit never leaves out the
    // buffer that makes it speech.
    consecutiveSpeechBuffers = quiet ? 0 : consecutiveSpeechBuffers + 1
    if consecutiveSpeechBuffers >= Self.requiredSpeechBuffers {
      heardSpeechInPiece = true
    }
    if milliseconds(totalFrames) >= rules.totalMaxMs {
      return [finish()]
    }
    return shouldCut(quiet: quiet) ? cut() : []
  }

  private func isQuiet(level: Float?) -> Bool {
    level.map { $0 < rules.silenceDb } ?? false
  }

  /// The same rule as the composer's (`watchChunk`), read per buffer.
  private func shouldCut(quiet: Bool) -> Bool {
    let pieceMs = milliseconds(pieceFrames)
    if pieceMs >= rules.maximumMs {
      return true
    }
    guard quiet else {
      quietSinceMs = nil
      return false
    }
    let since = quietSinceMs ?? pieceMs
    quietSinceMs = since
    return pieceMs - since >= rules.pauseMs && pieceMs >= rules.minimumMs
  }

  private func cut() -> [KeyboardCapturePiece] {
    let done = piece(last: false)
    pieceFrames = 0
    quietSinceMs = nil
    consecutiveSpeechBuffers = 0
    heardSpeechInPiece = false
    do {
      open = try OpenPiece(folder: folder, jobId: jobId, index: index + 1, format: format)
      index += 1
    } catch {
      return [done, marked()]
    }
    return [done]
  }

  /// The last piece of a dictation that had to end while the person spoke.
  private func marked() -> KeyboardCapturePiece {
    index += 1
    return KeyboardCapturePiece(
      jobId: jobId, index: index, uri: nil, language: language, modelId: modelId, durationMs: 0,
      last: true, lost: true
    )
  }

  /// Closes the current piece as the dictation's last.
  func finish() -> KeyboardCapturePiece {
    piece(last: true)
  }

  /// Deletes the piece being written, if any.
  func discard() {
    guard let url = open?.url else {
      return
    }
    open = nil
    try? FileManager.default.removeItem(at: url)
  }

  /// Releasing the file closes it, so the piece is complete once handed over.
  /// Drops pieces that never heard sustained speech (Hex #4098 noise gate).
  private func piece(last: Bool) -> KeyboardCapturePiece {
    var recorded: URL?
    if pieceFrames == 0 || !heardSpeechInPiece {
      discard()
    } else {
      recorded = open?.url
      open = nil
    }
    return KeyboardCapturePiece(
      jobId: jobId, index: index, uri: recorded?.absoluteString, language: language,
      modelId: modelId, durationMs: milliseconds(pieceFrames), last: last, lost: false
    )
  }

  /// The buffer's loudness in dBFS, as the recorder meters it.
  static func level(of buffer: AVAudioPCMBuffer) -> Float? {
    guard let channels = buffer.floatChannelData, buffer.frameLength > 0 else {
      return nil
    }
    let samples = channels[0]
    let count = Int(buffer.frameLength)
    var sum: Float = 0
    for index in 0 ..< count {
      sum += samples[index] * samples[index]
    }
    let rms = (sum / Float(count)).squareRoot()
    return rms > 0 ? 20 * log10(rms) : -160
  }
}
