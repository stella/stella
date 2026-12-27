import CryptoKit
import Foundation

/// App process only. The keyboard receives neither the key nor the encrypted packet.
enum PinSnapshot {
  static func open(code: String, ciphertext: String, context: String) -> String? {
    guard code.utf8.count == 64, code.allSatisfy({ $0.isASCII && $0.isHexDigit }),
          let bytes = Data(base64Encoded: ciphertext), (29 ... 65536).contains(bytes.count),
          let box = try? AES.GCM.SealedBox(combined: bytes)
    else { return nil }

    var key = Data()
    defer { key.resetBytes(in: key.startIndex ..< key.endIndex) }
    var remaining = code[...]
    while !remaining.isEmpty {
      guard let byte = UInt8(remaining.prefix(2), radix: 16) else { return nil }
      key.append(byte)
      remaining = remaining.dropFirst(2)
    }
    guard var plaintext = try? AES.GCM.open(
      box, using: SymmetricKey(data: key), authenticating: Data(context.utf8)
    )
    else { return nil }
    defer { plaintext.resetBytes(in: plaintext.startIndex ..< plaintext.endIndex) }
    return String(data: plaintext, encoding: .utf8)
  }
}
