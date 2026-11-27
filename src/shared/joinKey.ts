import type { JoinPreview } from "../api";

/** Whether this phone's key may wait after a join: the password opens the
 * silo too, joined with it or with the code or a security key. */
export function keyMayWait(joinedWithPassword: boolean, preview: JoinPreview): boolean {
  return joinedWithPassword || preview.has_password === true;
}
