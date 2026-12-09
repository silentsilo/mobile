package com.silentsilo.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BackupRulesTest {
  @Test
  fun videosAloneKeepBackupScheduled() {
    assertTrue(backupIsOn("vault", photos = false, videos = true, contacts = false))
    assertTrue(watchesMedia(photos = false, videos = true))
  }

  @Test
  fun nothingChosenOrNoSiloIsOff() {
    assertFalse(backupIsOn("vault", photos = false, videos = false, contacts = false))
    assertFalse(backupIsOn("", photos = true, videos = true, contacts = true))
    assertFalse(watchesMedia(photos = false, videos = false))
  }

  @Test
  fun contactsAloneRunWithoutAMediaTrigger() {
    assertTrue(backupIsOn("vault", photos = false, videos = false, contacts = true))
    assertFalse(watchesMedia(photos = false, videos = false))
  }

  @Test
  fun aSkippedItemIsKeptForTheEndOfTheRunOnce() {
    assertEquals("photo:1:2", withDeferred("", "photo:1:2"))
    assertEquals("photo:1:2,video:3:4", withDeferred("photo:1:2", "video:3:4"))
    assertEquals("photo:1:2", withDeferred("photo:1:2", "photo:1:2"))
  }
}
