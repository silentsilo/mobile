import { Folder, KeyRound, ShieldCheck } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { api, type DeviceCheck as Check, type JoinPreview, type Offered, type StoreConfigInput, type SyncStatus } from "./api";
import { blockingFailures, DeviceCheck } from "./screens/DeviceCheck";
import { Entry } from "./screens/Entry";
import { EntryEdit } from "./screens/EntryEdit";
import { Files } from "./screens/Files";
import { CreateRecovery } from "./screens/CreateRecovery";
import { CreateSilo } from "./screens/CreateSilo";
import { CreateStorage } from "./screens/CreateStorage";
import { JoinCode } from "./screens/JoinCode";
import { Storage } from "./screens/Storage";
import { JoinKey } from "./screens/JoinKey";
import { JoinStorage } from "./screens/JoinStorage";
import { Keys } from "./screens/Keys";
import { Passwords } from "./screens/Passwords";
import { PhoneBackup } from "./screens/PhoneBackup";
import { Preview } from "./screens/Preview";
import { FileDetails } from "./screens/FileDetails";
import { SaveShared } from "./screens/SaveShared";
import { Health } from "./screens/Health";
import { Activity } from "./screens/Activity";
import { Devices } from "./screens/Devices";
import { Trash } from "./screens/Trash";
import { Silo } from "./screens/Silo";
import { Unlock } from "./screens/Unlock";
import { Welcome } from "./screens/Welcome";
import { formatAppError } from "./shared/errors";
import { t, useLocale, type Key } from "./i18n";
import type { Bootstrap, CredentialType, FileEntry, PasswordEntry } from "./shared/types";
import icon from "./assets/icon.svg";
import { EmptyState, Notice, Sheet, ToastProvider, useToast } from "./ui/chrome";
import { RecoveryCodeInput } from "./ui/RecoveryCodeInput";
import { isComplete } from "./shared/recoveryCode";
import { RecoveryCodeKeeper } from "./ui/RecoveryCodeShow";
import { SyncActivityProvider, useLeftOut, useSyncNow } from "./ui/syncActivity";
import { useBackLayer } from "./ui/back";
import { forgetVerified, keepVerified } from "./ui/reverify";
import { useWide } from "./ui/useWide";
import { PullToRefresh } from "./ui/PullToRefresh";
import { syncSay } from "./ui/syncSay";
import { PasswordConfirm } from "./ui/PasswordConfirm";
import { PasswordStep } from "./screens/PasswordStep";

type Phase =
  | { at: "loading" }
  | { at: "failed"; message: string }
  | { at: "device"; check: Check; checking: boolean; hasSilo: boolean }
  | { at: "welcome" }
  | { at: "join-storage" }
  | { at: "join-code"; config: StoreConfigInput; preview: JoinPreview }
  | { at: "join-key"; optional?: boolean }
  | { at: "create-name" }
  | { at: "create-key" }
  | { at: "create-password" }
  | { at: "create-recovery"; made: boolean }
  | { at: "create-storage" }
  | { at: "locked"; siloName: string; autoPrompt: boolean; password?: "first" | "also"; sends?: boolean }
  | { at: "rekey" }
  | { at: "open"; siloId: string; siloName: string };

// Where a silo in this state belongs. A joined silo without this phone's key
// goes back to the last join step rather than to the unlock screen.
function phaseFor(boot: Bootstrap, autoPrompt = true): Phase {
  if (!boot.silo) return { at: "welcome" };
  // A silo with an unlock password opens without this phone's key: the key
  // is offered once after a join, not insisted on.
  if (!boot.platform_enrolled && !boot.password_set && !boot.locked) return { at: "join-key" };
  return boot.locked
    ? {
        at: "locked",
        siloName: boot.silo.name,
        autoPrompt,
        password: boot.password_set ? (boot.platform_enrolled ? "also" : "first") : undefined,
        sends: boot.backup_sender,
      }
    : { at: "open", siloId: boot.silo.id, siloName: boot.silo.name };
}

export default function App() {
  useLocale();
  const [phase, setPhase] = useState<Phase>({ at: "loading" });
  // Files another app shared, waiting for the silo to be open.
  const [shared, setShared] = useState<Offered[]>([]);
  // The offer to make a new phone key is made once per run of the app: a
  // "Not now" means not now, and an enrolment that did not take should not
  // put the same screen back.
  const rekeyAsked = useRef(false);
  // What a sync did to the unlock password because of another device, said
  // until it is read.
  const [passwordNotice, setPasswordNotice] = useState<Key | null>(null);

  const takeShared = useCallback(() => {
    // Added to what is waiting, each once: iOS offers again what was taken
    // and not imported yet.
    api.takeShared().then(
      (files) =>
        files.length &&
        setShared((waiting) => [...waiting, ...files.filter((f) => !waiting.some((w) => w.uri === f.uri))]),
      () => {},
    );
  }, []);

  useEffect(() => {
    takeShared();
    const onVisible = () => document.visibilityState === "visible" && takeShared();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [takeShared]);

  const refresh = useCallback(async (autoPrompt = true) => {
    try {
      const boot = await api.bootstrap();
      // A silo made here and left before its first key has nothing else to
      // open it with: its making goes on from the key.
      if (boot.silo && boot.keyless) {
        if (boot.locked) await api.resumeNewSilo();
        setPhase({ at: "create-key" });
        return;
      }
      // A key the silo lists but the phone can no longer use: the fingerprints
      // changed under it. The silo is open, so this is the moment to offer a
      // new one, and autofill and passkeys start answering again with it.
      if (!boot.locked && boot.platform_enrolled && !rekeyAsked.current) {
        const key = await api.phoneKeyState().catch(() => null);
        if (key?.enrolled && !key.usable) {
          rekeyAsked.current = true;
          setPhase({ at: "rekey" });
          return;
        }
      }
      setPhase(phaseFor(boot, autoPrompt));
    } catch (e) {
      setPhase({ at: "failed", message: formatAppError(e) });
    }
  }, []);

  // Said on screen, and the silo routed again: with the password gone and
  // no key of its own, the phone goes to adding its key.
  // "Kept after removal" comes back with every pass until the user acts:
  // said once per run, and nothing to route, since the password still opens
  // the silo here.
  const keptTold = useRef(false);
  const onPasswordChange = useCallback(
    (notice: Key) => {
      if (notice === "app.password_kept_after_removal") {
        if (keptTold.current) return;
        keptTold.current = true;
        setPasswordNotice(notice);
        return;
      }
      setPasswordNotice(notice);
      void refresh(false);
    },
    [refresh],
  );

  // Before anything else: a phone that cannot hold a silo key should say so
  // here, not halfway through setting one up.
  const start = useCallback(async () => {
    try {
      const check = await api.deviceCheck();
      if (blockingFailures(check)) {
        // A phone whose fingerprints or lock were removed still holds its
        // silos: the recovery code opens them, so the check must not stand
        // in the way of that.
        const boot = await api.bootstrap().catch(() => null);
        setPhase({ at: "device", check, checking: false, hasSilo: Boolean(boot?.silo) });
        return;
      }
      await refresh();
    } catch (e) {
      setPhase({ at: "failed", message: formatAppError(e) });
    }
  }, [refresh]);

  useEffect(() => {
    void start();
  }, [start]);

  // The header's silo switcher: another silo in front, or joining a new one.
  useEffect(() => {
    const onChoice = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail === "add") setPhase({ at: "join-storage" });
      else if (detail === "create") setPhase({ at: "create-name" });
      else void refresh();
    };
    window.addEventListener("silo-choice", onChoice);
    return () => window.removeEventListener("silo-choice", onChoice);
  }, [refresh]);

  // The phone locks an open silo itself once the app has been away too long.
  // The event can be lost while the page is paused, so coming back to the
  // screen asks again.
  const open = phase.at === "open";
  // Any lock, by hand or by the phone, ends every confirmation of a
  // protected entry.
  useEffect(() => {
    if (!open) forgetVerified();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const recheck = () => void refresh();
    const onVisible = () => document.visibilityState === "visible" && recheck();
    const unlisten = listen("silos-locked", recheck);
    // An organisation's silo whose activity log could not be written locks
    // itself; the action that tried says why.
    const unlistenAudit = listen("silo-audit-locked", recheck);
    // Its key was removed on another device; RemovedKeyNotice says so.
    const unlistenKey = listen("silo-key-removed-locked", recheck);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      void unlisten.then((stop) => stop());
      void unlistenAudit.then((stop) => stop());
      void unlistenKey.then((stop) => stop());
    };
  }, [open, refresh]);

  return (
    <ToastProvider>
      <RecoveryCodeKeeper open={open}>{render()}</RecoveryCodeKeeper>
      <PasswordConfirm />
      <RemovedKeyNotice />
    </ToastProvider>
  );

  function render() {
    switch (phase.at) {
      case "loading":
        return <Starting />;
      case "failed":
        return (
          <div className="screen">
            <div className="screen-body">
              <Notice tone="error">{phase.message}</Notice>
              <div className="spacer" />
              <button
                className="btn"
                onClick={() => {
                  setPhase({ at: "loading" });
                  void start();
                }}
              >
                {t("start.try_again")}
              </button>
            </div>
          </div>
        );
      case "device":
        return (
          <DeviceCheck
            check={phase.check}
            checking={phase.checking}
            onRetry={() => {
              setPhase({ ...phase, checking: true });
              void start();
            }}
            onContinue={phase.hasSilo ? () => void refresh(false) : undefined}
          />
        );
      case "welcome":
        return <Welcome onStart={() => setPhase({ at: "join-storage" })} onCreate={() => setPhase({ at: "create-name" })} />;
      case "create-name":
        return <CreateSilo onBack={() => void refresh()} onCreated={() => setPhase({ at: "create-key" })} />;
      case "create-key":
        return (
          <JoinKey
            step={2}
            of={4}
            onBack={() => void refresh()}
            onDone={() => setPhase({ at: "create-recovery", made: false })}
            onPassword={() => setPhase({ at: "create-password" })}
          />
        );
      case "create-password":
        return (
          <PasswordStep
            step={2}
            of={4}
            onBack={() => setPhase({ at: "create-key" })}
            onDone={() => setPhase({ at: "create-recovery", made: false })}
          />
        );
      case "create-recovery":
        return (
          <CreateRecovery
            made={phase.made}
            onBack={() => void refresh()}
            onDone={() => setPhase({ at: "create-storage" })}
          />
        );
      case "create-storage":
        return <CreateStorage onBack={() => setPhase({ at: "create-recovery", made: true })} onDone={() => void refresh()} />;
      case "join-storage":
        return <JoinStorage onBack={() => void refresh()} onFound={(config, preview) => setPhase({ at: "join-code", config, preview })} />;
      case "join-code":
        return (
          <JoinCode
            config={phase.config}
            preview={phase.preview}
            onBack={() => setPhase({ at: "join-storage" })}
            onJoined={(optional) => setPhase({ at: "join-key", optional })}
          />
        );
      case "join-key":
        return (
          <JoinKey
            optional={phase.optional}
            notice={passwordNotice ? t(passwordNotice) : undefined}
            onBack={() => void refresh()}
            onDone={() => {
              setPasswordNotice(null);
              void refresh();
            }}
          />
        );
      case "rekey":
        return <JoinKey rekey onBack={() => void refresh()} onDone={() => void refresh()} />;
      case "locked":
        return (
          <Unlock
            key={String(phase.autoPrompt)}
            siloName={phase.siloName}
            autoPrompt={phase.autoPrompt}
            password={phase.password}
            sends={phase.sends}
            shared={shared}
            onSentShared={() => setShared([])}
            onSentOne={(uri) => setShared((waiting) => waiting.filter((f) => f.uri !== uri))}
            onUnlocked={() => void refresh()}
          />
        );
      case "open":
        return shared.length ? (
          <SaveShared files={shared} siloName={phase.siloName} onDone={() => setShared([])} />
        ) : (
          // Keyed by the silo: switching to another one starts its screens
          // fresh, instead of showing the last silo's keys and settings.
          <OpenSilo
            key={phase.siloId}
            siloId={phase.siloId}
            siloName={phase.siloName}
            passwordNotice={passwordNotice}
            onPasswordChange={onPasswordChange}
            onNoticeRead={() => setPasswordNotice(null)}
            onLocked={() => {
              // A lock ends every confirmation of a protected entry.
              forgetVerified();
              void refresh(false);
            }}
          />
        );
    }
  }
}

/** The app's mark while the phone is checked, after 300 ms so a quick start does not flash. */
function Starting() {
  useLocale();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(true), 300);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div className="screen" aria-busy="true">
      {shown && (
        <div className="empty-detail">
          <img src={icon} alt={t("start.starting")} width={64} height={64} style={{ borderRadius: "22%" }} />
        </div>
      )}
    </div>
  );
}

type Tab = "passwords" | "files" | "silo";

type Detail =
  | { at: "entry"; entry: PasswordEntry }
  | { at: "edit"; entry: PasswordEntry | null; category?: string | null; type?: CredentialType }
  | { at: "file"; file: FileEntry }
  | { at: "preview"; file: FileEntry }
  | { at: "keys" }
  | { at: "backup" }
  | { at: "trash" }
  | { at: "health" }
  | { at: "activity" }
  | { at: "devices" }
  | { at: "storage" };

function OpenSilo({
  siloId,
  siloName,
  onLocked,
  passwordNotice,
  onPasswordChange,
  onNoticeRead,
}: {
  siloId: string;
  siloName: string;
  onLocked: () => void;
  passwordNotice: Key | null;
  onPasswordChange: (notice: Key) => void;
  onNoticeRead: () => void;
}) {
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const refreshSync = useCallback(() => {
    api.syncStatus().then(setSync, () => setSync(null));
  }, []);

  useEffect(refreshSync, [refreshSync]);

  const changed = useCallback(() => {
    setReloadKey((k) => k + 1);
    refreshSync();
  }, [refreshSync]);

  return (
    <SyncActivityProvider siloId={siloId} onReport={refreshSync} onChanged={changed} onPassword={onPasswordChange}>
      <OpenSiloScreens siloId={siloId} siloName={siloName} onLocked={onLocked} sync={sync} reloadKey={reloadKey} refreshSync={refreshSync} changed={changed} passwordNotice={passwordNotice} onNoticeRead={onNoticeRead} />
    </SyncActivityProvider>
  );
}

function OpenSiloScreens({
  siloId,
  siloName,
  onLocked,
  sync,
  reloadKey,
  refreshSync,
  changed,
  passwordNotice,
  onNoticeRead,
}: {
  siloId: string;
  siloName: string;
  onLocked: () => void;
  sync: SyncStatus | null;
  reloadKey: number;
  refreshSync: () => void;
  changed: () => void;
  passwordNotice: Key | null;
  onNoticeRead: () => void;
}) {
  useLocale();
  const [tab, setTab] = useState<Tab>("passwords");
  const [detail, setDetail] = useState<Detail | null>(null);
  const toast = useToast();
  const wide = useWide();
  const leftOut = useLeftOut();
  const runSync = useSyncNow();
  // Set up again here, with the recovery code, keeping what was not sent.
  const [rejoining, setRejoining] = useState<"closed" | "open" | "busy">("closed");
  const [rejoinCode, setRejoinCode] = useState("");
  const rejoin = async () => {
    setRejoining("busy");
    try {
      const kept = await api.rejoinHere(siloId, rejoinCode);
      setRejoining("closed");
      setRejoinCode("");
      changed();
      refreshSync();
      toast(kept > 0 ? t("start.rejoined_kept", { count: kept }) : t("start.rejoined_nothing"));
    } catch (e) {
      setRejoining("open");
      toast(formatAppError(e));
    }
  };
  // Back from another tab goes to Passwords first, then leaves the app.
  useBackLayer(tab !== "passwords", () => setTab("passwords"));

  // Keyed by what is open, so opening another entry beside the list starts
  // its screen fresh instead of keeping the last one's state.
  const detailKey = !detail
    ? ""
    : detail.at === "entry" || detail.at === "edit"
      ? `${detail.at}:${detail.entry?.id ?? "new"}:${detail.entry?.updated_at ?? ""}`
      : detail.at === "preview" || detail.at === "file"
        ? `${detail.at}:${detail.file.id}`
        : detail.at;

  const detailScreen = () => <Fragment key={detailKey}>{detailBody()}</Fragment>;

  const detailBody = () => {
    if (!detail) return null;
    switch (detail.at) {
      case "entry":
        return (
          <Entry
            entry={detail.entry}
            onBack={() => setDetail(null)}
            onEdit={(whole) => setDetail({ at: "edit", entry: whole })}
            onChanged={(saved) => {
              changed();
              setDetail({ at: "entry", entry: saved });
            }}
          />
        );
      case "edit":
        return (
          <EntryEdit
            entry={detail.entry}
            category={detail.category ?? null}
            type={detail.type}
            sync={sync}
            onCancel={() => setDetail(detail.entry ? { at: "entry", entry: detail.entry } : null)}
            onSaved={(saved) => {
              keepVerified(saved);
              changed();
              setDetail({ at: "entry", entry: saved });
            }}
            onDeleted={() => {
              changed();
              setDetail(null);
              toast(t("start.entry_deleted"));
            }}
          />
        );
      case "file":
        return (
          <FileDetails
            file={detail.file}
            siloName={siloName}
            onBack={() => setDetail(null)}
            onPreview={(file) => setDetail({ at: "preview", file })}
            onChanged={changed}
          />
        );
      case "preview":
        return <Preview file={detail.file} onBack={() => setDetail({ at: "file", file: detail.file })} />;
      case "keys":
        return <Keys sync={sync} onBack={() => setDetail(null)} />;
      case "backup":
        return <PhoneBackup onBack={() => setDetail(null)} />;
      case "trash":
        return <Trash sync={sync} onBack={() => setDetail(null)} />;
      case "storage":
        return (
          <Storage
            onBack={() => {
              setDetail(null);
              refreshSync();
            }}
          />
        );
      case "health":
        return <Health siloId={siloId} onBack={() => setDetail(null)} onOpen={(entry) => setDetail({ at: "entry", entry })} />;
      case "activity":
        return <Activity onBack={() => setDetail(null)} />;
      case "devices":
        return <Devices onBack={() => setDetail(null)} />;
    }
  };

  // A file or an entry opened from a list comes back to that list as it was:
  // the folder, the search and the scroll stay, so the list is kept mounted
  // under the detail. Screens reached from Silo still start fresh, since they
  // change what Silo shows.
  const parksList = detail !== null && (detail.at === "file" || detail.at === "preview" || detail.at === "entry" || detail.at === "edit");
  if (detail && !wide && !parksList) return detailScreen();

  const tabs: { id: Tab; label: string; Icon: typeof KeyRound }[] = [
    { id: "passwords", label: t("start.tab_passwords"), Icon: KeyRound },
    { id: "files", label: t("start.tab_files"), Icon: Folder },
    { id: "silo", label: t("start.tab_silo"), Icon: ShieldCheck },
  ];

  // Pull down on any tab: one pass now, as the Sync button on Silo does.
  const pullSync = async () => {
    try {
      const said = syncSay(await runSync());
      if (said) toast(said);
      refreshSync();
    } catch (e) {
      toast(formatAppError(e));
    }
  };

  const tabScreen = (
    <PullToRefresh enabled={Boolean(sync?.configured)} onRefresh={pullSync}>
      {leftOut && (
        <Notice tone="warning" style={{ margin: "10px 16px 0" }}>
          <strong>{t("start.left_out_title")}</strong> {t("start.left_out_body")}
          <span style={{ display: "flex", marginTop: 6 }}>
            <button className="text-btn" onClick={() => setRejoining("open")}>
              {t("start.rejoin_button")}
            </button>
          </span>
        </Notice>
      )}
      <Sheet
        open={rejoining !== "closed"}
        onClose={() => rejoining !== "busy" && setRejoining("closed")}
        title={t("start.rejoin_title")}
      >
        <p className="hint">{t("start.rejoin_hint")}</p>
        <RecoveryCodeInput
          value={rejoinCode}
          onChange={setRejoinCode}
          disabled={rejoining === "busy"}
          autoFocus
        />
        <button
          className="btn"
          style={{ marginTop: 16 }}
          aria-busy={rejoining === "busy"}
          disabled={rejoining === "busy" || !isComplete(rejoinCode)}
          onClick={() => void rejoin()}
        >
          {t("start.rejoin_confirm")}
        </button>
      </Sheet>
      {passwordNotice && (
        <Notice tone="warning" style={{ margin: "10px 16px 0" }}>
          {t(passwordNotice)}
          <span style={{ display: "flex", gap: 16, marginTop: 6 }}>
            <button
              className="text-btn"
              onClick={() => {
                onNoticeRead();
                setDetail({ at: "keys" });
              }}
            >
              {t("silo.row_keys")}
            </button>
            <button className="text-btn" onClick={onNoticeRead}>
              {t("common.close")}
            </button>
          </span>
        </Notice>
      )}
      {tab === "passwords" && (
        <Passwords
          siloName={siloName}
          sync={sync}
          reloadKey={reloadKey}
          onOpen={(entry) => setDetail({ at: "entry", entry })}
          onAdd={(category, type) => setDetail({ at: "edit", entry: null, category, type })}
        />
      )}
      {tab === "files" && <Files siloName={siloName} sync={sync} reloadKey={reloadKey} onOpenFile={(file) => setDetail({ at: "file", file })} />}
      {tab === "silo" && <Silo siloId={siloId} siloName={siloName} sync={sync} onSynced={refreshSync} onKeys={() => setDetail({ at: "keys" })} onBackup={() => setDetail({ at: "backup" })} onTrash={() => setDetail({ at: "trash" })} onHealth={() => setDetail({ at: "health" })} onActivity={() => setDetail({ at: "activity" })} onDevices={() => setDetail({ at: "devices" })} onStorage={() => setDetail({ at: "storage" })} onLocked={onLocked} />}
    </PullToRefresh>
  );

  const tabButtons = tabs.map(({ id, label, Icon }) => (
    <button
      key={id}
      className="tab"
      role="tab"
      aria-selected={tab === id}
      onClick={() => {
        setTab(id);
        if (wide) setDetail(null);
      }}
    >
      <span className="tab-icon" aria-hidden>
        <Icon size={22} />
      </span>
      {label}
    </button>
  ));

  // A list and what is open from it, side by side, with the tabs down the
  // side. On a phone the detail takes the whole screen instead.
  if (wide) {
    return (
      <div className="wide-shell">
        <nav className="rail" role="tablist" aria-orientation="vertical">
          {tabButtons}
        </nav>
        <div className="pane list-pane">
          <div className="screen">{tabScreen}</div>
        </div>
        <div className="pane detail-pane">
          {detail ? (
            detailScreen()
          ) : (
            <div className="screen">
              <div className="empty-detail">
                <EmptyState
                  icon={tab === "passwords" ? <KeyRound size={26} /> : tab === "files" ? <Folder size={26} /> : <ShieldCheck size={26} />}
                  title={
                    tab === "passwords"
                      ? t("start.choose_entry")
                      : tab === "files"
                        ? t("start.choose_file")
                        : t("start.choose_setting")
                  }
                  hint={t("start.choose_hint")}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const parked = detail !== null && parksList;
  return (
    <>
      <div className={parked ? "screen screen-parked" : "screen"} aria-hidden={parked || undefined} inert={parked || undefined}>
        {tabScreen}
        <nav className="tabbar" role="tablist">
          {tabButtons}
        </nav>
      </div>
      {parked && detailScreen()}
    </>
  );
}

/// Says why a silo just locked: the key it was opened with was removed on
/// another device, and a sync pass here learned it. Inside the toasts, which
/// the screen that held the silo is not any more.
function RemovedKeyNotice() {
  const toast = useToast();
  useEffect(() => {
    const unlisten = listen<{ name: string }>("silo-key-removed-locked", (event) =>
      toast(t("silo.key_removed_locked", { name: event.payload.name })),
    );
    return () => void unlisten.then((stop) => stop());
  }, [toast]);
  return null;
}
