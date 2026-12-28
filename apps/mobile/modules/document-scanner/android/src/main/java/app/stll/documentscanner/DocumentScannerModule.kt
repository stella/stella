package app.stll.documentscanner

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.MediaStore
import androidx.core.content.FileProvider
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

private const val CAPTURE_PHOTO_REQUEST_CODE = 0x57E1

/**
 * Android camera capture for attaching full-resolution photos directly in the
 * composer, sharing the same JS bridge as the iOS DocumentScanner module.
 * Writes into a private app-cache folder exposed only via FileProvider so
 * privileged client photos never enter the public gallery.
 */
class DocumentScannerModule : Module() {
  private var pendingPromise: Promise? = null
  private var pendingOutputFile: File? = null

  // One definition block declares every function of the module.
  @Suppress("CyclomaticComplexMethod", "LongMethod")
  override fun definition() =
    ModuleDefinition {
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
        val context = appContext.reactContext
        if (activity == null || context == null) {
          promise.reject("ERR_SCANNER_NO_SCREEN", "There is no screen to take a photo from.", null)
          return@AsyncFunction
        }
        if (pendingPromise != null) {
          promise.reject("ERR_SCANNER_BUSY", "A camera session is already open.", null)
          return@AsyncFunction
        }
        val folder = reviewFolder(review)
        if (folder == null) {
          promise.reject("ERR_SCANNER_FAILED", "Could not create photo folder.", null)
          return@AsyncFunction
        }
        val outputFile = File(folder, "photo.jpg")
        val contentUri =
          FileProvider.getUriForFile(
            context,
            "${context.packageName}.stella.scanner.fileprovider",
            outputFile,
          )
        val intent =
          Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
            putExtra(MediaStore.EXTRA_OUTPUT, contentUri)
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
          }
        if (intent.resolveActivity(activity.packageManager) == null) {
          promise.reject("ERR_SCANNER_UNSUPPORTED", "This device has no camera.", null)
          return@AsyncFunction
        }
        pendingPromise = promise
        pendingOutputFile = outputFile
        try {
          activity.startActivityForResult(intent, CAPTURE_PHOTO_REQUEST_CODE)
        } catch (
          // Any failure must settle the promise, or JavaScript waits forever.
          @Suppress("TooGenericExceptionCaught") cause: Exception,
        ) {
          pendingPromise = null
          pendingOutputFile = null
          outputFile.delete()
          promise.reject("ERR_SCANNER_FAILED", cause.message ?: "Could not open camera.", cause)
        }
      }

      OnActivityResult { _, payload ->
        if (payload.requestCode != CAPTURE_PHOTO_REQUEST_CODE) {
          return@OnActivityResult
        }
        val promise = pendingPromise ?: return@OnActivityResult
        val outputFile = pendingOutputFile
        pendingPromise = null
        pendingOutputFile = null
        // The condition lists the ways a capture has no photo.
        @Suppress("ComplexCondition")
        if (payload.resultCode != Activity.RESULT_OK ||
          outputFile == null ||
          !outputFile.exists() ||
          outputFile.length() == 0L
        ) {
          outputFile?.delete()
          promise.resolve(null)
          return@OnActivityResult
        }
        val uri = Uri.fromFile(outputFile).toString()
        promise.resolve(
          mapOf(
            "uri" to uri,
            "thumbnailUri" to uri,
            "size" to outputFile.length().toInt(),
          ),
        )
      }

      Function("discard") { review: String ->
        reviewFolder(review)?.deleteRecursively()
      }
    }

  // Each early return is a folder that cannot be used.
  @Suppress("ReturnCount")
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
