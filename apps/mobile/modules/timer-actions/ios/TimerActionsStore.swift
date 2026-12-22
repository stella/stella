import Foundation
import Security

/// Where the Lock Screen buttons send their request, and the key they send
/// it with: the server's address, this sign-in's phone id, and the key the
/// server issued for it.
struct TimerActionsConfiguration: Codable {
  let serverUrl: String
  let deviceId: String
  let key: String
  let expiresAt: Double
  let generation: UUID

  func request(action: String, timerId: String? = nil) -> URLRequest? {
    guard let server = URL(string: serverUrl), server.scheme == "https",
      let device = UUID(uuidString: deviceId)
    else { return nil }
    let url = server.appendingPathComponent("v1/me/timer-activity-devices/\(device.uuidString.lowercased())/actions")
    var request = URLRequest(url: url, timeoutInterval: 15)
    request.httpMethod = "POST"
    request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    var body = ["action": action]
    body["timerId"] = timerId
    guard let bytes = try? JSONEncoder().encode(body) else { return nil }
    request.httpBody = bytes
    return request
  }
}

/// The configuration, kept in the keychain like the session: readable once
/// the phone has been unlocked after boot, never restored onto another
/// device, and removed at sign-out.
enum TimerActionsStore {
  private static let service = "app.stll.timer-actions"
  private static let account = "configuration"

  // Only the limited timer credential is shared with the keyboard.
  private static var query: [String: Any] {
    let group = Bundle.main.object(forInfoDictionaryKey: "StellaAppGroup") as? String
      ?? "group." + (Bundle.main.bundleIdentifier ?? "")
    return [
      kSecAttrAccessGroup as String: group,
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }

  static func save(_ configuration: TimerActionsConfiguration) -> Bool {
    guard let data = try? JSONEncoder().encode(configuration) else {
      return false
    }
    let values: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrLabel as String: configuration.generation.uuidString,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
    guard status == errSecItemNotFound else { return status == errSecSuccess }
    let item = query.merging(values) { _, value in value }
    return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
  }

  // A late refusal must never remove a replacement issued during the request.
  static func invalidate(_ configuration: TimerActionsConfiguration) {
    var match = query
    match[kSecAttrLabel as String] = configuration.generation.uuidString
    SecItemDelete(match as CFDictionary)
  }

  static func load() -> TimerActionsConfiguration? {
    var lookup = query
    lookup[kSecReturnData as String] = true
    lookup[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: AnyObject?
    guard SecItemCopyMatching(lookup as CFDictionary, &result) == errSecSuccess,
          let data = result as? Data
    else {
      return nil
    }
    return try? JSONDecoder().decode(TimerActionsConfiguration.self, from: data)
  }

  static func clear() {
    SecItemDelete(query as CFDictionary)
  }
}

enum KeyboardTimerOutcome: Equatable {
  case changed(UUID, Operation)
  case choose, setup, denied, offline, refused, uncertain

  enum Operation: String, Decodable {
    case start, pause, resume
  }

  private struct Change: Decodable {
    let id: UUID
    let action: Operation
    let state: String
  }

  init(data: Data?, response: URLResponse?, error: Error?) {
    if let failure = error as? URLError, failure.code == .notConnectedToInternet {
      self = .offline
      return
    }
    guard error == nil, let http = response as? HTTPURLResponse else {
      self = .uncertain
      return
    }
    switch http.statusCode {
    case 200..<300:
      guard let data, let change = try? JSONDecoder().decode(Change.self, from: data),
        change.state == (change.action == .pause ? "paused" : "running")
      else {
        self = .uncertain
        return
      }
      self = .changed(change.id, change.action)
    case 401: self = .setup
    case 403: self = .denied
    case 409: self = .choose
    case 408: self = .uncertain
    case 400..<500: self = .refused
    default: self = .uncertain
    }
  }
}

// A timer action must never follow a redirect with the device credential.
final class TimerActionTransport: NSObject, URLSessionTaskDelegate {
  static let session = URLSession(configuration: .ephemeral, delegate: TimerActionTransport(), delegateQueue: nil)

  func urlSession(_ session: URLSession, task: URLSessionTask,
                  willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest,
                  completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}
