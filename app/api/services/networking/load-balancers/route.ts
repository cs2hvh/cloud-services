import { handle } from "@/lib/services/networking/load-balancers/handler";

export const dynamic = "force-dynamic";
export function GET(request: Request) { return handle(request); }
export function POST(request: Request) { return handle(request); }
