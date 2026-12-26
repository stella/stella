package app.stll.documentfiles

import android.content.pm.ApplicationInfo
import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.RandomAccessFile
import java.net.ConnectException
import java.net.UnknownHostException
import java.util.UUID
import java.util.concurrent.TimeUnit

class DocumentFilesModule : Module() {
  // Timeouts, with their units beside them.
  @Suppress("MagicNumber")
  private val client =
    OkHttpClient
      .Builder()
      .followRedirects(false)
      .followSslRedirects(false)
      .callTimeout(5, TimeUnit.MINUTES)
      .readTimeout(30, TimeUnit.SECONDS)
      .build()
  private val opened = mutableMapOf<String, RandomAccessFile>()
  private var destroyed = false

  // One definition block declares every function of the module. The numbers are HTTP 200 and byte sizes.
  @Suppress("LongMethod", "MagicNumber")
  override fun definition() =
    ModuleDefinition {
      Name("DocumentFiles")

      AsyncFunction("download") { url: String, _: String, promise: Promise ->
        var pending: RandomAccessFile? = null
        try {
          val context = checkNotNull(appContext.reactContext)
          val request = Request.Builder().url(url).build()
          val debug = (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
          require(request.url.isHttps || (debug && request.url.host in setOf("localhost", "127.0.0.1", "10.0.2.2")))
          val token = UUID.randomUUID().toString()
          val scratch = File.createTempFile("reader-", null, context.cacheDir)
          // Unlink before writing. Even abrupt process death releases the bytes.
          val file = RandomAccessFile(scratch, "rw")
          pending = file
          check(scratch.delete())
          client.newCall(request).execute().use { response ->
            check(response.code == 200)
            val body = checkNotNull(response.body)
            val stream = body.byteStream()
            val buffer = ByteArray(64 * 1024)
            while (true) {
              val count = stream.read(buffer)
              if (count < 0) break
              file.write(buffer, 0, count)
            }
            check(file.length() > 0 && (body.contentLength() < 0 || body.contentLength() == file.length()))
          }
          val size = file.length()
          synchronized(opened) {
            check(!destroyed)
            opened[token] = file
            pending = null
          }
          promise.resolve(mapOf("uri" to token, "size" to size))
        } catch (
          // Any failure must settle the promise, or JavaScript waits forever.
          @Suppress("TooGenericExceptionCaught") error: Exception,
        ) {
          // UnknownHostException and ConnectException share the one rejection below.
          @Suppress("InstanceOfCheckForException")
          val offline = error is UnknownHostException || error is ConnectException
          val code = if (offline) "ERR_DOCUMENT_OFFLINE" else "ERR_DOCUMENT_DOWNLOAD"
          promise.reject(code, "The document could not be downloaded.", null)
        } finally {
          pending?.close()
        }
      }

      AsyncFunction("readBase64") { token: String, offset: Long, length: Int ->
        require(length in 1..(1024 * 1024))
        val bytes = ByteArray(length)
        synchronized(opened) {
          val file = checkNotNull(opened[token])
          require(offset >= 0 && offset <= file.length() - length)
          file.seek(offset)
          file.readFully(bytes)
        }
        Base64.encodeToString(bytes, Base64.NO_WRAP)
      }

      Function("discard") { token: String ->
        synchronized(opened) { opened.remove(token) }?.close()
        Unit
      }

      OnDestroy {
        client.dispatcher.cancelAll()
        synchronized(opened) {
          destroyed = true
          opened.values.forEach { it.close() }
          opened.clear()
        }
      }
    }
}
