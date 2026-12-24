import { addressSession } from "@/lib/services/networking/addresses/session";

export const GET = (request: Request) => addressSession(request);
