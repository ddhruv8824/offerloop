// Server only. Everyone whose workflows the scheduler runs.
import { authMode, LOCAL_USER } from "./auth/config";
import { memberIds } from "./auth/members";
import { ensureLocalUser } from "./repos/users";

export async function allUserIds(): Promise<string[]> {
  if (authMode() === "accounts") return memberIds();
  await ensureLocalUser(LOCAL_USER);
  return [LOCAL_USER.id];
}
