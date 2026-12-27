// Runs on macOS, with real files:
// swiftc modules/keyboard-dictation/ios/KeyboardCaptureWriter.swift
// tests/KeyboardCaptureWriterTests.swift -o /tmp/writer-tests && /tmp/writer-tests
import AVFAudio
import Foundation

@main
struct KeyboardCaptureWriterTests {
  static let format = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1)!
  static let frames: AVAudioFrameCount = 4800

  static func main() {
    everyPieceHoldsItsAudio()
    aStopEndsWithoutAMark()
    silenceIsNoMark()
    aPieceHandedOverIsNoLongerTheWriters()
    aDictationWithoutANextFileEndsMarked()
    aDictationWhoseFileTakesNoMoreEndsMarked()
  }

  /// 100 ms of a tone with noise, or of silence.
  static func buffer(amplitude: Float) -> AVAudioPCMBuffer {
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames)!
    buffer.frameLength = frames
    for index in 0 ..< Int(frames) {
      let tone = sin(Float(index) * 0.05) + Float((index * 7919) % 101) / 101 - 0.5
      buffer.floatChannelData![0][index] = amplitude * tone
    }
    return buffer
  }

  static func withWriter(_ body: (KeyboardCaptureWriter, URL) -> Void) {
    let folder = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try! FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer {
      permit(0o755, folder)
      try! FileManager.default.removeItem(at: folder)
    }
    let writer = try! KeyboardCaptureWriter(
      jobId: "job", language: "cs", modelId: nil, folder: folder, format: format,
      rules: KeyboardChunkRules(
        minimumMs: 1000, maximumMs: 2000, silenceDb: -45, pauseMs: 300, totalMaxMs: 5000
      )
    )
    body(writer, folder)
  }

  static func permit(_ mode: Int, _ folder: URL) {
    try! FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: folder.path)
  }

  /// Up to `count` buffers, or until the dictation ends by itself.
  static func record(_ writer: KeyboardCaptureWriter, count: Int, amplitude: Float = 0.3)
    -> [KeyboardCapturePiece]
  {
    var pieces: [KeyboardCapturePiece] = []
    for _ in 0 ..< count where pieces.last?.last != true {
      pieces += writer.append(buffer(amplitude: amplitude))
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

  static func everyPieceHoldsItsAudio() {
    withWriter { writer, _ in
      let pieces = record(writer, count: 80)
      checkOrder(pieces)
      precondition(pieces.map(readableFrames) == [96000, 96000, 48000])
      precondition(pieces.allSatisfy { !$0.lost && $0.dictionary["lost"] == nil })
    }
  }

  static func aStopEndsWithoutAMark() {
    withWriter { writer, _ in
      let pieces = record(writer, count: 25) + [writer.finish()]
      checkOrder(pieces)
      precondition(pieces.map(readableFrames) == [96000, 24000])
      precondition(pieces.allSatisfy { !$0.lost })
    }
  }

  static func silenceIsNoMark() {
    withWriter { writer, _ in
      let pieces = record(writer, count: 5, amplitude: 0) + [writer.finish()]
      checkOrder(pieces)
      precondition(pieces.allSatisfy { $0.uri == nil && !$0.lost })
    }
  }

  static func aPieceHandedOverIsNoLongerTheWriters() {
    withWriter { writer, _ in
      let pieces = record(writer, count: 80)
      writer.discard()
      precondition(writer.finish().uri == nil)
      precondition(pieces.map(readableFrames) == [96000, 96000, 48000])
    }
    withWriter { writer, folder in
      _ = record(writer, count: 5)
      writer.discard()
      precondition(try! FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
    }
  }

  static func aDictationWithoutANextFileEndsMarked() {
    withWriter { writer, folder in
      var pieces = record(writer, count: 10)
      permit(0o555, folder)
      pieces += record(writer, count: 30)
      checkOrder(pieces)
      precondition(pieces.map(\.lost) == [false, true])
      precondition(readableFrames(pieces[0]) == 96000)
      precondition(pieces[1].uri == nil && pieces[1].dictionary["lost"] as? Bool == true)
    }
  }

  /// A limit on file size stands in for a full disk.
  static func aDictationWhoseFileTakesNoMoreEndsMarked() {
    signal(SIGXFSZ, SIG_IGN)
    var limit = rlimit()
    precondition(getrlimit(RLIMIT_FSIZE, &limit) == 0)
    let before = limit
    withWriter { writer, _ in
      var pieces = record(writer, count: 25)
      limit.rlim_cur = 4096
      precondition(setrlimit(RLIMIT_FSIZE, &limit) == 0)
      pieces += record(writer, count: 20)
      limit = before
      precondition(setrlimit(RLIMIT_FSIZE, &limit) == 0)
      checkOrder(pieces)
      precondition(pieces.map(\.lost) == [false, false, true])
      precondition(readableFrames(pieces[0]) == 96000)
      precondition(pieces[1].uri != nil && pieces[2].uri == nil)
    }
  }
}
