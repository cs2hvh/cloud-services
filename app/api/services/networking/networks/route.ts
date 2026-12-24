import { privateNetworkRoute } from "@/lib/services/networking/networks/auth";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return privateNetworkRoute(request);
}
