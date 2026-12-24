import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import LinodeCreate from "@/components/dashboard/compute/vps/linode";
import type { LinodeComputeOptions } from "@/lib/services/compute/providers/linode/options";

vi.mock("next/link", () => ({ default: "a" }));
const route = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(route.query),
}));
vi.mock("@/components/ui/region-flag", () => ({ RegionFlag: () => null }));
vi.mock("@/components/dashboard/compute/vps/os-icons", () => ({ OsImg: () => null }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));
vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectTrigger: () => null, SelectContent: () => null, SelectItem: () => null,
  SelectGroup: () => null, SelectLabel: () => null, SelectValue: () => null,
}));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const options: LinodeComputeOptions = {
  provider: "linode", deployEnabled: true, sshKeys: [], sshKeysUnavailable: false,
  regions: [{ id: "us-east", label: "East", country: "us", diskEncryption: true, backups: true, available: true, metadata: true }],
  images: [{ id: "linode/debian12", label: "Debian 12", vendor: "Debian", deprecated: false, sizeMB: 2000 }],
  plans: [
    { id: "standard", class: "standard", label: "Shared 2 GB", vcpus: 2, memoryMB: 2048, diskGB: 25,
      transferGB: 1000, networkOutMbps: 1000, regionOverrides: {},
      price: { hourlyUSD: 0.01, monthlyUSD: 7.2, backupsHourlyUSD: 0.004, backupsMonthlyUSD: 2.88 } },
    { id: "large", class: "standard", label: "Shared 4 GB", vcpus: 4, memoryMB: 4096, diskGB: 50,
      transferGB: 2000, networkOutMbps: 3000, regionOverrides: {},
      price: { hourlyUSD: 0.02, monthlyUSD: 14.4, backupsHourlyUSD: null, backupsMonthlyUSD: null } },
  ],
  availability: { "us-east": { standard: true, large: true } },
};

function selectPlan() {
  fireEvent.click(screen.getByRole("radio", { name: "Shared 2 GB" }));
  fireEvent.change(screen.getByLabelText("Server label"), { target: { value: "production" } });
  for (const label of ["Root password", "Confirm password"]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value: "Review-T3st-123" } });
  }
}

afterEach(() => { route.query = ""; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Virtual machine deployment", () => {
  it("links the deployment progress to the form and removes a hidden quote when searching", () => {
    render(<LinodeCreate options={options} />);
    const progress = screen.getByRole("navigation", { name: "Deployment progress" });
    const links = within(progress).getAllByRole<HTMLAnchorElement>("link");
    expect(links.map(link => link.hash)).toEqual(["#vm-source", "#vm-hardware", "#vm-details", "#vm-access"]);
    for (const link of links) expect(document.querySelector(link.hash)).toBeInTheDocument();
    expect(links[1]).toHaveAttribute("aria-current", "step");
    fireEvent.click(screen.getByRole("radio", { name: "Shared 2 GB" }));
    expect(links[2]).toHaveAttribute("aria-current", "step");
    const summary = within(screen.getByRole("complementary"));
    expect(summary.getByText("0.01000")).toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "Filter plans" });
    fireEvent.change(search, { target: { value: "4 GB RAM" } });
    expect(screen.queryByRole("radio", { name: "Shared 2 GB" })).toBeNull();
    expect(screen.getByRole("radio", { name: "Shared 4 GB" })).not.toBeChecked();
    expect(summary.queryByText("0.01000")).toBeNull();
    expect(links[1]).toHaveAttribute("aria-current", "step");
    fireEvent.change(search, { target: { value: "no matches" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(search).toHaveValue("");
    expect(screen.getByRole("radio", { name: "Shared 2 GB" })).not.toBeChecked();
  });

  it("filters equal-size dedicated plans by generation and removes invalid selection when stock changes", () => {
    const local = { ...options, plans: [
      { ...options.plans[0], id: "g7-dedicated-4-2", label: "Dedicated 4 GB", class: "dedicated", generation: "G7" },
      { ...options.plans[1], id: "g8-dedicated-4-2", label: "Dedicated 4 GB", class: "dedicated", generation: "G8" },
    ], availability: { "us-east": { "g7-dedicated-4-2": true, "g8-dedicated-4-2": true } } };
    const { rerender } = render(<LinodeCreate options={local} />);
    fireEvent.click(screen.getByRole("button", { name: "G8" }));
    expect(screen.queryByRole("radio", { name: /G7 Dedicated/ })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "G8 Dedicated 4 GB" }));
    expect(within(screen.getByRole("complementary")).getByText("$14.40")).toBeInTheDocument();
    rerender(<LinodeCreate options={{ ...local, availability: { "us-east": { "g7-dedicated-4-2": true, "g8-dedicated-4-2": false } } }} />);
    expect(screen.queryByRole("radio", { name: /G8 Dedicated/ })).toBeNull();
    expect(screen.getByRole("radio", { name: /G7 Dedicated/ })).not.toBeChecked();
    expect(within(screen.getByRole("complementary")).queryByText("$14.40")).toBeNull();
  });

  it("does not advertise unconfirmed regional capacity", () => {
    render(<LinodeCreate options={{ ...options, availability: {} }} />);
    expect(screen.queryByRole("radio", { name: "Shared 2 GB" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Available only" }));
    expect(screen.getByRole("radio", { name: "Shared 2 GB" })).toBeDisabled();
  });

  it("prefills only fresh OS catalog choices and requires explicit new credentials", async () => {
    const request = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", request);
    route.query = "configuration=42";
    const { container } = render(<LinodeCreate options={{ ...options, configurations: [
      { id: 42, name: "team-web", region: "us-east", image: "linode/debian12", type: "large" },
    ] }} />);
    expect(screen.getByRole("radio", { name: /Use configuration/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Shared 4 GB" })).toBeChecked();
    expect(screen.getByLabelText("Server label")).toHaveValue("");
    expect(screen.getByLabelText("Root password")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Review deployment" })).toBeDisabled();
    expect(request).not.toHaveBeenCalled();
    const dialog = container.querySelector("dialog")!;
    dialog.showModal = () => dialog.setAttribute("open", "");
    dialog.close = () => dialog.removeAttribute("open");
    fireEvent.change(screen.getByLabelText("Server label"), { target: { value: "new-server" } });
    for (const field of ["Root password", "Confirm password"]) {
      fireEvent.change(screen.getByLabelText(field), { target: { value: "New-Pass-928" } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Review deployment" }));
    expect(dialog).toHaveTextContent("No data or credentials will be copied");
    fireEvent.click(within(dialog).getByRole("button", { name: "Deploy server" }));
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    const [path, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe("/api/services/compute/vms/create");
    expect(JSON.parse(String(init.body))).toEqual({
      provider: "linode", label: "new-server", image: "linode/debian12", type: "large", region: "us-east",
      root_pass: "New-Pass-928", ssh_key_ids: [], disk_encryption: true, backups_enabled: false,
      expected_hourly_usd: 0.02,
    });
  });

  it("never substitutes defaults for an unavailable or unknown configuration", () => {
    route.query = "configuration=999";
    render(<LinodeCreate options={{ ...options, configurations: [
      { id: 42, name: "older-machine", region: null, image: null, type: null },
    ] }} />);
    expect(screen.getByRole("alert")).toHaveTextContent("configuration is unavailable");
    fireEvent.change(screen.getByLabelText("Configuration source"), { target: { value: "42" } });
    expect(screen.getByText(/Some original options are unavailable/)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Shared 2 GB" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Review deployment" })).toBeDisabled();
  });

  it("prevents stale backup selections and hidden plans", () => {
    render(<LinodeCreate options={options} />);
    selectPlan();
    const backup = screen.getByRole("switch", { name: "Backups" });
    fireEvent.click(backup);
    expect(screen.getByText("$10.08")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Shared 4 GB" }));
    expect(backup).toBeDisabled();
    expect(backup).toHaveAttribute("aria-checked", "false");
    expect(within(screen.getByRole("complementary")).getByText("$14.40")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Minimum memory"), { target: { value: "8192" } });
    expect(screen.getByRole("button", { name: "Review deployment" })).toBeDisabled();
  });

  it("asks for explicit confirmation and sends the quoted rate without exposing user data in review", async () => {
    const request = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", request);
    const { container } = render(<LinodeCreate options={options} />);
    const dialog = container.querySelector("dialog")!;
    dialog.showModal = () => dialog.setAttribute("open", "");
    dialog.close = () => dialog.removeAttribute("open");
    selectPlan();
    fireEvent.click(screen.getByRole("switch", { name: "Cloud-init user data" }));
    expect(screen.getByRole("button", { name: "Review deployment" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Insert example" }));
    fireEvent.click(screen.getByRole("button", { name: "Review deployment" }));
    expect(request).not.toHaveBeenCalled();
    expect(dialog).toHaveTextContent("$0.01000 / hour");
    expect(dialog).not.toHaveTextContent("Review-T3st-123");
    expect(dialog).not.toHaveTextContent("timezone: UTC");
    fireEvent.click(within(dialog).getByRole("button", { name: "Deploy server" }));
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    const [, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      user_data: "#cloud-config\ntimezone: UTC\n", expected_hourly_usd: 0.01,
      image: "linode/debian12", type: "standard", region: "us-east", backups_enabled: false,
    });
  });

  it("deploys a backup as a separate VM with its inherited login, excluding hidden credentials", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, data: {
        servers: [{ id: 9, name: "original", region: "us-east" }],
      } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, data: {
        region: "us-east", points: [{ id: 88, type: "auto", created: "2026-11-01T12:00:00",
          minimumDiskMB: 51200, minimumMemoryMB: 4096, minimumCPUs: 4 }],
      } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    vi.stubGlobal("fetch", request);
    const { container } = render(<LinodeCreate options={options} />);
    const dialog = container.querySelector("dialog")!;
    dialog.showModal = () => dialog.setAttribute("open", "");
    dialog.close = () => dialog.removeAttribute("open");
    selectPlan();
    fireEvent.click(screen.getByRole("radio", { name: /Deploy from a backup/ }));
    expect(screen.queryByLabelText("Root password")).toBeNull();
    fireEvent.change(await screen.findByRole("combobox", { name: /Source server/ }), { target: { value: "9" } });
    fireEvent.change(await screen.findByRole("combobox", { name: /Restore point/ }), { target: { value: "88" } });
    expect(screen.getByRole("radio", { name: "Shared 2 GB" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Shared 4 GB" }));
    fireEvent.click(screen.getByRole("button", { name: "Review deployment" }));
    expect(dialog).toHaveTextContent("Restored credentials");
    fireEvent.click(within(dialog).getByRole("button", { name: "Deploy server" }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expect(JSON.parse(request.mock.calls[2][1].body)).toEqual({
      provider: "linode", region: "us-east", label: "production", type: "large",
      backup_source: { server_id: 9, backup_id: 88 }, expected_hourly_usd: 0.02,
      disk_encryption: true, backups_enabled: false,
    });
  });
});
