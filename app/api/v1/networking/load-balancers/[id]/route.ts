import { withV1Auth, v1Error } from "@/lib/api/v1-middleware";
import { networkResponse } from "@/lib/services/networking/v1";
import { handleForOwner } from "@/lib/services/networking/load-balancers/handler";

const handle = withV1Auth("networking:load-balancers:item", async (req, { userId }, ctx) => {
  const raw = (await ctx.params).id;
  if (typeof raw !== "string") return v1Error("INVALID_ID", 400, "Invalid resource ID.");
  const id = raw;
  return networkResponse(await handleForOwner(req, userId, id));
});

export { handle as GET, handle as POST };
