"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
    ArrowRight,
    Check,
    ChevronLeft,
    Eye,
    EyeOff,
    KeyRound,
    Loader2,
    Plus,
    X,
} from "lucide-react";
import { toast } from "sonner";

import { createClient } from "@/lib/supabase/client";
import { Input } from "@/components/ui/input";
import {
    Select,
    SelectContent,
    SelectGroup,
    SelectItem,
    SelectLabel,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { RegionFlag } from "@/components/ui/region-flag";
import { BackupPicker, restorePointLabel, type BackupSelection } from "./backup-picker";
import { OsImg } from "./os-icons";
import type { LinodeComputeOptions, LinodePlanWire } from "@/lib/services/compute/providers/linode/options";
import { HOURS_IN_MONTH } from "@/lib/pricing/hours";
import { COMPUTE_TIERS } from "@/lib/catalog/compute-tiers";

export const GENERIC_DEPLOY_ERROR =
    "Something went wrong while creating your server.";

/**
 * Turn a thrown value into something worth showing the customer.
 *
 * The API's own `error` strings are written for end users, so they pass
 * through. Anything that reads like plumbing — a network failure, or a
 * JSON/syntax error from a response that was not JSON at all — is replaced:
 * those leaked to the dashboard as toasts like
 * `Unexpected token '<', "<!DOCTYPE"... is not valid JSON`.
 */
export function deployErrorMessage(err: unknown, fallback = GENERIC_DEPLOY_ERROR): string {
    const raw = err instanceof Error ? err.message : "";
    const isPlumbing =
        !raw ||
        raw.length >= 220 ||
        raw.includes("fetch") ||
        raw.includes("ECONNREFUSED") ||
        // Parser noise from a non-JSON body, in the shapes the major engines
        // phrase it: V8/Chrome, Firefox and Safari all differ.
        err instanceof SyntaxError ||
        raw.includes("not valid JSON") ||
        raw.includes("Unexpected token") ||
        raw.includes("JSON.parse");
    return isPlumbing ? fallback : raw;
}

// ─── Design tokens (shared with simple.tsx) ──────────────────────
const SERIF_STYLE: React.CSSProperties = {
    fontFamily: "var(--font-nunito), system-ui, sans-serif",
};
const MONO = "font-[var(--font-geist-mono),ui-monospace,monospace]";
const ACCENT = "#38bdf8";
const ACCENT_BRIGHT = "#7dd3fc";

const LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,62}[a-zA-Z0-9]$/;

const PASSWORD_PATTERNS = {
    hasUpperCase: /[A-Z]/,
    hasLowerCase: /[a-z]/,
    hasNumbers: /[0-9]/,
    hasSpecialChar: /[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/,
} as const;
const PASSWORD_MIN_LENGTH = 11; // Linode policy: 11-128 chars

// ─── Plan class tabs ─────────────────────────────────────────────
// Sourced from lib/catalog/compute so the wizard's tabs and the public pricing
// page describe the same products. This was a second hand-written copy, which
// is how the marketing page came to advertise "Compute Optimized" and "Storage
// Optimized" tiers that do not exist.
const CLASS_TABS = COMPUTE_TIERS.map((t) => ({
    id: t.key,
    label: t.label,
    classes: t.classes as readonly string[],
    blurb: t.blurb,
}));

// Continent grouping for the region dropdown.
const REGION_GROUPS: Array<{ label: string; countries: Set<string> }> = [
    { label: "Americas", countries: new Set(["us", "ca", "br", "mx", "cl", "co", "ar"]) },
    { label: "Europe", countries: new Set(["gb", "uk", "de", "fr", "nl", "se", "es", "it", "pl", "ie", "ch"]) },
    { label: "Asia-Pacific", countries: new Set(["in", "jp", "sg", "au", "id", "hk", "tw", "kr", "my", "nz", "th", "ph"]) },
    { label: "Africa & Middle East", countries: new Set(["za", "ae", "il", "sa", "ng", "ke", "eg"]) },
];

function regionGroupLabel(country: string): string {
    const c = country.toLowerCase();
    for (const g of REGION_GROUPS) if (g.countries.has(c)) return g.label;
    return "Other regions";
}

function planPriceFor(plan: LinodePlanWire, regionId: string) {
    return (regionId && plan.regionOverrides[regionId]) || plan.price;
}

function formatTransfer(gb: number): string {
    if (gb >= 1000) return `${(gb / 1000).toFixed(gb % 1000 === 0 ? 0 : 1)} TB`;
    return `${gb} GB`;
}

function formatNetOut(mbps: number): string {
    if (mbps >= 1000) return `${mbps / 1000} Gbps`;
    return `${mbps} Mbps`;
}

function ramGBLabel(memoryMB: number): string {
    return memoryMB % 1024 === 0 ? `${memoryMB / 1024} GB` : `${(memoryMB / 1024).toFixed(1)} GB`;
}

interface SshKeyEntry {
    id: string;
    label: string;
    fingerprint: string;
}

const SOURCES = [
    { id: "image", label: "Operating system", description: "Start with a clean distribution image." },
    { id: "configuration", label: "Use configuration", description: "Reuse plan choices for a fresh OS." },
    { id: "backup", label: "Deploy from a backup", description: "Restore local disks and credentials." },
] as const;

type Source = typeof SOURCES[number]["id"];

function configurationDefaults(options: LinodeComputeOptions, id: string) {
    const machine = options.configurations?.find(item => String(item.id) === id);
    const region = machine?.region ?? "";
    const image = machine?.image ?? "";
    const plan = options.plans.find(p => p.id === machine?.type);
    const family = CLASS_TABS.find(t => plan && t.classes.includes(plan.class));
    const first = CLASS_TABS.find(t => options.plans.some(p => t.classes.includes(p.class)));
    const type = plan && family && region && options.availability[region]?.[plan.id] !== false ? plan.id : "";
    return { machine, region, image, type, family: family?.id ?? first?.id ?? "shared" };
}

const LinodeCreate = ({ options }: { options: LinodeComputeOptions }) => {
    // ─── State ──────────────────────────────────────────────────
    const requested = useSearchParams()?.get("configuration") ?? "";
    const [source, setSource] = useState<Source>(requested ? "configuration" : "image");
    const restore = source === "backup";
    const reuse = source === "configuration";
    const [configurationId, setConfigurationId] = useState(requested);
    const preset = configurationDefaults(options, configurationId);
    const [selection, setSelection] = useState<BackupSelection | null>(null);
    const [preferredRegion, setSelectedRegion] = useState(preset.region);
    const selectedRegion = restore ? selection?.server.region ?? "" : preferredRegion;
    const [selectedImage, setSelectedImage] = useState(preset.image);
    const [showOlderImages, setShowOlderImages] = useState(false);
    const [classTab, setClassTab] = useState(preset.family);
    const [selectedTypeId, setSelectedTypeId] = useState(preset.type);
    const [label, setLabel] = useState("");
    const [sshKeys, setSshKeys] = useState<SshKeyEntry[]>(options.sshKeys);
    const [selectedKeyIds, setSelectedKeyIds] = useState<string[]>([]);
    const [keyDialogOpen, setKeyDialogOpen] = useState(false);
    const [rootPass, setRootPass] = useState("");
    const [rootPassConfirm, setRootPassConfirm] = useState("");
    const [showPassword, setShowPassword] = useState(false);
    const [diskEncryption, setDiskEncryption] = useState(true);
    const [backupsEnabled, setBackupsEnabled] = useState(false);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Stable per-mount idempotency key — retries of the same click can't
    // double-provision.
    const [idempotencyKey] = useState(() =>
        typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    const [cloudInit, setCloudInit] = useState(false);
    const [userData, setUserData] = useState("");
    const [plansOrder, setPlansOrder] = useState("price");
    const [onlyAvailable, setOnlyAvailable] = useState(false);
    const [minMemory, setMinMemory] = useState(0);
    const reviewDialog = useRef<HTMLDialogElement>(null);
    const submitting = useRef(false);
    const router = useRouter();

    const regions = options.regions;
    const availability = options.availability;

    function applyPreset(id: string) {
        const config = configurationDefaults(options, id);
        setConfigurationId(id);
        setSelectedRegion(config.region);
        setSelectedImage(config.image);
        setClassTab(config.family);
        setSelectedTypeId(config.type);
        setMinMemory(0);
        setOnlyAvailable(false);
        setShowOlderImages(false);
        setBackupsEnabled(false);
        setDiskEncryption(true);
        setSelectedKeyIds([]);
        setRootPass("");
        setRootPassConfirm("");
        setShowPassword(false);
        setCloudInit(false);
        setUserData("");
        setError(null);
    }

    // ─── Derived ────────────────────────────────────────────────
    const groupedRegions = useMemo(() => {
        const groups = new Map<string, typeof regions>();
        for (const r of regions) {
            const g = regionGroupLabel(r.country);
            if (!groups.has(g)) groups.set(g, []);
            groups.get(g)!.push(r);
        }
        const order = ["Americas", "Europe", "Asia-Pacific", "Africa & Middle East", "Other regions"];
        return order
            .filter((g) => groups.has(g))
            .map((g) => ({ label: g, regions: groups.get(g)! }));
    }, [regions]);

    const selectedRegionInfo = regions.find((r) => r.id === selectedRegion) ?? null;
    const regionSupportsEncryption = selectedRegionInfo?.diskEncryption ?? false;

    const visibleImages = useMemo(() => {
        const fresh = options.images.filter((i) => !i.deprecated);
        return showOlderImages ? options.images : fresh;
    }, [options.images, showOlderImages]);

    const selectedImageInfo = options.images.find((i) => i.id === selectedImage) ?? null;

    const tabPlans = useMemo(() => {
        const tab = CLASS_TABS.find((t) => t.id === classTab) ?? CLASS_TABS[0];
        const inClass = options.plans.filter((p) => tab.classes.includes(p.class));
        if (!selectedRegion) {
            return inClass.sort((a, b) => a.vcpus - b.vcpus || a.memoryMB - b.memoryMB);
        }
        // Linode-parity: type ids repeat the same size across hardware
        // generations (g6/g7/g8 "Dedicated 4GB"). When a generation simply
        // isn't offered in the selected region, HIDE it if an equivalent-size
        // plan is purchasable — an "Out of stock" chip is reserved for sizes
        // with no available generation at all (a genuine sell-out signal).
        const regionAvail = availability[selectedRegion] ?? {};
        const availableSizes = new Set(
            inClass
                .filter((p) => regionAvail[p.id] !== false)
                .map((p) => `${p.class}:${p.vcpus}:${p.memoryMB}`)
        );
        return inClass
            .filter(
                (p) =>
                    regionAvail[p.id] !== false ||
                    !availableSizes.has(`${p.class}:${p.vcpus}:${p.memoryMB}`)
            )
            .sort((a, b) => a.vcpus - b.vcpus || a.memoryMB - b.memoryMB);
    }, [options.plans, classTab, selectedRegion, availability]);

    const supportsCloudInit = selectedRegionInfo?.metadata === true;

    // A changed tier, image, or region must never leave an invalid quote
    // selected out of view. Unknown capacity is checked by the provider.
    const unavailableReason = (plan: LinodePlanWire): string | null => {
        if (restore && !selection) return "Choose a backup";
        if (!selectedRegionInfo?.available) return "Region unavailable";
        if (selection && (selection.point.minimumDiskMB > plan.diskGB * 1024 ||
            selection.point.minimumMemoryMB > plan.memoryMB || selection.point.minimumCPUs > plan.vcpus)) {
            return "Too small for backup";
        }
        if (availability[selectedRegion]?.[plan.id] === false) return "Out of stock";
        if (!restore && (selectedImageInfo?.sizeMB ?? 0) > plan.diskGB * 1024) return "Image too large";
        const cost = planPriceFor(plan, selectedRegion).hourlyUSD;
        if (!Number.isFinite(cost) || cost <= 0) return "Price unavailable";
        return null;
    };
    const filteredPlans = tabPlans.filter(plan =>
        plan.memoryMB >= minMemory && (!onlyAvailable || !unavailableReason(plan))
    ).sort((a, b) => {
        if (plansOrder === "memory") return b.memoryMB - a.memoryMB;
        if (plansOrder === "cpu") return b.vcpus - a.vcpus;
        return planPriceFor(a, selectedRegion).hourlyUSD - planPriceFor(b, selectedRegion).hourlyUSD;
    });
    const selectedPlan = filteredPlans.find(p => p.id === selectedTypeId && !unavailableReason(p)) ?? null;
    const selectedPlanPrice = selectedPlan ? planPriceFor(selectedPlan, selectedRegion) : null;
    const backupAvailable = !!selectedRegionInfo?.backups && !!selectedPlanPrice &&
        Number.isFinite(selectedPlanPrice.backupsHourlyUSD) && (selectedPlanPrice.backupsHourlyUSD ?? 0) > 0;
    const includeBackups = backupsEnabled && backupAvailable;
    const cloudInitValid = !cloudInit || (supportsCloudInit && !!userData.trim() && !userData.includes("\0"));
    const totalHourly = Number(((selectedPlanPrice?.hourlyUSD ?? 0)
        + (includeBackups ? selectedPlanPrice?.backupsHourlyUSD ?? 0 : 0)).toFixed(5));
    const totalMonthly = Number((totalHourly * HOURS_IN_MONTH).toFixed(2));

    useEffect(() => {
        if (!selectedPlan) setSelectedTypeId("");
        if (!backupAvailable) setBackupsEnabled(false);
    }, [selectedPlan, backupAvailable]);

    useEffect(() => {
        if (!reuse && !preferredRegion) setSelectedRegion(regions.find(r => r.available)?.id ?? "");
    }, [regions, preferredRegion, reuse]);

    useEffect(() => {
        if (!visibleImages.some(i => i.id === selectedImage)) {
            const ubuntu = visibleImages.find(i => /ubuntu/i.test(i.label) && /lts/i.test(i.label));
            setSelectedImage(reuse ? "" : (ubuntu ?? visibleImages[0])?.id ?? "");
        }
    }, [visibleImages, selectedImage, reuse]);

    // ─── Validation ─────────────────────────────────────────────
    const labelValid = LABEL_RE.test(label.trim());
    const passwordChecks = {
        length: rootPass.length >= PASSWORD_MIN_LENGTH && rootPass.length <= 128,
        upper: PASSWORD_PATTERNS.hasUpperCase.test(rootPass),
        lower: PASSWORD_PATTERNS.hasLowerCase.test(rootPass),
        number: PASSWORD_PATTERNS.hasNumbers.test(rootPass),
        special: PASSWORD_PATTERNS.hasSpecialChar.test(rootPass),
        // The provider rejects repetitive passwords on top of the rules above,
        // so "Qa1!aaaaaaaaaa" satisfies every other check here and still fails
        // at deploy time. Surface it while the customer is still typing.
        noRepeats: rootPass.length > 0 && !/(.)\1{3,}/.test(rootPass),
    };
    const classCount = [
        passwordChecks.upper,
        passwordChecks.lower,
        passwordChecks.number,
        passwordChecks.special,
    ].filter(Boolean).length;
    const passwordValid =
        passwordChecks.length &&
        classCount >= 3 &&
        passwordChecks.noRepeats &&
        rootPass === rootPassConfirm;
    const formValid = Boolean(
        (!reuse || preset.machine) && selectedRegionInfo?.available && selectedPlan && totalHourly > 0 &&
        labelValid && options.deployEnabled && (restore ? selection : selectedImageInfo && passwordValid && cloudInitValid)
    );
    const pendingStep = !options.deployEnabled ? "New deployments are disabled"
        : restore && !selection ? "Select a backup to restore"
        : reuse && !preset.machine ? "Select a configuration"
        : !selectedRegionInfo?.available ? "Choose an available region"
        : !restore && !selectedImageInfo ? "Choose an operating system"
        : !selectedPlan ? "Choose a plan"
        : !labelValid ? "Enter a valid server label"
        : !restore && !passwordValid ? "Complete the password requirements"
        : !restore && !cloudInitValid ? "Review the cloud-init settings"
        : null;

    // ─── Submit ─────────────────────────────────────────────────
    const onDeploy = async () => {
        if (!formValid) {
            toast.error("Complete every section before deploying");
            return;
        }
        if (submitting.current) return;
        submitting.current = true;
        setIsLoading(true);
        setError(null);
        try {
            const supabase = createClient();
            const { data: sessionData } = await supabase.auth.getSession();
            const accessToken = sessionData?.session?.access_token;

            const payload = {
                provider: "linode",
                region: selectedRegion,
                type: selectedPlan!.id,
                label: label.trim(),
                backups_enabled: includeBackups,
                expected_hourly_usd: totalHourly,
                ...(restore && selection ? {
                    backup_source: { server_id: selection.server.id, backup_id: selection.point.id },
                } : {
                    image: selectedImage,
                    root_pass: rootPass,
                    ssh_key_ids: selectedKeyIds,
                    ...(cloudInit ? { user_data: userData } : {}),
                }),
                disk_encryption: regionSupportsEncryption ? diskEncryption : false,
            };

            const res = await fetch("/api/services/compute/vms/create", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Idempotency-Key": idempotencyKey,
                    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
                },
                body: JSON.stringify(payload),
            });
            // Not every response on this path is JSON: a proxy 502/504 or an
            // unhandled server error answers with an HTML page, and parsing
            // that threw `Unexpected token '<', "<!DOCTYPE"...` — a message
            // short enough to pass isCustomerFacing() and get shown to the
            // customer verbatim. Treat unparseable bodies as a generic failure
            // and let the status code carry the meaning.
            const json = await res.json().catch(() => null);
            if (!res.ok || !json?.ok) {
                throw new Error(
                    json?.error || "Something went wrong while creating your server."
                );
            }
            toast.success(`Deploying "${label.trim()}"…`);
            reviewDialog.current?.close();
            setRootPass("");
            setRootPassConfirm("");
            setUserData("");
            router.push("/dashboard/services/compute/vps");
            return;
        } catch (err) {
            const msg = deployErrorMessage(err);
            setError(msg);
            toast.error(msg);
        } finally {
            submitting.current = false;
            setIsLoading(false);
        }
    };

    // ─── Section status pills ───────────────────────────────────
    const regionStatus = selectedRegionInfo?.available ? "done" : "idle";
    const imageStatus = selectedImageInfo ? "done" : "idle";
    const planStatus = selectedPlan ? "done" : selectedRegion ? "active" : "idle";
    const detailsStatus = labelValid ? "done" : label ? "active" : "idle";
    const securityStatus = passwordValid ? "done" : rootPass ? "active" : "idle";

    return (
        <div className="min-h-full bg-[#0a0a0b] text-white">
            <div className="px-4 py-6 sm:px-7 lg:px-9 lg:py-8 max-w-[1536px] mx-auto">
                <Link href="/dashboard/services/compute/vps"
                    className="inline-flex items-center gap-1.5 text-[13px] text-white/60 hover:text-white mb-5">
                    <ChevronLeft className="size-4" /> Virtual machines
                </Link>
                <h1 style={SERIF_STYLE} className="text-3xl sm:text-[34px] tracking-tight text-white font-bold">
                    Launch server
                </h1>
                <p className="mt-2 mb-7 text-sm text-white/60">
                    Choose your resources and review the hourly cost before deployment.
                </p>

                {!options.deployEnabled && (
                    <div className="mb-8 border border-amber-500/25 bg-amber-500/[0.06] rounded-[6px] px-4 py-3 text-[12.5px] text-amber-300">
                        New server deployments are temporarily unavailable. Existing
                        servers are unaffected — please check back shortly.
                    </div>
                )}

                <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_330px] gap-6 items-start">
                    {/* ─── LEFT: Sections ──────────────────────── */}
                    <div className="min-w-0 space-y-4 @container">
                        <fieldset className="grid grid-cols-1 @[620px]:grid-cols-3 gap-3">
                            <legend className="sr-only">Deployment source</legend>
                            {SOURCES.map(option => (
                                <label key={option.id}
                                    className={`flex items-start gap-3 rounded-xl border px-4 py-4 cursor-pointer transition-colors focus-within:ring-1 focus-within:ring-sky-300 ${option.id === source
                                        ? "border-sky-400/60 bg-sky-400/[0.07]" : "border-white/10 bg-[#121214] hover:border-white/25"}`}>
                                    <input type="radio" className="mt-0.5 size-4 accent-sky-400 shrink-0" name="deployment-source"
                                        checked={option.id === source} onChange={() => {
                                            setSource(option.id);
                                            setSelection(null);
                                            applyPreset("");
                                        }} />
                                    <span>
                                        <span className="block text-sm font-semibold">{option.label}</span>
                                        <span className="mt-1 block text-xs leading-5 text-white/60">{option.description}</span>
                                    </span>
                                </label>
                            ))}
                        </fieldset>
                        {reuse && (
                            <div className="rounded-xl border border-white/10 bg-[#121214] p-4 sm:p-6">
                                <h2 className="text-[17px] font-semibold">Use an existing configuration</h2>
                                <p className="mt-1 mb-4 text-[13px] text-white/65 leading-relaxed">
                                    Start with the same region, image and plan at current prices. This installs a fresh OS.
                                    Files, credentials, IP addresses, cloud-init data and paid add-ons are excluded.
                                </p>
                                {options.configurationsUnavailable ? (
                                    <p role="alert" className="text-sm text-amber-200">Could not load your configurations. Refresh or choose an operating system.</p>
                                ) : !options.configurations?.length ? (
                                    <p role="status" className="text-sm text-zinc-400">No eligible servers. Choose an operating system to start fresh.</p>
                                ) : (
                                    <label className="block max-w-[440px]">
                                        <span className="mb-2 block text-[13px] font-medium">Configuration source</span>
                                        <select className="w-full min-w-0 rounded-lg border border-white/15 bg-[#18191c] p-3 text-[13px] text-white focus-visible:outline-sky-400"
                                            value={preset.machine ? configurationId : ""} onChange={event => applyPreset(event.target.value)}>
                                            <option value="">Select a server</option>
                                            {options.configurations.map(vm => <option key={vm.id} value={vm.id}>{vm.name} · #{vm.id}</option>)}
                                        </select>
                                    </label>
                                )}
                                {configurationId && !preset.machine && options.configurations?.length ? (
                                    <p className="mt-3 text-sm text-amber-200" role="alert">This configuration is unavailable. Select another server.</p>
                                ) : null}
                                {preset.machine && (!preset.region || !preset.image || !preset.type) && (
                                    <p className="mt-3 text-sm text-amber-200" role="status">
                                        Some original options are unavailable. Choose replacements below before you deploy.
                                    </p>
                                )}
                                {preset.machine && (
                                    <Link href={`/dashboard/services/compute/vps/${preset.machine.id}#settings`}
                                        className="mt-3 inline-block text-sm text-sky-300 hover:underline">
                                        Need a disk copy? Check cloning options in server settings
                                    </Link>
                                )}
                            </div>
                        )}
                        {restore ? <>
                            <Section num="01" title="Your backups" status={selection ? "done" : "active"}
                                statusLabel={selection ? "Selected" : "Choose backup"}
                                desc="The original server stays in place. The new server has its own IP address and hourly charge.">
                                <BackupPicker selection={selection} onSelect={setSelection} />
                            </Section>
                            <Section num="02" title="Region" status={regionStatus} statusLabel={selectedRegionInfo?.label ?? "From backup"}
                                desc="A restore must use the backup's original region.">
                                {selection && !selectedRegionInfo?.available
                                    ? <p role="alert" className="text-sm text-amber-200">The original region is unavailable. Choose another backup.</p>
                                    : <p className="text-sm text-white/80">{selectedRegionInfo?.label ?? "Select a restore point first."}</p>}
                            </Section>
                        </> : <>
                        {/* 01 Region */}
                        <Section
                            num="01"
                            title="Region"
                            desc="Choose a location near your users. Availability and prices vary by region."
                            status={regionStatus}
                            statusLabel={selectedRegionInfo?.label ?? "Choose region"}
                        >
                            <div className="max-w-[440px]">
                                <FieldLabel>Region</FieldLabel>
                                <Select value={selectedRegion} onValueChange={setSelectedRegion}>
                                    <SelectTrigger className="h-11 w-full border-white/[0.1] bg-[#111216] text-white data-[placeholder]:text-white/60">
                                        <SelectValue placeholder="Select a region" />
                                    </SelectTrigger>
                                    <SelectContent className="border-white/[0.1] bg-[#111216] text-white">
                                        {groupedRegions.map((group) => (
                                            <SelectGroup key={group.label}>
                                                <SelectLabel
                                                    className={`${MONO} text-[11px] uppercase tracking-[0.14em] text-white/55`}
                                                >
                                                    {group.label}
                                                </SelectLabel>
                                                {group.regions.map((r) => (
                                                    <SelectItem key={r.id} value={r.id} disabled={!r.available}>
                                                        <span className="flex items-center gap-2.5">
                                                            <RegionFlag region={r.country} name={r.label} size={16} />
                                                            {r.label}{!r.available ? " · Unavailable" : ""}
                                                            <span className={`${MONO} text-[10px] text-white/55`}>
                                                                {r.id}
                                                            </span>
                                                        </span>
                                                    </SelectItem>
                                                ))}
                                            </SelectGroup>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        </Section>

                        {/* 02 Operating system */}
                        <Section
                            num="02"
                            title="Operating system"
                            desc="Choose a distribution and version for the boot disk."
                            status={imageStatus}
                            statusLabel={selectedImageInfo?.label ?? "Choose image"}
                        >
                            <div className="max-w-[440px]">
                                <FieldLabel>Distribution</FieldLabel>
                                <Select value={selectedImage} onValueChange={setSelectedImage}>
                                    <SelectTrigger className="h-11 w-full border-white/[0.1] bg-[#111216] text-white data-[placeholder]:text-white/60">
                                        <SelectValue placeholder="Select an image" />
                                    </SelectTrigger>
                                    <SelectContent className="border-white/[0.1] bg-[#111216] text-white">
                                        {visibleImages.map((img) => (
                                            <SelectItem key={img.id} value={img.id}>
                                                <span className="flex items-center gap-2.5">
                                                    <OsImg name={img.label} size={18} />
                                                    {img.label}
                                                    {img.deprecated && (
                                                        <span className={`${MONO} text-[9px] uppercase tracking-[0.1em] text-amber-400/80`}>
                                                            deprecated
                                                        </span>
                                                    )}
                                                </span>
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <button
                                    type="button"
                                    onClick={() => setShowOlderImages((v) => !v)}
                                    className={`${MONO} mt-2 text-[11px] tracking-normal text-white/60 hover:text-white/70 transition-colors`}
                                >
                                    {showOlderImages ? "Hide older images" : "Show older images"}
                                </button>
                            </div>
                        </Section>

                        </>}
                        {/* 03 Plan */}
                        <Section
                            num="03"
                            title="Plan"
                            desc={CLASS_TABS.find((t) => t.id === classTab)?.blurb ?? ""}
                            status={planStatus}
                            statusLabel={selectedPlan ? selectedPlan.label : "Choose plan"}
                        >
                            {/* Class tabs */}
                            <div className="flex flex-wrap items-center gap-1.5 mb-4">
                                {CLASS_TABS.map((tab) => {
                                    const hasPlans = options.plans.some((p) => tab.classes.includes(p.class));
                                    if (!hasPlans) return null;
                                    const active = classTab === tab.id;
                                    return (
                                        <button
                                            key={tab.id}
                                            type="button"
                                            aria-pressed={active}
                                            onClick={() => setClassTab(tab.id)}
                                            className={`${MONO} px-3.5 h-8 text-[11px] tracking-normal font-semibold rounded-[4px] transition-colors border ${
                                                active
                                                    ? "text-sky-300 border-sky-400/50"
                                                    : "text-white/60 border-white/[0.08] hover:text-white/75 hover:border-white/[0.16]"
                                            }`}
                                            style={active ? { background: "rgba(56,189,248,0.08)" } : undefined}
                                        >
                                            {tab.label}
                                        </button>
                                    );
                                })}
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-3 my-4 text-xs text-white/70">
                                <label className="inline-flex items-center gap-2 cursor-pointer">
                                    <input type="checkbox" checked={onlyAvailable} onChange={e => setOnlyAvailable(e.target.checked)}
                                        className="size-4 accent-sky-400" /> Available only
                                </label>
                                <div className="flex flex-wrap gap-2">
                                    <select aria-label="Minimum memory" value={minMemory} onChange={e => setMinMemory(Number(e.target.value))}
                                        className="rounded-md bg-[#18191c] border border-white/10 py-2 pl-2.5 pr-3 text-[13px] text-white/85">
                                        <option value={0}>Any memory</option>
                                        {[2, 4, 8, 16, 32, 64, 128].map(gb => <option key={gb} value={gb * 1024}>{gb} GB or more</option>)}
                                    </select>
                                    <select aria-label="Sort plans" value={plansOrder} onChange={e => setPlansOrder(e.target.value)}
                                        className="rounded-md bg-[#18191c] border border-white/10 py-2 pl-2.5 pr-3 text-[13px] text-white/85">
                                        <option value="price">Lowest price</option>
                                        <option value="memory">Most memory</option>
                                        <option value="cpu">Most vCPUs</option>
                                    </select>
                                </div>
                            </div>
                            <fieldset className="border border-white/10 rounded-lg overflow-hidden min-w-0">
                                <legend className="sr-only">Available configurations</legend>
                                <div className="hidden @[660px]:grid grid-cols-[1.4fr_1fr_1.25fr_1fr] gap-4 bg-[#19191c] px-4 py-2.5 text-[13px] font-medium text-white/60">
                                    <span>Plan</span><span>CPU / RAM</span><span>Storage / Transfer</span><span className="text-right">Estimate</span>
                                </div>
                                <div className="max-h-[430px] overflow-y-auto overscroll-contain">
                                    {filteredPlans.length === 0 && (
                                        <div className="p-6 text-center text-sm text-white/60">
                                            No plans match your selections. Try another plan family or region.
                                            {(minMemory > 0 || onlyAvailable) && (
                                                <button type="button" onClick={() => { setOnlyAvailable(false); setMinMemory(0); }}
                                                    className="ml-2 text-sky-300 hover:underline">Clear filters</button>
                                            )}
                                        </div>
                                    )}
                                    {filteredPlans.map(plan => {
                                        const price = planPriceFor(plan, selectedRegion);
                                        const reason = unavailableReason(plan);
                                        const checked = selectedPlan?.id === plan.id;
                                        return (
                                            <label key={plan.id}
                                                className={`grid grid-cols-[1fr_auto] @[660px]:grid-cols-[1.4fr_1fr_1.25fr_1fr] items-center gap-x-4 gap-y-2 border-t border-white/[0.065] px-4 py-3.5 text-[13px] transition-colors focus-within:ring-1 focus-within:ring-inset focus-within:ring-sky-400 ${reason
                                                    ? "cursor-not-allowed text-white/60"
                                                    : checked ? "bg-sky-400/[0.08] cursor-pointer" : "cursor-pointer hover:bg-white/[0.035]"}`}>
                                                <span className="flex items-center gap-3 min-w-0">
                                                    <input type="radio" name="vm-plan" className="size-4 shrink-0 accent-sky-400" aria-label={plan.label}
                                                        checked={checked} disabled={!!reason} onChange={() => setSelectedTypeId(plan.id)} />
                                                    <span className="min-w-0">
                                                        <span className={`block font-semibold ${checked ? "text-sky-300" : ""}`}>{plan.label}</span>
                                                        <span className="block mt-1 text-xs text-white/55">{formatNetOut(plan.networkOutMbps)} outbound</span>
                                                    </span>
                                                </span>
                                                <span className="row-start-2 @[660px]:row-start-auto ml-7 @[660px]:ml-0 tabular-nums">
                                                    {plan.vcpus} vCPU
                                                    <span className="block mt-1 text-xs text-white/60">{ramGBLabel(plan.memoryMB)} RAM</span>
                                                </span>
                                                <span className="row-start-2 @[660px]:row-start-auto text-right @[660px]:text-left tabular-nums">
                                                    {plan.diskGB} GB disk
                                                    <span className="block mt-1 text-xs text-white/60">{formatTransfer(plan.transferGB)} transfer</span>
                                                </span>
                                                <span className="col-start-2 row-start-1 @[660px]:col-start-auto @[660px]:row-start-auto text-right tabular-nums">
                                                    {reason ? <span className="text-xs text-amber-300">{reason}</span> : <>
                                                        <span className="font-semibold">${price.monthlyUSD.toFixed(2)}<span className="text-xs font-normal text-white/55"> /mo</span></span>
                                                        <span className={`${MONO} mt-1 block text-[11px] text-white/60`}>${price.hourlyUSD.toFixed(5)}/hr</span>
                                                    </>}
                                                </span>
                                            </label>
                                        );
                                    })}
                                </div>
                            </fieldset>
                        </Section>

                        {/* 04 Details */}
                        <Section
                            num="04"
                            title="Details"
                            desc="Choose a recognizable name. A short suffix is added for uniqueness."
                            status={detailsStatus}
                            statusLabel={labelValid ? label : "Name your server"}
                        >
                            <div className="max-w-[440px]">
                                <FieldLabel hint="3-64 chars · letters, numbers, . _ -">Label</FieldLabel>
                                <Input
                                    aria-label="Server label"
                                    maxLength={64}
                                    value={label}
                                    onChange={(e) => setLabel(e.target.value)}
                                    placeholder={
                                        !restore && selectedImageInfo
                                            ? `${(selectedImageInfo.vendor || "server").toLowerCase()}-${selectedRegion || "region"}`
                                            : "my-server"
                                    }
                                    className="h-11 border-white/[0.1] bg-[#111216] text-white placeholder:text-white/50"
                                />
                                {label && !labelValid && (
                                    <p className="mt-1.5 text-[11px] text-red-400/90">
                                        Must be 3-64 characters of letters, numbers, dots, dashes or
                                        underscores — starting and ending with a letter or number.
                                    </p>
                                )}
                            </div>
                        </Section>

                        {/* 05 Security */}
                        <Section
                            num="05"
                            title="Security"
                            desc={restore ? "The restored server uses the login settings saved in the backup." : "Set a root password and optionally authorize up to 25 SSH keys."}
                            status={restore ? (selection ? "done" : "idle") : securityStatus}
                            statusLabel={restore ? "From backup" : passwordValid ? "Configured" : "Set credentials"}
                        >
                            {restore ? (
                                <p className="rounded-lg border border-amber-400/25 bg-amber-400/5 p-4 text-[13px] leading-5 text-amber-100">
                                    Existing passwords, SSH keys and services on the backed-up disks may be active on first boot.
                                    Review access and scheduled jobs after restoring. Attached block storage is excluded.
                                    New keys and cloud-init cannot be applied during this restore.
                                </p>
                            ) : <>
                            {/* SSH keys */}
                            <div className="mb-6">
                                <FieldLabel hint={`${selectedKeyIds.length} selected`}>SSH keys</FieldLabel>
                                {options.sshKeysUnavailable && <p role="alert" className="mb-3 text-sm text-amber-200">Saved keys could not be loaded. Refresh to retry before deploying.</p>}
                                {sshKeys.length === 0 && !options.sshKeysUnavailable ? (
                                    <div className="border border-dashed border-white/[0.12] rounded-[6px] px-4 py-5 text-center">
                                        <KeyRound className="h-4 w-4 text-white/50 mx-auto mb-2" />
                                        <p className={`${MONO} text-[11px] text-white/60 mb-3`}>
                                            No SSH keys on your account yet.
                                        </p>
                                        <AddKeyButton onClick={() => setKeyDialogOpen(true)} />
                                    </div>
                                ) : (
                                    <div className="border border-white/[0.07] rounded-[6px] overflow-hidden bg-[#0d0e12]">
                                        {sshKeys.map((k) => {
                                            const checked = selectedKeyIds.includes(k.id);
                                            return (
                                                <button
                                                    key={k.id}
                                                    aria-pressed={checked}
                                                    disabled={!checked && selectedKeyIds.length >= 25}
                                                    type="button"
                                                    onClick={() =>
                                                        setSelectedKeyIds((prev) =>
                                                            checked ? prev.filter((id) => id !== k.id) : [...prev, k.id]
                                                        )
                                                    }
                                                    className="w-full flex items-center gap-3 px-4 py-3 border-b border-white/[0.05] last:border-b-0 hover:bg-[#14161b] transition-colors text-left"
                                                >
                                                    <span
                                                        className="h-4 w-4 rounded-[3px] border shrink-0 inline-flex items-center justify-center"
                                                        style={{
                                                            borderColor: checked ? ACCENT : "rgba(255,255,255,0.25)",
                                                            background: checked ? ACCENT : "transparent",
                                                        }}
                                                    >
                                                        {checked && <Check className="h-3 w-3 text-white" />}
                                                    </span>
                                                    <span className="text-[12.5px] font-medium text-white truncate">{k.label}</span>
                                                    <span className={`${MONO} text-[10px] text-white/55 truncate ml-auto`}>
                                                        {k.fingerprint}
                                                    </span>
                                                </button>
                                            );
                                        })}
                                        <div className="px-4 py-2.5 bg-[#0a0b0e]">
                                            <AddKeyButton onClick={() => setKeyDialogOpen(true)} />
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* Root password */}
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-[640px]">
                                <div>
                                    <FieldLabel>Root password</FieldLabel>
                                    <div className="relative">
                                        <Input
                                            type={showPassword ? "text" : "password"}
                                            maxLength={128}
                                            autoComplete="new-password"
                                            aria-label="Root password"
                                            value={rootPass}
                                            onChange={(e) => setRootPass(e.target.value)}
                                            placeholder="••••••••••••"
                                            className="h-11 border-white/[0.1] bg-[#111216] text-white pr-10 placeholder:text-white/50"
                                        />
                                        <button
                                            type="button"
                                            onClick={() => setShowPassword((v) => !v)}
                                            className="absolute right-3 top-1/2 -translate-y-1/2 text-white/55 hover:text-white/70 transition-colors"
                                            aria-label={showPassword ? "Hide password" : "Show password"}
                                        >
                                            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                                        </button>
                                    </div>
                                </div>
                                <div>
                                    <FieldLabel>Confirm password</FieldLabel>
                                    <Input
                                        type={showPassword ? "text" : "password"}
                                        maxLength={128}
                                        autoComplete="new-password"
                                        aria-label="Confirm password"
                                        value={rootPassConfirm}
                                        onChange={(e) => setRootPassConfirm(e.target.value)}
                                        placeholder="••••••••••••"
                                        className="h-11 border-white/[0.1] bg-[#111216] text-white placeholder:text-white/50"
                                    />
                                </div>
                            </div>
                            <p className="mt-3 text-xs text-white/65">Use 11–128 characters with at least three of the four character types below.</p>
                            <div className="mt-2 grid grid-cols-2 sm:grid-cols-3 gap-x-6 max-w-[640px]">
                                <ReqCheck ok={passwordChecks.length}>{PASSWORD_MIN_LENGTH}+ characters</ReqCheck>
                                <ReqCheck ok={passwordChecks.upper}>Uppercase letter</ReqCheck>
                                <ReqCheck ok={passwordChecks.lower}>Lowercase letter</ReqCheck>
                                <ReqCheck ok={passwordChecks.number}>Number</ReqCheck>
                                <ReqCheck ok={passwordChecks.special}>Special character</ReqCheck>
                                <ReqCheck ok={passwordChecks.noRepeats}>No 4+ repeats</ReqCheck>
                                <ReqCheck ok={rootPass.length > 0 && rootPass === rootPassConfirm}>
                                    Passwords match
                                </ReqCheck>
                            </div>

                            </>}
                            {/* Disk encryption */}
                            <div className="mt-6 max-w-[640px]">
                                <ToggleRow
                                    checked={regionSupportsEncryption ? diskEncryption : false}
                                    disabled={!regionSupportsEncryption}
                                    onChange={setDiskEncryption}
                                    title="Disk encryption"
                                    subtitle={
                                        regionSupportsEncryption
                                            ? "Encrypt local disks at rest."
                                            : "Unavailable in this region."
                                    }
                                />
                            </div>
                        </Section>

                        {/* 06 Add-ons */}
                        <Section
                            num="06"
                            title="Add-ons"
                            desc="Optional extras billed alongside your server."
                            status={includeBackups ? "done" : "idle"}
                            statusLabel={includeBackups ? "Backups on" : "Optional"}
                        >
                            <div className="max-w-[640px]">
                                <ToggleRow
                                    checked={includeBackups}
                                    disabled={!backupAvailable}
                                    onChange={setBackupsEnabled}
                                    title="Backups"
                                    subtitle={
                                        !selectedPlan
                                            ? "Select a plan to see backup pricing."
                                            : !backupAvailable || selectedPlanPrice?.backupsHourlyUSD == null
                                                ? "Unavailable for this plan and region."
                                                : `Automatic backups and manual snapshots · $${selectedPlanPrice.backupsMonthlyUSD?.toFixed(2)}/mo ($${selectedPlanPrice.backupsHourlyUSD.toFixed(5)}/hr).`
                                    }
                                />
                            </div>
                        </Section>
                        {!restore && (
                        <Section num="07" title="First boot"
                            desc="Run cloud-init when the operating system starts for the first time."
                            status={!cloudInit ? "idle" : cloudInitValid ? "done" : "active"}
                            statusLabel={!cloudInit ? "Optional" : cloudInitValid ? "Configured" : "Needs review"}>
                            <ToggleRow title="Cloud-init user data" checked={cloudInit}
                                disabled={!supportsCloudInit && !cloudInit}
                                onChange={setCloudInit}
                                subtitle={supportsCloudInit
                                    ? "Image compatibility is verified before any funds are reserved."
                                    : "Choose another region to use cloud-init."} />
                            {cloudInit && (
                                <div className="mt-4">
                                    <div className="mb-2 flex items-center justify-between gap-3 text-[13px]">
                                        <label htmlFor="vm-user-data" className="font-medium">User data</label>
                                        <button type="button"
                                            className="text-xs text-sky-300 hover:underline disabled:text-white/60 disabled:no-underline"
                                            disabled={!!userData}
                                            onClick={() => setUserData("#cloud-config\ntimezone: UTC\n")}>
                                            Insert example
                                        </button>
                                    </div>
                                    <textarea id="vm-user-data" autoComplete="off" spellCheck={false}
                                        value={userData} onChange={e => setUserData(e.target.value)}
                                        placeholder={"#cloud-config\ntimezone: UTC"} rows={7}
                                        className={`${MONO} block w-full rounded-lg bg-[#0a0a0b] border border-white/15 p-4 text-[13px] leading-relaxed text-white/90 focus:outline-none focus:border-sky-400`} />
                                    <div className="mt-2 flex justify-between items-start gap-3 text-xs leading-5 text-white/60">
                                        <span>Paste plain text. Keep passwords and private keys out of user data.</span>
                                        <span className={`${MONO} shrink-0`}>{new TextEncoder().encode(userData).length} bytes</span>
                                    </div>
                                    {!supportsCloudInit && <p role="alert" className="mt-2 text-sm text-amber-300">
                                        Turn off cloud-init or choose a region that supports it.
                                    </p>}
                                </div>
                            )}
                        </Section>
                        )}
                    </div>

                    {/* Price and configuration stay visible while the form scrolls. */}
                    <aside className="xl:sticky xl:top-6 self-start">
                        <div className="rounded-xl border border-white/10 bg-[#121214] overflow-hidden">
                            <header className="px-5 py-4 border-b border-white/10">
                                <h2 className="text-base font-semibold">Deployment summary</h2>
                                <p className="mt-1 text-[13px] text-white/60 break-all">{label.trim() || "New server"}</p>
                            </header>
                            <div className="px-5 py-3">
                                <SumRowFlag k="Region" country={selectedRegionInfo?.country ?? ""} regionName={selectedRegionInfo?.label ?? "—"} />
                                {restore
                                    ? <SumRow k="Source" v={selection?.server.name ?? "Choose a backup"} />
                                    : <SumRow k="Image" v={selectedImageInfo?.label ?? "—"} empty={!selectedImageInfo} />}
                                <SumRow k="Plan" v={selectedPlan?.label ?? "—"} empty={!selectedPlan} />
                                {selectedPlan && (
                                    <>
                                        <SumRow k="Compute" v={`${selectedPlan.vcpus} vCPU · ${ramGBLabel(selectedPlan.memoryMB)} RAM`} />
                                        <SumRow k="Disk" v={`${selectedPlan.diskGB} GB · ${regionSupportsEncryption && diskEncryption ? "Encrypted" : "Unencrypted"}`} />
                                        <SumRow k="Transfer" v={formatTransfer(selectedPlan.transferGB)} />
                                    </>
                                )}
                                {restore ? <SumRow k="Access" v="From backup" /> : <>
                                    <SumRow k="SSH keys" v={String(selectedKeyIds.length)} />
                                    <SumRow k="Cloud-init" v={cloudInit ? "Enabled" : "Off"} />
                                </>}
                                <SumRow k="Backups" v={includeBackups ? `+$${selectedPlanPrice!.backupsHourlyUSD!.toFixed(5)}/hr` : "Off"} />
                            </div>
                            <div className="px-5 py-5 bg-[#0e0e10] border-t border-white/10">
                                <div aria-live="polite">
                                    <p className="text-sm text-white/65">Monthly estimate</p>
                                    <div className="mt-2 mb-2 flex items-baseline gap-3 flex-wrap tabular-nums">
                                        <span style={SERIF_STYLE} className="text-[34px] leading-none font-bold tracking-tight">
                                            {selectedPlan ? `$${totalMonthly.toFixed(2)}` : "—"}
                                        </span>
                                        {selectedPlan && <span className={`${MONO} text-[13px] text-sky-300`}>${totalHourly.toFixed(5)}/hr</span>}
                                    </div>
                                    <p className="text-xs text-white/55 leading-5">
                                        {HOURS_IN_MONTH} hours at the selected rate. Stopped servers remain billable.
                                    </p>
                                </div>
                                <button type="button" disabled={!formValid || isLoading}
                                    onClick={() => { setError(null); reviewDialog.current?.showModal(); }}
                                    className="mt-5 w-full inline-flex items-center justify-center gap-2 rounded-lg h-11 bg-sky-400 hover:bg-sky-300 text-sm font-semibold text-[#06131a] transition-colors disabled:bg-white/[0.07] disabled:cursor-not-allowed disabled:text-white/60">
                                    Review deployment
                                    <ArrowRight className="size-4" />
                                </button>
                                {pendingStep && <p className="mt-3 text-center text-xs text-white/65">{pendingStep}</p>}
                            </div>
                        </div>
                        {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
                    </aside>
                </div>
            </div>
            <dialog ref={reviewDialog} aria-labelledby="vm-review-title"
                onCancel={event => { if (isLoading) event.preventDefault(); }}
                className="m-auto w-[min(440px,calc(100%-2rem))] rounded-xl border border-white/15 bg-[#121214] text-white p-5 sm:p-6 backdrop:bg-black/75">
                <h2 id="vm-review-title" className="text-xl font-semibold break-words">Deploy {label.trim()}?</h2>
                <p className="mt-2 text-sm text-white/65">Review the configuration and cost before creating this server.</p>
                <div className="my-4 border-y border-white/10 py-1">
                    <SumRow k="Region" v={selectedRegionInfo?.label ?? "—"} />
                    {restore && selection ? <>
                        <SumRow k="Source" v={selection.server.name} />
                        <SumRow k="Backup" v={restorePointLabel(selection.point)} />
                    </> : <SumRow k="Image" v={selectedImageInfo?.label ?? "—"} />}
                    <SumRow k="Plan" v={selectedPlan?.label ?? "—"} />
                    <SumRow k="Access" v={restore ? "Restored credentials" : selectedKeyIds.length ? `Password + ${selectedKeyIds.length} SSH key(s)` : "Root password"} />
                    <SumRow k="Disk encryption" v={regionSupportsEncryption && diskEncryption ? "On" : "Off"} />
                    {!restore && <SumRow k="Cloud-init" v={cloudInit ? "On" : "Off"} />}
                    <SumRow k="Backups" v={includeBackups ? "On" : "Off"} />
                    <SumRow k="Rate" v={`$${totalHourly.toFixed(5)} / hour`} mono />
                </div>
                <p className="text-[13px] leading-5 text-white/75">
                    A one-hour hold of ${totalHourly.toFixed(5)} is released after provisioning succeeds or fails. Hourly billing continues until you delete the server.
                </p>
                {restore && <p className="mt-3 text-sm text-amber-200">This creates a new billable server using the backed-up credentials and configuration. The original is unchanged.</p>}
                {reuse && <p className="mt-3 text-sm text-sky-200">This creates a separate server with a fresh operating system. No data or credentials will be copied.</p>}
                {!restore && selectedImageInfo?.deprecated && <p className="mt-3 text-sm text-amber-200">You selected an older image that may no longer receive updates.</p>}
                {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
                <div className="mt-5 flex justify-end gap-3">
                    <button type="button" onClick={() => reviewDialog.current?.close()} disabled={isLoading}
                        className="rounded-lg border border-white/15 hover:bg-white/5 px-4 h-10 text-sm disabled:opacity-40">Edit</button>
                    <button type="button" onClick={onDeploy} disabled={!formValid || isLoading}
                        className="inline-flex items-center gap-2 rounded-lg bg-sky-400 hover:bg-sky-300 text-[#06131a] px-4 h-10 text-sm font-semibold disabled:opacity-60">
                        {isLoading && <Loader2 className="size-4 animate-spin" />}
                        {isLoading ? "Deploying…" : "Deploy server"}
                    </button>
                </div>
            </dialog>

            {/* Add-SSH-key dialog */}
            {keyDialogOpen && (
                <AddSshKeyDialog
                    onClose={() => setKeyDialogOpen(false)}
                    onAdded={(key) => {
                        setSshKeys((prev) => [key, ...prev]);
                        setSelectedKeyIds((prev) => prev.length < 25 ? [...prev, key.id] : prev);
                        setKeyDialogOpen(false);
                    }}
                />
            )}
        </div>
    );
};

export default LinodeCreate;

// ─── Subcomponents ────────────────────────────────────────────────

type SectionStatus = "done" | "active" | "idle";

function Section({
    num,
    title,
    desc,
    status,
    statusLabel,
    children,
}: {
    num: string;
    title: string;
    desc: string;
    status: SectionStatus;
    statusLabel: string;
    children: React.ReactNode;
}) {
    const tone =
        status === "done"
            ? { dot: "#4ade80", text: "#4ade80" }
            : status === "active"
              ? { dot: ACCENT, text: ACCENT }
              : { dot: "rgba(255,255,255,0.25)", text: "rgba(255,255,255,0.35)" };

    return (
        <section className="rounded-xl border border-white/10 bg-[#121214] p-4 sm:p-6">
            <header className="mb-5 flex items-start justify-between gap-3">
                <div className="flex items-start gap-4">
                    <span className={`${MONO} text-xs text-sky-300 mt-1`}>
                        {num}
                    </span>
                    <div>
                        <h2 className="text-[17px] font-semibold tracking-[-0.01em] text-white">{title}</h2>
                        <p className="mt-1 text-[13px] text-white/60 leading-relaxed max-w-[540px]">
                            {desc}
                        </p>
                    </div>
                </div>
                <span
                    className={`${MONO} hidden sm:inline-flex items-center gap-1.5 text-[11px] font-medium shrink-0 mt-1 truncate max-w-[160px]`}
                    style={{ color: tone.text }}
                    title={statusLabel}
                >
                    <span
                        className="h-1.5 w-1.5 rounded-full shrink-0"
                        style={{
                            background: tone.dot,

                        }}
                    />
                    <span className="truncate">{statusLabel}</span>
                </span>
            </header>
            {children}
        </section>
    );
}

function FieldLabel({ children, hint }: { children: React.ReactNode; hint?: string }) {
    return (
        <label className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[13px] font-medium text-white/85">{children}</span>
            {hint && <span className={`${MONO} text-[10px] text-white/55`}>{hint}</span>}
        </label>
    );
}

function ReqCheck({ ok, children }: { ok: boolean; children: React.ReactNode }) {
    return (
        <div className={`${MONO} flex items-center gap-2 text-[11px] py-0.5 ${ok ? "text-emerald-300/85" : "text-white/60"}`}>
            <span
                className="h-1.5 w-1.5 rounded-full shrink-0"
                style={{
                    background: ok ? "#4ade80" : "rgba(255,255,255,0.15)",
                    boxShadow: ok ? "0 0 5px rgba(74,222,128,0.6)" : "none",
                }}
            />
            {children}
        </div>
    );
}

function SumRow({ k, v, empty, mono }: { k: string; v: string; empty?: boolean; mono?: boolean }) {
    return (
        <div className="flex items-center justify-between gap-3 py-2 border-b border-white/[0.04] last:border-b-0">
            <span className={`${MONO} text-[11px] font-medium text-white/60`}>{k}</span>
            <span
                className={`${mono ? MONO : ""} text-[13px] font-medium truncate max-w-[200px] ${empty ? "text-white/25" : "text-white/90"}`}
                title={v}
            >
                {v}
            </span>
        </div>
    );
}

function SumRowFlag({ k, country, regionName }: { k: string; country: string; regionName: string }) {
    const empty = !country;
    return (
        <div className="flex items-center justify-between gap-3 py-2 border-b border-white/[0.04] last:border-b-0">
            <span className={`${MONO} text-[11px] font-medium text-white/60`}>{k}</span>
            <span className="flex items-center gap-2 text-right max-w-[200px] min-w-0">
                {!empty && <RegionFlag region={country} name={regionName} size={14} />}
                <span className={`text-[13px] font-medium truncate ${empty ? "text-white/25" : "text-white/90"}`}>
                    {empty ? "—" : regionName}
                </span>
            </span>
        </div>
    );
}

function ToggleRow({
    checked,
    disabled,
    onChange,
    title,
    subtitle,
}: {
    checked: boolean;
    disabled?: boolean;
    onChange: (v: boolean) => void;
    title: string;
    subtitle: string;
}) {
    return (
        <button
            type="button"
            disabled={disabled}
            role="switch"
            aria-checked={checked}
            aria-label={title}
            onClick={() => onChange(!checked)}
            className={`w-full flex items-start gap-3 border border-white/[0.07] bg-[#0d0e12] rounded-[5px] px-4 py-3 text-left transition-colors ${
                disabled ? "opacity-50 cursor-not-allowed" : "hover:bg-[#14161b] cursor-pointer"
            }`}
        >
            <span
                className="mt-0.5 h-4 w-4 rounded-[3px] border shrink-0 inline-flex items-center justify-center"
                style={{
                    borderColor: checked && !disabled ? ACCENT : "rgba(255,255,255,0.25)",
                    background: checked && !disabled ? ACCENT : "transparent",
                }}
            >
                {checked && !disabled && <Check className="h-3 w-3 text-white" />}
            </span>
            <span className="min-w-0">
                <span className="block text-[12.5px] font-medium text-white">{title}</span>
                <span className="block text-xs text-white/60 mt-1 leading-5">{subtitle}</span>
            </span>
        </button>
    );
}

function AddKeyButton({ onClick }: { onClick: () => void }) {
    return (
        <button
            type="button"
            onClick={onClick}
            className={`${MONO} inline-flex items-center gap-1.5 text-[11px] tracking-normal font-semibold transition-colors`}
            style={{ color: ACCENT_BRIGHT }}
        >
            <Plus className="h-3.5 w-3.5" />
            Add an SSH key
        </button>
    );
}

function AddSshKeyDialog({
    onClose,
    onAdded,
}: {
    onClose: () => void;
    onAdded: (key: SshKeyEntry) => void;
}) {
    const [label, setLabel] = useState("");
    const [publicKey, setPublicKey] = useState("");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const submit = async () => {
        if (!label.trim() || !publicKey.trim()) {
            setError("Both a label and the public key are required.");
            return;
        }
        setSaving(true);
        setError(null);
        try {
            const res = await fetch("/api/user/ssh-keys", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ label: label.trim(), public_key: publicKey }),
            });
            // Same trap as the deploy path: a non-JSON response (proxy error
            // page) would throw a parser error that lands in setError below.
            const json = await res.json().catch(() => null);
            if (!res.ok || !json?.ok) throw new Error(json?.error || "Failed to save SSH key");
            toast.success(`SSH key "${label.trim()}" added`);
            onAdded({
                id: String(json.data.id),
                label: String(json.data.label),
                fingerprint: String(json.data.fingerprint_sha256),
            });
        } catch (e) {
            setError(deployErrorMessage(e, "Failed to save SSH key."));
        } finally {
            setSaving(false);
        }
    };

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Add SSH key"
        >
            <div className="absolute inset-0 bg-black/70" onClick={onClose} />
            <div className="relative w-full max-w-[520px] border border-white/[0.1] bg-[#111216] rounded-[8px] p-5">
                <div className="flex items-start justify-between mb-4">
                    <div>
                        <h3 className="text-[15px] font-semibold text-white">Add an SSH key</h3>
                        <p className={`${MONO} text-[11px] text-white/60 mt-1`}>
                            Saved to your account · reusable on every deploy
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="text-white/60 hover:text-white/80 transition-colors"
                        aria-label="Close"
                    >
                        <X className="h-4 w-4" />
                    </button>
                </div>

                <FieldLabel>Label</FieldLabel>
                <Input
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="work-laptop"
                    maxLength={64}
                    className="h-10 border-white/[0.1] bg-[#0d0e12] text-white mb-4 placeholder:text-white/50"
                />

                <FieldLabel hint="starts with ssh-ed25519 / ssh-rsa …">Public key</FieldLabel>
                <textarea
                    value={publicKey}
                    onChange={(e) => setPublicKey(e.target.value)}
                    placeholder="ssh-ed25519 AAAA… you@machine"
                    rows={4}
                    className={`${MONO} w-full border border-white/[0.1] bg-[#0d0e12] rounded-[5px] px-3 py-2.5 text-[11.5px] text-white placeholder:text-white/50 outline-none focus:border-white/[0.25] resize-none`}
                />

                {error && <p className="mt-2 text-[11.5px] text-red-400/90">{error}</p>}

                <div className="mt-4 flex items-center justify-end gap-2">
                    <button
                        type="button"
                        onClick={onClose}
                        className={`${MONO} h-9 px-4 text-[11px] tracking-normal font-semibold text-white/50 hover:text-white/80 transition-colors`}
                    >
                        Cancel
                    </button>
                    <button
                        type="button"
                        disabled={saving}
                        onClick={submit}
                        className={`${MONO} h-9 px-4 inline-flex items-center gap-2 text-[11px] tracking-normal font-semibold rounded-[4px] text-white transition-colors`}
                        style={{ background: ACCENT }}
                    >
                        {saving && <Loader2 className="h-3 w-3 animate-spin" />}
                        Save key
                    </button>
                </div>
            </div>
        </div>
    );
}
