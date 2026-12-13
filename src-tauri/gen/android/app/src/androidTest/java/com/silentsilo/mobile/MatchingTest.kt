package com.silentsilo.mobile

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

// Which saved login AutoFill offers for a page or an app. Runs on a device:
// the parsing goes through android.net.Uri.
@RunWith(AndroidJUnit4::class)
class MatchingTest {
  private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
  private val own = context.packageName

  private fun web(url: String, domain: String, scheme: String? = "https") =
    Matching.score(context, url, domain, scheme, "com.android.chrome")

  @Test
  fun theSameSiteMatches() {
    assertEquals(3, web("https://example.com", "example.com"))
    assertEquals(3, web("example.com", "example.com"))
    assertEquals(3, web("https://example.com/login?next=/", "example.com"))
    assertEquals(3, web("HTTPS://Example.COM.", "example.com"))
    assertEquals(3, web("https://example.com:443", "example.com"))
  }

  @Test
  fun theWwwTwinMatchesLower() {
    assertEquals(2, web("https://www.example.com", "example.com"))
    assertEquals(2, web("https://example.com", "www.example.com"))
  }

  @Test
  fun anotherHostNeverMatches() {
    assertEquals(0, web("https://login.example.com", "example.com"))
    assertEquals(0, web("https://example.com", "login.example.com"))
    assertEquals(0, web("https://example.com.evil.net", "example.com"))
    assertEquals(0, web("https://examp1e.com", "example.com"))
    assertEquals(0, web("https://bank.com@evil.net", "bank.com"))
    assertEquals(0, web("https://evil.net\\@bank.com", "bank.com"))
  }

  @Test
  fun schemeAndPortMustAgree() {
    assertEquals(0, web("http://example.com", "example.com"))
    assertEquals(3, web("http://example.com", "example.com", "http"))
    assertEquals(0, web("https://example.com", "example.com", "http"))
    assertEquals(0, web("https://example.com:8443", "example.com"))
    assertEquals(0, web("example.com", "example.com:8443"))
  }

  @Test
  fun aBareNameOrAnAppEntryNeverFillsAPage() {
    assertEquals(0, web("https://localhost", "localhost"))
    assertEquals(0, web("https://www", "www"))
    assertEquals(0, web("", "example.com"))
    assertEquals(0, web("android://cert@com.example.app", "example.com"))
  }

  @Test
  fun anAppMatchesByPackageAndItsOwnCertificate() {
    val origin = AppOrigin.of(context, own)
    assertNotNull(origin)
    assertEquals(3, Matching.score(context, origin!!, null, null, own))
    // Another package, or the right package under a certificate it never had.
    assertEquals(0, Matching.score(context, origin, null, null, "com.android.chrome"))
    assertEquals(0, Matching.score(context, "android://AAAA@$own", null, null, own))
    // A package name alone proves nothing: it can be taken over.
    assertEquals(0, Matching.score(context, "android://$own", null, null, own))
    // A web entry never fills an app.
    assertEquals(0, Matching.score(context, "https://example.com", null, null, own))
  }

  @Test
  fun anAppNamedAfterAnotherAppsCertificateIsRefused() {
    val chrome = AppOrigin.of(context, "com.android.chrome") ?: return
    val forged = "android://" + chrome.removePrefix("android://").substringBefore('@') + "@$own"
    assertEquals(0, Matching.score(context, forged, null, null, own))
  }

  @Test
  fun anAppThatIsNotInstalledHasNoOrigin() {
    assertNull(AppOrigin.of(context, "com.example.not.installed"))
    assertEquals(0, Matching.score(context, "android://AAAA@com.example.not.installed", null, null, "com.example.not.installed"))
  }

  @Test
  fun appOriginsParse() {
    assertEquals("com.example.app" to "abc", AppOrigin.parse("android://abc@com.example.app"))
    assertEquals("com.example.app" to "abc", AppOrigin.parse("ANDROID://abc@com.example.app/path"))
    assertEquals("com.example.app" to null, AppOrigin.parse("android://com.example.app"))
    assertEquals("com.example.app" to null, AppOrigin.parse("android://@com.example.app"))
    assertNull(AppOrigin.parse("android://"))
    assertNull(AppOrigin.parse("android://abc@"))
    assertNull(AppOrigin.parse("https://example.com"))
  }

  @Test
  fun placesReadAsTheUserWouldWriteThem() {
    assertEquals("example.com", Matching.placeOf("https://example.com/login"))
    assertEquals("example.com", Matching.placeOf("example.com"))
    assertEquals("http://example.com:8080", Matching.placeOf("http://example.com:8080/x"))
    assertEquals("com.example.app", Matching.placeOf("android://abc@com.example.app"))
    assertNull(Matching.placeOf("   "))
  }
}
