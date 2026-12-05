import { t } from "../i18n";

/** What the activity log cannot vouch for, said above it: parts left out
 * because storage wrote them, and parts nothing proves this silo wrote. */
export function doubtNotices(refused: number, unproven: number): string[] {
  const said: string[] = [];
  if (refused > 0) said.push(t("silo.activity_refused", { count: refused }));
  if (unproven > 0) said.push(t("silo.activity_unproven"));
  return said;
}
