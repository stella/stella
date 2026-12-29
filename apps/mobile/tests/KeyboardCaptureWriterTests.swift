// Runs on macOS, with real files; a failure ends the run with a non-zero exit:
// swiftc modules/keyboard-dictation/ios/KeyboardCaptureWriter.swift \
//   tests/KeyboardCaptureWriterTests.swift -o /tmp/writer-tests && /tmp/writer-tests
import AVFAudio
import Foundation

@main
struct KeyboardCaptureWriterTests {
  struct Missing: Error {
    let what: String
  }

  static let frames: AVAudioFrameCount = 4800

  static func main() throws {
    try everyPieceHoldsItsAudio()
    try aStopEndsWithoutAMark()
    try silenceIsNoMark()
    try speechIsHeardUpToEachLimit()
    try aPieceHandedOverIsNoLongerTheWriters()
    try aDictationWithoutANextFileEndsMarked()
    try aDictationWhoseFileTakesNoMoreEndsMarked()
  }

  static func found<Value>(_ value: Value?, _ what: String) throws -> Value {
    guard let value else { throw Missing(what: what) }
    return value
  }

  static func format() throws -> AVAudioFormat {
    try found(AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1), "format")
  }

  /// 100 ms of a tone with noise, or of silence.
  static func buffer(amplitude: Float) throws -> AVAudioPCMBuffer {
    let buffer = try found(
      AVAudioPCMBuffer(pcmFormat: format(), frameCapacity: frames), "buffer"
    )
    buffer.frameLength = frames
    let samples = try found(buffer.floatChannelData, "samples")[0]
    for index in 0 ..< Int(frames) {
      let tone = sin(Float(index) * 0.05) + Float((index * 7919) % 101) / 101 - 0.5
      samples[index] = amplitude * tone
    }
    return buffer
  }

  static func withWriter(_ body: (KeyboardCaptureWriter, URL) throws -> Void) throws {
    let folder = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let outcome = Result {
      try body(
        KeyboardCaptureWriter(
          jobId: "job", language: "cs", modelId: nil, folder: folder, format: format(),
          rules: KeyboardChunkRules(
            minimumMs: 1000, maximumMs: 2000, silenceDb: -45, pauseMs: 300, totalMaxMs: 5000
          )
        ),
        folder
      )
    }
    try permit(0o755, folder)
    try FileManager.default.removeItem(at: folder)
    try outcome.get()
  }

  static func permit(_ mode: Int, _ folder: URL) throws {
    try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: folder.path)
  }

  /// Up to `count` buffers, or until the dictation ends by itself.
  static func record(
    _ writer: KeyboardCaptureWriter, count: Int, amplitude: Float = 0.3
  ) throws -> [KeyboardCapturePiece] {
    var pieces: [KeyboardCapturePiece] = []
    for _ in 0 ..< count where pieces.last?.last != true {
      try pieces += writer.append(buffer(amplitude: amplitude))
    }
    return pieces
  }

  static func readableFrames(_ piece: KeyboardCapturePiece) -> Int64? {
    piece.uri.flatMap(URL.init(string:)).flatMap { try? AVAudioFile(forReading: $0).length }
  }

  /// JavaScript ends a dictation once every index up to the last has come.
  static func checkOrder(_ pieces: [KeyboardCapturePiece]) {
    precondition(pieces.map(\.index) == Array(0 ..< pieces.count))
    precondition(pieces.map(\.last) == pieces.indices.map { $0 == pieces.count - 1 })
  }

  static func everyPieceHoldsItsAudio() throws {
    try withWriter { writer, _ in
      let pieces = try record(writer, count: 80)
      checkOrder(pieces)
      precondition(pieces.map(readableFrames) == [96000, 96000, 48000])
      precondition(pieces.allSatisfy { !$0.lost && $0.dictionary["lost"] == nil })
    }
  }

  static func aStopEndsWithoutAMark() throws {
    try withWriter { writer, _ in
      let pieces = try record(writer, count: 25) + [writer.finish()]
      checkOrder(pieces)
      precondition(pieces.map(readableFrames) == [96000, 24000])
      precondition(pieces.allSatisfy { !$0.lost })
    }
  }

  static func silenceIsNoMark() throws {
    try withWriter { writer, _ in
      let pieces = try record(writer, count: 5, amplitude: 0) + [writer.finish()]
      checkOrder(pieces)
      precondition(pieces.allSatisfy { $0.uri == nil && !$0.lost })
    }
  }

  /// Clicks too short for speech, with no pause between them to cut at, then
  /// speech whose third buffer reaches a limit: `count` buffers in all.
  static func speakAtTheEnd(
    _ writer: KeyboardCaptureWriter, count: Int
  ) throws -> [KeyboardCapturePiece] {
    try (0 ..< count).flatMap { index in
      let loud = index % 3 == 2 && index < count - 4 || index >= count - 3
      return try record(writer, count: 1, amplitude: loud ? 0.3 : 0)
    }
  }

  static func speechIsHeardUpToEachLimit() throws {
    // The piece's limit, while the person still speaks.
    try withWriter { writer, _ in
      let pieces = try speakAtTheEnd(writer, count: 20) + [writer.finish()]
      checkOrder(pieces)
      precondition(pieces.map(readableFrames) == [96000, nil])
    }
    // The dictation's limit.
    try withWriter { writer, _ in
      let pieces = try record(writer, count: 40) + speakAtTheEnd(writer, count: 10)
      checkOrder(pieces)
      precondition(pieces.map(readableFrames) == [96000, 96000, 48000])
    }
  }

  static func aPieceHandedOverIsNoLongerTheWriters() throws {
    try withWriter { writer, _ in
      let pieces = try record(writer, count: 80)
      writer.discard()
      precondition(writer.finish().uri == nil)
      precondition(pieces.map(readableFrames) == [96000, 96000, 48000])
    }
    try withWriter { writer, folder in
      _ = try record(writer, count: 5)
      writer.discard()
      let left = try FileManager.default.contentsOfDirectory(atPath: folder.path)
      precondition(left.isEmpty)
    }
  }

  static func aDictationWithoutANextFileEndsMarked() throws {
    try withWriter { writer, folder in
      var pieces = try record(writer, count: 10)
      try permit(0o555, folder)
      pieces += try record(writer, count: 30)
      checkOrder(pieces)
      precondition(pieces.map(\.lost) == [false, true])
      precondition(readableFrames(pieces[0]) == 96000)
      precondition(pieces[1].uri == nil && pieces[1].dictionary["lost"] as? Bool == true)
    }
  }

  /// A limit on file size stands in for a full disk.
  static func aDictationWhoseFileTakesNoMoreEndsMarked() throws {
    signal(SIGXFSZ, SIG_IGN)
    var limit = rlimit()
    precondition(getrlimit(RLIMIT_FSIZE, &limit) == 0)
    let before = limit
    try withWriter { writer, _ in
      var pieces = try record(writer, count: 25)
      limit.rlim_cur = 4096
      precondition(setrlimit(RLIMIT_FSIZE, &limit) == 0)
      pieces += try record(writer, count: 20)
      limit = before
      precondition(setrlimit(RLIMIT_FSIZE, &limit) == 0)
      checkOrder(pieces)
      precondition(pieces.map(\.lost) == [false, false, true])
      precondition(readableFrames(pieces[0]) == 96000)
      precondition(pieces[1].uri != nil && pieces[2].uri == nil)
    }
  }
}
