import { Suspense } from "react";
import { Addresses } from "@/components/dashboard/networking/addresses";

export default function AddressesPage() {
  return <Suspense fallback={<div className="vm-page">Loading addresses…</div>}><Addresses /></Suspense>;
}
