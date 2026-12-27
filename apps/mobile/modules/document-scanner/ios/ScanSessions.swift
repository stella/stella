import UIKit
import VisionKit

/// How an open document camera closed.
enum ScanOutcome {
  case cancelled
  case scanned([UIImage])
  case failed(String)
}

/// One open document camera: it reports once, however the camera closes.
final class ScanSession: NSObject, VNDocumentCameraViewControllerDelegate {
  private let finish: (ScanOutcome) -> Void

  init(finish: @escaping (ScanOutcome) -> Void) {
    self.finish = finish
  }

  func documentCameraViewController(
    _: VNDocumentCameraViewController,
    didFinishWith scan: VNDocumentCameraScan
  ) {
    finish(.scanned((0 ..< scan.pageCount).map { scan.imageOfPage(at: $0) }))
  }

  func documentCameraViewControllerDidCancel(_: VNDocumentCameraViewController) {
    finish(.cancelled)
  }

  func documentCameraViewController(
    _: VNDocumentCameraViewController,
    didFailWithError error: Error
  ) {
    finish(.failed(error.localizedDescription))
  }
}

/// One open camera photo capture: reports the captured image or nil on cancel.
final class PhotoSession: NSObject {
  private let finish: (UIImage?) -> Void

  init(finish: @escaping (UIImage?) -> Void) {
    self.finish = finish
  }
}

extension PhotoSession: UINavigationControllerDelegate {}

extension PhotoSession: UIImagePickerControllerDelegate {
  func imagePickerController(
    _: UIImagePickerController,
    didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
  ) {
    let image = (info[.editedImage] ?? info[.originalImage]) as? UIImage
    finish(image)
  }

  func imagePickerControllerDidCancel(_: UIImagePickerController) {
    finish(nil)
  }
}
