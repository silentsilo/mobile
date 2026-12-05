import { ChevronRight, EllipsisVertical, KeyRound, RectangleEllipsis, ScanFace, Smartphone } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, type PasswordStatus, type SyncStatus } from "../api";
import { PasswordStep } from "./PasswordStep";
import { formatAppError } from "../shared/errors";
import { formatDay } from "../shared/format";
import type { SecurityKeyInfo } from "../shared/types";
import { Field, Notice, Sheet, Skeleton, TopBar } from "../ui/chrome";
import { SecurityKeyWait } from "../ui/SecurityKeyWait";
import { haptic } from "../ui/haptics";
import { t, useLocale } from "../i18n";
import { isIOS } from "../ui/platform";

function describe(key: SecurityKeyInfo) {
  switch (key.kind ?? "fido2") {
    case "android-keystore":
      return { Icon: Smartphone, detail: t(isIOS ? "silo.key_kind_phone_ios" : "silo.key_kind_phone") };
    case "secure-enclave":
      return { Icon: ScanFace, detail: t("silo.key_kind_apple") };
    default:
      return key.platform
        ? { Icon: ScanFace, detail: t("silo.key_kind_builtin") }
        : { Icon: KeyRound, detail: t("silo.key_kind_security") };
  }
}

export function Keys({ sync, onBack }: { sync: SyncStatus | null; onBack: () => void }) {
  useLocale();
  const [keys, setKeys] = useState<SecurityKeyInfo[] | null>(null);
  const [chosen, setChosen] = useState<SecurityKeyInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The unlock password: its state, the page that sets it, and removal.
  const [password, setPassword] = useState<PasswordStatus | null>(null);
  const [editingPassword, setEditingPassword] = useState(false);
  const [removingPassword, setRemovingPassword] = useState(false);
  const [passwordMenu, setPasswordMenu] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const loadPassword = useCallback(() => {
    api.passwordStatus().then(setPassword, () => setPassword(null));
  }, []);
  useEffect(() => loadPassword(), [loadPassword]);
  // Adding a security key: its name, then the key. A PIN, when the key has
  // one, is asked in Android's own dialog.
  const [adding, setAdding] = useState<"name" | "key" | null>(null);
  const [label, setLabel] = useState(() => t("silo.key_kind_security"));
  const [addError, setAddError] = useState<string | null>(null);
  // Replacing this phone's Face ID key from before the quantum protection.
  const [renewing, setRenewing] = useState(false);
  const [renewError, setRenewError] = useState<string | null>(null);

  const load = useCallback(() => {
    api.listKeys().then(setKeys, (e) => setError(formatAppError(e)));
  }, []);

  useEffect(load, [load]);

  const remove = async () => {
    haptic("heavy");
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      await api.removeKey(chosen.credential_id);
      setChosen(null);
      load();
      loadPassword();
    } catch (e) {
      setError(formatAppError(e));
    } finally {
      setBusy(false);
    }
  };

  const addKey = async () => {
    setAddError(null);
    setAdding("key");
    try {
      await api.enrollSecurityKey(label);
      setAdding(null);
      load();
    } catch (e) {
      if (e === "Cancelled") {
        setAdding(null);
      } else {
        setAddError(formatAppError(e));
        setAdding("name");
      }
    }
  };

  const closeAdding = () => {
    if (adding === "key") void api.cancelSecurityKey();
    else setAdding(null);
  };

  if (editingPassword) {
    return (
      <PasswordStep
        onBack={() => setEditingPassword(false)}
        onDone={() => {
          setEditingPassword(false);
          loadPassword();
        }}
      />
    );
  }

  const removePassword = async () => {
    setBusy(true);
    setPasswordError(null);
    try {
      await api.passwordRemove();
      setRemovingPassword(false);
      loadPassword();
    } catch (e) {
      setPasswordError(formatAppError(e));
    } finally {
      setBusy(false);
    }
  };

  // This phone's Face ID key from before the quantum protection: replaced
  // in one step, which moves photo backup to the new key too.
  const renewable = (keys ?? []).some((k) => k.superseded && k.this_phone);
  const renew = async () => {
    setRenewing(true);
    setRenewError(null);
    try {
      await api.renewDeviceKey();
      haptic("confirm");
      load();
      loadPassword();
    } catch (e) {
      setRenewError(formatAppError(e));
    } finally {
      setRenewing(false);
    }
  };

  const addPhoneKey = async () => {
    setBusy(true);
    setPasswordError(null);
    try {
      const name = await api.deviceName().catch(() => "");
      await api.enrollDeviceKey(name || t("start.key_default_label"));
      loadPassword();
      haptic("confirm");
    } catch (e) {
      setPasswordError(formatAppError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="screen">
      <TopBar onBack={onBack} backLabel={t("silo.tab_name")} />
      <div className="screen-body tight" style={{ gap: 16 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "0 4px" }}>
          <h1 className="title">{t("silo.row_keys")}</h1>
          <p className="hint">{t("silo.keys_intro")}</p>
        </div>
        {error && !chosen && <Notice tone="error">{error}</Notice>}
        {renewable && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <Notice tone="warning">{t("silo.key_renew_body")}</Notice>
            <button className="btn primary" disabled={renewing || busy} onClick={() => void renew()}>
              {t("silo.key_renew")}
            </button>
            {renewError && <Notice tone="error">{renewError}</Notice>}
          </div>
        )}
        {!keys && !error && <Skeleton rows={2} />}
        {keys && (
          <div className="panel">
            {keys.map((key, i) => {
              const { Icon, detail } = describe(key);
              return (
                <div key={key.credential_id} className={`row${i > 0 ? " divide" : ""}`} style={{ minHeight: 72, paddingRight: 6 }}>
                  <span className="tile">
                    <Icon size={20} />
                  </span>
                  <span className="row-text" style={{ gap: 3 }}>
                    <span className="row-title">{key.label || detail}</span>
                    <span className="row-sub">{detail}</span>
                    {key.superseded && <span className="row-sub">{t("silo.key_superseded")}</span>}
                  </span>
                  <button className="icon-btn" aria-label={t("silo.key_options", { name: key.label || detail })} onClick={() => { setError(null); setChosen(key); }}>
                    <EllipsisVertical size={20} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <button
          className="btn secondary"
          onClick={() => {
            setAddError(null);
            // A second of the same name gets a number, as on desktop.
            const base = t("silo.key_kind_security");
            const taken = new Set((keys ?? []).map((k) => k.label));
            let next = base;
            for (let n = 2; taken.has(next); n++) next = `${base} ${n}`;
            setLabel(next);
            setAdding("name");
          }}
        >
          {t("silo.key_add")}
        </button>
        {password && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 6 }}>
            <div className="panel">
              <button
                className="row"
                style={{ minHeight: 72, paddingRight: 6, width: "100%", textAlign: "left" }}
                disabled={busy}
                onClick={() => {
                  setPasswordError(null);
                  if (password.set) setPasswordMenu(true);
                  else setEditingPassword(true);
                }}
              >
                <span className="tile">
                  <RectangleEllipsis size={20} />
                </span>
                <span className="row-text" style={{ gap: 3 }}>
                  <span className="row-title">{t("settings.password_title")}</span>
                  <span className="row-sub">
                    {password.set && password.created_at
                      ? t("settings.password_set_on", { date: formatDay(password.created_at) })
                      : t("settings.password_add")}
                  </span>
                </span>
                <span className="icon-btn" aria-hidden>
                  {password.set ? <EllipsisVertical size={20} /> : <ChevronRight size={20} />}
                </span>
              </button>
            </div>
            {password.set && !password.phone_key && (
              <p className="hint small" style={{ padding: "0 4px" }}>
                {t("start.key_skip_password")}
              </p>
            )}
            {passwordError && <Notice tone="error">{passwordError}</Notice>}
          </div>
        )}
      </div>

      <Sheet open={passwordMenu} onClose={() => setPasswordMenu(false)} title={t("settings.password_title")}>
        <button
          className="btn secondary"
          disabled={busy}
          onClick={() => {
            setPasswordMenu(false);
            setEditingPassword(true);
          }}
        >
          {t("settings.password_change")}
        </button>
        {password && !password.phone_key && (
          <button
            className="btn secondary"
            disabled={busy}
            onClick={() => {
              setPasswordMenu(false);
              void addPhoneKey();
            }}
          >
            {t("start.key_create")}
          </button>
        )}
        {password?.removable ? (
          <button
            className="btn danger"
            disabled={busy}
            onClick={() => {
              setPasswordMenu(false);
              setRemovingPassword(true);
            }}
          >
            {t("settings.password_remove")}
          </button>
        ) : (
          <p className="hint small">{t("settings.password_last_way")}</p>
        )}
      </Sheet>

      <Sheet open={removingPassword} onClose={() => setRemovingPassword(false)} title={t("settings.password_remove_title")}>
        <p className="hint">{t("settings.password_remove_body")}</p>
        {passwordError && <Notice tone="error">{passwordError}</Notice>}
        <button className="btn danger" aria-busy={busy} disabled={busy} onClick={() => void removePassword()}>
          {t("settings.password_remove")}
        </button>
        <button className="btn secondary" disabled={busy} onClick={() => setRemovingPassword(false)}>
          {t("common.cancel")}
        </button>
      </Sheet>

      <Sheet open={adding !== null} onClose={closeAdding} title={t("silo.key_add_title")}>
        {adding === "name" && (
          <>
            <p className="hint">{t(isIOS ? "silo.key_add_hint_ios" : "silo.key_add_hint")}</p>
            {isIOS && <Notice>{t("silo.key_add_nfc_only_ios")}</Notice>}
            <Field label={t("silo.key_name_label")}>
              <div className="input">
                <input value={label} onChange={(e) => setLabel(e.target.value)} />
              </div>
            </Field>
            {addError && <Notice tone="error">{addError}</Notice>}
            <button className="btn" onClick={() => void addKey()}>
              {t("silo.continue")}
            </button>
          </>
        )}
        {adding === "key" && (
          <>
            <SecurityKeyWait touches={2} />
            <button className="btn secondary" onClick={closeAdding}>
              {t("common.cancel")}
            </button>
          </>
        )}
      </Sheet>

      <Sheet open={chosen !== null} onClose={() => setChosen(null)} title={chosen ? t("silo.key_remove_title", { name: chosen.label || describe(chosen).detail }) : undefined}>
        {chosen?.this_phone && (
          <Notice tone="error" quiet>
            {t(password?.set ? "silo.key_remove_own_password" : "silo.key_remove_own")}
          </Notice>
        )}
        <p className="hint">
          {t("silo.key_remove_stops")}
          {(sync?.archive_targets ?? 0) > 0 && ` ${t("silo.key_remove_archive")}`} {t("silo.key_remove_lost")}
        </p>
        {error && <Notice tone="error">{error}</Notice>}
        <button className="btn danger" aria-busy={busy} onClick={remove} disabled={busy}>
          {busy ? t("silo.key_removing") : t("silo.key_remove")}
        </button>
        <button className="btn secondary" onClick={() => setChosen(null)} disabled={busy}>
          {t("common.cancel")}
        </button>
      </Sheet>
    </div>
  );
}
