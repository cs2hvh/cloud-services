"use client";

import { useEffect, useState } from "react";
import type { BackupCandidate, BackupChoice } from "@/lib/services/compute/providers/linode/backup-source";

export type BackupSelection = { server: BackupCandidate; point: BackupChoice };

export function restorePointLabel(point: BackupChoice) {
    const utc = /(?:Z|[+-]\d\d:?\d\d)$/i.test(point.created) ? point.created : point.created + "Z";
    return `${point.type === "snapshot" ? "Snapshot" : "Automatic"} · ${new Date(utc).toLocaleString()}`;
}

const API = "/api/services/compute/vms/backup-sources";
const field = "w-full min-w-0 rounded-lg border border-white/15 bg-[#18191c] p-3 text-[13px] text-white focus-visible:outline-sky-400";

export function BackupPicker({ selection, onSelect }: {
    selection: BackupSelection | null;
    onSelect: (value: BackupSelection | null) => void;
}) {
    const [servers, setServers] = useState<BackupCandidate[]>([]);
    const [source, setSource] = useState<BackupCandidate | null>(null);
    const [points, setPoints] = useState<BackupChoice[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [revision, setRevision] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        async function load() {
            setLoading(true);
            setError("");
            try {
                const path = source ? `${API}?server_id=${source.id}` : API;
                const res = await fetch(path, { cache: "no-store", signal: controller.signal });
                const json = await res.json();
                if (controller.signal.aborted) return;
                if (!res.ok || !json.ok || (source && source.region !== json.data.region)) {
                    setError(json.error || "These restore points could not be verified. Try again.");
                    return;
                }
                if (source) setPoints(json.data.points);
                else setServers(json.data.servers);
            } catch {
                if (!controller.signal.aborted) setError("Unable to load your backup sources. Try again.");
            } finally {
                if (!controller.signal.aborted) setLoading(false);
            }
        }
        void load();
        return () => controller.abort();
    }, [revision, source]);

    return (
        <div className="space-y-4">
            {servers.length > 0 && (
                <label className="block min-w-0">
                    <span className="mb-2 block text-[13px] font-medium">Source server</span>
                    <select className={field} value={source?.id ?? ""} onChange={event => {
                        onSelect(null);
                        setLoading(true);
                        setPoints([]);
                        setSource(servers.find(s => s.id === Number(event.target.value)) ?? null);
                    }}>
                        <option value="">Select a server</option>
                        {servers.map(s => <option key={s.id} value={s.id}>{s.name} · {s.region}</option>)}
                    </select>
                </label>
            )}
            {loading ? <p role="status" className="text-sm text-white/60">Checking backup availability…</p>
                : error ? <p role="alert" className="text-sm text-amber-200">{error}</p>
                : !servers.length ? <p className="text-sm text-white/65">There are no eligible source servers in this account.</p>
                : source && (points.length ? (
                    <label className="block min-w-0">
                        <span className="mb-2 block text-[13px] font-medium">Restore point</span>
                        <select className={field} value={selection?.point.id ?? ""} onChange={event => {
                            const point = points.find(p => p.id === Number(event.target.value));
                            onSelect(point ? { server: source, point } : null);
                        }}>
                            <option value="">Select a completed backup</option>
                            {points.map(point => <option key={point.id} value={point.id}>{restorePointLabel(point)}</option>)}
                        </select>
                    </label>
                ) : <p className="text-sm text-white/65">This server has no completed backups available to restore.</p>)}
            {selection && <p className="text-[13px] leading-5 text-white/70">
                Select a plan in <strong>{selection.server.region}</strong> with at least {selection.point.minimumCPUs} vCPU,
                {" "}{selection.point.minimumMemoryMB / 1024} GB RAM and {Math.ceil(selection.point.minimumDiskMB / 1024)} GB of disk space.
            </p>}
            {!loading && <button type="button" className="text-xs font-medium text-sky-300 hover:underline" onClick={() => {
                onSelect(null);
                setPoints([]);
                setRevision(n => n + 1);
            }}>{error ? "Retry" : "Refresh"}</button>}
        </div>
    );
}
