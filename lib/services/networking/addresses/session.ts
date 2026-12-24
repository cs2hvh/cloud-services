import { createClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { addresses } from "./service";

export async function addressSession(req: Request, id?: string) {
  const { data: { user }, error } = await (await createClient()).auth.getUser();
  if (error || !user) return Response.json({ message: "Sign in to manage addresses." }, { status: 401 });
  const limit = await limitByUser(user.id, {
    prefix: "rl:vm-net-resources:" + req.method, limit: req.method === "GET" ? 20 : 8, windowMs: 60_000,
  });
  if (!limit.allowed) return Response.json({ message: "Please wait before refreshing." }, { status: 429 });
  if (id !== undefined && !/^[1-9]\d*$/.test(id)) return Response.json({ message: "Invalid VM." }, { status: 400 });
  return addresses(req, user.id, id === undefined ? undefined : Number(id));
}
