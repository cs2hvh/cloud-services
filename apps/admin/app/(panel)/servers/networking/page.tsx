import { notFound } from "next/navigation";
import { requireCustomerDataAccess } from "@admin/lib/customer-data";
import { NetworkOperations } from "@admin/components/networking/operations";

export const dynamic = "force-dynamic";

export default async function NetworkingPage() {
  const admin = await requireCustomerDataAccess();
  if (!admin.ok) notFound();
  return <NetworkOperations />;
}
