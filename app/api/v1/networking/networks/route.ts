import { withV1Auth } from "@/lib/api/v1-middleware";
import { networkResponse } from "@/lib/services/networking/v1";
import { networkIndex } from "@/lib/services/networking/networks/service";

const handle = withV1Auth("networking:networks:collection", async (_req, { userId }) => {
  return networkResponse(await networkIndex(userId));
});

export { handle as GET };
