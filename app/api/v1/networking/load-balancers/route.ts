import { withV1Auth } from "@/lib/api/v1-middleware";
import { networkResponse } from "@/lib/services/networking/v1";
import { handleForOwner } from "@/lib/services/networking/load-balancers/handler";

const handle = withV1Auth("networking:load-balancers:collection", async (req, { userId }) => {
  return networkResponse(await handleForOwner(req, userId));
});

export { handle as GET, handle as POST };
