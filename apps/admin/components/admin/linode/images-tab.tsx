"use client";

import { useState } from "react";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import { cell, control, Filter, Freshness, panel, ReadState, Refresh, request, row, small, thead, useRead } from "./common";

type Image = {
  id: string; label: string; vendor: string | null; size_mb: number | null;
  is_active: boolean; deprecated: boolean; eol: string | null; synced_at: string | null;
};

export default function ImagesTab() {
  const { data, error, reload } = useRead<{ images: Image[] }>("images");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  const [pending, setPending] = useState("");
  const images = data?.images ?? [];
  const visible = images.filter(img => [img.id, img.label, img.vendor].some(value => value?.toLowerCase().includes(search.trim().toLowerCase()))
    && (!filter || (filter === "active" ? img.is_active : filter === "inactive" ? !img.is_active : img.deprecated)));

  async function toggle(img: Image) {
    if (pending) return;
    setPending(img.id);
    try {
      await request("images", { method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: img.id, is_active: !img.is_active }) });
      toast.success(`${img.label} ${img.is_active ? "disabled" : "enabled"}`);
      reload();
    } catch { toast.error("Image change unconfirmed. Refresh to check the current state."); }
    finally { setPending(""); }
  }

  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><h2 className="font-heading text-base font-semibold">Public images</h2>
        <p className={small}>Catalog visibility and provider deprecation are independent.</p></div>
      <Refresh onClick={reload} disabled={!!pending}/>
    </div>
    <div className="flex flex-wrap items-end gap-3">
      <Filter label="Find an image"><input type="search" className={control} placeholder="Name, vendor or ID" value={search} onChange={e => setSearch(e.target.value)}/></Filter>
      <Filter label="Show"><select value={filter} className={control} onChange={e => setFilter(e.target.value)}>
        <option value="">All images</option><option value="active">Enabled</option>
        <option value="inactive">Disabled</option><option value="deprecated">Deprecated</option>
      </select></Filter>
      {data && <span className="mb-2 text-sm text-muted-foreground">{visible.length} of {images.length} public images</span>}
    </div>
    {!data ? <ReadState error={error} retry={reload} name="images"/> :
      <div className={panel}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[740px] text-left text-sm">
            <thead className={thead}><tr><th>Distribution</th><th>Vendor</th><th>Size</th><th>End of life</th><th>Catalog sync</th><th>Enabled</th></tr></thead>
            <tbody>{visible.map(img => <tr className={row} key={img.id}>
              <td className={cell}><span className="font-medium">{img.label}</span><p className={small + " font-mono"}>{img.id}</p></td>
              <td className={cell}>{img.vendor || "Unknown"}</td>
              <td className={cell}>{img.size_mb && img.size_mb > 0 ? `${img.size_mb.toLocaleString("en-US")} MB` : "—"}</td>
              <td className={cell}>{img.eol ? img.eol.slice(0,10) : "—"}{img.deprecated && <div className="text-xs text-amber-300">Deprecated</div>}</td>
              <td className={cell + " text-xs"}><Freshness value={img.synced_at}/></td>
              <td className={cell}><Switch aria-label={`Enable ${img.label}`} checked={img.is_active} disabled={!!pending} onCheckedChange={() => void toggle(img)}/></td>
            </tr>)}</tbody>
          </table>
        </div>
        {!visible.length && <p className="p-6 text-sm text-muted-foreground">{images.length ? "No matching images." : "No public images synced."}</p>}
      </div>}
  </div>;
}
