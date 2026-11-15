import { notFound } from "next/navigation";
import { auditCustomerRead, requireCustomerDataAccess } from "@admin/lib/customer-data";
import { BillingOverviewView } from "@admin/components/billing/overview-view";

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
    subjectId: "billing:overview",
    subjectName: "billing overview",
    viewed: "billing overview: cash, credit, spend, unpaid, wallets",
  });

  return <BillingOverviewView />;
}
