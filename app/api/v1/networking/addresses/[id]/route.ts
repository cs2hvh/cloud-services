import { withV1Auth, v1Error } from "@/lib/api/v1-middleware";
import { networkResponse } from "@/lib/services/networking/v1";
import { addresses } from "@/lib/services/networking/addresses/service";

const handle = withV1Auth("networking:addresses:item", async (req, { userId }, ctx) => {
  const raw = (await ctx.params).id;
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) return v1Error("INVALID_ID", 400, "Invalid resource ID.");
  const id = Number(raw);
  return networkResponse(await addresses(req, userId, id));
});

export { handle as GET, handle as POST };
