import { createClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { manageFleet } from "@/lib/services/compute/fleet-management";

async function fleet(req: Request) {
  const { data: { user }, error } = await (await createClient()).auth.getUser();
  if (error || !user) return Response.json({ message:"Sign in to access the fleet." }, {status:401});
  const rl = await limitByUser(user.id, {prefix:"rl:fleet:"+req.method,limit:req.method==="POST"?6:60,windowMs:60_000});
  if (!rl.allowed) return Response.json({message:"Too many requests. Retry shortly."},{status:429});
  return manageFleet(req,user.id);
}
export {fleet as GET, fleet as POST};
