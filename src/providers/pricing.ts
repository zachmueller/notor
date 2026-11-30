/**
 * Per-request price estimation with long-context tiers and prompt caching.
 *
 * Pricing model (matches how Anthropic, OpenAI-on-Bedrock and Moonshot bill):
 *
 * - **Tiers are all-or-nothing per request.** When one request's total input
 *   (uncached + cache read + cache write) exceeds a tier's threshold, the WHOLE
 *   request is billed at that tier's rates — not just the tokens above it.
 * - **Cache rates live inside each tier.** Cache reads have one rate; cache
 *   writes are keyed by TTL in minutes (`{ "5": …, "60": … }`) so a new TTL
 *   needs only a data entry, never a code change.
 *
 * Missing cache rates fall back to the classic Anthropic multipliers of the
 * tier's input rate: reads 0.1×, writes 1.25× (TTL ≤ 5 min or unreported) or
 * 2× (longer TTL). These over-estimate for models with cheaper caching, which
 * is the safer direction for budgets.
 *
 * All rates are USD per 1,000 tokens.
 */

import type { ModelPricing, ModelPricingRates } from "../settings/types";
import type { TokenUsage } from "./token-usage";
import { uncachedInputTokens } from "./token-usage";

/** One set of per-1K-token rates. */
export interface PriceRates {
	input_price_per_1k: number;
	output_price_per_1k: number;
	/** Cache-read rate (TTL-independent). */
	cache_read_price_per_1k?: number;
	/**
	 * The model's default cache-write rate: used for writes whose TTL the
	 * provider doesn't report, and for TTLs ≤ 5 min with no exact rate below.
	 */
	cache_write_price_per_1k?: number;
	/** Cache-write rates keyed by TTL in minutes, e.g. `{ "5": 0.00375, "60": 0.006 }`. */
	cache_write_prices_by_ttl?: Record<string, number>;
}

/** A long-context tier: applies to the whole request above the threshold. */
export interface PriceTier extends PriceRates {
	/** Applies when the request's total input tokens are strictly greater than this. */
	above_input_tokens: number;
}

/** A model's full pricing: base rates plus optional long-context tiers. */
export interface PricingSchedule {
	base: PriceRates;
	tiers?: PriceTier[];
}

/** Fallback multipliers (of the tier's input rate) for missing cache rates. */
export const DEFAULT_CACHE_READ_MULTIPLIER = 0.1;
export const DEFAULT_SHORT_CACHE_WRITE_MULTIPLIER = 1.25;
export const DEFAULT_LONG_CACHE_WRITE_MULTIPLIER = 2;
/** TTLs above this many minutes fall back to the long-write multiplier. */
const SHORT_TTL_MAX_MINUTES = 5;

/** The rates that apply to a request of `inputTokens` total input. */
export function selectRates(schedule: PricingSchedule, inputTokens: number): PriceRates {
	let selected: PriceRates = schedule.base;
	let selectedThreshold = -Infinity;
	for (const tier of schedule.tiers ?? []) {
		if (inputTokens > tier.above_input_tokens && tier.above_input_tokens > selectedThreshold) {
			selected = tier;
			selectedThreshold = tier.above_input_tokens;
		}
	}
	return selected;
}

/** The per-1K rate for a cache write under `ttlMinutes` (undefined = unreported). */
export function cacheWriteRate(rates: PriceRates, ttlMinutes: number | undefined): number {
	if (ttlMinutes !== undefined) {
		const exact = rates.cache_write_prices_by_ttl?.[ttlKey(ttlMinutes)];
		if (exact !== undefined) return exact;
		if (ttlMinutes > SHORT_TTL_MAX_MINUTES) {
			return rates.input_price_per_1k * DEFAULT_LONG_CACHE_WRITE_MULTIPLIER;
		}
	}
	return rates.cache_write_price_per_1k ?? rates.input_price_per_1k * DEFAULT_SHORT_CACHE_WRITE_MULTIPLIER;
}

/** The per-1K cache-read rate. */
export function cacheReadRate(rates: PriceRates): number {
	return rates.cache_read_price_per_1k ?? rates.input_price_per_1k * DEFAULT_CACHE_READ_MULTIPLIER;
}

/** Canonical key for a TTL in `cache_write_prices_by_ttl` (minutes, no trailing zeros). */
export function ttlKey(ttlMinutes: number): string {
	return String(Number(ttlMinutes.toFixed(4)));
}

/** Estimated USD cost of one request. */
export function priceRequest(schedule: PricingSchedule, usage: TokenUsage): number {
	const rates = selectRates(schedule, usage.input_tokens);
	let cost = uncachedInputTokens(usage) * rates.input_price_per_1k;
	cost += (usage.cache_read_tokens ?? 0) * cacheReadRate(rates);
	for (const write of usage.cache_writes ?? []) {
		cost += write.tokens * cacheWriteRate(rates, write.ttl_minutes);
	}
	cost += usage.output_tokens * rates.output_price_per_1k;
	return cost / 1000;
}

/** Convert one set of user-entered rates to the schedule's shape. */
function ratesFromOverride(r: ModelPricingRates): PriceRates {
	return {
		input_price_per_1k: r.input,
		output_price_per_1k: r.output,
		cache_read_price_per_1k: r.cache_read,
		cache_write_price_per_1k: r.cache_write,
		cache_write_prices_by_ttl: r.cache_write_by_ttl,
	};
}

/** The pricing schedule for a user override (which replaces bundled pricing). */
export function scheduleFromOverride(p: ModelPricing): PricingSchedule {
	return {
		base: ratesFromOverride(p),
		tiers: p.tiers?.map((t) => ({ ...ratesFromOverride(t), above_input_tokens: t.above })),
	};
}
