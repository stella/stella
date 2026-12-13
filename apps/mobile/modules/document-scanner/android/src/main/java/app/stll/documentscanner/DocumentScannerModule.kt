package app.stll.documentscanner

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.provider.MediaStore
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream

private const val CAPTURE_PHOTO_REQUEST_CODE = 0x57E1

/**
 * Android camera capture for attaching photos directly in the composer,
 * sharing the same JS bridge as the iOS DocumentScanner module.
 */
class DocumentScannerModule : Module() {
  private var pendingPromise: Promise? = null
  private var pendingReview: String? = null

  override fun definition() = ModuleDefinition {
    Name("DocumentScanner")

    Function("isSupported") {
      false
    }

    Function("canTakePhoto") {
      val context = appContext.reactContext ?: return@Function false
      context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
    }

    AsyncFunction("capturePhoto") { review: String, promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject("ERR_SCANNER_NO_SCREEN", "There is no screen to take a photo from.", null)
        return@AsyncFunction
      }
      if (pendingPromise != null) {
        promise.reject("ERR_SCANNER_BUSY", "A camera session is already open.", null)
        return@AsyncFunction
      }
      val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
      if (intent.resolveActivity(activity.packageManager) == null) {
        promise.reject("ERR_SCANNER_UNSUPPORTED", "This device has no camera.", null)
        return@AsyncFunction
      }
      pendingPromise = promise
      pendingReview = review
      activity.startActivityForResult(intent, CAPTURE_PHOTO_REQUEST_CODE)
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode != CAPTURE_PHOTO_REQUEST_CODE) {
        return@OnActivityResult
      }
      val promise = pendingPromise ?: return@OnActivityResult
      val review = pendingReview
      pendingPromise = null
      pendingReview = null
      if (payload.resultCode != Activity.RESULT_OK || review == null) {
        promise.resolve(null)
        return@OnActivityResult
      }
      val bitmap = payload.data?.extras?.get("data") as? Bitmap
      if (bitmap == null) {
        promise.resolve(null)
        return@OnActivityResult
      }
      val folder = reviewFolder(review)
      if (folder == null) {
        promise.reject("ERR_SCANNER_FAILED", "Could not create photo folder.", null)
        return@OnActivityResult
      }
      val file = File(folder, "photo.jpg")
      FileOutputStream(file).use { out ->
        bitmap.compress(Bitmap.CompressFormat.JPEG, 92, out)
      }
      val uri = Uri.fromFile(file).toString()
      promise.resolve(
        mapOf(
          "uri" to uri,
          "thumbnailUri" to uri,
          "size" to file.length().toInt(),
        ),
      )
    }

    Function("discard") { review: String ->
      reviewFolder(review)?.deleteRecursively()
    }
  }

  private fun reviewFolder(review: String): File? {
    val cache = appContext.reactContext?.cacheDir ?: return null
    val safe = review.replace(Regex("[^a-zA-Z0-9_-]"), "")
    if (safe.isEmpty()) {
      return null
    }
    val dir = File(File(cache, "stella-scans"), safe)
    if (!dir.exists() && !dir.mkdirs()) {
      return null
    }
    return dir
  }
}
