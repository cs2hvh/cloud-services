import { withV1Auth } from "@/lib/api/v1-middleware";
import { manageFleet } from "@/lib/services/compute/fleet-management";
import { limitByUser } from "@/lib/cooldown/userbased";
import { v1Error } from "@/lib/api/v1-middleware";

export const GET = withV1Auth("compute:fleet", (req, auth) => manageFleet(req,auth.userId));
export const POST = withV1Auth("compute:fleet:change", async (req,auth) => {
  const limit = await limitByUser(auth.userId,{prefix:"rl:fleet:POST",limit:6,windowMs:60_000});
  if (!limit.allowed) return v1Error("RATE_LIMIT_EXCEEDED",429,"Too many fleet changes. Wait before retrying.");
  return manageFleet(req,auth.userId);
});
