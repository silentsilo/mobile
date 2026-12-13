import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { CATEGORIES_ROW_ID, isCategoriesRow } from "./shared/passwordUtil";
import type { HandOverHow } from "./ui/HandOver";
import {
  DEFAULT_HISTORY_POLICY,
  withBaseFields,
  withHistory,
  type HistoryPolicy,
} from "./shared/entryHistory";
import type {
  AuditStatus,
  Bootstrap,
  EntryChange,
  FileEntry,
  FolderEntry,
  AuditEntry,
  PasswordAttachment,
  PasswordCategory,
  PasswordEntry,
  RecoveryStatus,
  SecurityKeyInfo,
  TrashItem,
  VaultEntry,
  VaultMeta,
} from "./shared/types";

// Command names and argument shapes are the desktop's, so the flows can move
// into core without the screens changing.

export type StoreConfigInput =
  | {
      kind: "s3";
      endpoint: string;
      region: string;
      bucket: string;
      prefix: string;
      accessKeyId: string;
      secretAccessKey: string | null;
      pathStyle: boolean;
    }
  | { kind: "web-dav"; url: string; username: string; password: string | null }
  | {
      kind: "sftp";
      host: string;
      port: number;
      username: string;
      path: string;
      auth:
        | { method: "password"; password: string | null }
        | { method: "key"; privateKey: string | null; passphrase: string | null };
      hostFingerprint: string | null;
    }
  // The account comes from the sign-in the app holds; `signIn` names it.
  | { kind: CloudKind; signIn: string | null; folder: string }
  | { kind: "icloud"; folder: string };

/** iCloud Drive on this phone, as `icloud_status` answers. */
/** One entry in the password trash, as `vault_password_trash` sends it. */
export type TrashedEntry = {
  id: string;
  deleted_at: number;
  service: string;
  username: string;
  kind: string;
};

export type FileVersion = {
  blob_id: string;
  at: number;
  device: string | null;
  is_this_device: boolean;
  size_bytes: number;
  current: boolean;
  available: boolean;
};

export type VersionsSettings = { max_age_days: number | null; kept: number; bytes_per_copy: [string, number][] };

export type ICloudStatus = { supported: boolean; found: boolean; folders: string[] };

export type CloudKind = "onedrive" | "dropbox" | "google-drive";

/** One place the silo backs up to, as `backup_targets_list` gives it. */
/** A device of the silo and the destinations it writes to, by id. */
export type IslandDevice = { name: string; thisDevice: boolean; copies: string[] };

export type CopyView = {
  id: string;
  label: string;
  config:
    | { kind: "s3"; endpoint: string; bucket: string; prefix: string }
    | { kind: "web-dav"; url: string; username: string }
    | { kind: "sftp"; host: string; username: string; path: string }
    | { kind: "folder"; path: string }
    | { kind: CloudKind; account: string; folder: string }
    | { kind: "icloud"; folder: string };
  /** Unix seconds; 0 for never, or not known while locked. */
  lastSuccess: number;
  archive: boolean;
};

/** What a sign-in reached, as `cloud_sign_in` returns it. */
export type CloudSignIn = {
  id: string;
  account: { id: string; label: string; freeBytes: number | null; totalBytes: number | null };
};

export type JoinPreview = { vault_id: string | null; key_labels: string[]; has_password?: boolean };

/** The unlock password on the open silo. */
export type PasswordStatus = {
  set: boolean;
  created_at: number | null;
  removable: boolean;
  phone_key: boolean;
};

/** What the strength check says as a password is typed. */
export type PasswordAssessment = { strength: "refused" | "weak" | "strong"; malformed: boolean };

/** Measured by doing each operation on the phone, not read from the model. */
export type DeviceCheck = {
  android_release: string;
  /** Absent from an Android build of before iOS: Android. */
  platform?: "android" | "ios";
  android_supported: boolean;
  secure_lock: boolean;
  strong_biometric: boolean;
  /** Why `strong_biometric` is false, as Android says it; absent from older builds. */
  biometric_status?: "ok" | "none_enrolled" | "no_hardware" | "hw_unavailable" | "security_update" | "other";
  keystore: "strongbox" | "tee" | "failed";
  /** Empty when the phone did not report a version that parses. */
  webview_version: string;
  webview_ok: boolean;
  free_bytes: number;
};

/** This phone's own key: a fingerprint change retires it without a word. */
export type PhoneKeyState = { enrolled: boolean; usable: boolean; invalidated: boolean };

export type SyncStatus = { configured: boolean; pending_ops: number; archive_targets: number };

export type SyncReport = {
  silo_id: string;
  configured: boolean;
  ops_pushed: number;
  ops_fetched: number;
  blobs_uploaded: number;
  blobs_failed: number;
  needs_rebuild: boolean;
  needs_rejoin: boolean;
  /**
   * The content key in storage does not open with this phone's key while the
   * records beside it do, so the object was replaced or put back. Rejoining
   * reads the same object, so it is not the answer: the storage is.
   */
  key_material_replaced: boolean;
  /** With `needs_rejoin`: nothing in storage proves a rotation did it. */
  rotation_unproven?: boolean;
  /** Records missing from the middle of another device's history. */
  chain_holes?: string[];
  skipped: boolean;
  /** One per copy the silo backs up to. */
  targets?: TargetStatus[];
  /** Items Phone backup kept in the inbox that this pass added to the silo. */
  inbox_imported?: number;
  /** Items left in the inbox, with why. */
  inbox_refused?: string[];
  /** Why the pass stopped part way, when it did. */
  error?: string | null;
  /** Another device wrote a change only a newer release understands. */
  needs_update?: boolean;
  /** Copies this pass reached. 0 with copies set up means none was checked. */
  reached?: number;
  /** Work left for the next pass, which comes at once. */
  more_to_do?: boolean;
  /** Up to 3 "copy: reason" lines for content that would not upload. */
  blob_errors?: string[];
  /** What the pass did to the unlock password because of another device. */
  password?: PasswordChange;
};

/** Core's `PasswordChange`: set or changed elsewhere, removed elsewhere,
 * dropped by a rotation an older release made, or a removal kept here
 * because no key opens the silo on this phone. */
export type PasswordChange = "none" | "adopted" | "removed-elsewhere" | "dropped-after-rotation" | "kept-after-removal";

/** How one copy fared in a pass. */
export type TargetStatus = {
  id: string;
  label: string;
  ops_pushed: number;
  blobs_uploaded: number;
  /** Why this copy got nothing this pass; null when it kept up. */
  failed: string | null;
  /** Unix seconds of the last pass it took everything, 0 for never. */
  last_success: number;
  /** Seconds until it is tried again, 0 when due now. */
  retry_in: number;
  /** Left alone this pass because it rests after a failure. */
  waiting: boolean;
  /** Left under a replaced key: it takes nothing new until removed and added again. */
  retired?: boolean;
  /** Records it is still owed. */
  ops_behind: number;
};

export type BackupStatus = {
  vaultId: string;
  photos: boolean;
  contacts: boolean;
  wifiOnly: boolean;
  chargingOnly: boolean;
  sent: number;
  lastRun: number;
  lastError: string;
  photosAllowed: boolean;
  contactsAllowed: boolean;
  videos: boolean;
  videosAllowed: boolean;
  folders: string[];
  remind: boolean;
  waiting: number;
  /** iOS: only the photos the user picked can be read. */
  photosLimited: boolean;
  notificationsAllowed: boolean;
  /** Photos and videos on the phone not sent yet, -1 when not known. */
  pending: number;
};

/** One folder of the phone's gallery. */
export type MediaFolder = { id: string; name: string; photos: number; videos: number; bytes: number };

export type BackupSettings = {
  photos: boolean;
  contacts: boolean;
  wifiOnly: boolean;
  chargingOnly: boolean;
  includeExisting: boolean;
  videos: boolean;
  folders: string[];
  remind: boolean;
};

/** A file on the phone or offered by another app, not read yet. */
export type SecurityKeyStatus = { nfc: boolean; nfcOn: boolean; usb: boolean };

/** Where a silo backs up, as the phone may show it: no secrets. */
export type StorageView = {
  configured: boolean;
  kind: string;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  pathStyle: boolean;
  accessKeyId: string;
  url: string;
  host: string;
  port: number;
  username: string;
  path: string;
  authMethod: string;
  hostFingerprint: string;
  copies: number;
};

/** A device that has changed this silo. */
export type DeviceInfo = {
  id: string;
  label: string | null;
  system_name: string | null;
  platform: string | null;
  is_this_device: boolean;
  operations: number;
  last_change_at: number;
};

export type Offered = { uri: string; name: string; size: number; mimeType: string };

export const api = {
  bootstrap: () => invoke<Bootstrap>("app_bootstrap"),
  deviceCheck: () => invoke<DeviceCheck>("device_check"),
  deviceName: () => invoke<string>("device_name"),
  setAppTheme: (choice: "system" | "dark" | "light") => invoke<void>("app_theme_set", { choice }),
  haptic: (kind: "tick" | "confirm" | "reject" | "heavy") => invoke<void>("haptic", { kind }),

  probeHostKey: (host: string, port: number) => invoke<string>("sftp_probe_host_key", { host, port }),
  previewJoin: (config: StoreConfigInput) => invoke<JoinPreview>("vault_preview_join", { config }),
  /** Sets the open silo up again where it is after its key was replaced
   * elsewhere, keeping what this phone had not sent. How many changes were kept. */
  rejoinHere: (siloId: string, code: string) => invoke<number>("vault_rejoin_here", { siloId, code }),
  joinWithRecovery: (config: StoreConfigInput, code: string, name: string) =>
    invoke<VaultMeta>("vault_join_with_recovery", { config, code, name, location: null }),
  joinWithSecurityKey: (config: StoreConfigInput, name: string) =>
    invoke<VaultMeta>("vault_join_with_security_key", { config, name }),
  enrollDeviceKey: (label: string) => invoke<void>("device_key_enroll", { label }),
  renewDeviceKey: () => invoke<void>("device_key_renew"),
  createSilo: (name: string) => invoke<VaultMeta>("silo_create", { name }),
  /** Opens a silo whose making stopped before its first key. */
  resumeNewSilo: () => invoke<VaultMeta>("silo_resume_new"),
  /** The only time the code is shown. */
  createRecovery: () => invoke<string>("recovery_create"),
  /** One destination as the form shows it; the first when `id` is left out. */
  storageView: (id?: string) => invoke<StorageView>("storage_view", { id: id ?? null }),
  saveStorage: (config: StoreConfigInput) => invoke<void>("storage_save", { config }),
  copies: () => invoke<CopyView[]>("backup_targets_list"),
  addCopy: (config: StoreConfigInput, archive = false) =>
    invoke<void>("backup_target_add", { config, archive }),
  updateCopy: (id: string, config: StoreConfigInput, archive: boolean) =>
    invoke<void>("backup_target_update", { id, config, archive }),
  /** Devices with no destination in common with all the others, or `null`. */
  islands: (without?: string) => invoke<IslandDevice[] | null>("backup_islands", { without: without ?? null }),
  removeCopy: (id: string) => invoke<void>("backup_target_remove", { id }),
  /** Fills a destination from the most up-to-date other one; `fill-progress` reports it. */
  fillCopy: (id: string) => invoke<number>("backup_target_fill", { id }),
  stopFill: () => invoke<void>("backup_target_fill_stop"),
  cloudProviders: () => invoke<string[]>("cloud_providers"),
  /** Whether iCloud Drive is here, and the silos already in it. */
  icloudStatus: () => invoke<ICloudStatus>("icloud_status"),
  cloudSignIn: (kind: CloudKind) => invoke<CloudSignIn>("cloud_sign_in", { kind }),
  cloudCancelSignIn: () => invoke<void>("cloud_cancel_sign_in"),
  cloudListSilos: (signIn: string) => invoke<string[]>("cloud_list_silos", { signIn }),
  cloudDiscardSignIn: (signIn: string) => invoke<void>("cloud_discard_sign_in", { signIn }),

  phoneKeyState: () => invoke<PhoneKeyState>("phone_key_state"),
  unlock: () => invoke<VaultMeta>("vault_unlock"),
  /** Asks for the fingerprint again, before a change to several entries
   * marked to ask first. */
  reverify: () => invoke<void>("vault_reverify"),
  /** One entry as stored, its secrets included: an entry marked to ask
   * first asks for the fingerprint, unless confirmed in the last minutes. */
  revealPassword: (id: string) => invoke<string>("vault_reveal_password", { id }),
  unlockWithRecovery: (code: string) => invoke<VaultMeta>("vault_unlock_with_recovery", { code }),
  unlockWithPassword: (password: string) =>
    invoke<VaultMeta>("vault_unlock_with_password", { password }),
  joinWithPassword: (config: StoreConfigInput, password: string, name: string) =>
    invoke<VaultMeta>("vault_join_with_password", { config, password, name }),
  passwordStatus: () => invoke<PasswordStatus>("password_status"),
  passwordAssess: (password: string) => invoke<PasswordAssessment>("password_assess", { password }),
  /** A change asks for the current password, or this phone's key, first. */
  passwordSet: (password: string, confirmedWeak: boolean) =>
    invoke<void>("password_set", { password, confirmedWeak }),
  passwordRemove: () => invoke<void>("password_remove"),
  /** The answer to a `password-confirm` question; null cancels. */
  passwordConfirmAnswer: (id: number, password: string | null) =>
    invoke<void>("password_confirm_answer", { id, password }),
  /** The key's PIN, when it has one, is asked in Android's own dialog. */
  unlockWithSecurityKey: () => invoke<VaultMeta>("vault_unlock_with_security_key"),
  securityKeyStatus: () => invoke<SecurityKeyStatus>("security_key_status"),
  securityKeyCount: () => invoke<number>("security_key_count"),
  cancelSecurityKey: () => invoke<void>("security_key_cancel"),
  enrollSecurityKey: (label: string) => invoke<void>("security_key_enroll", { label }),
  lock: () => invoke<void>("vault_lock", { id: null }),
  lockAfter: () => invoke<number>("lock_after_get"),
  setLockAfter: (seconds: number) => invoke<void>("lock_after_set", { seconds }),
  lockOnScreenOff: () => invoke<boolean>("lock_on_screen_off_get"),
  setLockOnScreenOff: (on: boolean) => invoke<void>("lock_on_screen_off_set", { on }),

  readPasswords: async (): Promise<PasswordEntry[]> => (await api.readPasswordStore()).entries,
  /** The entries and the stored category list, `null` before any was saved. */
  readPasswordStore: async (): Promise<{ entries: PasswordEntry[]; categories: PasswordCategory[] | null }> => {
    const rows = JSON.parse(await invoke<string>("vault_read_passwords")) as unknown[];
    const meta = rows.find(isCategoriesRow);
    return {
      entries: (rows.filter((row) => !isCategoriesRow(row)) as PasswordEntry[]).map(withBaseFields),
      categories: meta ? meta.categories : null,
    };
  },
  /** The whole list under its fixed id, as desktop writes it. */
  saveCategories: (categories: PasswordCategory[]) =>
    invoke<void>("vault_upsert_password", {
      id: CATEGORIES_ROW_ID,
      json: JSON.stringify({ id: CATEGORIES_ROW_ID, type: "meta:categories", categories }),
    }),
  /** `change` says what the save was, for the silo's activity log. */
  upsertPassword: (entry: PasswordEntry, change: EntryChange) =>
    invoke<void>("vault_upsert_password", { id: entry.id, json: JSON.stringify(entry), change }),
  /** Every save from the app: `next` keeps `previous` in its history when
   * what the entry says changed. Returns what was stored. */
  savePassword: async (
    previous: PasswordEntry | undefined,
    next: PasswordEntry,
    change?: EntryChange,
  ): Promise<PasswordEntry> => {
    const saved = withHistory(previous, next, await api.historyPolicy());
    await api.upsertPassword(saved, change ?? (previous ? "edited" : "created"));
    return saved;
  },
  historyPolicy: async (): Promise<HistoryPolicy> => {
    const policy = await invoke<string>("history_policy_get").catch(() => "10");
    return policy === "fit" ? "fit" : Number.parseInt(policy, 10) || DEFAULT_HISTORY_POLICY;
  },
  setHistoryPolicy: (policy: HistoryPolicy) => invoke<void>("history_policy_set", { policy: String(policy) }),
  deletePassword: (entry: PasswordEntry) =>
    invoke<void>("vault_delete_password", { id: entry.id, label: entry.service }),
  /** Entries deleted in the last 30 days: names and dates, never secrets. */
  passwordTrash: () => invoke<TrashedEntry[]>("vault_password_trash"),
  restorePassword: (entry: TrashedEntry) =>
    invoke<void>("vault_restore_password", { id: entry.id, label: entry.service || null }),
  /** `field` names what was copied for the silo's activity log, which records
   * it before the clipboard holds anything. */
  copySecret: (entry: PasswordEntry, text: string, field: string) =>
    invoke<void>("copy_secret_to_clipboard", {
      text,
      audit: { entry_id: entry.id, label: entry.service, field },
    }),
  /** Before an entry's secrets show: the activity log, which an
   * organisation's silo may not do without. */
  noteRevealed: (entry: PasswordEntry) =>
    invoke<void>("audit_note", { note: "entry_revealed", entryId: entry.id, label: entry.service }),
  auditStatus: () => invoke<AuditStatus>("audit_status"),
  setAuditLog: (enabled: boolean) => invoke<AuditStatus>("audit_set_enabled", { enabled }),
  /** The newest events of the open silo's log, from here and every copy. */
  readActivity: () =>
    invoke<{
      entries: AuditEntry[];
      names: Record<string, string>;
      unreadable: number;
      copies_unread: string[];
      refused: number;
      unproven: number;
    }>("audit_read"),

  rootFolder: () => invoke<FolderEntry>("vault_root_folder"),
  listFolder: (folderId: string) => invoke<VaultEntry[]>("vault_list_folder", { folderId }),
  /** Where a file's decrypted bytes are served, for an image or a fetch. */
  fileUrl: (fileId: string) => convertFileSrc(fileId, "silo"),
  /** A PDF's page count, and each page drawn as an image. */
  pdfPagesUrl: (fileId: string) => `${convertFileSrc("", "silo")}pdf/${fileId}/pages`,
  pdfPageUrl: (fileId: string, page: number, width: number) => `${convertFileSrc("", "silo")}pdf/${fileId}/${page}?w=${width}`,
  /** A file out of the silo: saved on the phone, shared or opened in
   * another app. False when the user backed out of a save. */
  openWith: (fileId: string, how: HandOverHow = "open") => invoke<boolean>("file_open_with", { fileId, how }),
  /** Whether the file is on this phone or only in storage. */
  fileOnPhone: (fileId: string) => invoke<boolean>("file_on_phone", { fileId }),
  /** A file's versions, the current one first. */
  fileVersions: (fileId: string) => invoke<FileVersion[]>("file_versions", { fileId }),
  /** An earlier version out of the silo, as `openWith` does for the file. */
  versionOpenWith: (fileId: string, blobId: string, name: string, how: HandOverHow = "open") =>
    invoke<boolean>("file_version_open_with", { fileId, blobId, name, how }),
  /** Makes an earlier version the file's content again. */
  restoreVersion: (fileId: string, blobId: string) => invoke<void>("file_version_restore", { fileId, blobId }),
  versionsSettings: () => invoke<VersionsSettings>("versions_settings"),
  setVersionsMaxAge: (maxAgeDays: number | null) => invoke<void>("versions_set_max_age", { maxAgeDays }),
  setVersionsKept: (kept: number) => invoke<void>("versions_set_kept", { kept }),
  /** A password entry's attached file, the same ways. */
  openAttachment: (entry: PasswordEntry, attachment: PasswordAttachment, how: HandOverHow = "open") =>
    invoke<boolean>("password_open_attachment", {
      blobId: attachment.blob_id,
      name: attachment.name,
      blobKey: attachment.blob_key,
      entryLabel: entry.service,
      how,
    }),
  /** Seals a file picked on the phone for an entry; the entry's save keeps it. */
  attachFile: (file: Offered) => invoke<PasswordAttachment>("password_attach_offered", { file }),
  /** The content of an attachment the entry no longer names. */
  deleteAttachment: (blobId: string) => invoke<void>("password_delete_attachment", { blobId }),

  syncStatus: () => invoke<SyncStatus>("sync_status"),
  syncNow: () => invoke<SyncReport>("sync_now"),

  listKeys: () => invoke<SecurityKeyInfo[]>("fido_list_keys"),
  removeKey: (credentialId: string) => invoke<unknown>("fido_remove_key", { credentialId }),
  recoveryStatus: () => invoke<RecoveryStatus>("recovery_status"),

  backupStatus: () => invoke<BackupStatus>("backup_status"),
  configureBackup: (settings: BackupSettings) => invoke<BackupStatus>("backup_configure", { settings }),
  /** True when a run was already going, so this one did nothing. */
  runBackupNow: () => invoke<boolean>("backup_run_now"),
  pickFiles: () => invoke<Offered[]>("files_pick"),
  openLink: (url: string) => invoke<void>("app_open_link", { url }),
  /** Long work starts or ends: the screen stays on and a lock waits for it. */
  setBusy: (on: boolean) => invoke<void>("app_busy", { on }),
  /** Rebuilds this phone's copy from storage, after it fell behind. */
  rebuild: () => invoke<number>("vault_rebuild"),
  takeShared: () => invoke<Offered[]>("files_take_shared"),
  takePhoto: () => invoke<string | null>("files_take_photo"),
  importOffered: (file: Offered, folderId: string) => invoke<FileEntry>("vault_import_offered", { file, folderId }),
  importPhoto: (path: string, name: string, folderId: string) => invoke<FileEntry>("vault_import_photo", { path, name, folderId }),
  /** Photos the camera took that never reached the silo. */
  leftPhotos: () => invoke<string[]>("files_left_photos"),
  /** Shared files the user chose not to save, so they are not offered again. */
  discardShared: (uris: string[]) => invoke<void>("files_discard_shared", { uris }),
  discardLeftPhotos: () => invoke<void>("files_discard_left_photos"),
  createFolder: (parentId: string, name: string) => invoke<FolderEntry>("vault_create_folder", { parentId, name }),
  shareToInbox: (file: Offered) => invoke<void>("share_to_inbox", { file }),

  renameFile: (fileId: string, newName: string) => invoke<FileEntry>("vault_rename_file", { fileId, newName }),
  moveFile: (fileId: string, folderId: string) => invoke<FileEntry>("vault_move_file", { fileId, folderId }),
  moveFolder: (folderId: string, parentId: string) => invoke<FolderEntry>("vault_move_folder", { folderId, parentId }),
  listAllFolders: () => invoke<FolderEntry[]>("vault_list_all_folders"),
  /** Names across the whole silo, each with the path of its folder. */
  search: (query: string) => invoke<(VaultEntry & { folder_path: string })[]>("vault_search", { query }),
  /** Stars or unstars a file or a folder. */
  setFavorite: (entry: VaultEntry, favorite: boolean) =>
    invoke<void>("vault_set_favorite", { id: entry.id, kind: entry.kind, favorite }),
  /** Every starred file and folder, with where each is. */
  listFavorites: () => invoke<(VaultEntry & { folder_path: string })[]>("vault_list_favorites"),
  listDevices: () => invoke<DeviceInfo[]>("vault_list_devices"),
  /** One hash prefix's range from the breach service. */
  pwnedRange: (prefix: string) => invoke<string>("pwned_range", { prefix }),
  setDeviceLabel: (deviceId: string, label: string) => invoke<void>("vault_set_device_label", { deviceId, label }),
  renameFolder: (folderId: string, newName: string) => invoke<FolderEntry>("vault_rename_folder", { folderId, newName }),
  trashFile: (fileId: string) => invoke<void>("vault_trash_file", { fileId }),
  trashFolder: (folderId: string) => invoke<void>("vault_trash_folder", { folderId }),
  listTrash: () => invoke<TrashItem[]>("vault_list_trash"),
  restoreFile: (fileId: string) => invoke<FileEntry>("vault_restore_file", { fileId }),
  restoreFolder: (folderId: string) => invoke<FolderEntry>("vault_restore_folder", { folderId }),
  /** Every trashed entry when `ids` is empty. */
  purgeTrash: (ids: string[]) => invoke<number>("vault_purge_trash", { ids }),
  /** Empties the trash of the items the screen listed, `shown`. */
  emptyTrash: (shown: string[]) => invoke<number>("vault_purge_trash", { ids: [], shown }),

  listSilos: () => invoke<{ id: string; name: string; active: boolean; unlocked: boolean }[]>("silo_list"),
  switchSilo: (siloId: string) => invoke<void>("silo_switch", { siloId }),
  removeSilo: (siloId: string) => invoke<void>("silo_remove", { siloId }),

  autofillStatus: () => invoke<{ supported: boolean; enabled: boolean }>("autofill_status"),
  enableAutofill: () => invoke<void>("autofill_enable"),
  passkeysStatus: () => invoke<{ supported: boolean; enabled: boolean }>("passkeys_status"),
  enablePasskeys: () => invoke<void>("passkeys_enable"),

  backupWaiting: () => invoke<number | null>("backup_waiting"),
  mediaFolders: () => invoke<MediaFolder[]>("backup_media_folders"),
};
