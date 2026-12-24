import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { BalancerList } from "@/components/dashboard/networking/load-balancers/list";
import { BalancerDetail } from "@/components/dashboard/networking/load-balancers/detail";
import type { Detail } from "@/lib/services/networking/load-balancers/schema";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({push}) }));
vi.mock("next/link", () => ({ default: "a" }));

const balancer = {
  id:"8187d5cf-6ea4-4ff2-b033-da1bd57b6154", revision:"b2cdac6a-255e-4628-a865-a27a20400f31",
  label:"web", region:"us-east", state:"active" as const, created_at:"2026-10-01T00:00:00Z",
  listener_count:0, backend_count:0, client_conn_throttle:0,
};
const detail: Detail = {
  balancer, listeners:[], candidates:[], observed_at:null,
  frontend:{ipv4:"203.0.113.8", ipv6:null, hostname:null, transfer_in_mb:0, transfer_out_mb:17},
};
const ok = (data:unknown) => ({ok:true,json: async()=>({ok:true,data})});
afterEach(()=>{ vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("Managed load balancers",()=>{
  it("requires a funded region and confirmation before creating",async()=>{
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({items:[],allowances:[]}))
      .mockResolvedValueOnce(ok({items:[],allowances:[{region:"us-east",max_balancers:1,used:0,available:1}]}))
      .mockResolvedValueOnce(ok({balancer}));
    vi.stubGlobal("fetch",fetcher);
    render(<BalancerList/>);
    await screen.findByText(/Creation requires/);
    expect(screen.getByRole("button",{name:"Create load balancer"})).toBeDisabled();
    fireEvent.click(screen.getByRole("button",{name:"Refresh"}));
    await screen.findByText(/0 of 1 slots/);
    fireEvent.click(screen.getByRole("button",{name:"Create load balancer"}));
    const dialog=within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Name"),{target:{value:"web"}});
    fireEvent.change(dialog.getByRole("combobox"),{target:{value:"us-east"}});
    const submit=dialog.getByRole("button",{name:"Create load balancer"});
    expect(submit).toBeDisabled();
    fireEvent.click(dialog.getByRole("checkbox"));
    fireEvent.click(submit);
    await waitFor(()=>expect(push).toHaveBeenCalledWith("/dashboard/services/load-balancers/"+balancer.id));
    expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({label:"web",region:"us-east",confirm:true,client_conn_throttle:0});
  });
  it("renders read-only state for unresolved operations",async()=>{
    const fetcher=vi.fn().mockResolvedValue(ok({...detail,frontend:null,balancer:{...balancer,state:"review"}}));
    vi.stubGlobal("fetch",fetcher);
    render(<BalancerDetail id={balancer.id}/>);
    expect(await screen.findByText(/previous request/)).toBeInTheDocument();
    expect(screen.queryByText("Add listener")).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("shows measured zeroes, requires exact deletion and presents HTTPS termination guidance",async()=>{
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(ok(detail)).mockResolvedValueOnce(ok({connections:[[100,0]],inbound:[],outbound:[]})));
    render(<BalancerDetail id={balancer.id}/>);
    await screen.findByText("0 connections");
    fireEvent.click(screen.getByRole("button",{name:"Delete load balancer"}));
    const modal=within(screen.getByRole("dialog"));
    const submit=modal.getByRole("button",{name:"Delete load balancer"});
    fireEvent.change(modal.getByRole("textbox"),{target:{value:"WEB"}});
    expect(submit).toBeDisabled();
    fireEvent.change(modal.getByRole("textbox"),{target:{value:"web"}});
    expect(submit).toBeEnabled();
    fireEvent.click(modal.getByRole("button",{name:"Cancel"}));
    fireEvent.click(screen.getByRole("button",{name:"Add listener"}));
    const config=within(screen.getByRole("dialog"));
    fireEvent.change(config.getByRole("combobox",{name:"Protocol"}),{target:{value:"https"}});
    expect(config.getByText(/TLS ends/)).toBeInTheDocument();
    expect(config.getByLabelText("Unencrypted private key (PEM)")).toBeRequired();
    expect(config.getByLabelText("Certificate and chain (PEM)")).toBeRequired();
    expect(config.getByLabelText("Listener port")).toHaveValue(443);
  });
});
