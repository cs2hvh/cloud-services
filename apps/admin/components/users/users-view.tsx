"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Users as UsersIcon,
  ShieldCheck,
  Ban,
  UserPlus,
  KeyRound,
  MoreHorizontal,
  Search,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  Copy,
  UserCog,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
} from "recharts";
import { toast } from "sonner";
import api from "@/lib/axios/axios";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useConfirm } from "@/components/ui/confirm";
import { PageHeader } from "@admin/components/page-header";
import { StatCard } from "@admin/components/stat-card";
import { ChartCard, ChartTooltip } from "@admin/components/chart-card";
import { SERIES, CHROME, axisProps } from "@admin/lib/chart-theme";

type UserRow = {
  id: string;
  username: string | null;
  display_name: string | null;
  avatar: string | null;
  roles: string[] | null;
  suspend: boolean;
  two_factor_enabled: boolean | null;
  created_at: string;
  email: string | null;
  self: boolean;
  stats: { servers: number | null; gameServers: number | null; clusters: number | null };
};

type UsersOverview = {
  totals: {
    users: number;
    admins: number;
    suspended: number;
    twoFactor: number;
    new30d: number;
  };
  signupSeries: { week: string; count: number }[];
};

const selectStyle = "rounded-md border border-input bg-background h-9 px-2.5 text-[13px] text-foreground";

async function copyValue(value: string, label: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(`${label} copied`);
  } catch { toast.error("Could not copy to the clipboard."); }
}

const ROLE_OPTIONS = [
  { value: "member", label: "Member" },
  { value: "admin", label: "Admin" },
];

export function UsersView() {
  const [overview, setOverview] = useState<UsersOverview | null>(null);
  const [rows, setRows] = useState<UserRow[]>([]);
  const [pagination, setPagination] = useState<{
    page: number;
    totalPages: number;
    total: number;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [roleFilter, setRoleFilter] = useState("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [roleDialogUser, setRoleDialogUser] = useState<UserRow | null>(null);
  const [roleDraft, setRoleDraft] = useState<string[]>([]);
  const confirm = useConfirm();

  const [statusFilter, setStatusFilter] = useState("all");
  const [factorFilter, setFactorFilter] = useState("all");
  const [sort, setSort] = useState("newest");
  const [listError, setListError] = useState(false);
  const [overviewError, setOverviewError] = useState(false);
  const request = useRef(0);
  const overviewRequest = useRef(0);
  const hasFilters = !!search || roleFilter !== "all" || statusFilter !== "all" || factorFilter !== "all" || sort !== "newest";
  const reset = () => {
    setPage(1); setSearch(""); setDebounced(""); setRoleFilter("all");
    setStatusFilter("all"); setFactorFilter("all"); setSort("newest");
  };
  useEffect(() => {
    if (search.trim() === debounced) return;
    // Do not scan the auth directory for every fragment as an address is typed.
    if (search.trim().includes("@") && !search.trim().startsWith("@")) return;
    const timer = setTimeout(() => { setPage(1); setDebounced(search.trim()); }, 300);
    return () => clearTimeout(timer);
  }, [search, debounced]);

  const loadOverview = useCallback(async () => {
    const current = ++overviewRequest.current;
    try {
      const res = await api.get<UsersOverview>("/admin/users/overview");
      if (!res.data?.totals) throw new Error();
      if (current === overviewRequest.current) { setOverview(res.data); setOverviewError(false); }
    } catch {
      if (current === overviewRequest.current) { setOverview(null); setOverviewError(true); }
    }
  }, []);

  const load = useCallback(async () => {
    const current = ++request.current;
    setLoading(true);
    setListError(false);
    try {
      const res = await api.get("/admin/users", {
        params: {
          page, limit: 25, sort, search: debounced || undefined,
          role: roleFilter === "all" ? undefined : roleFilter,
          suspended: statusFilter === "all" ? undefined : statusFilter,
          two_factor: factorFilter === "all" ? undefined : factorFilter,
        },
      });
      if (current !== request.current) return;
      if (!Array.isArray(res.data?.data) || !res.data?.pagination) throw new Error();
      const lastPage = Math.max(1, res.data.pagination.totalPages);
      if (page > lastPage) { setPage(lastPage); return; }
      setRows(res.data.data);
      setPagination(res.data.pagination);
    } catch {
      if (current === request.current) { setRows([]); setPagination(null); setListError(true); }
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [page, debounced, roleFilter, statusFilter, factorFilter, sort]);

  useEffect(() => {
    const sequence = overviewRequest;
    void loadOverview();
    return () => { sequence.current++; };
  }, [loadOverview]);
  useEffect(() => {
    const sequence = request;
    void load();
    return () => { sequence.current++; };
  }, [load]);

  const patchUser = async (
    user: UserRow,
    payload: { roles?: string[]; suspend?: boolean },
    successMessage: string,
  ) => {
    const listing = request.current;
    setBusyId(user.id);
    try {
      const res = await api.patch("/admin/users", {
        userId: user.id,
        ...payload,
      });
      if (res.data?.data) {
        toast.success(successMessage);
        await Promise.all([listing === request.current ? load() : undefined, loadOverview()]);
      }
    } catch {
      /* toasted by interceptor */
    } finally {
      setBusyId(null);
    }
  };

  const toggleSuspend = async (user: UserRow) => {
    const suspending = !user.suspend;
    const ok = await confirm({
      title: `${suspending ? "Suspend" : "Unsuspend"} ${user.username || user.email || user.id}?`,
      description: suspending
        ? "The account will be blocked from using the platform."
        : "The account will regain full access.",
      confirmText: suspending ? "Suspend" : "Unsuspend",
      danger: suspending,
    });
    if (!ok) return;
    await patchUser(
      user,
      { suspend: suspending },
      suspending ? "User suspended" : "User unsuspended",
    );
  };

  const saveRoles = async () => {
    if (!roleDialogUser) return;
    const user = roleDialogUser;
    setRoleDialogUser(null);
    await patchUser(user, { roles: roleDraft }, "Roles updated");
  };

  const t = overview?.totals;

  return (
    <div>
      <PageHeader
        title="Users"
        description="Find customer accounts, inspect their virtual machines and review access."
      />

      {overviewError && <p role="alert" className="mb-3 text-sm text-amber-300">Account totals are unavailable. <button className="underline" onClick={loadOverview}>Retry totals</button></p>}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <StatCard label="Total users" value={t ? t.users : "—"} icon={UsersIcon} />
        <StatCard label="New (30 days)" value={t ? t.new30d : "—"} icon={UserPlus} />
        <StatCard label="Admins" value={t ? t.admins : "—"} icon={ShieldCheck} />
        <StatCard
          label="Suspended"
          value={t ? t.suspended : "—"}
          icon={Ban}
          tone={t && t.suspended > 0 ? "warning" : undefined}
        />
        <StatCard
          label="2FA enabled"
          value={t ? t.twoFactor : "—"}
          icon={KeyRound}
          hint={
            t && t.users > 0
              ? `${Math.round((t.twoFactor / t.users) * 100)}% of accounts`
              : undefined
          }
        />
      </div>

      <details className="mt-3">
        <summary className="text-xs text-muted-foreground cursor-pointer py-2 hover:text-foreground">Weekly signup activity · 12 weeks</summary>
        {overview ? <ChartCard title="Signups" subtitle="new accounts per week, last 12 weeks">
          <div className="h-48">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={overview?.signupSeries ?? []}
                margin={{ top: 4, right: 4, left: -18, bottom: 0 }}
              >
                <defs>
                  <linearGradient id="signups" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={SERIES[0]} stopOpacity={0.28} />
                    <stop offset="100%" stopColor={SERIES[0]} stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke={CHROME.grid} />
                <XAxis dataKey="week" {...axisProps} interval="preserveStartEnd" />
                <YAxis {...axisProps} allowDecimals={false} width={38} />
                <Tooltip content={<ChartTooltip />} cursor={{ stroke: CHROME.baseline }} />
                <Area
                  type="monotone"
                  dataKey="count"
                  name="Signups"
                  stroke={SERIES[0]}
                  strokeWidth={2}
                  fill="url(#signups)"
                  dot={false}
                  activeDot={{ r: 3 }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </ChartCard> : <p className="text-xs text-muted-foreground">{overviewError ? "Signup activity unavailable." : "Loading signups…"}</p>}
      </details>

      <div className="mt-3 rounded-xl border border-border bg-card">
        <div className="border-b border-border p-4 space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <h2 className="text-base font-semibold tracking-tight">Account directory</h2>
            <div className="flex items-center gap-3 text-xs text-muted-foreground" aria-live="polite">
              {loading ? "Updating…" : pagination && `${pagination.total.toLocaleString()} matching accounts`}
              <Button variant="outline" size="sm" disabled={loading}
                onClick={() => { void load(); void loadOverview(); }}>
                <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />Refresh
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <form className="min-w-0 flex-auto sm:min-w-64 relative" onSubmit={event => {
              event.preventDefault();
              setPage(1);
              setDebounced(search.trim());
            }}>
              <Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search} type="search" maxLength={254} autoComplete="off"
                aria-label="Search users by name, ID or exact email"
                onChange={e => setSearch(e.target.value)}
                placeholder="Name, user ID or exact email"
                className="w-full pl-9 pr-20"
              />
              <button type="submit" className="absolute right-1 top-1/2 -translate-y-1/2 rounded-md border border-border bg-muted px-2.5 py-1 text-xs font-medium hover:text-sky-400">
                Search
              </button>
            </form>
            <select aria-label="Role" className={selectStyle} value={roleFilter}
              onChange={e => { setPage(1); setRoleFilter(e.target.value); }}>
              <option value="all">All roles</option>
              <option value="admin">Admins</option>
              <option value="member">Members</option>
            </select>
            <select aria-label="Account status" className={selectStyle} value={statusFilter}
              onChange={e => { setPage(1); setStatusFilter(e.target.value); }}>
              <option value="all">All statuses</option>
              <option value="false">Active</option>
              <option value="true">Suspended</option>
            </select>
            <select aria-label="Two-factor status" className={selectStyle} value={factorFilter}
              onChange={e => { setPage(1); setFactorFilter(e.target.value); }}>
              <option value="all">Any 2FA</option>
              <option value="true">2FA on</option>
              <option value="false">2FA off</option>
            </select>
            <select aria-label="Sort users" className={selectStyle} value={sort}
              onChange={e => { setPage(1); setSort(e.target.value); }}>
              <option value="newest">Newest first</option>
              <option value="oldest">Oldest first</option>
              <option value="name">Name A–Z</option>
            </select>
            {hasFilters && <Button variant="ghost" size="sm" onClick={reset}>Clear filters</Button>}
          </div>
        </div>
        {search.trim() !== debounced && search.includes("@") && !search.trim().startsWith("@") && (
          <p role="status" className="px-4 py-2 text-xs text-muted-foreground">Press Search to look up the exact email address. Current results have not changed.</p>
        )}
        {listError && (
          <div role="alert" className="flex flex-wrap gap-3 justify-between items-center p-5 text-sm text-amber-300">
            Could not load the account directory.
            <Button size="sm" variant="outline" onClick={load}>Retry</Button>
          </div>
        )}

        {!listError && <div className="overflow-x-auto" aria-busy={loading}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>Email</TableHead>
                <TableHead>Roles</TableHead>
                <TableHead>Fleet</TableHead>
                <TableHead>2FA</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Joined</TableHead>
                <TableHead className="w-10" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && <TableRow><TableCell colSpan={8} className="py-10 text-center text-muted-foreground">Loading users…</TableCell></TableRow>}
              {!loading && rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-12 text-center text-sm text-muted-foreground">
                    {hasFilters ? <>No users match these filters. <button className="underline" onClick={reset}>Show all users</button></> : "No user profiles yet."}
                  </TableCell>
                </TableRow>
              )}
              {!loading && rows.map((u) => (
                <TableRow key={u.id} className={busyId === u.id ? "opacity-50" : undefined}>
                  <TableCell>
                    <div className="flex items-center gap-2.5">
                      <Avatar className="h-8 w-8">
                        <AvatarImage src={u.avatar ?? undefined} />
                        <AvatarFallback>
                          {(u.username || u.email || "?").slice(0, 2).toUpperCase()}
                        </AvatarFallback>
                      </Avatar>
                      <div>
                        <Link prefetch={false} href={`/users/${u.id}`}
                          className="block max-w-60 truncate text-sm font-medium text-sky-400 hover:underline">
                          {u.display_name || u.username || u.email || u.id}
                        </Link>
                        {u.username && (
                          <div className="text-xs text-muted-foreground">@{u.username}</div>
                        )}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="max-w-52 truncate text-sm">
                    {u.email ?? <span className="text-muted-foreground">Unavailable</span>}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {(u.roles ?? []).map((r) => (
                        <span
                          key={r}
                          className={`rounded-full border px-2 py-0.5 text-[11px] capitalize ${
                            r === "admin"
                              ? "border-blue-500/40 bg-blue-500/10 text-blue-300"
                              : "border-border text-muted-foreground"
                          }`}
                        >
                          {r}
                        </span>
                      ))}
                    </div>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    <Link prefetch={false} href={`/servers?owner=${u.id}`} className="font-medium text-sky-400 hover:underline">
                      {u.stats.servers == null ? "View VMs" : `${u.stats.servers} ${u.stats.servers === 1 ? "VM" : "VMs"}`}
                    </Link>
                    <div className="mt-1 whitespace-nowrap">{u.stats.gameServers ?? "—"} game · {u.stats.clusters ?? "—"} k8s</div>
                  </TableCell>
                  <TableCell className="text-xs">
                    {u.two_factor_enabled == null ? "—" : u.two_factor_enabled ? (
                      <span className="text-emerald-400">on</span>
                    ) : (
                      <span className="text-muted-foreground">off</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {u.suspend ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-xs text-amber-300">
                        <Ban className="h-3 w-3" /> Suspended
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">Active</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right text-xs text-muted-foreground">
                    {new Date(u.created_at).toLocaleDateString()}
                  </TableCell>
                  <TableCell>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button aria-label={`Actions for ${u.username || u.id}`} variant="ghost" size="sm" className="h-8 w-8 p-0" disabled={busyId === u.id}>
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem asChild>
                          <Link prefetch={false} href={`/users/${u.id}`}>
                            <Wallet className="mr-2 h-4 w-4" /> Account and billing
                          </Link>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={() => {
                            setRoleDraft(u.roles ?? ["member"]);
                            setRoleDialogUser(u);
                          }}
                        >
                          <UserCog className="mr-2 h-4 w-4" /> Edit roles
                        </DropdownMenuItem>
                        <DropdownMenuItem disabled={u.self} onClick={() => toggleSuspend(u)}>
                          <Ban className="mr-2 h-4 w-4" />
                          {u.suspend ? "Unsuspend" : "Suspend"}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        {u.email && (
                          <DropdownMenuItem
                            onClick={() => {
                              void copyValue(u.email!, "Email");
                            }}
                          >
                            <Copy className="mr-2 h-4 w-4" /> Copy email
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem
                          onClick={() => {
                            void copyValue(u.id, "User ID");
                          }}
                        >
                          <Copy className="mr-2 h-4 w-4" /> Copy user ID
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>}

        {pagination && pagination.totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-border p-3">
            <span className="text-xs text-muted-foreground">
              Page {pagination.page} of {pagination.totalPages}
            </span>
            <div className="flex gap-1">
              <Button variant="outline" size="sm" aria-label="Previous page" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)}>
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <Button
                variant="outline"
                size="sm"
                aria-label="Next page" disabled={page >= pagination.totalPages || loading}
                onClick={() => setPage((p) => p + 1)}
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        )}
      </div>

      <Dialog open={!!roleDialogUser} onOpenChange={(open) => !open && setRoleDialogUser(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              Roles — {roleDialogUser?.username || roleDialogUser?.email || ""}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            {ROLE_OPTIONS.map((role) => (
              <label key={role.value} className="flex items-center gap-2.5 text-sm">
                <Checkbox
                  disabled={!!roleDialogUser?.self && role.value === "admin"}
                  checked={roleDraft.includes(role.value)}
                  onCheckedChange={(checked) =>
                    setRoleDraft((prev) =>
                      checked
                        ? [...prev, role.value]
                        : prev.filter((r) => r !== role.value),
                    )
                  }
                />
                {role.label}
              </label>
            ))}
            <p className="text-xs text-muted-foreground">
              Admin grants full access to this panel.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRoleDialogUser(null)}>
              Cancel
            </Button>
            <Button onClick={saveRoles} disabled={roleDraft.length === 0}>
              Save roles
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
