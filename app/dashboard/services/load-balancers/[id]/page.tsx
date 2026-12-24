import { notFound } from "next/navigation";
import { BalancerDetail } from "@/components/dashboard/networking/load-balancers/detail";
import { key } from "@/lib/services/networking/load-balancers/schema";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!key.safeParse(id).success) notFound();
  return <BalancerDetail key={id} id={id} />;
}
