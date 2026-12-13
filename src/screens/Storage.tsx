import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  api,
  type CopyView,
  type IslandDevice,
  type StorageView,
  type StoreConfigInput,
  type VersionsSettings,
} from "../api";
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

/** One line per device of an islands warning: who, and where it writes. */
function islandLines(devices: IslandDevice[], copies: CopyView[]): string[] {
  return devices.map((device) => {
    const who = device.thisDevice ? t("silo.island_this_phone") : device.name || t("silo.island_unnamed");
    const where = device.copies
      .map((id) => copies.find((c) => c.id === id))
      .filter((c): c is CopyView => Boolean(c))
      .map((c) => c.label || whereIs(c.config));
    return where.length > 0
      ? t("silo.island_device", { device: who, where: where.join(", ") })
      : t("silo.island_device_none", { device: who });
  });
}

/** Where the open silo backs up: every destination, all equal, and a new one. */
export function Storage({ onBack }: { onBack: () => void }) {
  useLocale();
  const [current, setCurrent] = useState<StorageView | null>(null);
  const [copies, setCopies] = useState<CopyView[] | null>(null);
  const [islands, setIslands] = useState<IslandDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /// The destination being changed, with what the form starts from.
  const [editing, setEditing] = useState<{ copy: CopyView; view: StorageView } | null>(null);
  const [archive, setArchive] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<{ copy: CopyView; islands: IslandDevice[] | null } | null>(null);
  /// A destination just added, offered a fill from the most up-to-date other one.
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
    api.islands().then(setIslands, () => setIslands(null));
  }, []);
  useEffect(load, [load]);
  // Each finished pass changes when a destination was last written.
  useEffect(() => {
    const stop = listen("sync-report", () => {
      api.copies().then(setCopies, () => undefined);
      api.islands().then(setIslands, () => undefined);
    });
    return () => {
      void stop.then((unlisten) => unlisten());
    };
  }, []);

  /// The first destination of a silo that has none.
  const saveFirst = async (config: StoreConfigInput) => {
    await api.saveStorage(config);
    toast(t("silo.toast_saved"));
    void api.syncNow().catch(() => undefined);
    load();
  };

  const startEdit = async (copy: CopyView) => {
    setError(null);
    setAdding(false);
    try {
      const view = await api.storageView(copy.id);
      setArchive(copy.archive);
      setEditing({ copy, view });
    } catch (e) {
      setError(formatAppError(e));
    }
  };

  const saveEdit = async (config: StoreConfigInput) => {
    if (!editing) return;
    await api.updateCopy(editing.copy.id, config, archive);
    toast(t("silo.toast_saved"));
    void api.syncNow().catch(() => undefined);
    setEditing(null);
    load();
  };

  const add = async (config: StoreConfigInput) => {
    const before = new Set((copies ?? []).map((c) => c.id));
    await api.addCopy(config, archive);
    toast(t("silo.toast_copy_added"));
    void api.syncNow().catch(() => undefined);
    setAdding(false);
    setArchive(false);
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

  const askRemove = async (copy: CopyView) => {
    const found = await api.islands(copy.id).catch(() => null);
    setRemoving({ copy, islands: found });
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

  const list = copies ?? [];
  const neverDelete = (
    <label className="row" style={{ minHeight: 56, gap: 12 }}>
      <input type="checkbox" checked={archive} onChange={(e) => setArchive(e.target.checked)} />
      <span className="row-text" style={{ gap: 3 }}>
        <span className="row-title">{t("silo.never_delete")}</span>
        <span className="muted small" style={{ whiteSpace: "normal" }}>
          {t("silo.never_delete_hint")}
        </span>
      </span>
    </label>
  );

  return (
    <div className="screen">
      <TopBar onBack={onBack} backLabel={t("silo.tab_name")} />
      <div className="screen-body tight" style={{ gap: 16 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "0 4px" }}>
          <h1 className="title">{t("silo.row_storage")}</h1>
          {copies && copies.length === 0 && <p className="hint">{t("silo.storage_none")}</p>}
        </div>
        {error && <Notice tone="error">{error}</Notice>}
        {islands && (
          <Notice tone="error">
            <span>{t("silo.islands")}</span>
            <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              {islandLines(islands, list).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </Notice>
        )}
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
          <StorageForm current={current} submitLabel={t("common.save")} busyLabel={t("silo.checking_storage")} onSubmit={saveFirst} />
        )}

        {list.length > 0 && !editing && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div className="panel">
              {list.map((copy) => (
                <div key={copy.id} className="row" style={{ minHeight: 64, padding: "10px 16px", gap: 8 }}>
                  <div className="row-text">
                    <span className="row-title">{copy.label || kindName(copy.config.kind)}</span>
                    <span className="row-sub">{whereIs(copy.config)}</span>
                    <span className="row-sub">{written(copy)}</span>
                    {copy.archive && <span className="row-sub">{t("silo.tag_never_deletes")}</span>}
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
                    {copy.config.kind !== "folder" && (
                      <button className="text-btn" onClick={() => void startEdit(copy)}>
                        {t("silo.change")}
                      </button>
                    )}
                    {list.length > 1 && (
                      <button className="text-btn" onClick={() => void askRemove(copy)}>
                        {t("silo.remove")}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            {list.some((c) => c.config.kind === "folder") && (
              <p className="hint small" style={{ padding: "0 4px" }}>
                {t("silo.folder_unreachable")}
              </p>
            )}
            {!adding && (
              <button
                className="btn secondary"
                onClick={() => {
                  setArchive(false);
                  setAdding(true);
                }}
              >
                {t("silo.add_another")}
              </button>
            )}
          </div>
        )}

        {editing && (
          <>
            <p className="hint">{t("silo.change_hint")}</p>
            <StorageForm
              current={editing.view}
              submitLabel={t("common.save")}
              busyLabel={t("silo.checking_storage")}
              onSubmit={saveEdit}
            />
            <div className="panel">{neverDelete}</div>
            {editing.copy.archive && !archive && (
              <p className="hint small" style={{ padding: "0 4px" }}>
                {t("silo.never_delete_off")}
              </p>
            )}
            <button className="btn secondary" onClick={() => setEditing(null)}>
              {t("common.cancel")}
            </button>
          </>
        )}

        {/* Read again when a destination comes or goes: each has its own line. */}
        {copies && !editing && <EarlierVersions key={copies.map((c) => c.id).join()} />}

        {adding && (
          <>
            {/* Every file this phone adds goes up to every destination. */}
            <p className="hint small" style={{ padding: "0 4px" }}>
              {t("silo.add_another_hint")}
            </p>
            <StorageForm submitLabel={t("silo.add_this_copy")} busyLabel={t("silo.checking_storage")} onSubmit={add} />
            <div className="panel">{neverDelete}</div>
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
          {removing
            ? t("silo.remove_copy_body", {
                where: `${kindName(removing.copy.config.kind)}, ${whereIs(removing.copy.config)}`,
              })
            : ""}
        </p>
        {removing?.islands && (
          <Notice tone="error">
            <span>{t("silo.remove_islands")}</span>
            <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              {islandLines(removing.islands, list).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </Notice>
        )}
        <button className="btn danger" onClick={() => removing && void remove(removing.copy)}>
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
