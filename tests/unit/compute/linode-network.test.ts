import { beforeEach, describe, expect, it, vi } from "vitest";
import { instanceAddresses, readInstanceNetwork } from "@/lib/services/compute/providers/linode/network";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/linode/client", () => ({ LinodeClient: { get } }));

describe("per-instance network inventory", () => {
  beforeEach(() => get.mockReset());

  it("reports assigned addresses and real prefixes without account metadata", async () => {
    get.mockResolvedValueOnce({
      ipv4: {
        public: [{ address: "203.0.113.35", prefix: 27, gateway: "203.0.113.33", linode_id: 31,
          assigned_entity: { label: "internal-label" }, rdns: "web.example.org" }],
        private: [{ address: "10.2.1.10", prefix: 17, linode_id: 31 }, { address: "10.2.1.11", linode_id: 55 }],
        vpc: [{ address: "10.9.0.3", active: false }, { address_range: "10.9.4.0/26", active: true }],
        shared: [{ address: "203.0.113.44" }],
      },
      ipv6: {
        slaac: { address: "2001:db8::20", prefix: 64, rdns: "default.ip.linodeusercontent.com" },
        global: [{ range: "2001:db8:2::", prefix: 56 }],
        link_local: { address: "fe80::1", prefix: 64 },
      },
    }).mockResolvedValueOnce({ used: 0, quota: 300, billable: 123 });
    const data = await readInstanceNetwork(31);
    expect(get.mock.calls.map(call => call[0])).toEqual(["/linode/instances/31/ips", "/linode/instances/31/transfer"]);
    expect(data.transfer_used_bytes).toBe(0);
    expect(data.addresses?.map(a => [a.scope, a.address, a.prefix])).toEqual([
      ["public", "203.0.113.35", 27], ["public", "2001:db8::20", 64],
      ["private", "10.2.1.10", 17], ["vpc", "10.9.4.0", 26],
      ["routed", "2001:db8:2::", 56], ["link-local", "fe80::1", 64],
    ]);
    expect(data.addresses?.[0]).toMatchObject({ gateway: "203.0.113.33", reverse_dns: "web.example.org" });
    expect(JSON.stringify(data)).not.toMatch(/linode|internal-label|quota|billable|assigned_entity/);
  });

  it("keeps measured usage when the address request fails", async () => {
    get.mockRejectedValueOnce(new Error("failed")).mockResolvedValueOnce({ used: 4096 });
    expect(await readInstanceNetwork(1)).toMatchObject({ addresses: null, transfer_used_bytes: 4096 });
  });

  it("distinguishes an empty inventory and missing usage from zero bytes", async () => {
    get.mockResolvedValueOnce({ ipv4: { public: [] } }).mockRejectedValueOnce(new Error("no transfer"));
    expect(await readInstanceNetwork(2)).toMatchObject({ addresses: [], transfer_used_bytes: null });
  });

  it("does not guess a gateway or prefix, or return malformed addresses", () => {
    expect(instanceAddresses({ ipv4: { public: [
      { address: "203.0.113.10", prefix: 77, gateway: "unknown" }, { address: "invalid" },
    ] } }, 1)).toEqual([{
      address: "203.0.113.10", scope: "public", family: "IPv4", prefix: null, gateway: null, reverse_dns: null,
    }]);
    expect(instanceAddresses({}, 1)).toBeNull();
  });
});
