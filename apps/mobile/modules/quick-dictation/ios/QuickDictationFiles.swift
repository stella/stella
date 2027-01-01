import AVFoundation
import Foundation

/// The files of the one dictation recorded outside the app's screens: its
/// pieces, and the marker that it is finished.
@MainActor
enum QuickDictationFiles {
  struct FinishedMarker: Codable {
    let startedAt: Date
    let finishedAt: Date
  }

  private static let settings: [String: Any] = [
    AVFormatIDKey: kAudioFormatMPEG4AAC,
    AVSampleRateKey: 16000,
    AVNumberOfChannelsKey: 1,
    AVEncoderBitRateKey: 32000,
    AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
  ]

  private static var folder: URL {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("QuickDictation", isDirectory: true)
  }

  private static var marker: URL {
    folder.appendingPathComponent("finished.json")
  }

  static func recordPiece(_ id: UUID, index: Int) throws -> AVAudioRecorder {
    let url = folder.appendingPathComponent(String(
      format: "piece-\(id.uuidString)-%03d.m4a",
      index
    ))
    let recorder = try AVAudioRecorder(url: url, settings: settings)
    recorder.isMeteringEnabled = true
    guard recorder.record() else {
      throw CocoaError(.fileWriteUnknown)
    }
    return recorder
  }

  /// The pieces, in spoken order: their names sort as they were recorded.
  static func pieces() throws -> [URL] {
    let names = try FileManager.default.contentsOfDirectory(atPath: folder.path)
    return names
      .filter { $0.hasPrefix("piece-") && $0.hasSuffix(".m4a") }
      .sorted()
      .map { folder.appendingPathComponent($0) }
  }

  static let pendingRemoval = "app.stll.quick-dictation.pendingRemoval"

  static func finishedMarker() -> FinishedMarker? {
    guard !UserDefaults.standard.bool(forKey: pendingRemoval),
          let data = try? Data(contentsOf: marker)
    else {
      return nil
    }
    return try? JSONDecoder().decode(FinishedMarker.self, from: data)
  }

  static func writeMarker(_ value: FinishedMarker) {
    if let data = try? JSONEncoder().encode(value) {
      try? data.write(to: marker, options: .atomic)
    }
  }

  static func createFolder() throws {
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
  }

  static func removeFolder() throws {
    do {
      try FileManager.default.removeItem(at: folder)
    } catch CocoaError.fileNoSuchFile {
      // Already removed by the system.
    }
    UserDefaults.standard.removeObject(forKey: pendingRemoval)
  }
}

/// The microphone, for a recording outside the app's screens.
@MainActor
enum QuickDictationMicrophone {
  enum Access {
    case granted
    case denied
    case undecided
  }

  static func access() -> Access {
    switch AVAudioApplication.shared.recordPermission {
    case .granted:
      .granted
    case .undetermined:
      .undecided
    default:
      .denied
    }
  }

  /// Gives the microphone back, so other apps' audio resumes.
  static func release() {
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }
}
