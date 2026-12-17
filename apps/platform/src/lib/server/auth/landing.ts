// Server only. Where to go right after joining: profile setup for someone new, the dashboard for
// someone who already has a profile (e.g. the admin, who inherits the data from before accounts).
import { hasProfile } from "../repos/profiles";
import { ensureMember } from "./members";

export async function afterJoinPath(user: { id: string; email: string }): Promise<string> {
  try {
    await ensureMember(user); // moves the old data in first, for the admin
    return (await hasProfile(user.id)) ? "/dashboard" : "/onboarding";
  } catch {
    return "/onboarding";
  }
}
