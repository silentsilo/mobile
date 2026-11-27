import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { t, useLocale } from "../i18n";

/** A password field with a show button, never filled in or corrected by
 * the keyboard. `revealed` shows it from the start: a suggested phrase. */
export function PasswordField({
  value,
  onChange,
  disabled,
  autoFocus,
  revealed = false,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  revealed?: boolean;
  label: string;
}) {
  useLocale();
  const [shown, setShown] = useState(false);
  const visible = shown || revealed;
  return (
    <div className="input" style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <input
        type={visible ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        autoFocus={autoFocus}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        aria-label={label}
        style={{ flex: 1, minWidth: 0 }}
      />
      <button
        type="button"
        className="icon-btn"
        disabled={disabled}
        aria-label={visible ? t("pw.hide") : t("pw.show")}
        onClick={() => setShown(!visible)}
      >
        {visible ? <EyeOff size={18} /> : <Eye size={18} />}
      </button>
    </div>
  );
}
