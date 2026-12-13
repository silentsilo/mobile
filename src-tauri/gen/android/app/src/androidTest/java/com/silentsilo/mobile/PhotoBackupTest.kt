package com.silentsilo.mobile

import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.provider.MediaStore
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.UUID
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

// What photo backup counts as still to send, over real MediaStore rows: the
// chosen folders, the marks, items sent under "Select photos" and the
// deferred list.
@RunWith(AndroidJUnit4::class)
class PhotoBackupTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context: Context = instrumentation.targetContext
  private val prefs = BackupPrefs(context)
  private val tag = UUID.randomUUID().toString().take(8)
  private val added = mutableListOf<Uri>()

  private class Row(val id: Long, val added: Long, val bucket: String)

  @Before
  fun setUp() {
    prefs.clear()
    instrumentation.uiAutomation.grantRuntimePermission(context.packageName, BackupRunner.photoPermission())
    prefs.vaultId = "test"
    prefs.photos = true
  }

  @After
  fun cleanUp() {
    added.forEach { context.contentResolver.delete(it, null, null) }
    prefs.clear()
  }

  // One small image in Pictures/<folder>, the way a camera app adds it.
  private fun photo(folder: String): Row {
    val values = ContentValues().apply {
      put(MediaStore.MediaColumns.DISPLAY_NAME, "e2e-$tag-${added.size}.png")
      put(MediaStore.MediaColumns.MIME_TYPE, "image/png")
      put(MediaStore.MediaColumns.RELATIVE_PATH, "Pictures/e2e-$tag-$folder")
    }
    val uri = context.contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)!!
    added += uri
    context.contentResolver.openOutputStream(uri)!!.use { it.write(PNG) }
    val columns = arrayOf(MediaStore.MediaColumns.DATE_ADDED, MediaStore.MediaColumns.BUCKET_ID)
    context.contentResolver.query(uri, columns, null, null, null)!!.use {
      it.moveToFirst()
      return Row(ContentUris.parseId(uri), it.getLong(0), it.getString(1))
    }
  }

  private fun pending() = BackupRunner(context).pendingCount()

  @Test
  fun onlyTheChosenFoldersCount() {
    val a1 = photo("a")
    photo("a")
    val b = photo("b")
    prefs.folders = a1.bucket
    assertEquals(2, pending())
    prefs.folders = "${a1.bucket},${b.bucket}"
    assertEquals(3, pending())
  }

  @Test
  fun photosAtOrBeforeTheMarksAreSent() {
    val first = photo("a")
    val second = photo("a")
    prefs.folders = first.bucket
    prefs.addedMark = first.added
    prefs.idMark = first.id
    assertEquals(1, pending())
    prefs.addedMark = second.added
    prefs.idMark = second.id
    assertEquals(0, pending())
  }

  @Test
  fun photosSentUnderSelectPhotosAreNotCountedAgain() {
    val first = photo("a")
    photo("a")
    prefs.folders = first.bucket
    prefs.selectedSent = "photo:${first.id}:${first.added}"
    assertEquals(1, pending())
  }

  @Test
  fun deferredItemsCountAndPhotosOffCountsNoPhotos() {
    val first = photo("a")
    prefs.folders = first.bucket
    prefs.deferred = "video:1:2"
    assertEquals(2, pending())
    prefs.photos = false
    assertEquals(1, pending())
  }

  private companion object {
    // A 1x1 transparent PNG.
    val PNG = android.util.Base64.decode(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      android.util.Base64.DEFAULT,
    )
  }
}
