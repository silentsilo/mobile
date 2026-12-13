import { listen } from "@tauri-apps/api/event";
import { Check, ChevronRight, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type BackupSettings, type BackupStatus, type MediaFolder } from "../api";
import { decodeAppError, formatAppError, plainError } from "../shared/errors";
import { formatBytes } from "../shared/format";
import { Notice, Sheet, Skeleton, ToggleRow, TopBar, useToast } from "../ui/chrome";
import { dateLocale, hasKey, t, useLocale } from "../i18n";
import { isIOS } from "../ui/platform";

/** The silo folder backups land in; its name stays as the phone writes it. */
const BACKUP_FOLDER = "Phone backup";

/** A count with the language's digit grouping. */
const num = (n: number) => n.toLocaleString(dateLocale());

/** How long ago, in the words desktop's status lines use. */
function ago(seconds: number) {
  if (!seconds) return t("files.age_not_yet");
  const minutes = Math.round((Date.now() / 1000 - seconds) / 60);
  if (minutes < 1) return t("files.age_just_now");
  if (minutes < 60) return t("files.age_minutes", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("files.age_hours", { count: hours });
  const days = Math.round(hours / 24);
  return days === 1 ? t("files.age_yesterday") : t("files.age_days", { count: days });
}

/** What the last run wrote: a reason the phone gave a code for, in the
 * app's language; anything else (a file and why it failed) as written. */
function lastRunError(text: string) {
  const { code, params } = decodeAppError(text);
  return code?.startsWith("files.backup_") && hasKey(code) ? t(code, params) : plainError(text);
}

export function PhoneBackup({ onBack }: { onBack: () => void }) {
  useLocale();
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  // Changes made while one still saves: applied after it, never dropped.
  const queued = useRef<Partial<BackupSettings> | null>(null);
  const latest = useRef(status);
  latest.current = status;
  const [error, setError] = useState<string | null>(null);
  // Turning photos or videos on asks whether to send what is already there.
  const [askExisting, setAskExisting] = useState<"photos" | "videos" | null>(null);
  const [folders, setFolders] = useState<MediaFolder[] | null>(null);
  const [choosingFolders, setChoosingFolders] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [waiting, setWaiting] = useState<number | null>(null);
  // Said before Android asks for access, the first time each kind is turned on.
  const [disclosing, setDisclosing] = useState<"photos" | "videos" | "contacts" | null>(null);
  // Backup sends with this phone's own key: a silo opened with its password
  // alone has none to send with.
  const [noPhoneKey, setNoPhoneKey] = useState(false);
  const toast = useToast();
  useEffect(() => {
    api.phoneKeyState().then((key) => setNoPhoneKey(!key.enrolled), () => setNoPhoneKey(false));
  }, []);

  const load = useCallback(() => {
    api.backupStatus().then(setStatus, (e) => setError(formatAppError(e)));
  }, []);

  // The job runs on its own schedule, so what it did is read again while
  // this screen is open.
  useEffect(() => {
    load();
    const readWaiting = () => api.backupWaiting().then(setWaiting, () => setWaiting(null));
    readWaiting();
    const timer = window.setInterval(() => {
      api.backupStatus().then((s) => !saving.current && setStatus(s), () => {});
    }, 5000);
    // A pass may have added what was waiting.
    const stop = listen("sync-report", () => void readWaiting());
    return () => {
      window.clearInterval(timer);
      void stop.then((unlisten) => unlisten());
    };
  }, [load]);

  const apply = async (change: Partial<BackupSettings>): Promise<void> => {
    const now = latest.current;
    if (!now) return;
    if (saving.current) {
      queued.current = { ...queued.current, ...change };
      setStatus((s) => s && { ...s, ...change });
      return;
    }
    const settings = {
      photos: now.photos,
      videos: now.videos,
      folders: now.folders,
      contacts: now.contacts,
      wifiOnly: now.wifiOnly,
      chargingOnly: now.chargingOnly,
      remind: now.remind,
      includeExisting: false,
      ...change,
    };
    // The switch moves now; the phone may take a few seconds to reach storage.
    setStatus({ ...now, ...settings });
    saving.current = true;
    setBusy(true);
    setError(null);
    try {
      // Read by a queued change before the next render.
      latest.current = await api.configureBackup(settings);
      setStatus(latest.current);
    } catch (e) {
      setError(formatAppError(e));
      queued.current = null;
      load();
    } finally {
      saving.current = false;
      setBusy(false);
    }
    const next = queued.current;
    queued.current = null;
    if (next) return apply(next);
  };

  const readFolders = async () => {
    try {
      const listed = await api.mediaFolders();
      setFolders(listed);
      return listed;
    } catch (e) {
      toast(formatAppError(e));
      return null;
    }
  };

  // Android shows what is read before its own prompt, as Google Play asks.
  // iOS goes straight to its prompt: Apple refuses a screen that can be
  // dismissed before it (5.1.1).
  const disclose = (kind: "photos" | "videos" | "contacts") => {
    if (!isIOS) {
      setDisclosing(kind);
      return;
    }
    if (kind === "contacts") void apply({ contacts: true });
    else askAboutExisting(kind);
  };

  // Counted first, so "All" says what it would send.
  const askAboutExisting = (kind: "photos" | "videos") => {
    setAskExisting(kind);
    if (!folders) void readFolders();
  };

  const openFolders = async () => {
    setChosen(status?.folders ?? []);
    setChoosingFolders(true);
    if (!folders) await readFolders();
  };

  // What "all existing" would send, in the folders backed up.
  const existing = (kind: "photos" | "videos") => {
    if (!folders || !status) return null;
    const inScope =
      status.folders.length === 0
        ? isIOS ? folders.slice(0, 1) : folders
        : folders.filter((f) => status.folders.includes(f.id));
    const count = inScope.reduce((n, f) => n + (kind === "photos" ? f.photos : f.videos), 0);
    // Folder sizes cover photos and videos together; shared out by count.
    const bytes = inScope.reduce((n, f) => n + (f.photos + f.videos ? (f.bytes * (kind === "photos" ? f.photos : f.videos)) / (f.photos + f.videos) : 0), 0);
    return { count, bytes };
  };

  // Android runs it here in the app, for as long as it takes: the screen
  // stays on meanwhile. iOS hands it to a thread and answers at once.
  const [sending, setSending] = useState(false);
  const runNow = async () => {
    setSending(true);
    await api.setBusy(true).catch(() => undefined);
    if (!isIOS) toast(t("files.backup_running_here"));
    try {
      const already = await api.runBackupNow();
      toast(t(already ? "files.backup_already_running" : isIOS ? "files.backup_run_soon" : "files.backup_run_done"));
    } catch (e) {
      toast(formatAppError(e));
    } finally {
      setSending(false);
      await api.setBusy(false).catch(() => undefined);
    }
  };

  const toggle = (label: string, hint: string, on: boolean, onChange: () => void, first = false) => (
    <ToggleRow label={label} hint={hint} checked={on} busy={busy} onChange={onChange} first={first} />
  );

  const on = !!status && (status.photos || status.videos || status.contacts);
  const media = !!status && (status.photos || status.videos);
  const offer = askExisting ? existing(askExisting) : null;

  return (
    <div className="screen">
      <TopBar onBack={onBack} backLabel={t("files.back_silo")} />
      <div className="screen-body tight" style={{ gap: 16 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "0 4px" }}>
          <h1 className="title">{t("files.backup_title")}</h1>
          <p className="hint">{t("files.backup_intro", { folder: BACKUP_FOLDER })}</p>
        </div>
        {noPhoneKey && <Notice tone="warning">{t("err.backup_needs_phone_key")}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
        {!status && !error && <Skeleton avatar={false} rows={3} />}
        {status && (
          <>
            {/* Access taken back in the phone's settings stops the backup
                without a word from the job: said here. */}
            {(status.photos && !status.photosAllowed) || (status.videos && !status.videosAllowed) ? (
              <Notice tone="warning">{t("files.backup_photos_revoked")}</Notice>
            ) : (
              (status.photos || status.videos) && status.photosLimited && <Notice tone="warning">{t("files.backup_photos_limited")}</Notice>
            )}
            {status.contacts && !status.contactsAllowed && <Notice tone="warning">{t("files.backup_contacts_revoked")}</Notice>}
            {status.remind && !status.notificationsAllowed && (status.photos || status.videos || status.contacts) && (
              <Notice tone="warning">{t("files.backup_notifications_off")}</Notice>
            )}
            <div className="panel">
              {toggle(t("files.backup_photos"), t("files.backup_photos_hint"), status.photos, () => (status.photos ? void apply({ photos: false }) : status.photosAllowed ? askAboutExisting("photos") : disclose("photos")), true)}
              {toggle(t("files.backup_videos"), t("files.backup_videos_hint"), status.videos, () => (status.videos ? void apply({ videos: false }) : status.videosAllowed ? askAboutExisting("videos") : disclose("videos")))}
              {toggle(t("files.backup_contacts"), t("files.backup_contacts_hint"), status.contacts, () => (status.contacts ? void apply({ contacts: false }) : status.contactsAllowed ? void apply({ contacts: true }) : disclose("contacts")))}
            </div>
            {media && (
              <div className="panel">
                <button className="row" style={{ minHeight: 60 }} onClick={() => void openFolders()}>
                  <span className="row-text">
                    <span className="row-title">{t("files.backup_folders")}</span>
                    <span className="row-sub">{t("files.backup_folders_hint")}</span>
                  </span>
                  <span className="muted">
                    {status.folders.length === 0
                      ? t("files.backup_folders_all")
                      : t("files.backup_folders_chosen", { count: status.folders.length })}
                  </span>
                  <ChevronRight size={18} color="var(--text-dim)" />
                </button>
              </div>
            )}
            {on && (
              <div className="panel">
                {toggle(t("files.backup_wifi_only"), t("files.backup_wifi_only_hint"), status.wifiOnly, () => void apply({ wifiOnly: !status.wifiOnly }), true)}
                {toggle(t("files.backup_charging_only"), t("files.backup_charging_only_hint"), status.chargingOnly, () => void apply({ chargingOnly: !status.chargingOnly }))}
                {toggle(t("files.backup_remind"), t("files.backup_remind_hint"), status.remind, () => void apply({ remind: !status.remind }))}
              </div>
            )}
            {on && (
              <div className="panel" style={{ gap: 10, padding: 16 }}>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span className="muted">{t("files.backup_sent")}</span>
                  <span>{num(status.sent)}</span>
                </div>
                {(status.photos || status.videos) && status.pending >= 0 && (
                  <div style={{ display: "flex", justifyContent: "space-between" }}>
                    <span className="muted">{t("files.backup_pending")}</span>
                    <span>{num(status.pending)}</span>
                  </div>
                )}
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span className="muted">{t("files.backup_waiting")}</span>
                  <span>{waiting === null ? t("files.backup_unknown") : num(waiting)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span className="muted">{t("files.backup_last_run")}</span>
                  <span>{ago(status.lastRun)}</span>
                </div>
                {status.lastError && <Notice tone="error">{lastRunError(status.lastError)}</Notice>}
                <button className="btn secondary" onClick={runNow} disabled={busy || sending} aria-busy={sending}>
                  <RefreshCw size={18} />
                  {t("files.backup_now")}
                </button>
              </div>
            )}
            {on && (
              <p className="hint" style={{ padding: "0 4px" }}>
                {t(isIOS ? "files.backup_battery_hint_ios" : "files.backup_battery_hint")}
              </p>
            )}
          </>
        )}
      </div>

      <Sheet
        open={disclosing !== null}
        onClose={() => setDisclosing(null)}
        title={
          disclosing === "contacts"
            ? t("files.backup_disclose_contacts_title")
            : disclosing === "videos"
              ? t("files.backup_disclose_videos_title")
              : t("files.backup_disclose_photos_title")
        }
      >
        <p className="hint">
          {disclosing === "contacts"
            ? t("files.backup_disclose_contacts")
            : disclosing === "videos"
              ? t("files.backup_disclose_videos")
              : t("files.backup_disclose_photos")}
        </p>
        <p className="hint">{t("files.backup_disclose_storage")}</p>
        <p className="hint small">{t(isIOS ? "files.backup_disclose_next_ios" : "files.backup_disclose_next")}</p>
        <button
          className="btn"
          onClick={() => {
            const kind = disclosing;
            setDisclosing(null);
            if (kind === "contacts") void apply({ contacts: true });
            else if (kind) askAboutExisting(kind);
          }}
        >
          {t("files.continue")}
        </button>
        <button className="btn secondary" onClick={() => setDisclosing(null)}>
          {t("common.cancel")}
        </button>
      </Sheet>

      <Sheet open={askExisting !== null} onClose={() => setAskExisting(null)} title={askExisting === "videos" ? t("files.backup_existing_videos_title") : t("files.backup_existing_photos_title")}>
        <p className="hint">{t("files.backup_existing_text")}</p>
        {offer && offer.bytes > 0 && (
          <p className="hint">
            {t(askExisting === "videos" ? "files.backup_existing_videos" : "files.backup_existing_photos", {
              count: offer.count,
              number: num(offer.count),
              size: formatBytes(offer.bytes),
            })}
          </p>
        )}
        <button
          className="btn"
          onClick={() => {
            const kind = askExisting;
            setAskExisting(null);
            void apply({ [kind ?? "photos"]: true, includeExisting: false });
          }}
        >
          {t("files.backup_only_new")}
        </button>
        <button
          className="btn secondary"
          onClick={() => {
            const kind = askExisting;
            setAskExisting(null);
            void apply({ [kind ?? "photos"]: true, includeExisting: true });
          }}
        >
          {offer && offer.bytes > 0 ? t("files.backup_all_size", { size: formatBytes(offer.bytes) }) : t("files.backup_all")}
        </button>
      </Sheet>

      <Sheet open={choosingFolders} onClose={() => setChoosingFolders(false)} title={t("files.backup_folders_title")}>
        <p className="hint">{t("files.backup_folders_text")}</p>
        {folders === null && <p className="hint">{t(isIOS ? "files.reading_gallery_ios" : "files.reading_gallery")}</p>}
        {folders && (
          <div className="panel" style={{ maxHeight: "45vh", overflowY: "auto" }}>
            {folders.map((folder, i) => {
              const ticked = chosen.includes(folder.id);
              return (
                <button
                  key={folder.id}
                  className={`row${i ? " divide" : ""}`}
                  style={{ minHeight: 56 }}
                  role="checkbox"
                  aria-checked={ticked}
                  onClick={() => setChosen(ticked ? chosen.filter((id) => id !== folder.id) : [...chosen, folder.id])}
                >
                  <span className="row-text">
                    <span className="row-title">{folder.name}</span>
                    <span className="row-sub">
                      {t("files.folder_photos", { count: folder.photos, number: num(folder.photos) })} ·{" "}
                      {t("files.folder_videos", { count: folder.videos, number: num(folder.videos) })}
                      {folder.bytes > 0 && ` · ${formatBytes(folder.bytes)}`}
                    </span>
                  </span>
                  <span className="checkmark" aria-hidden>
                    <Check size={16} strokeWidth={3} />
                  </span>
                </button>
              );
            })}
          </div>
        )}
        <button
          className="btn"
          onClick={() => {
            setChoosingFolders(false);
            void apply({ folders: chosen });
          }}
        >
          {t("common.save")}
        </button>
      </Sheet>
    </div>
  );
}
