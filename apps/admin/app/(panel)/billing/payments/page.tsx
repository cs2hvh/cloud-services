import { notFound } from "next/navigation";
import { Suspense } from "react";
import { auditCustomerRead, requireCustomerDataAccess } from "@admin/lib/customer-data";
import { BillingLedgerView } from "@admin/components/billing/ledger-view";

export const dynamic = "force-dynamic";

/**
 * Billing shows customer financial data, so it uses the customer-data gate
 * (narrowable via CUSTOMER_DATA_ADMINS) and writes one audit row per view.
 */
export default async function Page() {
  const admin = await requireCustomerDataAccess();
  if (!admin.ok) {
    notFound();
  }

  await auditCustomerRead({
    admin,
    serviceType: "billing",
    subjectId: "billing:payments",
    subjectName: "payments list",
    viewed: "payments: top-ups, crypto, credits, refunds, receipts",
  });

  return <Suspense><BillingLedgerView mode="payments" /></Suspense>;
}
