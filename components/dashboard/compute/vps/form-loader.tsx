"use client";

import { useEffect, useState } from "react";
import { LoadingSpinner } from "@/components/dashboard/utils/loading";
import VPSSelect from "./simple";
import LinodeCreate from "./linode";
import type { LinodeComputeOptions } from "@/lib/services/compute/providers/linode/options";

interface Region {
  id: string;
  name: string;
  available: boolean;
}

interface OSOption {
  id: string;
  name: string;
  regions: string[];
}

interface ComputeOptions {
  /** Set when the platform provisions on Linode — routes to the Linode form. */
  provider?: "linode";
  regions: Region[];
  osOptions: OSOption[];
  specs: {
    minCpuCores: number;
    maxCpuCores: number;
    minMemoryMB: number;
    maxMemoryMB: number;
    minDiskGB: number;
    maxDiskGB: number;
  };
}

/**
 * Loads compute options from API with retry logic, then renders the deploy
 * form for the active provisioning backend (Linode resell or legacy Proxmox).
 */
export default function VPSFormLoader() {
  const [options, setOptions] = useState<ComputeOptions | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;

    async function fetchOptions(retryCount = 0) {
      try {
        const res = await fetch("/api/services/compute/options", {
          cache: "no-store", signal: controller.signal,
        });
        if (!res.ok) throw new Error("Unable to load server options");
        const data = await res.json();
        if (!data.ok || !data.data) throw new Error("Missing server options");
        if (controller.signal.aborted) return;
        setOptions(data.data);
        setLoading(false);
      } catch {
        if (controller.signal.aborted) return;
        if (retryCount < 3) {
          timer = setTimeout(() => void fetchOptions(retryCount + 1), 2 ** retryCount * 1000);
        } else {
          setError("Unable to load the deployment catalog.");
          setLoading(false);
        }
      }
    }

    void fetchOptions();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [attempt]);

  if (loading) {
    return (
      <div className="vm-page" role="status">
        <div className="flex items-center gap-3 py-8 text-sm text-zinc-400">
          <LoadingSpinner />Loading server options…
        </div>
      </div>
    );
  }

  if (error || !options?.regions?.length) {
    return (
      <div className="vm-page">
        <div className="vm-panel flex flex-wrap items-center justify-between gap-4 p-5" role="alert">
          <div>
            <h1 className="vm-section-title">{error || "No regions available"}</h1>
            <p className="mt-1 text-sm text-zinc-400">Try again or contact support if the problem continues.</p>
          </div>
          <button type="button" className="vm-command"
            onClick={() => { setLoading(true); setError(null); setAttempt(n => n + 1); }}>Retry</button>
        </div>
      </div>
    );
  }

  if (options.provider === "linode") {
    return <LinodeCreate options={options as unknown as LinodeComputeOptions} />;
  }

  return <VPSSelect computeOptions={options} />;
}
