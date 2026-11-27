import { RectangleEllipsis, Wand2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type PasswordAssessment } from "../api";
import { formatAppError } from "../shared/errors";
import { WORDS } from "../shared/wordlist";
import { Field, Notice, StepBar, TopBar } from "../ui/chrome";
import { PasswordField } from "../ui/PasswordField";
import { t, useLocale } from "../i18n";

/** The site's page on what a password costs in safety. */
const PASSWORD_PAGE = "https://silentsilo.com/security/password/";

function randomBelow(n: number): number {
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  const draw = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(draw);
    if (draw[0]! < limit) return draw[0]! % n;
  }
}

/** Four random words: always above the warning tier. */
export function suggestPhrase(): string {
  return Array.from({ length: 4 }, () => WORDS[randomBelow(WORDS.length)]!).join("-");
}

/** How far the strength bar fills, and its colour, for each tier. */
const TIERS = {
  refused: { width: "22%", color: "var(--danger-text)", text: "pw.meter_refused" },
  weak: { width: "60%", color: "var(--warning)", text: "pw.meter_weak" },
  strong: { width: "100%", color: "var(--success)", text: "pw.meter_strong" },
} as const;

/**
 * Choosing an unlock password: twice, measured as it is typed by the same
 * check the backend enforces, the warning tier ticked, a phrase one tap
 * away. Used when a silo is made with a password and from Keys.
 */
export function PasswordStep({
  step,
  of,
  onBack,
  onDone,
}: {
  /** Shown as a step of making a silo; otherwise a page with a back arrow. */
  step?: number;
  of?: number;
  onBack: () => void;
  onDone: () => void;
}) {
  useLocale();
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [suggested, setSuggested] = useState(false);
  const [assessment, setAssessment] = useState<PasswordAssessment | null>(null);
  const [tick, setTick] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTick(false);
    if (!password) {
      setAssessment(null);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      api.passwordAssess(password).then(
        (a) => live && setAssessment(a),
        () => live && setAssessment(null),
      );
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [password]);

  const strength = assessment?.malformed ? "refused" : assessment?.strength;
  const tier = strength ? TIERS[strength] : null;
  const matches = password.length > 0 && password === repeat;
  const ready = matches && (strength === "strong" || (strength === "weak" && tick)) && !busy;

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.passwordSet(password, strength === "weak" && tick);
      onDone();
    } catch (e) {
      setError(formatAppError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="screen">
      {step && of ? <StepBar step={step} of={of} onBack={onBack} /> : <TopBar onBack={onBack} />}
      <div className="screen-body">
        <div style={{ display: "flex", justifyContent: "center", padding: "8px 0" }}>
          <div className="hero-icon">
            <RectangleEllipsis size={52} strokeWidth={1.6} />
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <h1 className="title">{t("start.enroll_password_title")}</h1>
          {step && <p className="hint">{t("start.enroll_password_devices")}</p>}
        </div>
        <Notice tone="warning">
          <p className="hint small" style={{ margin: 0 }}>
            {t("pw.not_recommended")}{" "}
            <a
              href={PASSWORD_PAGE}
              onClick={(e) => {
                e.preventDefault();
                void api.openLink(PASSWORD_PAGE);
              }}
            >
              {t("pw.read_more")}
            </a>
          </p>
        </Notice>
        <Field label={t("pw.new_label")}>
          <PasswordField
            label={t("pw.new_label")}
            value={password}
            onChange={(v) => {
              setPassword(v);
              setSuggested(false);
            }}
            disabled={busy}
            revealed={suggested}
          />
        </Field>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: -6 }}>
          {password && (
            <div style={{ height: 4, borderRadius: 999, background: "var(--border)", overflow: "hidden" }}>
              <div
                style={{
                  height: "100%",
                  width: tier?.width ?? "0%",
                  background: tier?.color,
                  transition: "width 0.2s ease",
                }}
              />
            </div>
          )}
          {assessment && (
            <p className="hint small" role="status" style={{ margin: 0, color: tier?.color, fontWeight: 600 }}>
              {assessment.malformed ? t("pw.malformed") : tier ? t(tier.text) : null}
            </p>
          )}
          {suggested && (
            <p className="hint small" style={{ margin: 0 }}>
              {t("pw.suggested_hint")}
            </p>
          )}
          <button
            className="text-btn"
            style={{ alignSelf: "flex-start", gap: 6, paddingLeft: 0 }}
            disabled={busy}
            onClick={() => {
              const phrase = suggestPhrase();
              setPassword(phrase);
              setRepeat(phrase);
              setSuggested(true);
            }}
          >
            <Wand2 size={18} aria-hidden />
            {t("pw.suggest")}
          </button>
        </div>
        <Field label={t("pw.repeat_label")} error={repeat.length > 0 && !matches ? t("pw.mismatch") : null}>
          <PasswordField
            label={t("pw.repeat_label")}
            value={repeat}
            onChange={setRepeat}
            disabled={busy}
            revealed={suggested}
          />
        </Field>
        {strength === "weak" && !assessment?.malformed && (
          <Notice tone="warning">
            <p className="hint small" style={{ margin: 0, fontWeight: 650 }}>
              {t("pw.weak_title")}
            </p>
            <p className="hint small">{t("pw.weak_warning")}</p>
            <label className="row" style={{ minHeight: 48, gap: 12, padding: 0, color: "var(--ink)" }}>
              <input type="checkbox" checked={tick} onChange={(e) => setTick(e.target.checked)} />
              <span className="small">{t("pw.weak_tick")}</span>
            </label>
          </Notice>
        )}
        {error && <Notice tone="error">{error}</Notice>}
        <div className="spacer" />
        <button className="btn" aria-busy={busy} disabled={!ready} onClick={() => void save()}>
          {busy ? t("pw.setting") : t("pw.set")}
        </button>
      </div>
    </div>
  );
}
