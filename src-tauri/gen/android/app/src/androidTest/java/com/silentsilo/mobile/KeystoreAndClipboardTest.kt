package com.silentsilo.mobile

import android.content.Context
import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.util.UUID
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

// The inbox signing key in the Android Keystore, and the clipboard clear.
@RunWith(AndroidJUnit4::class)
class KeystoreAndClipboardTest {
  private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
  private val vault = "test-" + UUID.randomUUID()

  @After
  fun cleanUp() {
    SenderKeys.remove(vault)
    ClipClear.done(context)
  }

  private fun publicKeyOf(point: ByteArray): ECPublicKey {
    val params = AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }
    val spec = ECPublicKeySpec(
      ECPoint(BigInteger(1, point.copyOfRange(1, 33)), BigInteger(1, point.copyOfRange(33, 65))),
      params.getParameterSpec(ECParameterSpec::class.java),
    )
    return KeyFactory.getInstance("EC").generatePublic(spec) as ECPublicKey
  }

  @Test
  fun theSenderKeyIsAStableP256Point() {
    val first = SenderKeys.publicKey(vault)
    assertNotNull(first)
    assertEquals(65, first!!.size)
    assertEquals(0x04.toByte(), first[0])
    assertArrayEquals(first, SenderKeys.publicKey(vault))
  }

  @Test
  fun itsSignaturesVerifyUnderThatPoint() {
    val point = SenderKeys.publicKey(vault)!!
    val message = "inbox item".toByteArray()
    val signature = SenderKeys.sign(vault, message)
    assertNotNull(signature)
    val verify = Signature.getInstance("SHA256withECDSA")
    verify.initVerify(publicKeyOf(point))
    verify.update(message)
    assertTrue(verify.verify(signature))
    verify.initVerify(publicKeyOf(point))
    verify.update("another item".toByteArray())
    assertFalse(verify.verify(signature))
  }

  @Test
  fun eachSiloHasItsOwnKeyAndRemovedMeansGone() {
    val other = "test-" + UUID.randomUUID()
    try {
      val a = SenderKeys.publicKey(vault)!!
      val b = SenderKeys.publicKey(other)!!
      assertFalse(a.contentEquals(b))
      SenderKeys.remove(vault)
      assertNull(SenderKeys.sign(vault, byteArrayOf(1)))
      assertFalse(a.contentEquals(SenderKeys.publicKey(vault)!!))
    } finally {
      SenderKeys.remove(other)
    }
  }

  @Test
  fun anAlarmForAnOlderCopyLeavesTheNewOneAlone() {
    ClipClear.schedule(context, 60_000)
    val serial = ClipClear.serial(context)
    val receiver = ClipClearReceiver()
    receiver.onReceive(context, Intent().putExtra("serial", serial - 1))
    assertTrue(ClipClear.pending(context))
    receiver.onReceive(context, Intent())
    assertTrue(ClipClear.pending(context))
    receiver.onReceive(context, Intent().putExtra("serial", serial))
    assertFalse(ClipClear.pending(context))
  }

  @Test
  fun aCopyPastItsTimeIsClearedWhenTheAppLooks() {
    ClipClear.schedule(context, 60_000)
    ClipClear.clearIfDue(context)
    assertTrue(ClipClear.pending(context))
    ClipClear.schedule(context, 0)
    ClipClear.clearIfDue(context)
    assertFalse(ClipClear.pending(context))
  }
}
