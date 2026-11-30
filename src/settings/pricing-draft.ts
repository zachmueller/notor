/**
 * Editable form state for a model pricing override.
 *
 * The settings UI edits prices per 1M tokens (the unit every vendor publishes)
 * as raw strings so blank optional fields survive editing; storage stays per
 * 1K tokens. These pure helpers convert between the two and validate a draft.
 */

import type { ModelPricing, ModelPricingRates } from "./types";
import type { PricingSchedule, PriceRates } from "../providers/pricing";
import { ttlKey } from "../providers/pricing";
import { parseTtlMinutes } from "../providers/token-usage";
import { parseTokenCount } from "../utils/tokens";

/** One TTL-specific cache-write rate being edited. */
export interface TtlRateDraft {
	/** Duration as typed: "5m", "1h", "60" (minutes)… */
	ttl: string;
	/** USD per 1M tokens. */
	price: string;
}

/** One set of rates being edited (USD per 1M tokens, as typed). */
export interface RatesDraft {
	input: string;
	output: string;
	cacheRead: string;
	cacheWrite: string;
	ttlRates: TtlRateDraft[];
}

/** A long-context tier being edited. */
export interface TierDraft extends RatesDraft {
	/** Threshold as typed: "272000", "272k"… */
	above: string;
}

/** A whole pricing override being edited. */
export interface PricingDraft {
	base: RatesDraft;
	tiers: TierDraft[];
}

/** Per-1K stored value → per-1M display string ("" for unset). */
export function per1MString(per1K: number | undefined): string {
	if (per1K === undefined) return "";
	return String(Number((per1K * 1000).toPrecision(12)));
}

/** Format a TTL in minutes for display: 60 → "1h", 5 → "5m", 90 → "90m". */
export function formatTtl(minutes: number): string {
	return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

function ratesDraft(r: ModelPricingRates | undefined): RatesDraft {
	return {
		input: per1MString(r?.input),
		output: per1MString(r?.output),
		cacheRead: per1MString(r?.cache_read),
		cacheWrite: per1MString(r?.cache_write),
		ttlRates: Object.entries(r?.cache_write_by_ttl ?? {})
			.sort(([a], [b]) => Number(a) - Number(b))
			.map(([minutes, price]) => ({ ttl: formatTtl(Number(minutes)), price: per1MString(price) })),
	};
}

/** An empty draft (no rates entered yet). */
export function emptyDraft(): PricingDraft {
	return { base: ratesDraft(undefined), tiers: [] };
}

/** A draft holding an existing override's values. */
export function draftFromPricing(p: ModelPricing): PricingDraft {
	return {
		base: ratesDraft(p),
		tiers: (p.tiers ?? []).map((t) => ({ ...ratesDraft(t), above: String(t.above) })),
	};
}

function overrideRates(r: PriceRates): ModelPricingRates {
	const out: ModelPricingRates = { input: r.input_price_per_1k, output: r.output_price_per_1k };
	if (r.cache_read_price_per_1k !== undefined) out.cache_read = r.cache_read_price_per_1k;
	if (r.cache_write_price_per_1k !== undefined) out.cache_write = r.cache_write_price_per_1k;
	if (r.cache_write_prices_by_ttl) out.cache_write_by_ttl = { ...r.cache_write_prices_by_ttl };
	return out;
}

/** An override equivalent to a bundled schedule (used to prefill the editor). */
export function pricingFromSchedule(schedule: PricingSchedule): ModelPricing {
	const pricing: ModelPricing = overrideRates(schedule.base);
	if (schedule.tiers?.length) {
		pricing.tiers = schedule.tiers.map((t) => ({ ...overrideRates(t), above: t.above_input_tokens }));
	}
	return pricing;
}

/** Result of validating a draft. */
export type DraftResult = { ok: true; pricing: ModelPricing } | { ok: false; error: string };

/** Parse a per-1M price; blank → undefined, invalid → NaN. */
function parsePrice(value: string): number | undefined {
	const trimmed = value.trim().replace(/^\$/, "");
	if (trimmed === "") return undefined;
	const n = Number(trimmed);
	return Number.isFinite(n) && n >= 0 ? n / 1000 : NaN;
}

function parseRates(d: RatesDraft, where: string): ModelPricingRates | string {
	const input = parsePrice(d.input);
	const output = parsePrice(d.output);
	if (input === undefined || output === undefined || Number.isNaN(input) || Number.isNaN(output)) {
		return `${where}: enter input and output prices (USD per 1M tokens).`;
	}
	const rates: ModelPricingRates = { input, output };
	const cacheRead = parsePrice(d.cacheRead);
	const cacheWrite = parsePrice(d.cacheWrite);
	if (Number.isNaN(cacheRead) || Number.isNaN(cacheWrite)) {
		return `${where}: cache prices must be numbers of 0 or more, or blank.`;
	}
	if (cacheRead !== undefined) rates.cache_read = cacheRead;
	if (cacheWrite !== undefined) rates.cache_write = cacheWrite;
	for (const row of d.ttlRates) {
		if (row.ttl.trim() === "" && row.price.trim() === "") continue;
		const minutes = parseTtlMinutes(/^\d+(\.\d+)?$/.test(row.ttl.trim()) ? `${row.ttl.trim()}m` : row.ttl);
		const price = parsePrice(row.price);
		if (minutes === undefined) return `${where}: "${row.ttl}" isn't a duration (try 5m or 1h).`;
		if (price === undefined || Number.isNaN(price)) return `${where}: enter a price for the ${row.ttl} cache write.`;
		const key = ttlKey(minutes);
		rates.cache_write_by_ttl ??= {};
		if (rates.cache_write_by_ttl[key] !== undefined) return `${where}: the ${formatTtl(minutes)} cache write is listed twice.`;
		rates.cache_write_by_ttl[key] = price;
	}
	return rates;
}

/** Validate a draft into a storable override (per 1K tokens). */
export function pricingFromDraft(draft: PricingDraft): DraftResult {
	const base = parseRates(draft.base, "Base rates");
	if (typeof base === "string") return { ok: false, error: base };
	const pricing: ModelPricing = base;
	const seen = new Set<number>();
	const tiers = [];
	for (const tierDraft of draft.tiers) {
		const above = parseTokenCount(tierDraft.above);
		if (above === null) return { ok: false, error: `"${tierDraft.above}" isn't a token count (e.g. 272000 or 272k).` };
		if (seen.has(above)) return { ok: false, error: `Two tiers start above ${above.toLocaleString("en-US")} tokens.` };
		seen.add(above);
		const rates = parseRates(tierDraft, `Tier above ${above.toLocaleString("en-US")} tokens`);
		if (typeof rates === "string") return { ok: false, error: rates };
		tiers.push({ ...rates, above });
	}
	if (tiers.length > 0) pricing.tiers = tiers.sort((a, b) => a.above - b.above);
	return { ok: true, pricing };
}

/** One-line summary of an override, e.g. "In $2 · Out $10 · Cache read $0.1 per 1M · 1 long-context tier". */
export function summarizePricing(p: ModelPricing): string {
	const parts = [`In $${per1MString(p.input)}`, `Out $${per1MString(p.output)}`];
	if (p.cache_read !== undefined) parts.push(`Cache read $${per1MString(p.cache_read)}`);
	if (p.cache_write !== undefined) parts.push(`Cache write $${per1MString(p.cache_write)}`);
	for (const [minutes, price] of Object.entries(p.cache_write_by_ttl ?? {})) {
		parts.push(`${formatTtl(Number(minutes))} write $${per1MString(price)}`);
	}
	let summary = `${parts.join(" · ")} per 1M`;
	const tiers = p.tiers?.length ?? 0;
	if (tiers > 0) summary += ` · ${tiers} long-context ${tiers === 1 ? "tier" : "tiers"}`;
	return summary;
}
