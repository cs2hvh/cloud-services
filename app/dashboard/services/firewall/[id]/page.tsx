import { notFound } from 'next/navigation';
import { FirewallEditor } from '@/components/dashboard/firewall/editor';

export default async function FirewallPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) notFound();
  return <FirewallEditor key={id} id={Number(id)} />;
}
