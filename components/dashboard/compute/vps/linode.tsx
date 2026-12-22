"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
    ArrowRight,
    Check,
    Search,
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
const ACCENT = "#0095FF";
const PLAN_GRID = "@[760px]:grid-cols-[minmax(168px,1.6fr)_0.52fr_0.78fr_0.8fr_0.8fr_1fr_108px] gap-x-3";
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

function generationOf(plan: LinodePlanWire) {
    return plan.generation ?? plan.id.match(/^g\d+(?=-)/i)?.[0].toUpperCase() ?? "";
}

function planTitle(plan: LinodePlanWire) {
    const generation = generationOf(plan);
    // Some high-memory plans arrive with a generic "Standard" display label.
    const name = plan.class === "highmem" ? "High Memory " + ramGBLabel(plan.memoryMB) : plan.label;
    return generation && !name.toUpperCase().startsWith(generation + " ")
        ? generation + " " + name : name;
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
    { id: "image", label: "New image", compact: "Image" },
    { id: "configuration", label: "Use configuration", compact: "Configuration" },
    { id: "backup", label: "Deploy from a backup", compact: "Backup" },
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
    const [planQuery, setPlanQuery] = useState("");
    const [plansOrder, setPlansOrder] = useState("price");
    const [onlyAvailable, setOnlyAvailable] = useState(true);
    const [generationFilter, setGenerationFilter] = useState("");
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
        setPlanQuery("");
        setMinMemory(0);
        setOnlyAvailable(true);
        setGenerationFilter("");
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

    const regionStock = availability[selectedRegion] ?? {};
    const confirmed = (plan: LinodePlanWire) => !!selectedRegionInfo?.available && regionStock[plan.id] === true;
    const tab = CLASS_TABS.find(item => item.id === classTab) ?? CLASS_TABS[0];
    const tabPlans = options.plans.filter(plan => tab.classes.includes(plan.class));
    const generations = Array.from(new Set(tabPlans.filter(plan => !onlyAvailable || confirmed(plan))
        .map(generationOf).filter(Boolean))).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
    const generation = generations.includes(generationFilter) ? generationFilter : "";
    useEffect(() => { setGenerationFilter(""); }, [selectedRegion, classTab]);
    const hasCapacityData = Object.keys(regionStock).length > 0;
    const stockTime = Date.parse(selectedRegionInfo?.availabilityCheckedAt ?? "");
    const stockLabel = Number.isFinite(stockTime)
        ? new Date(stockTime).toISOString().slice(0, 16).replace("T", " ") + " UTC" : null;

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
        if (regionStock[plan.id] === false) return "Unavailable here";
        if (!confirmed(plan)) return "Capacity unconfirmed";
        if (!restore && (selectedImageInfo?.sizeMB ?? 0) > plan.diskGB * 1024) return "Image too large";
        const cost = planPriceFor(plan, selectedRegion).hourlyUSD;
        if (!Number.isFinite(cost) || cost <= 0) return "Price unavailable";
        return null;
    };
    const query = planQuery.trim().toLowerCase().replace(/\s+/g, "");
    const matchesQuery = (value: string) => {
        const normalized = value.toLowerCase().replace(/\s+/g, "");
        return /^\d/.test(query) ? normalized.startsWith(query) : normalized.includes(query);
    };
    const filteredPlans = tabPlans.filter(plan =>
        (!query || [planTitle(plan), plan.vcpus + " vCPU", ramGBLabel(plan.memoryMB) + " RAM", plan.diskGB + " GB disk"]
            .some(matchesQuery)) &&
        (!generation || generationOf(plan) === generation) && plan.memoryMB >= minMemory &&
        (!onlyAvailable || !selectedRegion || confirmed(plan))
    ).sort((a, b) => {
        if (plansOrder === "memory") return b.memoryMB - a.memoryMB;
        if (plansOrder === "cpu") return b.vcpus - a.vcpus;
        return planPriceFor(a, selectedRegion).hourlyUSD - planPriceFor(b, selectedRegion).hourlyUSD;
    });
    const stockCount = filteredPlans.filter(confirmed).length;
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
    const detailsStatus = labelValid ? "done" : label ? "active" : "idle";
    const securityStatus = passwordValid ? "done" : rootPass ? "active" : "idle";
    const locationReady = Boolean(selectedRegionInfo?.available && (restore ? selection : selectedImageInfo) && (!reuse || preset.machine));
    const steps = [
        { target: "vm-source", name: "Source", title: restore ? "Backup & region" : "Region & image",
            hint: locationReady ? [selectedRegionInfo?.label, restore ? selection?.server.name : selectedImageInfo?.label].join(" · ") : "Choose a source",
            done: locationReady },
        { target: "vm-hardware", name: "Compute", title: "Server plan",
            hint: selectedPlan ? planTitle(selectedPlan) : "Choose hardware", done: !!selectedPlan },
        { target: "vm-details", name: "Identity", title: "Server label",
            hint: label.trim() || "Not set", done: labelValid },
        { target: "vm-access", name: "Access", title: restore ? "Restored credentials" : "Password & SSH",
            hint: restore ? (selection ? "From backup" : "Choose a backup") : !passwordValid ? "Not set"
                : !cloudInitValid ? "Check cloud-init" : selectedKeyIds.length ? "Password and SSH" : "Password set",
            done: restore ? !!selection : passwordValid && cloudInitValid },
    ];
    const activeStep = steps.findIndex(step => !step.done);

    return (
        <div className="relative min-h-full bg-[#08090b] text-white">
            <div aria-hidden="true" className="pointer-events-none absolute inset-0"
                style={{
                    backgroundImage: "radial-gradient(circle at 1px 1px, rgba(255,255,255,0.018) 1px, transparent 0)",
                    backgroundSize: "28px 28px",
                }} />
            <div className="relative grid grid-cols-1 gap-7 px-4 py-5 sm:px-6 sm:py-6 lg:grid-cols-[minmax(0,1fr)_328px] xl:gap-10 2xl:grid-cols-[minmax(0,1fr)_360px]">
                <div className="min-w-0 @container">
                    <h1 className="text-[30px] sm:text-[34px] leading-[1.05] tracking-[-0.02em] text-white font-semibold">
                        Launch <span style={SERIF_STYLE} className="text-[#0095FF] font-normal">server</span>
                    </h1>
                    <nav aria-label="Deployment progress" className="mt-4 mb-6 grid grid-cols-2 gap-y-4 border-y border-white/[0.07] py-3 @[620px]:grid-cols-4">
                        {steps.map((step, index) => (
                            <a key={step.target} href={`#${step.target}`} aria-current={index === activeStep ? "step" : undefined}
                                className="group flex min-w-0 flex-col gap-1 px-3 odd:pl-0 even:border-l even:border-white/[0.08] focus-visible:outline-sky-400 @[620px]:px-4 @[620px]:odd:pl-4 @[620px]:first:pl-0 @[620px]:[&:not(:first-child)]:border-l @[620px]:border-white/[0.08]">
                                <span className={`${MONO} text-[10.5px] tracking-[0.05em] ${step.done ? "text-[#4ade80]" : index === activeStep ? "text-[#0095ff]" : "text-white/50"}`}>
                                    {step.done ? "✓ " : ""}{step.name}
                                </span>
                                <span className={`text-[13px] font-medium group-hover:text-sky-300 ${step.done || index === activeStep ? "text-white" : "text-white/60"}`}>{step.title}</span>
                                <span className={`${MONO} truncate text-[11px] text-white/50`} title={step.hint}>{step.hint}</span>
                            </a>
                        ))}
                    </nav>
                    {!options.deployEnabled && (
                        <div className="mb-5 border border-amber-500/25 bg-amber-500/[0.06] px-4 py-3 text-[13px] text-amber-300">
                            New server deployments are temporarily unavailable. Existing servers are unaffected.
                        </div>
                    )}

                    <div id="vm-source" className="mb-3 flex scroll-mt-6 flex-wrap items-center justify-between gap-3">
                        <h2 style={SERIF_STYLE} className="text-[22px] leading-tight tracking-[-0.015em] font-semibold">
                            {restore ? "Backup source" : "Region & image"}
                        </h2>
                        <fieldset className="min-w-0 w-full @[720px]:w-auto">
                            <legend className="sr-only">Deployment source</legend>
                            <div className="inline-flex w-full min-w-0 items-stretch border border-white/[0.07] bg-[#111216] p-1">
                                {SOURCES.map(option => (
                                    <label key={option.id}
                                        className={`flex flex-1 cursor-pointer items-center justify-center whitespace-nowrap px-2.5 py-1.5 text-[12px] font-medium transition-colors focus-within:ring-2 focus-within:ring-sky-400 ${option.id === source
                                            ? "bg-[#ededee] text-[#08090b]" : "text-white/65 hover:bg-white/[0.04] hover:text-white"}`}>
                                        <input type="radio" className="sr-only" name="deployment-source" aria-label={option.label}
                                            checked={option.id === source} onChange={() => {
                                                setSource(option.id);
                                                setSelection(null);
                                                applyPreset("");
                                            }} />
                                        <span className="hidden @[500px]:inline">{option.label}</span>
                                        <span className="@[500px]:hidden">{option.compact}</span>
                                    </label>
                                ))}
                            </div>
                        </fieldset>
                    </div>
                    {reuse && (
                        <div className="mb-4 border border-white/[0.07] bg-[#111216] p-4 sm:p-5">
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
                                <label className="block w-full">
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
                        <Section title="Your backups" status={selection ? "done" : "active"}
                            statusLabel={selection ? "Selected" : "Choose backup"}
                            desc="The original server stays in place. The new server has its own IP address and hourly charge.">
                            <BackupPicker selection={selection} onSelect={setSelection} />
                        </Section>
                        <Section title="Region" status={regionStatus} statusLabel={selectedRegionInfo?.label ?? "From backup"}
                            desc="A restore must use the backup's original region.">
                            {selection && !selectedRegionInfo?.available
                                ? <p role="alert" className="text-sm text-amber-200">The original region is unavailable. Choose another backup.</p>
                                : <p className="text-sm text-white/80">{selectedRegionInfo?.label ?? "Select a restore point first."}</p>}
                        </Section>
                    </> : (
                    <div className="grid min-w-0 @[620px]:grid-cols-2 gap-4 border border-white/[0.07] bg-[#111216] p-4">
                        <div className="min-w-0">
                            <p className={`${MONO} mb-2 text-[10.5px] uppercase tracking-[0.14em] text-white/55`}>Region</p>
                            <Select value={selectedRegion} onValueChange={id => { setSelectedRegion(id); setGenerationFilter(""); setPlanQuery(""); }}>
                                <SelectTrigger aria-label="Region" className="data-[size=default]:h-10 w-full border-white/10 bg-[#1b1c20] text-white data-[placeholder]:text-white/60">
                                    <SelectValue placeholder="Select a region" />
                                </SelectTrigger>
                                <SelectContent className="vm-picker">
                                    {groupedRegions.map((group) => (
                                        <SelectGroup key={group.label}>
                                            <SelectLabel
                                                className={`${MONO} text-[11px] uppercase tracking-[0.14em] text-white/55`}
                                            >
                                                {group.label}
                                            </SelectLabel>
                                            {group.regions.map((r) => (
                                                <SelectItem key={r.id} value={r.id} disabled={!r.available}>
                                                    <span className="flex min-w-0 items-center gap-2">
                                                        <RegionFlag region={r.country} name={r.label} size={16} />
                                                        {r.label}{!r.available ? " · Unavailable" : ""}
                                                        {r.available && <span className="text-xs text-white/65">
                                                            {Object.keys(availability[r.id] ?? {}).length
                                                                ? options.plans.filter(plan => availability[r.id]?.[plan.id] === true).length + " plans"
                                                                : "Check capacity"}
                                                        </span>}
                                                        <span className={`${MONO} hidden sm:inline text-[10px] text-white/55`}>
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
                        <div className="min-w-0">
                            <div className="mb-2 flex items-center justify-between gap-2">
                                <p className={`${MONO} text-[10.5px] uppercase tracking-[0.14em] text-white/55`}>Operating system</p>
                                <button type="button" onClick={() => setShowOlderImages(v => !v)}
                                    className="text-[11px] leading-4 text-[#58b8ff] hover:text-sky-200">
                                    {showOlderImages ? "Hide older images" : "Show older images"}
                                </button>
                            </div>
                            <Select value={selectedImage} onValueChange={setSelectedImage}>
                                <SelectTrigger aria-label="Distribution" className="data-[size=default]:h-10 w-full border-white/10 bg-[#1b1c20] text-white data-[placeholder]:text-white/60">
                                    <SelectValue placeholder="Select an image" />
                                </SelectTrigger>
                                <SelectContent className="vm-picker">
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
                        </div>
                    </div>
                    )}
                    <section id="vm-hardware" className="mt-8 min-w-0 scroll-mt-6">
                        <div className="mb-3 flex items-baseline justify-between gap-3">
                            <h2 style={SERIF_STYLE} className="text-[22px] font-semibold leading-tight tracking-[-0.015em]">Select hardware</h2>
                            <span className={`${MONO} text-[10.5px] uppercase tracking-[0.12em] text-white/55`} aria-live="polite">
                                {filteredPlans.length} of {tabPlans.length} plans
                            </span>
                        </div>
                        <div className="flex flex-wrap items-stretch gap-1.5 border border-white/[0.07] bg-[#111216] p-1.5">
                            <div role="group" aria-label="Plan family" className="grid w-full grid-cols-2 gap-1 @[600px]:flex @[600px]:w-auto">
                                {CLASS_TABS.map(item => {
                                    const family = options.plans.filter(plan => item.classes.includes(plan.class));
                                    if (!family.length) return null;
                                    const active = classTab === item.id;
                                    return (
                                        <button key={item.id} type="button" aria-pressed={active}
                                            onClick={() => { setClassTab(item.id); setGenerationFilter(""); setPlanQuery(""); }}
                                            className={`flex items-center justify-between gap-2 whitespace-nowrap px-2.5 py-2 text-xs font-medium transition-colors focus-visible:outline-sky-400 ${active
                                                ? "bg-[#ededee] text-[#08090b]" : "text-white/65 hover:bg-white/[0.04] hover:text-white"}`}>
                                            {item.label}
                                            <span aria-hidden="true" className={`${MONO} text-[10.5px] tabular-nums ${active ? "text-black/60" : "text-white/45"}`}>
                                                {hasCapacityData ? family.filter(confirmed).length : "—"}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                            <div className="flex min-w-[170px] flex-1 items-center gap-2 border-t border-white/[0.07] px-2 @[820px]:border-l @[820px]:border-t-0">
                                <Search className="size-3.5 shrink-0 text-white/45" aria-hidden="true" />
                                <input type="search" aria-label="Filter plans" value={planQuery}
                                    onChange={event => setPlanQuery(event.target.value)}
                                    placeholder="Filter by plan, CPU or RAM…"
                                    className="min-w-0 flex-1 bg-transparent py-2 text-[12.5px] text-white placeholder:text-white/45 focus-visible:outline-sky-400" />
                            </div>
                        </div>
                        <div className="my-3.5 flex flex-wrap items-center justify-between gap-3">
                            {generations.length > 0 && (
                                <div role="group" aria-label="Hardware generation" className="flex items-center gap-1">
                                    <span className={`${MONO} mr-2 text-[10px] uppercase tracking-[0.1em] text-white/55`}>Generation</span>
                                    {["", ...generations].map(gen => (
                                        <button type="button" key={gen} aria-pressed={gen === generation}
                                            onClick={() => setGenerationFilter(gen)}
                                            className={`${MONO} border px-2.5 py-1.5 text-[11px] font-medium transition-colors ${gen === generation
                                                ? "border-[#0095ff]/50 bg-[#0095ff]/10 text-[#58b8ff]" : "border-transparent text-white/60 hover:bg-white/[0.05] hover:text-white"}`}>
                                            {gen || "All"}
                                        </button>
                                    ))}
                                </div>
                            )}
                            <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-white/70">
                                <label className="inline-flex items-center gap-2 cursor-pointer">
                                    <input type="checkbox" checked={onlyAvailable} onChange={e => setOnlyAvailable(e.target.checked)}
                                        className="size-3.5 accent-[#0095ff]" /> Available only
                                </label>
                                <div className="flex flex-wrap gap-2">
                                    <select aria-label="Minimum memory" value={minMemory} onChange={e => setMinMemory(Number(e.target.value))}
                                        className="rounded-md border px-2.5 py-1.5 text-xs">
                                        <option value={0}>Any memory</option>
                                        {[2, 4, 8, 16, 32, 64, 128].map(gb => <option key={gb} value={gb * 1024}>{gb} GB or more</option>)}
                                    </select>
                                    <select aria-label="Sort plans" value={plansOrder} onChange={e => setPlansOrder(e.target.value)}
                                        className="rounded-md border px-2.5 py-1.5 text-xs">
                                        <option value="price">Lowest price</option>
                                        <option value="memory">Most memory</option>
                                        <option value="cpu">Most vCPUs</option>
                                    </select>
                                </div>
                            </div>
                        </div>
                        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 border-b border-white/[0.07] pb-2">
                            <h3 className="text-[13px] font-semibold">{tab.label}{generation ? " · " + generation : ""}</h3>
                            <span className={`${MONO} text-[11px] text-white/55`} title={stockLabel ? "Checked " + stockLabel : undefined}>
                                {selectedRegionInfo?.label ?? "Choose a region"} · {hasCapacityData ? stockCount + " available" : "Capacity unconfirmed"}
                            </span>
                        </div>
                        <fieldset className="min-w-0">
                            <legend className="sr-only">Available configurations</legend>
                            <div className={`${MONO} ${PLAN_GRID} hidden @[760px]:grid items-center px-3 pb-2 text-[10px] uppercase tracking-[0.12em] text-white/50`}>
                                <span className="pl-7">Plan</span><span>vCPU</span><span>Memory</span><span>Disk</span>
                                <span>Transfer</span><span>Capacity</span><span className="text-right">Hourly</span>
                            </div>
                            <div key={[selectedRegion, classTab, generation, minMemory, plansOrder, query].join(":")}
                                className="max-h-[480px] overflow-y-auto border border-white/[0.07] bg-[#0f1115]">
                                {filteredPlans.length === 0 && (
                                    <div className="px-4 py-9 text-center text-[13px] text-white/60">
                                        {!hasCapacityData ? "Availability has not been confirmed for this region."
                                            : !tabPlans.some(confirmed) ? "This family is unavailable here. Choose another family or region."
                                            : "No plans match the selected filters."}
                                        {(minMemory > 0 || onlyAvailable || generation || planQuery) && (
                                            <button type="button" onClick={() => {
                                                setOnlyAvailable(tabPlans.some(confirmed)); setMinMemory(0); setGenerationFilter(""); setPlanQuery("");
                                            }} className="ml-2 text-[#58b8ff] hover:underline">Clear filters</button>
                                        )}
                                    </div>
                                )}
                                {filteredPlans.map(plan => {
                                    const price = planPriceFor(plan, selectedRegion);
                                    const reason = unavailableReason(plan);
                                    const checked = selectedPlan?.id === plan.id;
                                    const transfer = plan.transferGB > 0 ? formatTransfer(plan.transferGB) : "None";
                                    return (
                                        <label key={plan.id}
                                            className={`grid grid-cols-[minmax(0,1fr)_auto] ${PLAN_GRID} items-center gap-y-2 border-b border-white/[0.055] px-3 py-2.5 last:border-0 transition-colors focus-within:ring-1 focus-within:ring-inset focus-within:ring-[#0095ff] ${reason
                                                ? "cursor-not-allowed text-white/55" : checked ? "bg-[#15181f] cursor-pointer" : "cursor-pointer hover:bg-white/[0.025]"}`}
                                            style={checked ? { boxShadow: `inset 2px 0 0 ${ACCENT}` } : undefined}>
                                            <span className="relative flex min-w-0 items-center gap-3">
                                                <input type="radio" name="vm-plan" className="absolute left-0 size-3.5 cursor-inherit opacity-0" aria-label={planTitle(plan)} data-plan={plan.id}
                                                    checked={checked} disabled={!!reason} onChange={() => setSelectedTypeId(plan.id)} />
                                                <span aria-hidden="true" className={`flex size-3.5 shrink-0 items-center justify-center border ${checked ? "border-[#0095ff] bg-[#0095ff]" : "border-white/25"}`}>
                                                    {checked && <Check className="size-2.5 text-white" strokeWidth={3} />}
                                                </span>
                                                <span className="min-w-0">
                                                    <span className={`block text-[13px] font-semibold tracking-[-0.01em] ${checked ? "text-[#60bdff]" : ""}`}>{planTitle(plan)}</span>
                                                    <span className={`${MONO} mt-0.5 block text-[10.5px] text-white/50`}>{formatNetOut(plan.networkOutMbps)} outbound</span>
                                                </span>
                                            </span>
                                            <span className={`${MONO} hidden @[760px]:contents text-[12px] tabular-nums text-white/75`}>
                                                <span>{plan.vcpus}</span>
                                                <span>{ramGBLabel(plan.memoryMB)}</span>
                                                <span>{plan.diskGB} GB</span>
                                                <span>{transfer}</span>
                                            </span>
                                            <span className={`${MONO} hidden @[760px]:flex items-center gap-1.5 text-[11px] ${reason ? "text-amber-300/90" : "text-white/65"}`}>
                                                <span aria-hidden="true" className={`h-[3px] w-3 shrink-0 ${reason ? "bg-zinc-600" : "bg-[#4ade80]"}`} />
                                                {reason || "Available"}
                                            </span>
                                            <span className={`${MONO} text-right tabular-nums`}>
                                                {reason ? <>
                                                    <span className="hidden @[760px]:inline text-white/40">—</span>
                                                    <span className="block max-w-28 text-xs text-amber-300 @[760px]:hidden">{reason}</span>
                                                </> : <>
                                                    <span className="block text-[13px] font-semibold">${price.hourlyUSD.toFixed(5)}<span className="text-[11px] font-normal text-white/55">/hr</span></span>
                                                    <span className="block mt-0.5 text-[10.5px] text-white/55">${price.monthlyUSD.toFixed(2)} / mo</span>
                                                </>}
                                            </span>
                                            <span className={`${MONO} col-span-2 pl-[26px] text-[11px] leading-5 text-white/60 @[760px]:hidden`}>
                                                {plan.vcpus} vCPU · {ramGBLabel(plan.memoryMB)} RAM · {plan.diskGB} GB disk · {plan.transferGB > 0 ? transfer + " transfer" : "No transfer included"}
                                            </span>
                                        </label>
                                    );
                                })}
                            </div>
                        </fieldset>
                    </section>

                    {/* 04 Details */}
                    <Section
                        id="vm-details"
                        title="Server details"
                        desc="Choose a recognizable name. A short suffix is added for uniqueness."
                        status={detailsStatus}
                        statusLabel={labelValid ? label : "Name your server"}
                    >
                        <div className="w-full">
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
                        id="vm-access"
                        title="Access"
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
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 w-full">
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
                        <div className="mt-2 grid grid-cols-2 sm:grid-cols-3 gap-x-6 w-full">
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
                        <div className="mt-6 w-full">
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
                        title="Add-ons"
                        desc="Optional extras billed alongside your server."
                        status={includeBackups ? "done" : "idle"}
                        statusLabel={includeBackups ? "Backups on" : "Optional"}
                    >
                        <div className="w-full">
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
                    <Section title="First boot"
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

                <aside className="min-w-0 self-start lg:sticky lg:top-6">
                    <div className="overflow-hidden rounded-[5px] border border-white/[0.07] bg-[#111216]">
                        <header className="flex items-start justify-between gap-2 border-b border-white/[0.07] px-5 py-4">
                            <div className="min-w-0">
                                <p className={`${MONO} mb-1 text-[10px] uppercase tracking-[0.14em] text-white/50`}>Configuration</p>
                                <h2 className="text-[15px] font-semibold tracking-[-0.01em]">Your server</h2>
                            </div>
                            <span className={`${MONO} inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] ${formValid ? "text-[#4ade80]" : "text-[#29a8ff]"}`}>
                                <span className="size-1.5 rounded-full bg-current" />
                                {formValid ? "Ready" : "Pending"}
                            </span>
                        </header>
                        <div className="px-5 py-3">
                            <SumRow k="Name" v={label.trim() || "—"} empty={!label.trim()} mono />
                            <SumRowFlag k="Region" country={selectedRegionInfo?.country ?? ""} regionName={selectedRegionInfo?.label ?? "—"} />
                            {restore
                                ? <SumRow k="Source" v={selection?.server.name ?? "Choose a backup"} />
                                : <SumRow k="Image" v={selectedImageInfo?.label ?? "—"} empty={!selectedImageInfo} />}
                            <SumRow k="Plan" v={selectedPlan ? planTitle(selectedPlan) : "—"} empty={!selectedPlan} />
                            {selectedPlan && (
                                <>
                                    <SumRow k="Compute" v={`${selectedPlan.vcpus} vCPU · ${ramGBLabel(selectedPlan.memoryMB)} RAM`} />
                                    <SumRow k="Disk" v={`${selectedPlan.diskGB} GB · ${regionSupportsEncryption && diskEncryption ? "Encrypted" : "Unencrypted"}`} />
                                    <SumRow k="Included transfer" v={selectedPlan.transferGB > 0 ? formatTransfer(selectedPlan.transferGB) : "None"} />
                                </>
                            )}
                            {restore ? <SumRow k="Access" v="From backup" /> : <>
                                <SumRow k="SSH keys" v={String(selectedKeyIds.length)} />
                                <SumRow k="Cloud-init" v={cloudInit ? "Enabled" : "Off"} />
                            </>}
                            <SumRow k="Backups" v={includeBackups ? `+$${selectedPlanPrice!.backupsHourlyUSD!.toFixed(5)}/hr` : "Off"} />
                        </div>
                        <div className="border-t border-white/[0.07] px-5 py-4">
                            <div aria-live="polite">
                                <div className={`${MONO} mb-2 flex flex-wrap items-baseline justify-between gap-1 text-[10.5px] text-white/55`}>
                                    <span className="uppercase tracking-[0.14em]">Estimated</span>
                                    {selectedPlan && <span className="tabular-nums">
                                        ${(totalHourly * 24).toFixed(2)} / day · <span>${totalMonthly.toFixed(2)}</span> / mo
                                    </span>}
                                </div>
                                <div className="flex items-baseline gap-1">
                                    {selectedPlan ? <>
                                        <span className="text-lg text-white/60">$</span>
                                        <span style={SERIF_STYLE} className="text-[36px] leading-none font-bold tracking-[-0.03em] tabular-nums">
                                            {totalHourly.toFixed(5)}
                                        </span>
                                        <span className={`${MONO} ml-1 text-xs text-white/55`}>/ hr</span>
                                    </> : <span className="text-[28px] font-bold leading-none text-white/35">—</span>}
                                </div>
                                <p className="mt-3 text-xs leading-5 text-white/55">
                                    Monthly estimates use {HOURS_IN_MONTH} hours. Stopped servers remain billable.
                                </p>
                            </div>
                            <button type="button" disabled={!formValid || isLoading}
                                onClick={() => { setError(null); reviewDialog.current?.showModal(); }}
                                className={`${MONO} mt-4 inline-flex h-11 w-full items-center justify-center gap-2 rounded-[5px] bg-linear-to-br from-[#0095ff] to-[#0066b3] text-[11.5px] font-semibold uppercase tracking-[0.12em] transition-colors hover:brightness-110 disabled:cursor-not-allowed disabled:bg-none disabled:bg-[#1a1d24] disabled:text-white/55`}>
                                Review deployment
                                <ArrowRight className="size-3.5" aria-hidden="true" />
                            </button>
                            {pendingStep && <p className="mt-3 text-center text-xs text-white/60">{pendingStep}</p>}
                            <Link href="/dashboard/services/compute/vps"
                                className={`${MONO} mt-3 block text-center text-[10.5px] uppercase tracking-[0.12em] text-white/50 hover:text-white/80`}>
                                Cancel
                            </Link>
                        </div>
                    </div>
                    {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
                </aside>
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
                    <SumRow k="Plan" v={selectedPlan ? planTitle(selectedPlan) : "—"} />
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
    id,
    title,
    desc,
    status,
    statusLabel,
    children,
}: {
    id?: string;
    title: string;
    desc: string;
    status: SectionStatus;
    statusLabel: string;
    children: React.ReactNode;
}) {
    return (
        <section id={id} className="min-w-0 scroll-mt-6 mt-8">
            <header className="mb-4 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <div>
                    <h2 style={SERIF_STYLE} className="text-[22px] leading-tight font-semibold tracking-[-0.015em] text-white">{title}</h2>
                    <p className="mt-1 text-[13px] leading-relaxed text-zinc-400">{desc}</p>
                </div>
                {statusLabel && (
                    <span className={`max-w-full truncate text-xs tabular-nums ${status === "done" ? "text-zinc-400" : "text-zinc-500"}`}
                        title={statusLabel}>{statusLabel}</span>
                )}
            </header>
            <div className="border border-white/[0.07] bg-[#111216] p-4 sm:p-5">
                {children}
            </div>
        </section>
    );
}

function FieldLabel({ children, hint }: { children: React.ReactNode; hint?: string }) {
    return (
        <label className="mb-1.5 flex items-center justify-between gap-2">
            <span className={`${MONO} text-[10.5px] font-medium uppercase tracking-[0.14em] text-white/60`}>{children}</span>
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
