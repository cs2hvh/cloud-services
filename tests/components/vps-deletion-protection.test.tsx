import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { VpsDeletionProtection } from "@/app/dashboard/services/compute/vps/[id]/_components/vps-deletion-protection";
import type { ServerData } from "@/app/dashboard/services/compute/vps/[id]/_components/types";

const server = { id: 1, name: "db01" } as ServerData;
const state = { ok: true, enabled: true, revision: "guard-id", deleting: false, canEnable: true };
const response = (body: object) => ({ ok: true, json: async () => body });
afterEach(() => vi.unstubAllGlobals());

describe("server deletion protection", () => {
  it("requires the exact name and posts the confirmed revision to disable", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response(state))
      .mockResolvedValueOnce(response({ ...state, enabled: false, revision: null }));
    vi.stubGlobal("fetch", fetcher);
    render(<VpsDeletionProtection server={server} />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn off protection" }));
    const confirm = screen.getByRole("button", { name: "Confirm turn off" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: server.name } });
    fireEvent.click(confirm);
    expect(await screen.findByText("Off")).toBeInTheDocument();
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ enabled: false, revision: "guard-id", confirm: "db01" });
  });

  it("never claims protection is on after a failed confirmation", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response({ ...state, enabled: false, revision: null }))
      .mockRejectedValueOnce(new Error("timeout")));
    render(<VpsDeletionProtection server={server} />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on protection" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm protection" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm");
    expect(screen.queryByText("On")).toBeNull();
  });
});
