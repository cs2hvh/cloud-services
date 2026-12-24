import { customerFirewall } from '@/lib/services/networking/firewalls/customer';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  return customerFirewall(req);
}
