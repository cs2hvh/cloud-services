import { withV1Auth } from "@/lib/api/v1-middleware";
import { networkResponse } from "@/lib/services/networking/v1";
import { firewallInventory } from "@/lib/services/networking/firewalls/service";

const handle = withV1Auth("networking:firewalls:collection", async (_req, { userId }) => {
  return networkResponse(await firewallInventory(userId));
});

export { handle as GET };
