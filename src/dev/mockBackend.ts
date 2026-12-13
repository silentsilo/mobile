import type { PasswordEntry, SecurityKeyInfo } from "../shared/types";

/**
 * A stand-in for the Rust side, so every screen can be opened in a browser or
 * on a phone before the real flows are wired. Development only, behind
 * `?mock` (or VITE_MOCK=1); `?mock=locked` and `?mock=unlocked` skip the join.
 */

type Handler = (args: Record<string, unknown>) => unknown;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const params = new URLSearchParams(location.search);
const scenario = params.get("mock") ?? import.meta.env.VITE_MOCK_SCENARIO ?? "";
/** `?sync=` `replaced`, `rejoin`, `skipped`, `failed` or `behind`: how a pass ends. */
const syncOutcome = params.get("sync") ?? "";
/** `?syncStep=` milliseconds between progress reports, to watch one go by. */
const syncStepMs = Number(params.get("syncStep") ?? 250);
/** Opened with an iPhone's user agent (the App Store captures): this phone is
 * an iPhone, with its own key, and has no passkeys. */
const onIPhone = /iPhone|iPad/.test(navigator.userAgent);
const PHONE_NAME = onIPhone ? "iPhone" : "Pixel 8";
const PHONE_KEY_KIND = onIPhone ? "secure-enclave" : "android-keystore";

// Listeners the front end registered, so a mocked pass can report itself the
// way the Rust side does. Without these the status line never moves here.
const listeners = new Map<string, Set<number>>();

function emit(event: string, payload: unknown) {
  const w = window as unknown as Record<string, unknown>;
  for (const id of listeners.get(event) ?? []) {
    const cb = w[`_${id}`];
    if (typeof cb === "function") (cb as (e: unknown) => void)({ event, id, payload });
  }
}

/** One blob of a scripted pass: its size, and the bytes reported as it goes. */
const MOCK_UPLOADS = [
  { name: "VID_20260917_holiday.mp4", bytes: 210_000_000, steps: [0, 18_000_000, 61_000_000, 124_000_000, 187_000_000, 210_000_000] },
  { name: "notes.txt", bytes: 4_200, steps: [0, 4_200] },
];

/**
 * A sync pass as the phone sees one: changes out, then blobs, then the
 * report. The large file reports its bytes several times while `done` stands
 * still, which is the case the status line had nothing to say about.
 */
async function runMockSyncPass() {
  const progress = (phase: string, done: number, total: number, bytesDone: number, bytesTotal: number, name: string | null) =>
    emit("sync-progress", {
      silo_id: silo.id,
      phase,
      done,
      total,
      bytes_done: bytesDone,
      bytes_total: bytesTotal,
      file_id: name ? "g1" : null,
      name,
    });

  progress("sending-changes", 0, 3, 0, 0, null);
  await wait(syncStepMs);
  for (const [index, blob] of MOCK_UPLOADS.entries()) {
    for (const moved of blob.steps) {
      progress("uploading", index, MOCK_UPLOADS.length, moved, blob.bytes, blob.name);
      await wait(syncStepMs);
    }
  }
  const report = {
    silo_id: silo.id,
    configured: true,
    ops_pushed: 3,
    ops_fetched: 0,
    blobs_uploaded: MOCK_UPLOADS.length,
    blobs_failed: syncOutcome === "failed" ? 2 : 0,
    needs_rebuild: syncOutcome === "behind",
    needs_rejoin: syncOutcome === "rejoin",
    key_material_replaced: syncOutcome === "replaced",
    skipped: syncOutcome === "skipped",
    // `?sync=offline`: the copy did not answer and rests for a few minutes.
    reached: syncOutcome === "offline" ? 0 : 1,
    targets: [
      {
        id: "t1",
        label: "Google Drive",
        ops_pushed: 3,
        blobs_uploaded: MOCK_UPLOADS.length,
        failed: syncOutcome === "offline" ? "network unreachable" : null,
        last_success: 0,
        retry_in: syncOutcome === "offline" ? 240 : 0,
        waiting: false,
        ops_behind: 0,
      },
    ],
    inbox_imported: syncOutcome === "imported" ? 4 : 0,
    needs_update: syncOutcome === "update",
    error: null,
  };
  emit("sync-report", report);
  return report;
}

let joined = scenario === "locked" || scenario === "unlocked";
let unlocked = scenario === "unlocked";
// Per silo, so the second one does not answer with the first one's settings.
let audit = { enabled: false, kept: false, organisation: false, retention_days: null, waiting: 0 };
// The age limit for earlier versions, as the storage page last set it.
let versionsAge: number | null = null;
let versionsKept = 10;

const settings: Record<string, { lockAfter: number; screenOff: boolean }> = {
  "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0": { lockAfter: 30, screenOff: true },
  "5a5a5a5a-0000-4000-8000-000000000002": { lockAfter: 300, screenOff: false },
};
let backup = {
  vaultId: "",
  photos: false,
  contacts: false,
  wifiOnly: true,
  chargingOnly: false,
  sent: 0,
  lastRun: 0,
  lastError: "",
  photosAllowed: false,
  contactsAllowed: false,
  photosLimited: false,
  notificationsAllowed: true,
  pending: 3,
  remind: true,
  waiting: 0,
  videos: false,
  videosAllowed: false,
  folders: [] as string[],
};
// `?nophonekey` models a silo this phone opens only with its unlock password.
let phoneKey = joined && !new URLSearchParams(location.search).has("nophonekey");

// Two silos, so switching between them can be tried: each carries its own
// settings, which is what the switch has to bring along.
const silos = [
  {
    id: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
    name: "Personal",
    path: "",
    last_opened: Math.floor(Date.now() / 1000),
    present: true,
    unlocked: true,
  },
  {
    id: "5a5a5a5a-0000-4000-8000-000000000002",
    name: "Work",
    path: "",
    last_opened: Math.floor(Date.now() / 1000),
    present: true,
    unlocked: true,
  },
];
let silo = silos[0];
const meta = () => ({ revision: 42, vault_id: silo.id });
const ROOT = "00000000-0000-0000-0000-0000000000ff";

const now = Date.now();
const entry = (id: string, service: string, username: string, url: string, extra: Partial<PasswordEntry> = {}): PasswordEntry => ({
  id,
  service,
  username,
  password: "k7Tq9mRzLv4ePx2Wn8Hc",
  url,
  notes: "",
  category: "General",
  created_at: now,
  updated_at: now,
  ...extra,
});

/** Entries deleted in this session, for Recently deleted. */
let trashed: { entry: PasswordEntry; at: number }[] = [];

let entries: PasswordEntry[] = [
  entry("e1", "GitHub", "you@example.com", "https://github.com", { totp_secret: "JBSWY3DPEHPK3PXP", category: "Development", favorite: true }),
  entry("e2", "Hetzner Cloud", "you@example.com", "https://console.hetzner.cloud", { category: "Development" }),
  entry("e3", "Home router", "admin", "http://192.168.1.1"),
  entry("e4", "Namecheap", "you-example", "https://namecheap.com"),
  entry("e5", "Nextcloud", "you", "https://cloud.example.com"),
  entry("e6", "Proton Mail", "you@proton.me", "https://mail.proton.me", { category: "Email" }),
  entry("e7", "Revolut", "+40 7xx xxx xxx", "https://revolut.com", { category: "Banking", favorite: true, attachments: [{ blob_id: "b1", name: "card.pdf", size_bytes: 1200, blob_key: "" }] }),
];

// A cloud sign-in in progress, which Cancel stops.
let signInStop: (() => void) | null = null;

// A security key "arrives" 2 s after it is asked for, unless cancelled.
let keyWait: ((reason: string) => void) | null = null;
const keyTouch = () =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      keyWait = null;
      resolve();
    }, 2000);
    keyWait = (reason) => {
      clearTimeout(timer);
      keyWait = null;
      reject(reason);
    };
  });

let keys: SecurityKeyInfo[] = [
  { kind: "fido2", credential_id: "05c18a6f", public_key: "3059", key_slot: 1, rp_id: "silentsilo.com", label: "YubiKey 5 NFC", wrapped_dek: "ef", platform: false },
  { kind: "fido2", credential_id: "9d02b7e1", public_key: "3059", key_slot: 2, rp_id: "silentsilo.com", label: "Office PC", wrapped_dek: "ef", platform: true },
];
// &oldfaceid: this phone's key predates the quantum protection.
const oldFaceId = new URLSearchParams(location.search).has("oldfaceid");
if (phoneKey) {
  keys.unshift({ kind: PHONE_KEY_KIND, credential_id: "a1b2c3d4", public_key: "04", key_slot: 3, rp_id: "silentsilo.com", label: PHONE_NAME, wrapped_dek: "ef", platform: true, this_phone: true, superseded: oldFaceId });
}

const folder = (id: string, name: string, path: string) => ({
  kind: "folder", id, parent_id: ROOT, name, path, created_at: 1756900000, updated_at: 1756900000, favorite: false,
});
const file = (id: string, name: string, size: number, mime: string, at: number) => ({
  kind: "file", id, folder_id: ROOT, name, blob_id: `b-${id}`, size_bytes: size, mime_type: mime, content_hash: null, created_at: at, updated_at: at, favorite: false,
});

const normalized = (code: unknown) => String(code ?? "").replace(/[^0-9a-z]/gi, "");

// Failure scenarios for the device check: ?mock&nobio, &nobiohw, &nolock,
// &oldandroid, &nokeystore, &oldwebview, &nowebviewversion, &lowspace, &tee.
const flag = (name: string) => new URLSearchParams(location.search).has(name);
// &invalidated: the phone's key was retired by a fingerprint change.
let keyInvalidated = flag("invalidated");

// The Silo tab's settings, so a change shows after the screen reads it again.
// The unlock password as Keys last set or removed it (`?password` starts with one).
let passwordOn = flag("password");
let passwordSince: number | null = passwordOn ? 1_769_000_000 : null;
// Autofill and passkeys, turned on "in Android's settings" by the button that opens them.
const services = { autofill: false, passkeys: false };
// `?protected`: Home router asks for the fingerprint before a change.
if (flag("protected")) entries = entries.map((e) => (e.id === "e3" ? { ...e, require_reauth: true } : e));
const devices = [
  { id: "d1", label: null as string | null, system_name: PHONE_NAME, platform: onIPhone ? "iOS 18" : "Android 15", is_this_device: true, operations: 40, last_change_at: Date.now() - 60_000 },
  { id: "d2", label: "Office PC" as string | null, system_name: "DESKTOP-7Q", platform: "Windows 11 Pro", is_this_device: false, operations: 900, last_change_at: Date.now() - 86_400_000 },
];
type MockCopy = { id: string; label: string; config: Record<string, unknown>; lastSuccess: number; archive: boolean };
let copies: MockCopy[] = [
  {
    id: "11111111-1111-1111-1111-111111111111",
    label: "",
    config: { kind: "sftp", host: "nas.example.com", port: 22, username: "alex", path: "/backups/silo" },
    lastSuccess: Math.floor(Date.now() / 1000) - 600,
    archive: false,
  },
  {
    id: "22222222-2222-2222-2222-222222222222",
    label: "",
    config: { kind: "google-drive", account: "sam@gmail.com", folder: "Silo" },
    lastSuccess: Math.floor(Date.now() / 1000) - 3600,
    archive: false,
  },
];
// A destination as the list shows it: what was typed, without its secrets.
const copyView = (config: unknown) => {
  const shown = { ...(config as Record<string, unknown>) };
  for (const secret of ["password", "secretAccessKey", "auth", "signIn"]) delete shown[secret];
  return shown;
};
// A fill in progress, which Stop ends the way the Rust side does.
let fillStop: (() => void) | null = null;
// A phone with no key of its own confirms with the unlock password: the
// backend emits `password-confirm` and waits; "wrong" asks again.
let passwordAnswer: ((password: string | null) => void) | null = null;
let nextAsk = 1;
async function confirmWithPassword(action: string) {
  if (phoneKey || !passwordOn) return;
  for (let retry = false; ; retry = true) {
    const id = nextAsk++;
    const given = await new Promise<string | null>((resolve) => {
      passwordAnswer = resolve;
      emit("password-confirm", { id, retry, action });
    });
    passwordAnswer = null;
    if (given !== "wrong") emit("password-confirm-done", id);
    if (given === null) throw "Cancelled.";
    if (given !== "wrong") return;
  }
}

// The silo's files and folders, so an add, rename, move or trash shows in the list.
type MockFolder = ReturnType<typeof folder>;
type MockFile = ReturnType<typeof file>;
let tree: (MockFolder | MockFile)[] = [
  folder("f1", "Documents", "/Documents"),
  folder("f2", "Photos", "/Photos"),
  folder("f3", "Taxes 2025", "/Taxes 2025"),
  file("g1", "car-insurance.jpg", 2_400_000, "image/jpeg", 1756857600),
  file("g2", "lease-agreement.pdf", 880_000, "application/pdf", 1755129600),
  file("g3", "passport-scan.pdf", 1_200_000, "application/pdf", 1751414400),
];
let binned: { item: MockFolder | MockFile; original_path: string }[] = [];
const parentOf = (item: MockFolder | MockFile) => ("parent_id" in item ? item.parent_id : item.folder_id);
const pathOf = (id: string): string => {
  const f = tree.find((i) => i.id === id && i.kind === "folder");
  return id === ROOT || !f ? "" : `${pathOf(parentOf(f))}/${f.name}`;
};
const withPath = (item: MockFolder | MockFile) => ("parent_id" in item ? { ...item, path: pathOf(item.id) } : item);
const changeItem = (id: unknown, change: Partial<MockFolder & MockFile>) => {
  tree = tree.map((i) => (i.id === id ? { ...i, ...change, updated_at: Math.floor(Date.now() / 1000) } : i));
  const changed = tree.find((i) => i.id === id);
  return changed ? withPath(changed) : changed;
};
const binItem = (id: unknown) => {
  const item = tree.find((i) => i.id === id);
  if (!item) return;
  binned = [{ item, original_path: pathOf(parentOf(item)) || "/" }, ...binned];
  tree = tree.filter((i) => i.id !== id);
};
const unbinItem = (id: unknown) => {
  const back = binned.find((b) => b.item.id === id);
  if (back) tree = [...tree, back.item];
  binned = binned.filter((b) => b.item.id !== id);
  return back?.item ?? {};
};
const addFile = (name: string, size: number, mime: string, folderId: unknown) => {
  const added = { ...file(crypto.randomUUID(), name, size, mime, Math.floor(Date.now() / 1000)), folder_id: String(folderId) };
  tree = [...tree, added];
  return added;
};
// `?leftphotos`: a camera photo the phone closed the app on, still in the cache.
let leftPhotos = flag("leftphotos") ? ["/cache/camera/left-1.jpg"] : [];
// `?shared`: a file another app shared, offered until it is saved, sent or declined.
let sharedWaiting = flag("shared")
  ? [{ uri: "content://mock/shared/boarding-pass.pdf", name: "boarding-pass.pdf", size: 64_000, mimeType: "application/pdf" }]
  : [];

const handlers: Record<string, Handler> = {
  device_check: async () => {
    await wait(300);
    return {
      android_release: flag("oldandroid") ? "11" : "16",
      android_supported: !flag("oldandroid"),
      secure_lock: !flag("nolock"),
      strong_biometric: !flag("nobio") && !flag("nobiohw"),
      biometric_status: flag("nobiohw") ? "no_hardware" : flag("nobio") ? "none_enrolled" : "ok",
      keystore: flag("nokeystore") ? "failed" : flag("tee") ? "tee" : "strongbox",
      webview_version: flag("nowebviewversion") ? "" : flag("oldwebview") ? "91.0.4472.114" : "140.0.7339.51",
      webview_ok: !flag("oldwebview"),
      free_bytes: flag("lowspace") ? 200_000_000 : 64_000_000_000,
    };
  },

  app_bootstrap: () => ({
    provisioned: joined,
    locked: joined && !unlocked,
    fido_available: true,
    fido_key_present: true,
    fido_enrolled: phoneKey,
    fido_backup_enrolled: false,
    platform_authenticator: true,
    portable_enrolled: false,
    platform_enrolled: phoneKey,
    // `&keyless` (with `&nophonekey`): a silo made here and left before its first key.
    keyless: flag("keyless") && !phoneKey,
    password_set: flag("password"),
    // `?sender`: Phone backup is set up, so shared files can go in locked.
    backup_sender: flag("sender"),
    silo: joined ? { ...silo, unlocked } : null,
  }),
  // `?password` models a silo that also has an unlock password; any password
  // but "wrong" opens it.
  vault_unlock_with_password: async (args) => {
    await wait(600);
    if (String(args.password ?? "") === "wrong") {
      throw "That password does not open this silo.\u001ferr.password_wrong";
    }
    unlocked = true;
    return { vault_id: silo.id, created_at: 1700049600, revision: 42 };
  },
  vault_join_with_password: async (args) => {
    await wait(600);
    if (String(args.password ?? "") === "wrong") {
      throw "That password does not open this silo.\u001ferr.password_wrong";
    }
    joined = true;
    unlocked = true;
    phoneKey = false;
    silo.name = String(args.name || "Personal");
    return meta();
  },
  password_status: () => ({
    set: passwordOn,
    created_at: passwordSince,
    removable: phoneKey,
    phone_key: phoneKey,
  }),
  password_assess: (args) => {
    const p = String(args.password ?? "");
    const words = p.split("-").filter(Boolean).length;
    return {
      strength: p.length < 8 ? "refused" : words >= 4 || p.length >= 16 ? "strong" : "weak",
      malformed: p.trim() !== p,
    };
  },
  password_set: async () => {
    await wait(600);
    passwordOn = true;
    passwordSince = Math.floor(Date.now() / 1000);
    return null;
  },
  password_remove: () => {
    passwordOn = false;
    passwordSince = null;
    return null;
  },
  password_confirm_answer: (args) => {
    passwordAnswer?.((args.password as string | null) ?? null);
    return null;
  },

  sftp_probe_host_key: async () => {
    await wait(500);
    return "SHA256:k3Hq9vR2mX0pLw7tYc4NfBz8dJ1eUa6sGo5iVh2KqTc";
  },
  vault_preview_join: async (args) => {
    await wait(700);
    const c = args.config as { bucket?: string; url?: string; host?: string };
    if ((c.bucket ?? c.url ?? c.host ?? "").includes("empty")) return { vault_id: null, key_labels: [] };
    return {
      vault_id: silo.id,
      key_labels: ["YubiKey 5 NFC", "Office PC"],
      has_password: flag("password"),
    };
  },
  // Two changes made here kept across setting the silo up again.
  vault_rejoin_here: async (args) => {
    await wait(400);
    if (normalized(args.code).length !== 32) throw "That recovery code does not open this silo.";
    return 2;
  },
  vault_join_with_recovery: async (args) => {
    await wait(900);
    if (normalized(args.code).length !== 32) throw "That recovery code does not open this silo.";
    joined = true;
    unlocked = true;
    phoneKey = false;
    silo.name = String(args.name || "Personal");
    return meta();
  },
  vault_join_with_security_key: async (args) => {
    await keyTouch();
    joined = true;
    unlocked = true;
    phoneKey = false;
    silo.name = String(args.name || "Personal");
    return meta();
  },
  silo_create: async (args) => {
    await wait(600);
    joined = true;
    unlocked = true;
    phoneKey = false;
    silo.name = String(args.name || "Personal");
    return meta();
  },
  silo_resume_new: async () => {
    await wait(300);
    unlocked = true;
    return meta();
  },
  recovery_create: async () => {
    await wait(400);
    return "K7M2-9QXA-R4TD-8VBN-3HJW-6PZC-1YFE-5GSL";
  },
  storage_view: () => ({ configured: true, kind: "sftp", endpoint: "", region: "", bucket: "", prefix: "", pathStyle: false, accessKeyId: "", url: "", host: "nas.example.com", port: 22, username: "alex", path: "/backups/silo", authMethod: "password", hostFingerprint: "", copies: 1 }),
  storage_save: async () => {
    await wait(700);
  },
  // A sign-in "in the browser" after a short wait.
  cloud_providers: () => ["onedrive", "dropbox", "google-drive"],
  icloud_status: () => ({ supported: onIPhone, found: onIPhone, folders: onIPhone ? ["Silo"] : [] }),
  backup_targets_list: () => copies,
  backup_target_add: async (args) => {
    await wait(700);
    copies = [...copies, { id: crypto.randomUUID(), label: "", config: copyView(args.config), lastSuccess: 0, archive: Boolean(args.archive) }];
  },
  backup_target_update: async (args) => {
    await wait(700);
    copies = copies.map((c) => (c.id === args.id ? { ...c, config: copyView(args.config), archive: Boolean(args.archive) } : c));
  },
  // `?islands` shows the warning for devices with no destination in common.
  backup_islands: () =>
    new URLSearchParams(location.search).has("islands")
      ? [
          { name: "", thisDevice: true, copies: ["11111111-1111-1111-1111-111111111111"] },
          { name: "Laptop", thisDevice: false, copies: ["22222222-2222-2222-2222-222222222222"] },
        ]
      : null,
  backup_target_remove: async (args) => {
    await wait(300);
    copies = copies.filter((c) => c.id !== args.id);
  },
  backup_target_fill: async () => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 1500);
      fillStop = () => {
        clearTimeout(timer);
        reject("Stopped.");
      };
    }).finally(() => {
      fillStop = null;
    });
    return 42;
  },
  backup_target_fill_stop: async () => {
    fillStop?.();
  },
  files_left_photos: async () => leftPhotos,
  files_discard_left_photos: async () => {
    leftPhotos = [];
  },
  files_discard_shared: async (args) => {
    const uris = args.uris as string[];
    sharedWaiting = sharedWaiting.filter((f) => !uris.includes(f.uri));
  },
  password_open_attachment: async () => {
    await wait(800);
    return true;
  },
  password_attach_offered: async (args) => {
    await wait(600);
    const file = args.file as { name: string; size: number };
    return { blob_id: crypto.randomUUID(), name: file.name, size_bytes: file.size, blob_key: "" };
  },
  password_delete_attachment: async () => {},
  vault_set_favorite: async (args) => {
    tree = tree.map((i) => (i.id === args.id ? { ...i, favorite: Boolean(args.favorite) } : i));
  },
  vault_list_favorites: async () =>
    tree.filter((i) => i.favorite).map((i) => ({ ...withPath(i), folder_path: pathOf(parentOf(i)) || "/" })),
  vault_list_devices: async () => devices,
  vault_set_device_label: async (args) => {
    const named = devices.find((d) => d.id === args.deviceId);
    if (named) named.label = String(args.label) || null;
  },
  // `?pwned`: every password in the silo is in a breach, seen 3861 times.
  pwned_range: async (args) => {
    await wait(150);
    if (!flag("pwned")) return "";
    const lines: string[] = [];
    for (const e of entries) {
      const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(e.password));
      const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
      if (hex.startsWith(String(args.prefix))) lines.push(`${hex.slice(5)}:3861`);
    }
    return [...new Set(lines)].join("\n");
  },
  audit_read: async () => {
    await wait(500);
    const now = Date.now();
    return {
      entries: [
        { device: "d1", what: "unlocked", i: 7, t: now - 60_000, c: 1, x: { via: "phone key" } },
        { device: "d1", what: "password_copied", i: 6, t: now - 1_800_000, c: 11, o: "e1", l: "GitHub", x: { field: "password" } },
        { device: "d1", what: "entry_edited", i: 5, t: now - 3_600_000, c: 21, o: "e2", l: "Proton Mail" },
        { device: "d2", what: "unlock_refused", i: 4, t: now - 7_200_000, c: 2 },
        { device: "d2", what: "file_added", i: 3, t: now - 90_000_000, c: 30, o: "f1", l: "report.pdf", x: { folder: "Documents" } },
        { device: "d2", what: "file_trashed", i: 2, t: now - 92_000_000, c: 31, o: "f2", l: "old-invoice.pdf" },
        { device: "d2", what: "key_added", i: 1, t: now - 95_000_000, c: 50, o: "k1", l: "YubiKey 5C", x: { kind: "fido2" } },
      ],
      names: { d1: PHONE_NAME, d2: "Office PC" },
      unreadable: 0,
      copies_unread: [],
      refused: 0,
      unproven: 0,
    };
  },
  cloud_sign_in: async (args) => {
    // Cancel stops it the way the Rust side does.
    const stopped = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 900);
      signInStop = () => {
        clearTimeout(timer);
        resolve(true);
      };
    });
    signInStop = null;
    if (stopped) throw "The sign-in was stopped.";
    return {
      id: "5b0f3a2e-9c1d-4e8f-a7b6-2d4c6e8f0a1b",
      account: {
        id: `${String(args.kind)}-account`,
        label: args.kind === "google-drive" ? "sam@gmail.com" : "sam@outlook.com",
        freeBytes: 812 * 1024 ** 3,
        totalBytes: 1024 ** 4,
      },
    };
  },
  cloud_cancel_sign_in: () => {
    signInStop?.();
    return null;
  },
  cloud_discard_sign_in: () => null,
  cloud_list_silos: async () => {
    await wait(400);
    return ["Silo"];
  },
  device_key_enroll: async (args) => {
    await wait(900);
    phoneKey = true;
    keyInvalidated = false;
    keys = [{ kind: PHONE_KEY_KIND, credential_id: "a1b2c3d4", public_key: "04", key_slot: 3, rp_id: "silentsilo.com", label: String(args.label), wrapped_dek: "ef", platform: true }, ...keys];
  },

  device_key_renew: async () => {
    await wait(900);
    keys = keys.map((k) => (k.this_phone ? { ...k, credential_id: "e5f6a7b8", superseded: false } : k));
  },

  // ?mock=locked&invalidated acts like a phone whose fingerprints changed.
  phone_key_state: () => ({ enrolled: phoneKey, usable: phoneKey && !keyInvalidated, invalidated: keyInvalidated }),
  vault_reverify: async () => {
    await confirmWithPassword("entry");
    return null;
  },
  vault_unlock: async () => {
    await wait(700);
    if (keyInvalidated) {
      throw "[invalidated] - The fingerprints or faces on this phone changed, so its silo key stopped working. Open the silo with your recovery code, then add this phone again.";
    }
    unlocked = true;
    return meta();
  },
  vault_unlock_with_recovery: async (args) => {
    await wait(700);
    if (normalized(args.code).length !== 32) throw "That recovery code does not open this silo.";
    unlocked = true;
    return meta();
  },
  security_key_status: () => ({ nfc: true, nfcOn: true, usb: true }),
  security_key_count: () => keys.filter((k) => (k.kind ?? "fido2") === "fido2" && !k.platform).length,
  security_key_cancel: () => {
    keyWait?.("Cancelled");
  },
  vault_unlock_with_security_key: async () => {
    await keyTouch();
    unlocked = true;
    return meta();
  },
  security_key_enroll: async (args) => {
    await keyTouch();
    keys = [...keys, { kind: "fido2", credential_id: crypto.randomUUID(), public_key: "3059", key_slot: 4, rp_id: "silentsilo.com", label: String(args.label || "Security key"), wrapped_dek: "ef", platform: false }];
  },
  vault_lock: () => {
    unlocked = false;
  },

  vault_read_passwords: () => JSON.stringify(entries),
  vault_reveal_password: (args) => JSON.stringify(entries.find((e) => e.id === args.id)),
  vault_upsert_password: (args) => {
    const next = JSON.parse(String(args.json)) as PasswordEntry;
    entries = entries.some((e) => e.id === next.id) ? entries.map((e) => (e.id === next.id ? next : e)) : [...entries, next];
  },
  vault_delete_password: (args) => {
    const gone = entries.find((e) => e.id === args.id);
    if (gone) trashed = [{ entry: gone, at: Math.floor(Date.now() / 1000) }, ...trashed];
    entries = entries.filter((e) => e.id !== args.id);
  },
  vault_password_trash: () =>
    trashed.map(({ entry, at }) => ({
      id: entry.id,
      deleted_at: at,
      service: entry.service,
      username: entry.username,
      kind: entry.type ?? "login",
    })),
  vault_restore_password: (args) => {
    const back = trashed.find((t) => t.entry.id === args.id);
    if (back) entries = [...entries, back.entry];
    trashed = trashed.filter((t) => t.entry.id !== args.id);
  },
  // Any picture or camera frame reads as a two-factor QR code.
  qr_from_pixels: () => "otpauth://totp/Example:you@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Example",
  copy_secret_to_clipboard: () => undefined,
  audit_note: () => undefined,
  audit_status: () => audit,
  audit_set_enabled: (args) => {
    audit = { ...audit, enabled: Boolean(args.enabled), kept: true };
    return audit;
  },

  vault_root_folder: () => ({ id: ROOT, parent_id: null, name: "root", path: "/", created_at: 0, updated_at: 0, favorite: false }),
  vault_list_folder: (args) => tree.filter((i) => parentOf(i) === String(args.folderId)).map(withPath),

  sync_status: () => ({ configured: true, pending_ops: 0, archive_targets: 0 }),
  sync_now: () => runMockSyncPass(),

  fido_list_keys: () => keys,
  fido_remove_key: async (args) => {
    await confirmWithPassword("key");
    keys = keys.filter((k) => k.credential_id !== args.credentialId);
    return { withheld: [] };
  },
  recovery_status: () => ({ enabled: true, created_at: 1769000000 }),
  backup_status: () => backup,
  backup_configure: async (args) => {
    // `?slowBackup`: a save long enough to make another change during it.
    await wait(flag("slowBackup") ? 2000 : 400);
    const settings = args.settings as Record<string, boolean>;
    backup = { ...backup, ...settings, vaultId: settings.photos || settings.contacts ? silo.id : "", photosAllowed: true, contactsAllowed: true };
    return backup;
  },
  files_pick: () => [{ uri: "content://mock/1", name: "Scan.pdf", size: 120000, mimeType: "application/pdf" }],
  files_take_shared: () => sharedWaiting,
  app_busy: () => null,
  // Downloads then builds, as `join-progress` reports it; the screens reload on `vault-changed`.
  vault_rebuild: async () => {
    for (const fetched of [0, 40, 80]) {
      emit("join-progress", { fetched, total: 80, building: false });
      await wait(250);
    }
    emit("join-progress", { fetched: 0, total: 0, building: true });
    await wait(400);
    emit("vault-changed", null);
    return 12;
  },
  // The phone's browser, here a new tab; only SilentSilo's own pages, as in the Rust side.
  app_open_link: (args) => {
    const url = String(args.url);
    if (!url.startsWith("https://github.com/silentsilo/") && !url.startsWith("https://silentsilo.com/")) {
      throw "Only SilentSilo's own pages open from here.";
    }
    window.open(url, "_blank", "noopener");
  },
  // The camera hands back a frame, already in the app's cache.
  files_take_photo: () => "/cache/camera/photo-1.jpg",
  vault_import_offered: async (args) => {
    await wait(300);
    const offered = args.file as { uri: string; name: string; size: number; mimeType?: string };
    sharedWaiting = sharedWaiting.filter((f) => f.uri !== offered.uri);
    return addFile(offered.name, offered.size, offered.mimeType ?? "", args.folderId);
  },
  vault_import_photo: async (args) => {
    await wait(300);
    leftPhotos = leftPhotos.filter((p) => p !== args.path);
    return addFile(String(args.name), 2_100_000, "image/jpeg", args.folderId);
  },
  vault_create_folder: (args) => {
    const made = { ...folder(crypto.randomUUID(), String(args.name), ""), parent_id: String(args.parentId) };
    tree = [...tree, made];
    return withPath(made);
  },
  share_to_inbox: async (args) => {
    await wait(300);
    sharedWaiting = sharedWaiting.filter((f) => f.uri !== (args.file as { uri: string }).uri);
  },
  vault_rename_file: (args) => changeItem(args.fileId, { name: String(args.newName) }),
  vault_move_file: (args) => changeItem(args.fileId, { folder_id: String(args.folderId) }),
  vault_move_folder: (args) => changeItem(args.folderId, { parent_id: String(args.parentId) }),
  vault_list_all_folders: () => [
    { id: ROOT, parent_id: null, name: "root", path: "/", created_at: 0, updated_at: 0, favorite: false },
    ...tree.filter((i) => i.kind === "folder").map(withPath),
  ],
  vault_search: (args) =>
    [file("g1", "car-insurance.jpg", 2_400_000, "image/jpeg", 1756857600), file("g2", "lease-agreement.pdf", 880_000, "application/pdf", 1755129600)]
      .filter((f) => f.name.includes(String(args.query).toLowerCase()))
      .map((f) => ({ ...f, folder_path: "/Documents" })),
  vault_rename_folder: (args) => changeItem(args.folderId, { name: String(args.newName) }),
  vault_trash_file: (args) => binItem(args.fileId),
  vault_trash_folder: (args) => binItem(args.folderId),
  vault_list_trash: () => binned.map((b) => ({ ...b.item, original_path: b.original_path })),
  vault_restore_file: (args) => unbinItem(args.fileId),
  vault_restore_folder: (args) => unbinItem(args.folderId),
  // No ids: everything the screen listed, `shown`.
  vault_purge_trash: (args) => {
    const ids = args.ids as string[];
    const gone = ids.length ? ids : ((args.shown as string[] | undefined) ?? binned.map((b) => b.item.id));
    const before = binned.length;
    binned = binned.filter((b) => !gone.includes(b.item.id));
    return before - binned.length;
  },
  silo_list: () => silos.map((s) => ({ id: s.id, name: s.name, active: s.id === silo.id, unlocked: s.id === silo.id && unlocked })),
  // A large file coming down from storage before another app gets it.
  file_on_phone: async (args) => args.fileId !== "g3",
  file_open_with: async () => {
    await wait(2500);
    return true;
  },
  // Every file has two earlier versions, one from another device.
  file_versions: (args) => {
    const now = Math.floor(Date.now() / 1000);
    const id = String(args.fileId);
    return [
      { blob_id: `${id}-v3`, at: now - 3600, device: "Pixel 10 Pro", is_this_device: true, size_bytes: 52_000, current: true, available: true },
      { blob_id: `${id}-v2`, at: now - 86_400 * 2, device: "Desk", is_this_device: false, size_bytes: 48_500, current: false, available: true },
      { blob_id: `${id}-v1`, at: now - 86_400 * 9, device: "Pixel 10 Pro", is_this_device: true, size_bytes: 31_200, current: false, available: true },
    ];
  },
  file_version_open_with: async () => {
    await wait(800);
    return true;
  },
  file_version_restore: () => undefined,
  // One line per destination, so a removed one leaves the list as it does in the app.
  versions_settings: () => ({
    max_age_days: versionsAge,
    kept: versionsKept,
    bytes_per_copy: copies.map((c) => [
      String(c.config.account ?? c.config.url ?? `${c.config.username}@${c.config.host}`),
      18_400_000,
    ]),
  }),
  versions_set_max_age: (args) => {
    versionsAge = (args.maxAgeDays as number | null) ?? null;
  },
  versions_set_kept: (args) => {
    versionsKept = args.kept as number;
  },
  silo_switch: (args) => {
    silo = silos.find((s) => s.id === args.siloId) ?? silo;
  },
  // The next silo comes to the front; with none left, the phone starts over.
  silo_remove: (args) => {
    const at = silos.findIndex((s) => s.id === args.siloId);
    if (at >= 0) silos.splice(at, 1);
    if (silo.id !== args.siloId) return;
    if (silos[0]) silo = silos[0];
    else joined = false;
  },
  device_name: () => (onIPhone ? "iPhone" : "Pixel 10 Pro"),
  app_theme_set: () => undefined,
  haptic: () => undefined,
  autofill_status: () => ({ supported: true, enabled: services.autofill }),
  autofill_enable: () => {
    services.autofill = true;
  },
  passkeys_status: () => ({ supported: !onIPhone, enabled: services.passkeys }),
  passkeys_enable: () => {
    services.passkeys = true;
  },
  backup_waiting: () => (backup.photos || backup.contacts ? 3 : null),
  backup_media_folders: () => [
    { id: "1", name: "Camera", photos: 41200, videos: 1320, bytes: 230 * 1024 ** 3 },
    { id: "2", name: "Screenshots", photos: 5210, videos: 12, bytes: 6 * 1024 ** 3 },
    { id: "3", name: "WhatsApp Images", photos: 1803, videos: 0, bytes: 2 * 1024 ** 3 },
  ],
  backup_run_now: () => {
    backup = { ...backup, lastRun: Math.floor(Date.now() / 1000) };
    return false;
  },
  lock_after_get: () => settings[silo.id].lockAfter,
  lock_on_screen_off_get: () => settings[silo.id].screenOff,
  lock_on_screen_off_set: (args) => {
    settings[silo.id].screenOff = Boolean(args.on);
  },
  lock_after_set: (args) => {
    settings[silo.id].lockAfter = Number(args.seconds);
  },
  "plugin:event|listen": (args) => {
    const event = String(args.event);
    const handler = Number(args.handler);
    const ids = listeners.get(event) ?? new Set<number>();
    ids.add(handler);
    listeners.set(event, ids);
    return handler;
  },
  "plugin:event|unlisten": (args) => {
    listeners.get(String(args.event))?.delete(Number(args.eventId));
  },
};

export function installMockBackend() {
  const w = window as unknown as Record<string, unknown>;
  let nextListener = 1;
  // The event API calls this before `plugin:event|unlisten`, so without it
  // every unmount threw where the real app has a plugin.
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (event: string, eventId: number) => {
      listeners.get(event)?.delete(eventId);
      delete w[`_${eventId}`];
    },
  };
  w.__TAURI_INTERNALS__ = {
    // A 2x2 PNG for every file, so the preview has something real to decode.
    convertFileSrc: () =>
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVQI12P8z8DAwMDAxMDAwMDAAAANHQEDOg4mPQAAAABJRU5ErkJggg==",
    metadata: { currentWebview: { label: "main", windowLabel: "main" }, currentWindow: { label: "main" } },
    invoke: (cmd: string, args: Record<string, unknown> = {}) => {
      // The Playwright fixture sets this and collects the lines, so
      // `scripts/coverage-map.mjs` can see which commands a test reached.
      if (w.__SILENTSILO_RECORD_CALLS__) console.debug(`[mock-call] ${cmd}`);
      const handler = handlers[cmd];
      if (!handler) {
        console.warn(`[mock] no handler for ${cmd}`);
        return Promise.reject(`[mock] ${cmd} is not mocked`);
      }
      return Promise.resolve().then(() => handler(args));
    },
    transformCallback: (cb: unknown) => {
      const id = nextListener++;
      w[`_${id}`] = cb;
      return id;
    },
  };
}
