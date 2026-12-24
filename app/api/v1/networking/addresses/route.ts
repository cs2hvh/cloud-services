import { withV1Auth } from "@/lib/api/v1-middleware";
import { networkResponse } from "@/lib/services/networking/v1";
import { addresses } from "@/lib/services/networking/addresses/service";

const handle = withV1Auth("networking:addresses:collection", async (req, { userId }) => {
  return networkResponse(await addresses(req, userId));
});

export { handle as GET };
