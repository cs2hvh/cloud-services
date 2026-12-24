export const networkPages = [
  { label: "Private networks", href: "/dashboard/services/networking", keywords: "vpc networks vlan subnet interfaces" },
  { label: "IP addresses", href: "/dashboard/services/networking/addresses", keywords: "ipv4 ipv6 ranges reserved ip reverse dns rdns failover" },
  { label: "Firewalls", href: "/dashboard/services/firewall", keywords: "rules policies allow deny ports" },
  { label: "Load balancers", href: "/dashboard/services/load-balancers", keywords: "listeners health checks backends tls" },
] as const;

export function networkPage(pathname: string) {
  return networkPages.find((page, index) => pathname === page.href || (index > 0 && pathname.startsWith(page.href + "/")));
}
