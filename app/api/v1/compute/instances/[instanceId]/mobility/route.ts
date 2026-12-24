import { withV1Auth } from "@/lib/api/v1-middleware";
import { v1ExtractInstanceId } from "@/lib/api/v1-compute-helpers";
import { mobilityHandler } from "@/lib/services/compute/providers/linode/mobility-handler";

const handle = withV1Auth("compute:mobility", async (req, auth, context) => {
  const { id, error } = await v1ExtractInstanceId(context);
  if (error) return error;
  return mobilityHandler(req, auth.userId, id!);
});

export { handle as GET, handle as POST };
