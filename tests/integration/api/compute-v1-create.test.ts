import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/v1/compute/instances/route";

const fns = vi.hoisted(() => ({
  check: vi.fn(), reserve: vi.fn(), abort: vi.fn(), complete: vi.fn(),
  count: vi.fn(), create: vi.fn(),
}));
vi.mock("@/lib/api-auth", () => ({
  authenticateApiRequest: () => ({ authenticated: true, userId: "customer" }),
  getRateLimitConfig: () => ({ limit: 5, windowMs: 60000 }),
  resolveAuthEmail: () => null,
}));
vi.mock("@/lib/cooldown/userbased", () => ({ limitByUser: () => ({ allowed: true }) }));
vi.mock("@/lib/supabase/server", () => ({
  createWorkerClient: () => ({ from: () => ({ select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), in: fns.count }) }),
}));
vi.mock("@/lib/services/compute/providers/linode/create", () => ({ handleLinodeCreate: fns.create }));
vi.mock("@/lib/idempotency", () => ({
  getIdempotencyKey: (headers: Headers) => headers.get("idempotency-key"), checkIdempotency: fns.check,
}));
const payload = {
  type: "g6-1", image: "linode/debian12", label: "web-01", region: "us-east",
  user_data: "#cloud-config\ntimezone: UTC\n", expected_hourly_usd: 0.02, root_pass: "Review-T3st-123",
};
const request = () => POST(new NextRequest("https://example.org/api/v1/compute/instances", {
  method: "POST", headers: { "Idempotency-Key": "retry-1", "Content-Type": "application/json" },
  body: JSON.stringify(payload),
}), { params: Promise.resolve({}) });

describe("Public VM deployment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fns.check.mockResolvedValue({ status: "new", reserve: fns.reserve, complete: fns.complete, abort: fns.abort });
    fns.reserve.mockResolvedValue(true);
    fns.abort.mockResolvedValue(undefined);
    fns.count.mockResolvedValue({ count: 0 });
  });

  it("forwards user data and the price guard to the shared provider pipeline", async () => {
    fns.create.mockResolvedValueOnce(Response.json({ serverId: 2 }));
    expect((await request()).status).toBe(200);
    expect(fns.check).toHaveBeenCalledWith("vm-create:customer:retry-1");
    expect(fns.create).toHaveBeenCalledWith(expect.objectContaining({ body: payload, idempComplete: fns.complete }));
    expect(fns.abort).not.toHaveBeenCalled();
  });
  it("replays a completed deployment even after the account reaches its quota", async () => {
    fns.check.mockResolvedValueOnce({ status: "completed", data: { serverId: 2 } });
    expect(await (await request()).json()).toEqual({ serverId: 2 });
    expect(fns.count).not.toHaveBeenCalled();
    expect(fns.create).not.toHaveBeenCalled();
  });
  it("releases the reservation on a capacity-read failure or quota rejection", async () => {
    fns.count.mockResolvedValueOnce({ count: null, error: { message: "offline" } }).mockResolvedValueOnce({ count: 25 });
    expect((await request()).status).toBe(503);
    expect((await request()).status).toBe(429);
    expect(fns.abort).toHaveBeenCalledTimes(2);
    expect(fns.create).not.toHaveBeenCalled();
  });
  it("does not provision when an existing request is still in flight", async () => {
    fns.check.mockResolvedValueOnce({ status: "in-progress", retryAfter: 5 });
    expect((await request()).status).toBe(409);
    expect(fns.reserve).not.toHaveBeenCalled();
    expect(fns.create).not.toHaveBeenCalled();
    expect(fns.abort).not.toHaveBeenCalled();
  });
});
