"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { networkPage, networkPages } from "@/lib/services/networking/navigation";
import "@/app/dashboard/services/compute/vps/vm-controls.css";

export default function NetworkWorkspace({ children }: { children: ReactNode }) {
  const current = networkPage(usePathname());
  return (
    <div className="vm-workspace min-h-full min-w-0 bg-[#08090b] text-zinc-100">
      <nav aria-label="Networking services" className="grid grid-cols-2 items-center gap-x-4 border-b border-white/10 px-4 sm:flex sm:gap-x-5 sm:px-6">
        {networkPages.map(page =>
          <Link key={page.href} href={page.href} aria-current={page === current ? "page" : undefined}
            className={`flex min-h-11 items-center justify-center border-b-2 text-[13px] font-medium transition-colors ${page === current
              ? "border-[#0095ff] text-[#69c1ff]" : "border-transparent text-zinc-400 hover:text-white"}`}>
            {page.label}
          </Link>)}
        <Link href="/dashboard/services/compute/vps" className="ml-auto hidden py-3 text-xs text-zinc-400 hover:text-white lg:inline">
          Virtual machines →
        </Link>
      </nav>
      {children}
    </div>
  );
}
