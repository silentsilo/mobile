import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { api } from "../api";
import { Sheet } from "./chrome";
import { PasswordField } from "./PasswordField";
import { t, useLocale, type Key } from "../i18n";

type Ask = { id: number; retry: boolean; action?: string };

/** What each kind of confirmation is for, in the sheet's words. */
const FOR: Record<string, Key> = {
  entry: "pwc.for_entry",
  key: "pwc.for_key",
  recovery: "pwc.for_recovery",
  password: "pwc.for_password",
  backup: "pwc.for_backup",
};

/**
 * The unlock password typed again, where a phone with a key of its own
 * would ask for the fingerprint. The backend waits for the answer and
 * checks it; this only carries it.
 */
export function PasswordConfirm() {
  useLocale();
  const [ask, setAsk] = useState<Ask | null>(null);
  const [password, setPassword] = useState("");

  useEffect(() => {
    const asked = listen<Ask>("password-confirm", (event) => {
      setPassword("");
      setAsk(event.payload);
    });
    const done = listen<number>("password-confirm-done", (event) => {
      setAsk((open) => (open && open.id === event.payload ? null : open));
      setPassword("");
    });
    return () => {
      void asked.then((stop) => stop());
      void done.then((stop) => stop());
    };
  }, []);

  const answer = (given: string | null) => {
    if (!ask) return;
    const id = ask.id;
    setAsk(null);
    setPassword("");
    void api.passwordConfirmAnswer(id, given).catch(() => {});
  };

  return (
    <Sheet open={ask !== null} onClose={() => answer(null)} title={t("pwc.title")}>
      <form
        style={{ display: "flex", flexDirection: "column", gap: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (password) answer(password);
        }}
      >
        <p className="hint">{t("pwc.body")}</p>
        {ask?.action && FOR[ask.action] && <p>{t(FOR[ask.action]!)}</p>}
        {ask?.retry && <p className="hint small">{t("pwc.wrong")}</p>}
        <PasswordField label={t("unlock.password_label")} value={password} onChange={setPassword} autoFocus />
        <button className="btn" type="submit" disabled={!password}>
          {t("pwc.confirm")}
        </button>
        <button className="btn secondary" type="button" onClick={() => answer(null)}>
          {t("common.cancel")}
        </button>
      </form>
    </Sheet>
  );
}
