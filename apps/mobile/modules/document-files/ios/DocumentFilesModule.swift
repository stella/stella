import ExpoModulesCore
import QuickLook

/// The files of opened documents. A document is downloaded natively rather
/// than by the viewer's web view: the storage link allows only the web app's
/// origins, and a native download keeps the bytes out of JavaScript strings
/// until the viewer asks for them. Each file lives in its own folder under
/// caches, protected while the phone is locked, and is removed when its
/// viewer closes; whatever a crash left behind is removed at launch.
public class DocumentFilesModule: Module {
  private var preview: PreviewSession?

  private static let root = FileManager.default
    .urls(for: .cachesDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("opened-documents", isDirectory: true)

  private static let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 30
    configuration.timeoutIntervalForResource = 300
    return URLSession(configuration: configuration)
  }()

  public func definition() -> ModuleDefinition {
    Name("DocumentFiles")

    OnCreate {
      guard FileManager.default.fileExists(atPath: Self.root.path) else {
        return
      }
      do {
        try FileManager.default.removeItem(at: Self.root)
      } catch {
        // Nothing waits on this; the next launch tries again.
        log.warn("Opened documents were not cleared: \(error.localizedDescription)")
      }
    }

    AsyncFunction("download") { (url: URL, fileName: String, promise: Promise) in
      Self.download(url, named: fileName, promise: promise)
    }

    // The viewer asks for the file a slice at a time, so no single message to
    // the web view carries the whole document.
    AsyncFunction("readBase64") { (uri: URL, offset: Int, length: Int) throws -> String in
      guard Self.isOpened(uri), offset >= 0, length > 0 else {
        throw Exception(name: "ERR_DOCUMENT_READ", description: "Not an opened document.")
      }
      let handle = try FileHandle(forReadingFrom: uri)
      defer { try? handle.close() }
      try handle.seek(toOffset: UInt64(offset))
      return try (handle.read(upToCount: length) ?? Data()).base64EncodedString()
    }

    AsyncFunction("preview") { [self] (uri: URL, promise: Promise) in
      openPreview(of: uri, promise: promise)
    }.runOnQueue(.main)

    Function("discard") { (uri: URL) in
      guard Self.isOpened(uri) else {
        return
      }
      do {
        try FileManager.default.removeItem(at: uri.deletingLastPathComponent())
      } catch {
        // The next launch clears it with the rest.
        log.warn("An opened document was not removed: \(error.localizedDescription)")
      }
    }
  }

  private static func download(_ url: URL, named fileName: String, promise: Promise) {
    let folder = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    let destination = folder.appendingPathComponent(safeName(fileName))
    session.downloadTask(with: url) { location, response, error in
      if let error = error as? URLError {
        promise.reject(
          isOffline(error) ? "ERR_DOCUMENT_OFFLINE" : "ERR_DOCUMENT_DOWNLOAD",
          error.localizedDescription
        )
        return
      }
      guard let location, error == nil,
            let status = (response as? HTTPURLResponse)?.statusCode, (200 ..< 300).contains(status)
      else {
        promise.reject("ERR_DOCUMENT_DOWNLOAD", "The document could not be downloaded.")
        return
      }
      store(location, at: destination, promise: promise)
    }.resume()
  }

  /// Moves a finished download into its own folder, protected while the phone
  /// is locked; one that fails leaves nothing behind.
  private static func store(_ location: URL, at destination: URL, promise: Promise) {
    let folder = destination.deletingLastPathComponent()
    do {
      try FileManager.default.createDirectory(
        at: folder, withIntermediateDirectories: true,
        attributes: [.protectionKey: FileProtectionType.complete]
      )
      try FileManager.default.moveItem(at: location, to: destination)
      try FileManager.default.setAttributes(
        [.protectionKey: FileProtectionType.complete], ofItemAtPath: destination.path
      )
      let size = try FileManager.default.attributesOfItem(atPath: destination.path)[.size]
      promise.resolve(["uri": destination.absoluteString, "size": size as? Int ?? 0])
    } catch {
      try? FileManager.default.removeItem(at: folder)
      promise.reject("ERR_DOCUMENT_DOWNLOAD", error.localizedDescription)
    }
  }

  private func openPreview(of uri: URL, promise: Promise) {
    guard Self.isOpened(uri) else {
      promise.reject("ERR_DOCUMENT_READ", "Not an opened document.")
      return
    }
    guard preview == nil else {
      promise.reject("ERR_DOCUMENT_BUSY", "A preview is already open.")
      return
    }
    guard let presenter = appContext?.utilities?.currentViewController() else {
      promise.reject("ERR_DOCUMENT_NO_SCREEN", "There is no screen to preview on.")
      return
    }
    let controller = QLPreviewController()
    let session = PreviewSession(item: uri as NSURL) { [weak self] in
      self?.preview = nil
      promise.resolve(nil)
    }
    controller.dataSource = session
    controller.delegate = session
    preview = session
    presenter.present(controller, animated: true)
  }

  /// A file inside one of this module's folders, never anything else on disk.
  private static func isOpened(_ uri: URL) -> Bool {
    uri.isFileURL
      && uri.standardizedFileURL.deletingLastPathComponent().deletingLastPathComponent()
      .path == root.standardizedFileURL.path
  }

  /// The stored name, which Quick Look shows and reads the type from, as one
  /// path component.
  private static func safeName(_ fileName: String) -> String {
    let name = fileName.replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: ":", with: "_")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return name.isEmpty || name.hasPrefix(".") ? "document\(name)" : name
  }

  private static func isOffline(_ error: URLError) -> Bool {
    [
      .notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotFindHost,
      .cannotConnectToHost, .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff,
    ].contains(error.code)
  }
}

/// One open Quick Look preview of one file: it reports once, when it closes.
private final class PreviewSession: NSObject {
  private let item: NSURL
  private let closed: () -> Void

  init(item: NSURL, closed: @escaping () -> Void) {
    self.item = item
    self.closed = closed
  }
}

extension PreviewSession: QLPreviewControllerDataSource {
  func numberOfPreviewItems(in _: QLPreviewController) -> Int {
    1
  }

  func previewController(
    _: QLPreviewController, previewItemAt _: Int
  ) -> QLPreviewItem {
    item
  }
}

extension PreviewSession: QLPreviewControllerDelegate {
  func previewControllerDidDismiss(_: QLPreviewController) {
    closed()
  }
}
