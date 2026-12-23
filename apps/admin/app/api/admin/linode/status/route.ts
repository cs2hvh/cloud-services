import { requireAdmin } from "@/lib/supabase/auth";
import { createServiceClient } from "@/lib/supabase/server";
import { LinodeClient } from "@/lib/services/linode/client";
import type { LinodeProfile } from "@/lib/services/linode/types";
import { getComputeProvider, getLinodeDeployEnabled } from "@/lib/admin/platform-settings";
import { readCatalog, privateHeaders, unavailable } from "../catalog";

export const dynamic = "force-dynamic";

async function probe() {
  // Profile is the least-privileged check. Account identity and raw error
  // messages aren't needed to operate the catalog.
  const profile = await LinodeClient.get<LinodeProfile>("/profile");
  return { valid: true, restricted: profile.restricted === true };
}

export async function GET() {
  const admin = await requireAdmin();
  if (!admin.ok) return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
  try {
    const db = await createServiceClient();
    const [token, catalog, images, linodeDeployEnabled, computeProvider] = await Promise.all([
      probe().catch(() => ({ valid: false })),
      readCatalog(db),
      db.from("linode_images").select("id", { count: "exact", head: true }).eq("is_public", true),
      getLinodeDeployEnabled(),
      getComputeProvider(),
    ]);
    if (images.error || images.count === null) return unavailable();
    return Response.json({
      ok: true, token, catalog: { ...catalog.summary, images: images.count },
      settings: { linodeDeployEnabled, computeProvider },
    }, { headers: privateHeaders });
  } catch {
    return unavailable();
  }
}
