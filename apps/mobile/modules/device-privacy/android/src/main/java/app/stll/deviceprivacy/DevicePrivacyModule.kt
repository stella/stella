package app.stll.deviceprivacy

import android.app.KeyguardManager
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.view.WindowManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val PREFS_NAME = "app.stll.devicePrivacy"
private const val BLUR_ENABLED_KEY = "blurEnabled"

/**
 * Biometric/device-credential authentication and FLAG_SECURE multitasking
 * privacy shield for Android.
 */
class DevicePrivacyModule : Module() {
  override fun definition() =
    ModuleDefinition {
      Name("DevicePrivacy")

      OnActivityEntersForeground {
        applySecureFlag(isBlurEnabled())
      }

      Function("canAuthenticate") {
        canAuthenticateDevice()
      }

      Function("lockMethod") {
        if (hasFingerprintOnly()) "fingerprint" else "screen"
      }

      AsyncFunction("authenticate") { reason: String, promise: Promise ->
        val activity = appContext.currentActivity
        if (activity == null || !canAuthenticateDevice()) {
          promise.resolve(false)
          return@AsyncFunction
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
          promise.resolve(false)
          return@AsyncFunction
        }
        activity.runOnUiThread {
          val authenticators =
            BiometricManager.Authenticators.BIOMETRIC_WEAK or
              BiometricManager.Authenticators.DEVICE_CREDENTIAL
          val prompt =
            BiometricPrompt
              .Builder(activity)
              .setTitle(reason)
              .setAllowedAuthenticators(authenticators)
              .build()
          prompt.authenticate(
            CancellationSignal(),
            activity.mainExecutor,
            object : BiometricPrompt.AuthenticationCallback() {
              override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                promise.resolve(true)
              }

              override fun onAuthenticationError(
                errorCode: Int,
                errString: CharSequence,
              ) {
                promise.resolve(false)
              }
            },
          )
        }
      }

      Function("setPrivacyBlurEnabled") { enabled: Boolean ->
        val context = appContext.reactContext
        context
          ?.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
          ?.edit()
          ?.putBoolean(BLUR_ENABLED_KEY, enabled)
          ?.apply()
        applySecureFlag(enabled)
      }
    }

  // The prompt accepts any enrolled biometric. Name a fingerprint only when
  // it is the only reported biometric hardware and authentication is available.
  private fun hasFingerprintOnly(): Boolean {
    val context = appContext.reactContext
    if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false
    val features = context.packageManager
    val manager = context.getSystemService(BiometricManager::class.java)
    return features.hasSystemFeature(PackageManager.FEATURE_FINGERPRINT) &&
      !features.hasSystemFeature(PackageManager.FEATURE_FACE) &&
      !features.hasSystemFeature(PackageManager.FEATURE_IRIS) &&
      manager?.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK) ==
      BiometricManager.BIOMETRIC_SUCCESS
  }

  private fun isBlurEnabled(): Boolean {
    val context = appContext.reactContext ?: return false
    return context
      .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getBoolean(BLUR_ENABLED_KEY, false)
  }

  private fun applySecureFlag(enabled: Boolean) {
    val activity = appContext.currentActivity ?: return
    activity.runOnUiThread {
      if (enabled) {
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
      } else {
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
      }
    }
  }

  // Each early return is a device service that is missing.
  @Suppress("ReturnCount")
  private fun canAuthenticateDevice(): Boolean {
    val context = appContext.reactContext ?: return false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val manager = context.getSystemService(BiometricManager::class.java) ?: return false
      val authenticators =
        BiometricManager.Authenticators.BIOMETRIC_WEAK or
          BiometricManager.Authenticators.DEVICE_CREDENTIAL
      return manager.canAuthenticate(authenticators) == BiometricManager.BIOMETRIC_SUCCESS
    }
    val keyguard = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
    return keyguard?.isDeviceSecure == true
  }
}
