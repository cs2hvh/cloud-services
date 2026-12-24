// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { UsersView } from "@admin/components/users/users-view";

const mocks = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
vi.mock("@/lib/axios/axios", () => ({ default: mocks }));
vi.mock("@/components/ui/confirm", () => ({ useConfirm: () => vi.fn() }));
vi.mock("next/link", () => ({ default: ({ href, prefetch, children }: {
  href: string; prefetch: boolean; children: ReactNode;
}) => <a href={href} data-prefetch={String(prefetch)}>{children}</a> }));
vi.mock("recharts", () => ({
  ResponsiveContainer: () => null, AreaChart: () => null, Area: () => null, XAxis: () => null,
  YAxis: () => null, CartesianGrid: () => null, Tooltip: () => null,
}));

const id = "3de270ca-2b28-45a9-ba06-b4ea513eda45";
const alice = {
  id, username: "alice", display_name: "Alice", roles: ["member"], suspend: false, two_factor_enabled: true,
  created_at: "2026-01-01", email: "alice@example.org", stats:{servers:1,gameServers:0,clusters:null},
};
function rows(values: typeof alice[]) {
  return { data:{ data: values, pagination:{ total:values.length,page:1,totalPages:1 } } };
}
const overview = { data:{ totals:{users:1,new30d:1,admins:0,twoFactor:1,suspended:0}, signupSeries:[] } };

afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  mocks.get.mockImplementation(async (path: string) => path.endsWith("overview") ? overview : rows([alice]));
});
describe("User directory controls", () => {
  it("links to the audited account page and the scoped owner fleet without prefetching", async () => {
    render(<UsersView />);
    const link = await screen.findByRole("link",{name:"Alice"});
    const fleet = screen.getByRole("link",{name:"1 VM"});
    expect(link.getAttribute("href")).toBe("/users/"+id);
    expect(fleet.getAttribute("href")).toBe("/servers?owner="+id);
    expect(link.getAttribute("data-prefetch")).toBe("false");
    expect(fleet.getAttribute("data-prefetch")).toBe("false");
    expect(mocks.patch).not.toHaveBeenCalled();
  });
  it("combines independent filters and clears them without changing any account",async()=>{
    render(<UsersView />);
    await screen.findByText("Alice");
    for (const [control, value] of [["Role","member"],["Account status","false"],["Two-factor status","true"],["Sort users","oldest"]]) {
      fireEvent.change(screen.getByRole("combobox",{name:control}),{target:{value}});
    }
    await waitFor(() => expect(mocks.get).toHaveBeenLastCalledWith("/admin/users",{
      params: expect.objectContaining({ page:1,role:"member",suspended:"false",two_factor:"true",sort:"oldest" }),
    }));
    fireEvent.click(screen.getByRole("button",{name:"Clear filters"}));
    expect(mocks.get).toHaveBeenLastCalledWith("/admin/users",{
      params: expect.objectContaining({ page:1,role:undefined,suspended:undefined,two_factor:undefined,sort:"newest" }),
    });
  });
  it("submits exact email searches explicitly", async () => {
    render(<UsersView />);
    await screen.findByText("Alice");
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "Alice+team@example.org" } });
    expect(mocks.get).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name:"Search" }));
    await waitFor(() => expect(mocks.get).toHaveBeenLastCalledWith("/admin/users", {
      params: expect.objectContaining({ search: "Alice+team@example.org", page: 1 }),
    }));
  });
  it("retries a failed directory read and distinguishes the empty state",async()=>{
    mocks.get.mockResolvedValueOnce(overview).mockResolvedValueOnce({data:null}).mockResolvedValueOnce(rows([]));
    render(<UsersView />);
    await screen.findByText(/Could not load the account directory/);
    expect(screen.queryByText(/No user profiles/)).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Retry"}));
    await screen.findByText("No user profiles yet.");
  });
});
