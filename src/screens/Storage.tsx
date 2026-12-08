import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, type CopyView, type StorageView, type StoreConfigInput, type VersionsSettings } from "../api";
import { formatBytes } from "../shared/format";
import { formatAppError } from "../shared/errors";
import { t, useLocale } from "../i18n";
import { Notice, Sheet, Skeleton, TopBar, useToast } from "../ui/chrome";
import { StorageForm } from "../ui/StorageForm";

const BRAND_NAME: Record<string, string> = {
  "web-dav": "WebDAV",
  sftp: "SFTP",
  onedrive: "OneDrive",
  dropbox: "Dropbox",
  "google-drive": "Google Drive",
  icloud: "iCloud Drive",
};

function kindName(kind: string): string {
  if (kind === "s3") return t("silo.kind_s3");
  if (kind === "folder") return t("silo.kind_folder");
  return BRAND_NAME[kind] ?? kind;
}

/** Where a copy is, in one line: the account, bucket, server or folder. */
function whereIs(config: CopyView["config"]): string {
  switch (config.kind) {
    case "s3":
      return config.prefix ? `${config.bucket}/${config.prefix}` : config.bucket;
    case "web-dav":
      return config.url;
    case "sftp":
      return `${config.username}@${config.host}`;
    case "folder":
      return config.path;
    case "icloud":
      return `iCloud Drive, ${config.folder}`;
    default:
      return t("silo.where_cloud", { account: config.account, folder: config.folder });
  }
}

/** How long ago, coarse, in words that fit "Last written {duration} ago". */
function describeDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return s <= 1 ? t("silo.duration_moment") : t("silo.duration_seconds", { count: s });
  const minutes = Math.round(s / 60);
  if (minutes < 60) return t("silo.duration_minutes", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("silo.duration_hours", { count: hours });
  const days = Math.round(hours / 24);
  if (days < 30) return t("silo.duration_days", { count: days });
  const months = Math.round(days / 30);
  if (months < 12) return t("silo.duration_months", { count: months });
  return t("silo.duration_years", { count: Math.round(months / 12) });
}

function written(copy: CopyView): string {
  return copy.lastSuccess > 0
    ? t("silo.copy_last_written", { duration: describeDuration(Date.now() / 1000 - copy.lastSuccess) })
    : t("silo.copy_never");
}

/** Where the open silo backs up: the main copy, the others, and a new one. */
export function Storage({ onBack }: { onBack: () => void }) {
  useLocale();
  const [current, setCurrent] = useState<StorageView | null>(null);
  const [copies, setCopies] = useState<CopyView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<CopyView | null>(null);
  /// A copy just added, offered a fill from the main one.
  const [toFill, setToFill] = useState<CopyView | null>(null);
  const [filling, setFilling] = useState<{ done: number; total: number } | null>(null);
  const [stopping, setStopping] = useState(false);
  const toast = useToast();
  useEffect(() => {
    const stop = listen<{ bytes_done: number; bytes_total: number }>("fill-progress", (event) => {
      setFilling({ done: event.payload.bytes_done, total: event.payload.bytes_total });
    });
    return () => {
      void stop.then((unlisten) => unlisten());
    };
  }, []);

  const load = useCallback(() => {
    api.storageView().then(setCurrent, (e) => setError(formatAppError(e)));
    api.copies().then(setCopies, (e) => setError(formatAppError(e)));
  }, []);
  useEffect(load, [load]);
  // Each finished pass changes when a copy was last written.
  useEffect(() => {
    const stop = listen("sync-report", () => {
      api.copies().then(setCopies, () => undefined);
    });
    return () => {
      void stop.then((unlisten) => unlisten());
    };
  }, []);

  const save = async (config: StoreConfigInput) => {
    await api.saveStorage(config);
    toast(t("silo.toast_saved"));
    void api.syncNow().catch(() => undefined);
    setEditing(false);
    load();
  };

  const add = async (config: StoreConfigInput) => {
    const before = new Set((copies ?? []).map((c) => c.id));
    await api.addCopy(config);
    toast(t("silo.toast_copy_added"));
    void api.syncNow().catch(() => undefined);
    setAdding(false);
    load();
    // The records go at once; the files would only follow a hundred a day.
    const after = await api.copies().catch(() => null);
    const added = after?.find((c) => !before.has(c.id));
    if (added) setToFill(added);
  };

  const fill = async (copy: CopyView) => {
    setToFill(null);
    setStopping(false);
    setFilling({ done: 0, total: 0 });
    await api.setBusy(true).catch(() => undefined);
    try {
      await api.fillCopy(copy.id);
      toast(t("silo.toast_filled"));
      load();
    } catch (e) {
      if (String(e) !== "Stopped.") setError(formatAppError(e));
    } finally {
      setFilling(null);
      await api.setBusy(false).catch(() => undefined);
    }
  };

  const remove = async (copy: CopyView) => {
    setRemoving(null);
    try {
      await api.removeCopy(copy.id);
      toast(t("silo.toast_copy_removed"));
      load();
    } catch (e) {
      setError(formatAppError(e));
    }
  };

  const main = copies?.[0];
  const others = copies?.slice(1) ?? [];

  return (
    <div className="screen">
      <TopBar onBack={onBack} backLabel={t("silo.tab_name")} />
      <div className="screen-body tight" style={{ gap: 16 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "0 4px" }}>
          <h1 className="title">{t("silo.row_storage")}</h1>
          {copies && copies.length === 0 && <p className="hint">{t("silo.storage_none")}</p>}
        </div>
        {error && <Notice tone="error">{error}</Notice>}
        {filling && (
          <div className="notice" role="status" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span>
              {filling.total > 0
                ? t("silo.filling", { done: formatBytes(filling.done), total: formatBytes(filling.total) })
                : t("silo.filling_start")}
            </span>
            <button
              className="btn secondary"
              disabled={stopping}
              onClick={() => {
                setStopping(true);
                void api.stopFill().catch(() => undefined);
              }}
            >
              {stopping ? t("silo.fill_stopping") : t("silo.fill_stop")}
            </button>
          </div>
        )}
        {!copies && !error && <Skeleton avatar={false} rows={2} />}

        {copies && copies.length === 0 && current && (
          <StorageForm current={current} submitLabel={t("common.save")} busyLabel={t("silo.checking_storage")} onSubmit={save} />
        )}

        {main && !editing && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span className="label" style={{ padding: "0 4px" }}>
              {t("silo.main_copy")}
            </span>
            <div className="panel">
              <div className="row" style={{ minHeight: 64, padding: "10px 16px" }}>
                <div className="row-text">
                  <span className="row-title">{kindName(main.config.kind)}</span>
                  <span className="row-sub">{whereIs(main.config)}</span>
                  <span className="row-sub">{written(main)}</span>
                </div>
              </div>
            </div>
            {main.config.kind === "folder" ? (
              <p className="hint small">{t("silo.folder_unreachable")}</p>
            ) : (
              <button className="btn secondary" onClick={() => setEditing(true)}>
                {t("silo.change")}
              </button>
            )}
          </div>
        )}

        {main && editing && current && (
          <>
            <p className="hint">{t("silo.change_hint")}</p>
            <StorageForm current={current} submitLabel={t("common.save")} busyLabel={t("silo.checking_storage")} onSubmit={save} />
            <button className="btn secondary" onClick={() => setEditing(false)}>
              {t("common.cancel")}
            </button>
          </>
        )}

        {main && !editing && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span className="label" style={{ padding: "0 4px" }}>
              {t("silo.other_copies")}
            </span>
            {others.length > 0 ? (
              <div className="panel">
                {others.map((copy) => (
                  <div key={copy.id} className="row" style={{ minHeight: 64, padding: "10px 16px" }}>
                    <div className="row-text">
                      <span className="row-title">{copy.label || kindName(copy.config.kind)}</span>
                      <span className="row-sub">{whereIs(copy.config)}</span>
                      <span className="row-sub">{written(copy)}</span>
                    </div>
                    <button className="text-btn" onClick={() => setRemoving(copy)}>
                      {t("silo.remove")}
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="hint small" style={{ padding: "0 4px" }}>
                {t("silo.other_copies_hint")}
              </p>
            )}
            {!adding && (
              <button className="btn secondary" onClick={() => setAdding(true)}>
                {t("silo.add_another")}
              </button>
            )}
          </div>
        )}

        {copies && !editing && <EarlierVersions />}

        {adding && (
          <>
            <StorageForm submitLabel={t("silo.add_this_copy")} busyLabel={t("silo.checking_storage")} onSubmit={add} />
            <button className="btn secondary" onClick={() => setAdding(false)}>
              {t("common.cancel")}
            </button>
          </>
        )}
      </div>

      <Sheet open={toFill !== null} onClose={() => setToFill(null)} title={t("silo.fill_title")}>
        <p className="hint">{t("silo.fill_body")}</p>
        <button className="btn" onClick={() => toFill && void fill(toFill)}>
          {t("silo.fill_now")}
        </button>
        <button className="btn secondary" onClick={() => setToFill(null)}>
          {t("silo.fill_later")}
        </button>
      </Sheet>

      <Sheet open={removing !== null} onClose={() => setRemoving(null)} title={t("silo.remove_copy_title")}>
        <p className="hint">
          {removing ? t("silo.remove_copy_body", { where: `${kindName(removing.config.kind)}, ${whereIs(removing.config)}` }) : ""}
        </p>
        <button className="btn danger" onClick={() => removing && void remove(removing)}>
          {t("silo.remove")}
        </button>
        <button className="btn secondary" onClick={() => setRemoving(null)}>
          {t("common.cancel")}
        </button>
      </Sheet>
    </div>
  );
}

/** How long earlier versions stay; `null` keeps them (the default). */
const AGE_CHOICES: { days: number | null; label: () => string }[] = [
  { days: null, label: () => t("silo.versions_age_never") },
  { days: 30, label: () => t("silo.versions_age_30") },
  { days: 90, label: () => t("silo.versions_age_90") },
  { days: 365, label: () => t("silo.versions_age_365") },
];

/** How many earlier versions of each file are kept; the core accepts these. */
const KEPT_CHOICES = [3, 5, 10, 20, 50];

/** Earlier versions of files: how many are kept, the silo's optional age
 * limit (the same on every device), and what they take on each copy. */
function EarlierVersions() {
  const toast = useToast();
  const [settings, setSettings] = useState<VersionsSettings | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    api.versionsSettings().then(setSettings, () => setSettings(null));
  }, []);
  useEffect(load, [load]);

  if (!settings) return null;

  // Another device, or a later release, may have chosen a value this list
  // lacks: shown as it is, never as the first choice.
  const kept = KEPT_CHOICES.includes(settings.kept)
    ? KEPT_CHOICES
    : [...KEPT_CHOICES, settings.kept].sort((a, b) => a - b);
  const ages = AGE_CHOICES.map((c) => ({ days: c.days, text: c.label() }));
  const days = settings.max_age_days;
  if (days !== null && !ages.some((c) => c.days === days)) {
    ages.push({ days, text: t("dlg.activity_n_days", { count: days }) });
  }

  const change = async (save: () => Promise<void>) => {
    setSaving(true);
    try {
      await save();
      load();
    } catch (e) {
      toast(formatAppError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <span className="label" style={{ padding: "0 4px" }}>
        {t("silo.versions_title")}
      </span>
      <p className="hint small" style={{ padding: "0 4px" }}>
        {t("silo.versions_intro", { count: settings.kept })}
      </p>
      <label className="label" htmlFor="versions-kept" style={{ padding: "0 4px" }}>
        {t("silo.versions_kept")}
      </label>
      <div className="input">
        <select
          id="versions-kept"
          value={String(settings.kept)}
          disabled={saving}
          onChange={(e) => {
            const kept = Number.parseInt(e.target.value, 10);
            void change(() => api.setVersionsKept(kept));
          }}
          style={{ flex: 1, minWidth: 0, border: "none", background: "transparent", font: "inherit", color: "inherit" }}
        >
          {kept.map((n) => (
            <option key={n} value={String(n)}>
              {n}
            </option>
          ))}
        </select>
      </div>
      <label className="label" htmlFor="versions-age" style={{ padding: "0 4px" }}>
        {t("silo.versions_age")}
      </label>
      <div className="input">
        <select
          id="versions-age"
          value={settings.max_age_days === null ? "never" : String(settings.max_age_days)}
          disabled={saving}
          onChange={(e) => {
            const value = e.target.value;
            void change(() => api.setVersionsMaxAge(value === "never" ? null : Number.parseInt(value, 10)));
          }}
          style={{ flex: 1, minWidth: 0, border: "none", background: "transparent", font: "inherit", color: "inherit" }}
        >
          {ages.map((c) => (
            <option key={String(c.days)} value={c.days === null ? "never" : String(c.days)}>
              {c.text}
            </option>
          ))}
        </select>
      </div>
      {settings.bytes_per_copy.map(([label, bytes]) => (
        <p key={label} className="hint small" style={{ padding: "0 4px" }}>
          {t("silo.versions_space", { copy: label, size: formatBytes(bytes) })}
        </p>
      ))}
      <p className="hint small" style={{ padding: "0 4px" }}>
        {t("silo.versions_hint")}
      </p>
    </div>
  );
}
