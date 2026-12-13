package com.silentsilo.mobile

import android.content.Context
import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

// Whose word the app takes: which browsers may name the site on screen, and
// which shared content is another app's rather than SilentSilo's own.
@RunWith(AndroidJUnit4::class)
class TrustedSourcesTest {
  private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
  private val own = context.packageName

  private fun installed(pkg: String) =
    try {
      context.packageManager.getPackageInfo(pkg, 0)
      true
    } catch (_: Exception) {
      false
    }

  @Test
  fun chromeIsATrustedBrowser() {
    assumeTrue(installed("com.android.chrome"))
    assertTrue(TrustedBrowsers.contains(context, "com.android.chrome"))
  }

  @Test
  fun anyOtherAppIsNot() {
    assertFalse(TrustedBrowsers.contains(context, own))
    assertFalse(TrustedBrowsers.contains(context, "com.android.settings"))
    assertFalse(TrustedBrowsers.contains(context, "com.example.not.installed"))
  }

  @Test
  fun sharedContentFromAnotherAppIsTaken() {
    assertTrue(fromAnotherApp(Uri.parse("content://com.android.providers.media.documents/document/image%3A1"), own))
    assertTrue(fromAnotherApp(Uri.parse("content://media/external/images/media/1"), own))
  }

  @Test
  fun rawPathsAreRefused() {
    assertFalse(fromAnotherApp(Uri.parse("file:///data/data/$own/files/vault.db"), own))
    assertFalse(fromAnotherApp(Uri.parse("/sdcard/Download/x.txt"), own))
  }

  @Test
  fun thisAppsOwnFilesAreRefused() {
    assertFalse(fromAnotherApp(Uri.parse("content://$own.fileprovider/open/a/lease.txt"), own))
    // The same provider named with a user id in front still reaches it.
    assertFalse(fromAnotherApp(Uri.parse("content://0@$own.fileprovider/open/a/lease.txt"), own))
    assertFalse(fromAnotherApp(Uri.parse("content://10@$own.fileprovider/camera/p.jpg"), own))
  }

  @Test
  fun thePasskeyPromptNamesTheSite() {
    assertEquals("example.com", PasskeyCaller.site("""{"rp":{"id":"example.com"}}""", "https://other.net"))
    assertEquals("example.com", PasskeyCaller.site("""{"rpId":"example.com"}""", "https://other.net"))
    assertEquals("other.net", PasskeyCaller.site("not json", "https://other.net"))
    assertEquals("android:apk-key-hash:abc", PasskeyCaller.site("{}", "android:apk-key-hash:abc"))
  }
}
