import ExpoModulesCore
import VisionKit

/// Scans paper with the system document camera, which finds each page's
/// edges, straightens it and corrects its perspective as it captures. The
/// pages stay separate images until the person is done with them, so they
/// can be turned, reordered, removed or added to; `buildPdf` then binds them
/// into one PDF to share or upload.
public class DocumentScannerModule: Module {
  private var session: ScanSession?
  private var photoSession: PhotoSession?

  public func definition() -> ModuleDefinition {
    Name("DocumentScanner")

    // The simulator and some devices have no document camera.
    Function("isSupported") {
      VNDocumentCameraViewController.isSupported
    }

    Function("canTakePhoto") {
      UIImagePickerController.isSourceTypeAvailable(.camera)
    }

    // Captures a single photo with the system camera into the review folder.
    AsyncFunction("capturePhoto") { [self] (review: String, promise: Promise) in
      capturePhoto(into: review, promise: promise)
    }.runOnQueue(.main)

    // A review's pages go into its own folder (`review` names it), so one
    // review's discard leaves another's files alone.
    AsyncFunction("scan") { [self] (review: String, promise: Promise) in
      scan(into: review, promise: promise)
    }.runOnQueue(.main)

    // Binds pages, in the order given and each turned clockwise by its
    // rotation, into one PDF named `name` (already ending in `.pdf`), which
    // is the name the share sheet and the files it saves to show.
    AsyncFunction("buildPdf") { (review: String, name: String, pages: [PdfPageRecord]) in
      try Self.buildPdf(of: review, named: name, pages: pages)
    }

    // Removes every page and PDF a review's scans wrote, once the person is done.
    Function("discard") { (review: String) in
      if let folder = ScanFiles.folder(of: review) {
        ScanFiles.discard(folder)
      }
    }
  }

  private func capturePhoto(into review: String, promise: Promise) {
    guard let folder = ScanFiles.folder(of: review) else {
      promise.reject("ERR_SCANNER_FAILED", "The photo has no review to go to.")
      return
    }
    guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
      promise.reject("ERR_SCANNER_UNSUPPORTED", "This device has no camera.")
      return
    }
    guard self.session == nil, photoSession == nil else {
      promise.reject("ERR_SCANNER_BUSY", "A camera session is already open.")
      return
    }
    guard let presenter = appContext?.utilities?.currentViewController() else {
      promise.reject("ERR_SCANNER_NO_SCREEN", "There is no screen to take a photo from.")
      return
    }
    let picker = UIImagePickerController()
    picker.sourceType = .camera
    picker.cameraCaptureMode = .photo
    let session = PhotoSession { [weak self] image in
      picker.dismiss(animated: true)
      self?.photoSession = nil
      guard let image else {
        promise.resolve(nil)
        return
      }
      DispatchQueue.global(qos: .userInitiated).async {
        switch ScanFiles.write([image], into: folder) {
        case let .success(pages):
          promise.resolve(pages.first?.record)
        case let .failure(failure):
          promise.reject("ERR_SCANNER_FAILED", failure.reason)
        }
      }
    }
    picker.delegate = session
    photoSession = session
    presenter.present(picker, animated: true)
  }

  private func scan(into review: String, promise: Promise) {
    guard let folder = ScanFiles.folder(of: review) else {
      promise.reject("ERR_SCANNER_FAILED", "The scan has no review to go to.")
      return
    }
    guard VNDocumentCameraViewController.isSupported else {
      promise.reject("ERR_SCANNER_UNSUPPORTED", "This device has no document camera.")
      return
    }
    guard self.session == nil else {
      promise.reject("ERR_SCANNER_BUSY", "A scan is already open.")
      return
    }
    guard let presenter = appContext?.utilities?.currentViewController() else {
      promise.reject("ERR_SCANNER_NO_SCREEN", "There is no screen to scan from.")
      return
    }
    let camera = VNDocumentCameraViewController()
    let session = ScanSession { [weak self] outcome in
      camera.dismiss(animated: true)
      self?.session = nil
      switch outcome {
      case .cancelled:
        promise.resolve(nil)
      case let .scanned(images):
        // Encoding full pages takes a moment each; the camera is already
        // closing, so it happens off the main thread.
        DispatchQueue.global(qos: .userInitiated).async {
          switch ScanFiles.write(images, into: folder) {
          case let .success(pages):
            promise.resolve(pages.map(\.record))
          case let .failure(failure):
            promise.reject("ERR_SCANNER_FAILED", failure.reason)
          }
        }
      case let .failed(message):
        promise.reject("ERR_SCANNER_FAILED", message)
      }
    }
    camera.delegate = session
    self.session = session
    presenter.present(camera, animated: true)
  }

  private static func buildPdf(
    of review: String, named name: String, pages: [PdfPageRecord]
  ) throws -> [String: Any] {
    guard let folder = ScanFiles.folder(of: review) else {
      throw ScanFilesException("The scan has no review.")
    }
    switch ScanFiles.buildPdf(name: name, pages: pages, in: folder) {
    case let .success(file):
      return [
        "uri": file.url.absoluteString,
        "pageCount": file.pageCount,
        "size": file.size,
        "sha256Hex": file.sha256Hex,
      ]
    case let .failure(failure):
      throw failure
    }
  }
}

/// A page to put into a PDF: its image file and its clockwise turn.
struct PdfPageRecord: Record {
  @Field var uri: String = ""
  /// Degrees clockwise: 0, 90, 180 or 270.
  @Field var rotation: Int = 0
}
