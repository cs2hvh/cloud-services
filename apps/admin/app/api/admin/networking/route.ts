import { requireCustomerDataAccess } from "@admin/lib/customer-data";
import { createServiceClient } from "@/lib/supabase/server";
import { AuditLogService } from "@/lib/audit";
import { command, inventory, list, machine, prepare, Problem, quota, submit, uuid } from "./registry";

export const dynamic = "force-dynamic";
const reply = (body:unknown,status=200) => Response.json(body,{status,headers:{"Cache-Control":"private, no-store"}});
const failure = (message:string,status:number) => reply({error:message},status);
const forbidden = () => failure("Administrator access required.",403);

export async function GET(request:Request) {
  const admin=await requireCustomerDataAccess();
  if (!admin.ok) return forbidden();
  const search = new URL(request.url).searchParams;
  const params = Object.fromEntries(search);
  if ([...search.keys()].length!==Object.keys(params).length) return failure("Repeated filters.",400);
  try {
    const schema = search.has("prepare") ? prepare : list;
    const parsed=schema.safeParse(params);
    if (!parsed.success) return failure("Use a valid customer UUID, region code, VM number and filters.",400);
    const data=parsed.data;
    const db=await createServiceClient();
    if ("prepare" in data) {
      const result=data.prepare==="grant" ? await machine(db,data.vm,data.kind) : await quota(db,data.owner,data.region);
      await AuditLogService.create({
        user_id:admin.userId,user_email:admin.email,user_role:"admin",action:"access",service_type:"compute",
        service_id:data.prepare==="grant"?String(data.vm):data.owner,
        metadata:{ operation:"admin.networking.prepare",kind:data.prepare==="grant"?data.kind:"load_balancer" },
      });
      return reply(result.view);
    }
    return reply(await inventory(db,data));
  } catch(e) {
    return e instanceof Problem ? failure(e.message,e.status) : failure("Could not verify the network inventory.",503);
  }
}

export async function POST(request:Request) {
  const admin=await requireCustomerDataAccess();
  if (!admin.ok || !uuid.safeParse(admin.userId).success) return forbidden();
  if (request.headers.get("x-network-review")!=="confirmed" ||
      request.headers.get("content-type")?.split(";")[0].trim()!=="application/json" ||
      request.headers.get("sec-fetch-site")==="cross-site") return forbidden();
  try {
    const parsed=command.safeParse(await request.json().catch(()=>null));
    if (!parsed.success) return failure("Review the configuration, confirmation and funding fields.",400);
    const input=parsed.data;
    const {data,error}=await submit(await createServiceClient(),admin.userId,input);
    if (error?.code==="PGRST202" || error?.code==="42883") {
      return failure("Approval procedures are not installed. No change was submitted.",503);
    }
    if (error && ["P0001","23505","23514","23503"].includes(error.code)) {
      return failure("Change declined. Check the current VM, usage, approvals and pending operations before retrying.",409);
    }
    if (error || !Number.isSafeInteger(data) || data<=0) throw new Error("Missing receipt");
    // Approval history is already committed atomically by the RPC. Project
    // only non-sensitive fields to the existing system-wide audit dashboard.
    await AuditLogService.create({
      user_id:admin.userId,user_email:admin.email,user_role:"admin",action:"update",service_type:"compute",
      service_id:input.type==="grant"?String(input.vm):input.owner,
      metadata:{ operation:"admin.networking.approve",receipt:data,
        kind:input.type==="grant"?input.kind:"load_balancer",enabled:input.funded },
    }).catch(()=>undefined);
    return reply({ok:true,receipt:data});
  } catch(e) {
    return e instanceof Problem ? failure(e.message,e.status) :
      failure("Change unconfirmed. Inspect approval history before submitting another request.",503);
  }
}
