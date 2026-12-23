import Link from "next/link";
import { notFound } from "next/navigation";
import { createServiceClient } from "@/lib/supabase/server";
import {
  auditCustomerRead,
  requireCustomerDataAccess,
} from "@admin/lib/customer-data";
import { PageHeader } from "@admin/components/page-header";
import { StatCard } from "@admin/components/stat-card";
import {
  Panel,
  StatusChip,
  Unavailable,
  Table,
  money,
} from "@admin/components/deploy/bits";
import { Wallet, ReceiptText, Boxes, ArrowUpRight, Server } from "lucide-react";
import { StatusBadge } from "@admin/components/servers/status-badge";
import { ownedVms, vmSummary, machineLink, fleetFor } from "@admin/app/api/admin/users/owned-vms";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Per-user billing: wallet balance, ledger, and v2 project charges. A read
 * of customer financial data — gated by requireCustomerDataAccess and
 * audited per view. Stripe identifiers are shown as presence only, never as
 * raw ids.
 */
export default async function UserBillingPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const admin = await requireCustomerDataAccess();
  if (!admin.ok) {
    notFound();
  }

  const { id } = await params;
  if (!UUID_RE.test(id)) {
    notFound();
  }

  const supabase = await createServiceClient();
  const billing = supabase.schema("billing");
  const paas = supabase.schema("paas");

  const [auth, profileRes, creditRes, txRes, chargeRes, teamRes, fleet] =
    await Promise.all([
      supabase.auth.admin.getUserById(id).catch(() => null),
      supabase.from("user_profiles").select("username, display_name, roles, suspend, created_at, two_factor_enabled").eq("id", id).limit(1),
      billing.from("user_credits").select("credit_balance, created_at").eq("user_id", id).limit(1),
      // account_ledger, NOT transactions: charge_service_hour deducts the
      // balance without writing a transaction row, so raw transactions show
      // top-ups only and hide every hourly charge. The view unions both.
      billing
        .from("account_ledger")
        .select("created_at, type, status, amount, balance_after, description, service_type")
        .eq("user_id", id)
        .order("created_at", { ascending: false })
        .limit(50),
      paas
        .from("project_charges")
        .select("project_id, period_start, amount_usd, tier")
        .eq("user_id", id)
        .order("period_start", { ascending: false })
        .limit(48),
      paas.from("teams").select("id, slug").eq("created_by", id),
      ownedVms(supabase, id),
    ]);

  const summary = vmSummary(fleet);
  const email = auth?.data.user?.email ?? null;
  const profile = profileRes.data?.[0];
  if (!profile && !email && (profileRes.error || !auth || auth.error)) {
    return <div className="space-y-4">
      <Unavailable error="Could not verify the customer profile. Refresh this page to retry." />
      <Link href="/users" prefetch={false} className="text-sm underline">Return to users</Link>
    </div>;
  }
  if (!email && !profile) {
    notFound();
  }

  const balance = creditRes.data?.[0]?.credit_balance;
  const transactions = txRes.data ?? [];
  const v2Charges = chargeRes.data ?? [];
  const v2Total = v2Charges.reduce((s, c) => s + Number(c.amount_usd), 0);

  await auditCustomerRead({
    admin,
    serviceType: "billing",
    subjectId: id,
    subjectName: profile?.username ?? id,
    viewed: "Account, VM inventory and rates, balance, ledger and deployment charges",
  });

  return (
    <div>
      <PageHeader
        title={profile?.display_name || profile?.username || email || id}
        description={[profile?.username ? "@" + profile.username : null, email || "Email unavailable"].filter(Boolean).join(" · ")}
        actions={
          <Link href="/users" prefetch={false} className="text-xs text-muted-foreground underline">
            ← users
          </Link>
        }
      />

      <div className="mb-5 flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4 text-xs">
        <code className="break-all text-muted-foreground">{id}</code>
        {profile ? <>
          <StatusChip status={profile.suspend ? "suspended" : "active"} />
          <span className="capitalize">{profile.roles?.join(", ") || "No roles"}</span>
          <span>2FA {profile.two_factor_enabled == null ? "unknown" : profile.two_factor_enabled ? "on" : "off"}</span>
          {profile.created_at && <span className="text-muted-foreground">Joined {profile.created_at.slice(0, 10)}</span>}
        </> : <span className="text-amber-300">Profile unavailable</span>}
        {auth?.data.user?.last_sign_in_at && <span className="text-muted-foreground">Last sign-in {auth.data.user.last_sign_in_at.slice(0, 16).replace("T", " ")} UTC</span>}
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Virtual machines" value={summary?.count ?? "—"} icon={Server}
          hint={<Link prefetch={false} href={fleetFor(id)} className="text-sky-400 hover:underline">Open owner fleet</Link>} />
        <StatCard
          label="Wallet balance"
          value={creditRes.error ? "Unavailable" : balance == null ? "No wallet" : money(Number(balance), 4)}
          icon={Wallet}
          tone={balance !== undefined && Number(balance) < 0 ? "critical" : undefined}
        />
        <StatCard
          label="Ledger entries"
          value={txRes.error ? "—" : `${transactions.length}${transactions.length === 50 ? "+" : ""}`}
          hint="Usage grouped by service and day"
          icon={ReceiptText}
        />
        <StatCard
          label="Recent app charges"
          value={chargeRes.error ? "—" : money(v2Total, 4)}
          hint={chargeRes.error ? "Unavailable" : `${v2Charges.length}${v2Charges.length === 48 ? "+" : ""} billed hour(s)`}
          icon={Boxes}
        />
      </div>

      <div className="mt-6 space-y-6">
        <Panel title="Virtual machines"
            subtitle="Current configurations and quoted rates. Stopped machines can still incur charges.">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              {summary ? `${summary.count} assigned · ${summary.hourly == null ? "Combined rate unavailable" : money(summary.hourly, 5) + "/hr for running, stopped and provisioning VMs"}`
                : "VM inventory unavailable"}
            </p>
            <Link prefetch={false} href={fleetFor(id)} className="inline-flex items-center gap-1 text-xs font-medium text-sky-400 hover:underline">
              View owner fleet <ArrowUpRight className="size-3.5" />
            </Link>
          </div>
          {!fleet ? <Unavailable error="Could not read the server inventory. Refresh this page or open the owner fleet." />
            : !fleet.count ? <p className="text-sm text-muted-foreground">No virtual machines assigned.</p> : (
              <>
                <Table head={["Virtual machine", "Status", "Region", "Capacity", "Rate"]}>
                  {fleet.machines.map(machine => (
                    <tr key={machine.id} className="border-t border-border/60 hover:bg-muted/30">
                      <td className="py-3 pr-4">
                        <Link href={machineLink(machine.id)} prefetch={false}
                          className="inline-flex items-center gap-1 text-sm font-medium text-sky-400 hover:underline">
                          {machine.name || `VM #${machine.id}`} <ArrowUpRight className="size-3.5" />
                        </Link>
                        <div className="mt-1 text-muted-foreground">#{machine.id} · {machine.os || "Unknown OS"}</div>
                      </td>
                      <td className="pr-4"><StatusBadge status={machine.status} /></td>
                      <td className="pr-4 whitespace-nowrap">{machine.region || "Unavailable"}</td>
                      <td className="pr-4 whitespace-nowrap">{machine.cpu_cores ?? "—"} vCPU · {machine.memory_mb ? machine.memory_mb / 1024 + " GB" : "—"}</td>
                      <td className="font-mono tabular-nums whitespace-nowrap">{machine.hourly_cost === null ? "Unavailable" : `${money(machine.hourly_cost, 5)}/hr`}</td>
                    </tr>
                  ))}
                </Table>
                {fleet.count > fleet.machines.length && <p className="mt-3 text-xs text-muted-foreground">
                  Showing the newest {fleet.machines.length} machines. Open the owner fleet for the complete list.
                </p>}
              </>
            )}
        </Panel>
        <Panel
          title="Account ledger"
          subtitle="Latest 50 entries, including payments and usage grouped by service and UTC day"
        >
          {txRes.error ? <Unavailable error="Could not load the account ledger." /> : transactions.length > 0 ? (
            <Table head={["when", "type", "status", "amount", "balance after", "description"]}>
              {transactions.map((t, i) => (
                <tr key={`${t.created_at}-${i}`} className="border-t border-border/60">
                  <td className="py-1.5 pr-4 text-muted-foreground">
                    {t.created_at.slice(0, 16).replace("T", " ")}
                  </td>
                  <td className="py-1.5 pr-4">{t.type}</td>
                  <td className="py-1.5 pr-4"><StatusChip status={t.status} /></td>
                  <td className={`py-1.5 pr-4 ${Number(t.amount) < 0 ? "text-red-300" : ""}`}>
                    {/* Sub-cent usage rolls up here ($0.018/hr × 1h) — at 2dp
                        that renders $0.02, and under half a cent it renders
                        $0.00, which reads as "not billed". Show 4dp whenever
                        cents alone can't say the true amount. */}
                    {money(
                      Number(t.amount),
                      Math.round(Number(t.amount) * 10000) % 100 === 0 ? 2 : 4,
                    )}
                  </td>
                  <td className="py-1.5 pr-4 text-muted-foreground">
                    {t.balance_after === null ? "—" : money(Number(t.balance_after))}
                  </td>
                  <td className="max-w-[320px] truncate py-1.5 text-muted-foreground">
                    {t.description ?? ""}
                  </td>
                </tr>
              ))}
            </Table>
          ) : (
            <p className="text-xs text-muted-foreground">
              No entries in the current ledger. Older activity may be archived.
            </p>
          )}
        </Panel>

        <Panel
          title="App deployment charges"
          subtitle={teamRes.error ? 'Team lookup unavailable' : `Latest 48 billed hours · Teams ${ (teamRes.data ?? []).map(t => t.slug).join(', ') || 'none'}`}
        >
          {chargeRes.error ? <Unavailable error="Could not load deployment charges." /> : v2Charges.length > 0 ? (
            <Table head={["period", "project", "tier", "amount"]}>
              {v2Charges.map((c, i) => (
                <tr key={`${c.period_start}-${i}`} className="border-t border-border/60">
                  <td className="py-1.5 pr-4">{c.period_start.slice(0, 13).replace("T", " ")}:00</td>
                  <td className="py-1.5 pr-4 text-muted-foreground">{c.project_id.slice(0, 8)}…</td>
                  <td className="py-1.5 pr-4">{c.tier}</td>
                  <td className="py-1.5">{money(Number(c.amount_usd), 4)}</td>
                </tr>
              ))}
            </Table>
          ) : (
            <p className="text-xs text-muted-foreground">No billed deployment hours.</p>
          )}
        </Panel>
      </div>
    </div>
  );
}
