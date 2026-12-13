package com.silentsilo.mobile

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.util.UUID

// Files coming into the silo from the phone: the document picker, the
// camera, and other apps' share sheet. Rust reads each one through a file
// descriptor opened here, so nothing is copied out in the clear on the way.
@TauriPlugin
// A rejection the app shows carries its translation key after the English
// and a unit separator, as core's errors do (silentsilo_core::coded).
class FilesPlugin(private val activity: Activity) : Plugin(activity) {
  private var shared: List<Uri> = emptyList()

  override fun load(webView: WebView) {
    takeShare(activity.intent)
  }

  override fun onNewIntent(intent: Intent) {
    takeShare(intent)
  }

  private fun takeShare(intent: Intent?) {
    intent ?: return
    val uris = when (intent.action) {
      Intent.ACTION_SEND -> listOfNotNull(parcelable(intent))
      Intent.ACTION_SEND_MULTIPLE -> parcelables(intent)
      else -> return
    }
    val offered = uris.filter(::foreign)
    if (offered.isNotEmpty()) shared = offered
    // Handled once: a later restart of the activity must not share again.
    intent.action = Intent.ACTION_MAIN
  }

  private fun foreign(uri: Uri): Boolean = fromAnotherApp(uri, activity.packageName)

  @Suppress("DEPRECATION")
  private fun parcelable(intent: Intent): Uri? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    else intent.getParcelableExtra(Intent.EXTRA_STREAM)

  @Suppress("DEPRECATION")
  private fun parcelables(intent: Intent): List<Uri> =
    (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
    else intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)) ?: emptyList()

  // What another app shared and has not been saved yet. Taken once.
  @Command
  fun takeShared(invoke: Invoke) {
    val result = JSObject()
    result.put("files", describe(shared))
    shared = emptyList()
    invoke.resolve(result)
  }

  @Command
  fun pickFiles(invoke: Invoke) {
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType("*/*")
      .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
    startActivityForResult(invoke, intent, "picked")
  }

  @ActivityCallback
  fun picked(invoke: Invoke, result: ActivityResult) {
    val data = result.data
    val uris = mutableListOf<Uri>()
    if (result.resultCode == Activity.RESULT_OK && data != null) {
      val clip = data.clipData
      if (clip != null) {
        for (i in 0 until clip.itemCount) uris += clip.getItemAt(i).uri
      } else {
        data.data?.let { uris += it }
      }
    }
    val out = JSObject()
    out.put("files", describe(uris))
    invoke.resolve(out)
  }

  // The camera app writes into the app's own cache, never the gallery.
  @Command
  fun takePhoto(invoke: Invoke) {
    val dir = File(activity.cacheDir, "camera").apply { mkdirs() }
    val file = File(dir, "${UUID.randomUUID()}.jpg")
    val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
    val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
      .putExtra(MediaStore.EXTRA_OUTPUT, uri)
      .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
    pendingPhoto = file
    try {
      startActivityForResult(invoke, intent, "photoTaken")
    } catch (e: Exception) {
      file.delete()
      invoke.reject("This phone has no camera app to take the photo.\u001ferr.android_no_camera")
    }
  }

  private var pendingPhoto: File? = null

  @ActivityCallback
  fun photoTaken(invoke: Invoke, result: ActivityResult) {
    val file = pendingPhoto
    pendingPhoto = null
    val out = JSObject()
    if (result.resultCode == Activity.RESULT_OK && file != null && file.length() > 0) {
      out.put("path", file.absolutePath)
    } else {
      file?.delete()
    }
    invoke.resolve(out)
  }

  // Hands a decrypted copy to another app. The copy sits in the app's cache
  // under open/, which every lock and every start wipes.
  // Only what Rust decrypted for handing over: these commands take a path.
  private fun fromSilo(invoke: Invoke): File? {
    val file = File(invoke.getArgs().getString("path"))
    val open = File(activity.cacheDir, "open").canonicalFile
    if (!file.canonicalPath.startsWith(open.path + File.separator)) {
      invoke.reject("That file is not one opened from the silo.\u001ferr.android_not_from_silo")
      return null
    }
    return file
  }

  private fun mimeOf(invoke: Invoke): String =
    invoke.getArgs().getString("mimeType", null)?.takeIf { it.isNotEmpty() } ?: "application/octet-stream"

  // Every file handed to another app since the last lock, so the lock takes
  // the read permission back along with the file.
  private val handed = mutableSetOf<Uri>()

  private fun handOut(file: File): Uri {
    val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
    synchronized(handed) { handed.add(uri) }
    return uri
  }

  // The other app runs in a task of its own, not inside SilentSilo's card in
  // Recents, where it would keep showing the file over a locked silo.
  private val ownTask = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NEW_DOCUMENT

  @Command
  fun revokeOpened(invoke: Invoke) {
    val uris = synchronized(handed) { handed.toList().also { handed.clear() } }
    for (uri in uris) {
      try {
        activity.revokeUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
      } catch (_: Exception) {
        // Already gone with the file.
      }
    }
    invoke.resolve()
  }

  // To another app as a file: a chat, mail, a cloud drive.
  @Command
  fun share(invoke: Invoke) {
    val file = fromSilo(invoke) ?: return
    val uri = handOut(file)
    val send = Intent(Intent.ACTION_SEND)
      .setType(mimeOf(invoke))
      .putExtra(Intent.EXTRA_STREAM, uri)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or ownTask)
    try {
      activity.startActivity(Intent.createChooser(send, null).addFlags(ownTask))
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("No app on this phone takes this kind of file.\u001ferr.android_no_app_for_file")
    }
  }

  private var saving: File? = null

  // A copy kept on the phone, where the user chooses: Downloads is one tap.
  @Command
  fun saveAs(invoke: Invoke) {
    val file = fromSilo(invoke) ?: return
    saving = file
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType(mimeOf(invoke))
      .putExtra(Intent.EXTRA_TITLE, file.name)
    startActivityForResult(invoke, intent, "savePicked")
  }

  @ActivityCallback
  fun savePicked(invoke: Invoke, result: ActivityResult) {
    val file = saving
    saving = null
    val uri = result.data?.data
    val answer = JSObject()
    if (result.resultCode != Activity.RESULT_OK || uri == null || file == null) {
      file?.delete()
      answer.put("done", false)
      invoke.resolve(answer)
      return
    }
    // Opened here, before the app is back in front: coming back clears the
    // opened copies, and a copy started after that wrote an empty file. An
    // open file keeps its bytes once its name is gone.
    val input = try {
      file.inputStream()
    } catch (e: Exception) {
      file.delete()
      invoke.reject("The file could not be saved there: ${e.message}")
      return
    }
    // Off the main thread: a large file takes a while to copy.
    Thread {
      try {
        val out = activity.contentResolver.openOutputStream(uri, "w") ?: throw IllegalStateException("no stream")
        out.use { sink -> input.use { it.copyTo(sink) } }
        answer.put("done", true)
        invoke.resolve(answer)
      } catch (e: Exception) {
        invoke.reject("The file could not be saved there: ${e.message}")
      } finally {
        input.close()
        file.delete()
      }
    }.start()
  }

  @Command
  fun openWith(invoke: Invoke) {
    val file = fromSilo(invoke) ?: return
    val uri = handOut(file)
    val mime = mimeOf(invoke)
    val view = Intent(Intent.ACTION_VIEW)
      .setDataAndType(uri, mime)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or ownTask)
    try {
      activity.startActivity(Intent.createChooser(view, null).addFlags(ownTask))
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("No app on this phone opens this kind of file.\u001ferr.android_no_app_for_file")
    }
  }

  // A provider's sign-in page, in the phone's own browser rather than the
  // app's webview, so the password and second factor reach the provider
  // only. Its answer comes back to 127.0.0.1 in this app.
  @Command
  fun openBrowser(invoke: Invoke) {
    val uri = Uri.parse(invoke.getArgs().getString("url"))
    if (uri.scheme != "https") {
      invoke.reject("Not a sign-in page.")
      return
    }
    try {
      activity.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("No browser on this phone opens the sign-in page.\u001ferr.android_no_browser")
    }
  }

  // A read-only descriptor Rust takes ownership of and closes.
  @Command
  fun openFd(invoke: Invoke) {
    val uri = Uri.parse(invoke.getArgs().getString("uri"))
    if (!foreign(uri)) {
      invoke.reject("This file could not be opened.\u001ferr.android_file_not_opened")
      return
    }
    try {
      val fd = activity.contentResolver.openFileDescriptor(uri, "r")?.detachFd()
      if (fd == null) {
        invoke.reject("This file could not be opened.\u001ferr.android_file_not_opened")
        return
      }
      val out = JSObject()
      out.put("fd", fd)
      invoke.resolve(out)
    } catch (e: Exception) {
      invoke.reject("This file could not be opened.\u001ferr.android_file_not_opened")
    }
  }

  private fun describe(uris: List<Uri>): JSArray {
    val list = JSArray()
    for (uri in uris) {
      val item = JSObject()
      item.put("uri", uri.toString())
      var name = uri.lastPathSegment ?: "file"
      var size = -1L
      try {
        activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { rows ->
          if (rows.moveToFirst()) {
            rows.getString(0)?.let { name = it }
            if (!rows.isNull(1)) size = rows.getLong(1)
          }
        }
      } catch (_: Exception) {
      }
      item.put("name", name)
      item.put("size", size)
      item.put("mimeType", activity.contentResolver.getType(uri) ?: "")
      list.put(item)
    }
    return list
  }
}

// Content another app offers, never a raw path or this app's own files:
// those it would read with SilentSilo's access, not the sender's. A user id
// in front ("0@") still names this app's own provider.
internal fun fromAnotherApp(uri: Uri, ownPackage: String): Boolean =
  uri.scheme == "content" && uri.authority?.substringAfterLast('@')?.startsWith(ownPackage) != true
