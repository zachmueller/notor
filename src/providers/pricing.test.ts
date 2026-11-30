import { describe, expect, it } from "vitest";
import {
	cacheReadRate,
	cacheWriteRate,
	priceRequest,
	scheduleFromOverride,
	selectRates,
	type PricingSchedule,
} from "./pricing";
import { getBundledPricing } from "./model-metadata";
import { fromBedrockUsage } from "./token-usage";
import { calculateCost } from "../chat/message-pipeline";
import type { NotorSettings } from "../settings/types";

// GPT-6.2 Sol (global) from its AWS model card, per 1K tokens.
const SOL: PricingSchedule = {
	base: { input_price_per_1k: 0.002, output_price_per_1k: 0.01, cache_read_price_per_1k: 0.0001, cache_write_price_per_1k: 0.0025 },
	tiers: [{
		above_input_tokens: 272_000,
		input_price_per_1k: 0.004, output_price_per_1k: 0.015, cache_read_price_per_1k: 0.0002, cache_write_price_per_1k: 0.005,
	}],
};

describe("selectRates — long-context tiers", () => {
	it("keeps the base rate at exactly the threshold and switches one token above", () => {
		expect(selectRates(SOL, 272_000)).toBe(SOL.base);
		expect(selectRates(SOL, 272_001)).toBe(SOL.tiers![0]);
	});

	it("picks the highest tier crossed, whatever the declaration order", () => {
		const schedule: PricingSchedule = {
			base: { input_price_per_1k: 1, output_price_per_1k: 1 },
			tiers: [
				{ above_input_tokens: 500_000, input_price_per_1k: 3, output_price_per_1k: 3 },
				{ above_input_tokens: 100_000, input_price_per_1k: 2, output_price_per_1k: 2 },
			],
		};
		expect(selectRates(schedule, 200_000).input_price_per_1k).toBe(2);
		expect(selectRates(schedule, 600_000).input_price_per_1k).toBe(3);
	});
});

describe("cache rate fallbacks", () => {
	const plain = { input_price_per_1k: 0.004, output_price_per_1k: 0.02 };

	it("defaults reads to 0.1× input and writes to 1.25× (≤5 min / unreported) or 2× (longer)", () => {
		expect(cacheReadRate(plain)).toBeCloseTo(0.0004);
		expect(cacheWriteRate(plain, undefined)).toBeCloseTo(0.005);
		expect(cacheWriteRate(plain, 5)).toBeCloseTo(0.005);
		expect(cacheWriteRate(plain, 60)).toBeCloseTo(0.008);
	});

	it("uses an exact TTL rate when one is set, for any TTL", () => {
		const rates = { ...plain, cache_write_prices_by_ttl: { "60": 0.007, "1440": 0.01 } };
		expect(cacheWriteRate(rates, 60)).toBe(0.007);
		expect(cacheWriteRate(rates, 1440)).toBe(0.01);
	});

	it("uses the model's default write rate for unreported and short TTLs, not long ones", () => {
		const rates = { ...plain, cache_write_price_per_1k: 0.0045 };
		expect(cacheWriteRate(rates, undefined)).toBe(0.0045);
		expect(cacheWriteRate(rates, 5)).toBe(0.0045);
		expect(cacheWriteRate(rates, 60)).toBeCloseTo(0.008);
	});
});

describe("priceRequest", () => {
	it("prices uncached input, cache reads, cache writes and output separately", () => {
		const cost = priceRequest(SOL, {
			input_tokens: 10_000, output_tokens: 1_000,
			cache_read_tokens: 6_000, cache_writes: [{ tokens: 3_000 }],
		});
		// 1000 uncached × .002 + 6000 × .0001 + 3000 × .0025 + 1000 × .01, all /1K
		expect(cost).toBeCloseTo((1_000 * 0.002 + 6_000 * 0.0001 + 3_000 * 0.0025 + 1_000 * 0.01) / 1000);
	});

	it("counts cached tokens toward the tier threshold and bills the whole request there", () => {
		const cost = priceRequest(SOL, { input_tokens: 300_000, output_tokens: 0, cache_read_tokens: 290_000 });
		expect(cost).toBeCloseTo((10_000 * 0.004 + 290_000 * 0.0002) / 1000);
	});
});

describe("bundled pricing — live-probe requests", () => {
	it("prices the GPT-6.1 Terra implicit cache write the plugin used to record as ~2 tokens", () => {
		const schedule = getBundledPricing("us.openai.gpt-6.1-terra")!;
		const write = fromBedrockUsage({ inputTokens: 2, outputTokens: 5, cacheReadInputTokens: 0, cacheWriteInputTokens: 14423 });
		const read = fromBedrockUsage({ inputTokens: 2, outputTokens: 5, cacheReadInputTokens: 14423, cacheWriteInputTokens: 0 });
		// $1.10 in / $1.375 30-min write / $0.055 read / $5.50 out per 1M.
		expect(priceRequest(schedule, write)).toBeCloseTo((2 * 1.1 + 14423 * 1.375 + 5 * 5.5) / 1e6, 9);
		expect(priceRequest(schedule, read)).toBeCloseTo((2 * 1.1 + 14423 * 0.055 + 5 * 5.5) / 1e6, 9);
	});

	it("prices a 5-minute Claude cachePoint write at 1.25× and a 1-hour write at 2×", () => {
		const schedule = getBundledPricing("us.anthropic.claude-haiku-5-5")!;
		const five = fromBedrockUsage({ inputTokens: 14, outputTokens: 4, cacheWriteInputTokens: 19819, cacheDetails: [{ ttl: "5m", inputTokens: 19819 }] });
		const hour = fromBedrockUsage({ inputTokens: 14, outputTokens: 4, cacheWriteInputTokens: 19819, cacheDetails: [{ ttl: "1h", inputTokens: 19819 }] });
		expect(priceRequest(schedule, five)).toBeCloseTo((14 * 0.1 + 19819 * 0.125 + 4 * 0.5) / 1e6, 9);
		expect(priceRequest(schedule, hour)).toBeCloseTo((14 * 0.1 + 19819 * 0.2 + 4 * 0.5) / 1e6, 9);
	});

	it("bills Haiku 5.5 above 100K input at the higher tier, cache rates included", () => {
		const schedule = getBundledPricing("claude-haiku-5-5")!;
		const cost = priceRequest(schedule, { input_tokens: 150_000, output_tokens: 100, cache_read_tokens: 140_000 });
		expect(cost).toBeCloseTo((10_000 * 0.5 + 140_000 * 0.05 + 100 * 2.5) / 1e6, 9);
	});

	it("uses the 0.025× cache-read rate for Fable 5.2", () => {
		const schedule = getBundledPricing("global.anthropic.claude-fable-5-2")!;
		expect(cacheReadRate(selectRates(schedule, 1_000))).toBeCloseTo(0.0002);
	});

	it("returns null for unknown models", () => {
		expect(getBundledPricing("nope")).toBeNull();
	});
});

describe("calculateCost — user overrides replace bundled pricing", () => {
	const settings = (model_pricing: NotorSettings["model_pricing"]) => ({ model_pricing }) as NotorSettings;

	it("ignores bundled tiers and cache rates when an override exists", () => {
		const s = settings({ "us.openai.gpt-6.2-sol": { input: 0.001, output: 0.002 } });
		// Bundled would apply the >272K tier; the override has none, and cache
		// rates fall back to multiples of the override's input.
		const cost = calculateCost({ input_tokens: 300_000, output_tokens: 1_000, cache_read_tokens: 200_000 }, "us.openai.gpt-6.2-sol", s);
		expect(cost).toBeCloseTo((100_000 * 0.001 + 200_000 * 0.0001 + 1_000 * 0.002) / 1000);
	});

	it("applies override tiers and per-TTL write rates", () => {
		const schedule = scheduleFromOverride({
			input: 0.001, output: 0.002,
			tiers: [{ above: 1_000, input: 0.01, output: 0.02, cache_write_by_ttl: { "60": 0.05 } }],
		});
		const cost = priceRequest(schedule, { input_tokens: 2_000, output_tokens: 0, cache_writes: [{ ttl_minutes: 60, tokens: 1_000 }] });
		expect(cost).toBeCloseTo((1_000 * 0.01 + 1_000 * 0.05) / 1000);
	});

	it("loads legacy overrides that only have input and output", () => {
		const cost = calculateCost({ input_tokens: 1_000, output_tokens: 1_000 }, "custom", settings({ custom: { input: 3, output: 15 } }));
		expect(cost).toBeCloseTo(18);
	});
});
