import { notFound } from "next/navigation";
import { auditCustomerRead, requireCustomerDataAccess } from "@admin/lib/customer-data";
import { BillingCustomersView } from "@admin/components/billing/customers-view";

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
    subjectId: "billing:customers",
    subjectName: "customer billing list",
    viewed: "per-customer paid, credit, spend, unpaid, balances",
  });

  return <BillingCustomersView />;
}
