import { withV1Auth } from "@/lib/api/v1-middleware";
import { v1ExtractInstanceId } from "@/lib/api/v1-compute-helpers";
import { manageVM } from "@/lib/services/compute/providers/linode/management-handler";

const handle = withV1Auth("compute:management", async (req, auth, context) => {
  const { id, error } = await v1ExtractInstanceId(context);
  if (error) return error;
  return manageVM(req, auth.userId, id!);
});
export { handle as GET, handle as PATCH };
