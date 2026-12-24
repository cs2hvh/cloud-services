import { createClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { networkIndex, networkMachine } from "./service";

export async function privateNetworkRoute(request: Request, id?: string) {
  const client = await createClient();
  const { data: { user }, error } = await client.auth.getUser();
  if (!user || error) return Response.json({ message: "Sign in to manage private networks." }, { status: 401 });
  // Share the original operation budget with VM controls.
  const rate = await limitByUser(user.id, {
    prefix: "rl:vm-net-resources:" + request.method,
    limit: request.method === "GET" ? 20 : 8, windowMs: 60_000,
  });
  if (!rate.allowed) return Response.json({ message: "Wait before refreshing." }, { status: 429 });
  if (id == null) return networkIndex(user.id);
  if (!/^[1-9]\d*$/.test(id)) return Response.json({ message: "Invalid VM." }, { status: 400 });
  return networkMachine(request, Number(id), user.id);
}
