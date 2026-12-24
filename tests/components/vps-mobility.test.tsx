import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ServerData } from "@/app/dashboard/services/compute/vps/[id]/_components/types";
import { VpsMobility } from "@/app/dashboard/services/compute/vps/[id]/_components/vps-mobility";

vi.mock("next/link", () => ({ default: "a" }));
const server: ServerData = {
  id: 5, vmid: null, node: null, name: "web", ip: "192.0.2.10", location: "east",
  provider: "linode", os: "Debian", status: "stopped", hourly_cost: 0.01, memory_mb: 2048,
  cpu_cores: 2, disk_gb: 25, billing_start: null, created_at: "2026-01-01T00:00:00Z",
};
const destination = {region:"east",regionLabel:"East",vcpus:2,memoryMB:2048,diskGB:25,hourlyUSD:0.02};
const overview = {
  eligible:true, clone:destination, migrations:[{...destination,region:"west",regionLabel:"West"}],
  upgrade:null,operations:[],
};
const response = (data:unknown) => ({ok:true,json:async()=>({data})});
const success = {id:"operation",message:"Check the operation.",action:"clone",state:"observing",server_id:5,created_at:server.created_at};
afterEach(() => vi.unstubAllGlobals());
describe("VM mobility confirmation", () => {
  it("requires an explicit label, VM name and acceptance before starting a stopped clone", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response(overview)).mockResolvedValueOnce(response(success))
      .mockResolvedValue(response({...overview,eligible:false,operations:[success]}));
    vi.stubGlobal("fetch",fetcher);
    render(<VpsMobility server={server} onRefresh={vi.fn()} />);
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"Check options"}));
    fireEvent.click(await screen.findByRole("button",{name:/Clone server/}));
    const submit = screen.getByRole("button",{name:"Clone server"});
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/New server name/),{target:{value:"copy-web"}});
    fireEvent.change(screen.getByLabelText(/Type .* to confirm/),{target:{value:"web"}});
    expect(submit).toBeDisabled();
    expect(screen.getByText(/temporary hold reserves one hour/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(submit);
    await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(3));
    expect(fetcher.mock.calls[1][0]).toBe("/api/services/compute/vms/5/mobility");
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      action:"clone", label:"copy-web", confirm_name:"web",expected_hourly_usd:0.02,
      acknowledge:true,request_id:expect.stringMatching(/^[a-f0-9-]{36}$/),
    });
    expect(await screen.findByText(/Check the operation/)).toBeInTheDocument();
  });
  it("shows migration network impact and removes unavailable upgrade controls",async()=>{
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(response(overview)));
    render(<VpsMobility server={server} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByRole("button",{name:"Check options"}));
    expect(await screen.findByRole("button",{name:/Upgrade generation/})).toBeDisabled();
    fireEvent.click(screen.getByRole("button",{name:/Move region/}));
    fireEvent.change(screen.getByRole("combobox"),{target:{value:"west"}});
    expect(screen.getByText(/update DNS/)).toBeInTheDocument();
    expect(screen.getByRole("button",{name:"Move region"})).toBeDisabled();
  });
  it("offers a retry on an unavailable catalog and never posts",async()=>{
    const fetcher=vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(response(overview));
    vi.stubGlobal("fetch",fetcher);
    render(<VpsMobility server={server} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByRole("button",{name:"Check options"}));
    fireEvent.click(await screen.findByRole("button",{name:"Retry"}));
    expect(await screen.findByRole("button",{name:/Move region/})).toBeInTheDocument();
    expect(fetcher.mock.calls.every(([,opts])=>!opts.method)).toBe(true);
  });
});
