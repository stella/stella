import Foundation
import Security

// What the stella keyboard and the app say to each other. For server
// transcription the app records and transcribes; the two share the App Group's
// defaults and wake each other with Darwin notifications, which carry no
// data. Every key has one writer: the keyboard writes commands,
// the results it inserted, when it last ran and the handoff
// it opens the app with (which the app removes once it takes it); the app
// writes the dictation language, its state, with a heartbeat, and the results. The prebuild copies
// this file into the keyboard's target, so both sides compile the same one.
//
// Times are milliseconds since 1970: both processes read the same clock.

struct KeyboardInsertion: Codable {
  let jobId: String
  let insertedAt: Int64

  private enum CodingKeys: String, CodingKey {
    case jobId
    case insertedAt = "at"
  }
}

enum KeyboardDictationBridge {
  static let insertionKey = "keyboardDictation.insertion"
  static let commandsKey = "keyboardDictation.commands"
  static let snapshotKey = "keyboardDictation.snapshot"
  static let resultsKey = "keyboardDictation.results"
  static let insertedKey = "keyboardDictation.inserted"
  static let languageKey = "keyboardDictation.language"
  static let keyboardSeenKey = "keyboardDictation.keyboardSeenAt"
  static let keepWarmKey = "keyboardDictation.keepWarmSeconds"
  /// The letter layout picked in the app's settings; the app writes it.
  static let layoutKey = "keyboardDictation.layout"
  /// Key and dictation haptic feedback strength; `off` disables all haptics.
  static let hapticsKey = "keyboardDictation.haptics"
  /// Available cloud dictation models synced from the signed-in stella account.
  static let cloudModelsKey = "keyboardDictation.cloudModels"
  /// Active cloud dictation model id (empty or absent means server default).
  static let cloudModelIdKey = "keyboardDictation.cloudModelId"

  /// The languages the keyboard's language key offers, `auto` first: the
  /// transcription then hears which one is spoken. Pinned to the app's list
  /// (`src/keyboard/keyboard-protocol.ts`) by its test.
  static let languages = ["auto", "cs", "sk", "en", "de", "pl"]

  /// A link from the keyboard older than this only opens the app: it never
  /// starts a recording the person no longer expects.
  static let handoffWindowMs: Int64 = 10000
  /// The app writes its heartbeat every second; a fresher one than this
  /// means the microphone is warm.
  static let warmHeartbeatMs: Int64 = 3000
  /// No heartbeat for this long while a dictation is under way: the app
  /// was stopped, and the keyboard says so.
  static let stalledAfterMs: Int64 = 6000
  /// A result the keyboard has not inserted stays offered this long.
  static let resultLifetimeMs: Int64 = 10 * 60 * 1000
  /// The keyboard keeps its latest commands, so two sent in quick
  /// succession are both read.
  static let keptCommands = 8
  static let keptResults = 10
  static let keptInserted = 20

  static func commandNotification(group: String) -> String {
    "\(group).keyboardDictation.command"
  }

  static func snapshotNotification(group: String) -> String {
    "\(group).keyboardDictation.snapshot"
  }

  static func now() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000)
  }

  /// Wakes the other side; it reads what changed from the defaults.
  static func post(_ name: String) {
    CFNotificationCenterPostNotification(
      CFNotificationCenterGetDarwinNotifyCenter(),
      CFNotificationName(name as CFString), nil, nil, true
    )
  }
}

/// The letters the keyboard types, as Settings › stella keyboard offers
/// them. Pinned to the app's list (`src/state/keyboard-dictation.ts`) by its
/// test.
enum KeyboardLayoutChoice: String, Codable, CaseIterable {
  case qwertz
  case qwerty
  case slovak = "sk"
  case german = "de"
  case french = "fr"
  case spanish = "es"
  case italian = "it"
  case portuguese = "pt"
  case polish = "pl"
  case turkish = "tr"
  case swedish = "sv"
  case danish = "da"
  case norwegian = "no"
  case finnish = "fi"
  case dutch = "nl"
  case romanian = "ro"
  case hungarian = "hu"
  case greek = "el"
  case russian = "ru"
  case ukrainian = "uk"
  case arabic = "ar"
  case hebrew = "he"

  static var fallback: KeyboardLayoutChoice {
    let code = Locale.preferredLanguages.first?.prefix { $0 != "-" } ?? ""
    switch code {
    case "cs": return .qwertz
    case "nb", "nn": return .norwegian
    default: return KeyboardLayoutChoice(rawValue: String(code)) ?? .qwerty
    }
  }
}

/// Key and dictation haptic feedback strength; `off` disables every haptic
/// generator across the keyboard. Pinned to `KEYBOARD_HAPTICS` by its test.
enum KeyboardHapticsChoice: String, Codable, CaseIterable {
  case off
  case light
  case medium
  case strong
}

/// One cloud dictation model offered by the signed-in stella server.
struct KeyboardCloudModel: Codable, Equatable {
  let id: String
  let label: String
}

enum KeyboardCommandKind: String, Codable {
  case start
  case stop
  case cancel
}

/// What the keyboard leaves in the App Group as it opens the app to record.
struct KeyboardHandoff: Codable, Equatable {
  let jobId: String
  let language: String
  let modelId: String?
  let sentAt: Int64
}

struct KeyboardCommand: Codable, Equatable {
  let id: String
  let sessionId: UUID?
  let kind: KeyboardCommandKind
  let jobId: String
  let language: String
  let modelId: String?
  let sentAt: Int64
}

enum KeyboardPhase: String, Codable {
  case ready
  case starting
  case recording
  case transcribing
}

/// The app's state as the keyboard reads it. While the microphone is warm
/// the app rewrites it every second (and at ~12 Hz while recording with live
/// audio level for the waveform).
struct KeyboardSnapshot: Codable {
  let sessionId: UUID
  let phase: KeyboardPhase
  let heartbeatAt: Int64
  /// When a session with nothing under way closes.
  let warmUntil: Int64
  /// The dictation recording or being transcribed.
  let jobId: String?
  let recordingStartedAt: Int64?
  /// Normalized voice energy in `0...1` while recording; nil otherwise.
  let audioLevel: Float?

  func isLive(at now: Int64) -> Bool {
    now - heartbeatAt < KeyboardDictationBridge.stalledAfterMs
  }

  /// Whether a tap may start a dictation without opening the app.
  func isWarm(at now: Int64) -> Bool {
    now - heartbeatAt < KeyboardDictationBridge.warmHeartbeatMs
      && (phase != .ready || warmUntil > now)
  }
}

enum KeyboardOutcome: String, Codable {
  case cancelled
  case text
  /// Text with a piece missing, which the keyboard inserts and says.
  case partial
  case silent
  case failed
}

struct KeyboardResult: Codable {
  let jobId: String
  let outcome: KeyboardOutcome
  let text: String?
  let finishedAt: Int64

  func isOffered(at now: Int64) -> Bool {
    (outcome == .text || outcome == .partial) && text?.isEmpty == false
      && now - finishedAt < KeyboardDictationBridge.resultLifetimeMs
  }
}

/// The App Group's defaults, read and written as JSON.
struct KeyboardDictationStore {
  let group: String
  private let defaults: UserDefaults

  init?(group: String) {
    guard !group.isEmpty, let defaults = UserDefaults(suiteName: group) else {
      return nil
    }
    self.group = group
    self.defaults = defaults
  }

  /// Defaults propagate asynchronously across processes. A launch or a
  /// Darwin notification must never overtake the request that caused it.
  enum Request: String {
    case microphone
  }

  private func file(_ request: Request) -> URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?
      .appendingPathComponent("keyboard-\(request.rawValue).json")
  }

  func submit(_ value: some Encodable, for request: Request) -> Bool {
    guard let url = file(request), let data = try? JSONEncoder().encode(value) else { return false }
    return (try? data.write(to: url, options: .atomic)) != nil
  }

  func pending<Value: Decodable>(_ type: Value.Type, for request: Request) -> Value? {
    guard let url = file(request), let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(type, from: data)
  }

  @discardableResult
  func consume(_ request: Request) -> Bool {
    guard let url = file(request) else { return false }
    return (try? FileManager.default.removeItem(at: url)) != nil
  }

  func read<Value: Decodable>(_ type: Value.Type, _ key: String) -> Value? {
    guard let data = defaults.data(forKey: key) else {
      return nil
    }
    return try? JSONDecoder().decode(type, from: data)
  }

  func write(_ value: some Encodable, _ key: String) {
    guard let data = try? JSONEncoder().encode(value) else {
      return
    }
    defaults.set(data, forKey: key)
  }

  func remove(_ key: String) {
    defaults.removeObject(forKey: key)
  }

  var commands: [KeyboardCommand] {
    read([KeyboardCommand].self, KeyboardDictationBridge.commandsKey) ?? []
  }

  var snapshot: KeyboardSnapshot? {
    read(KeyboardSnapshot.self, KeyboardDictationBridge.snapshotKey)
  }

  var results: [KeyboardResult] {
    read([KeyboardResult].self, KeyboardDictationBridge.resultsKey) ?? []
  }

  /// Practice receipts are independent from the keyboard's list of consumed results.
  func clearInsertion() {
    remove(KeyboardDictationBridge.insertionKey)
  }

  var inserted: [String] {
    read([String].self, KeyboardDictationBridge.insertedKey) ?? []
  }

  var haptics: KeyboardHapticsChoice {
    read(String.self, KeyboardDictationBridge.hapticsKey)
      .flatMap(KeyboardHapticsChoice.init(rawValue:)) ?? .off
  }

  var cloudModels: [KeyboardCloudModel] {
    read([KeyboardCloudModel].self, KeyboardDictationBridge.cloudModelsKey) ?? []
  }

  var selectedCloudModelId: String? {
    guard let id = read(String.self, KeyboardDictationBridge.cloudModelIdKey), !id.isEmpty else {
      return nil
    }
    return id
  }

  /// The results the keyboard has yet to insert, newest first.
  func offeredResults(at now: Int64) -> [KeyboardResult] {
    let taken = Set(inserted)
    return results
      .filter { $0.isOffered(at: now) && !taken.contains($0.jobId) }
      .sorted { $0.finishedAt > $1.finishedAt }
  }
}

/// A short-lived, device-only copy explicitly offered to the keyboard.
/// No session tokens or desktop pairing keys enter the shared access group.
struct KeyboardPinLease: Codable {
  static let duration: TimeInterval = 300

  struct Group: Codable {
    let name: String
    let pins: [String]
  }

  let id: UUID
  let created: Date
  let uptime: TimeInterval
  let groups: [Group]

  func valid(at date: Date, uptime now: TimeInterval) -> Bool {
    let lifetime = 0 ..< Self.duration
    return lifetime.contains(date.timeIntervalSince(created)) && lifetime.contains(now - uptime)
  }
}

extension KeyboardDictationStore {
  private var pinQuery: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrAccessGroup as String: group,
      kSecAttrService as String: "app.stll.keyboard-pins",
      kSecAttrAccount as String: "selection",
    ]
  }

  func clearPins() -> Bool {
    let status = SecItemDelete(pinQuery as CFDictionary)
    return status == errSecSuccess || status == errSecItemNotFound
  }

  func offerPins(_ json: String?) -> Bool {
    guard clearPins() else { return false }
    guard let json else { return true }
    guard json.utf8.count <= 65536,
          let groups = try? JSONDecoder().decode(
            [KeyboardPinLease.Group].self,
            from: Data(json.utf8)
          ),
          (1 ... 24).contains(groups.count), groups.allSatisfy({ !$0.pins.isEmpty })
    else { return false }
    let lease = KeyboardPinLease(
      id: UUID(),
      created: Date(),
      uptime: ProcessInfo.processInfo.systemUptime,
      groups: groups
    )
    guard let data = try? JSONEncoder().encode(lease) else { return false }
    var item = pinQuery
    item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly
    item[kSecAttrGeneric as String] = Data(lease.id.uuidString.utf8)
    item[kSecValueData as String] = data
    return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
  }

  func pins() -> KeyboardPinLease? {
    var query = pinQuery
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
          let data = item as? Data,
          let lease = try? JSONDecoder().decode(KeyboardPinLease.self, from: data)
    else { return nil }
    guard lease.valid(at: Date(), uptime: ProcessInfo.processInfo.systemUptime) else {
      var expired = pinQuery
      expired[kSecAttrGeneric as String] = Data(lease.id.uuidString.utf8)
      SecItemDelete(expired as CFDictionary)
      return nil
    }
    return lease
  }
}
