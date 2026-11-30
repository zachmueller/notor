import { describe, expect, it } from "vitest";
import {
	draftFromPricing,
	emptyDraft,
	per1MString,
	pricingFromDraft,
	pricingFromSchedule,
	summarizePricing,
} from "./pricing-draft";
import { getBundledPricing } from "../providers/model-metadata";

describe("pricing drafts", () => {
	it("shows stored per-1K prices per 1M without float noise", () => {
		expect(per1MString(0.00011)).toBe("0.11");
		expect(per1MString(0.0001375)).toBe("0.1375");
		expect(per1MString(undefined)).toBe("");
	});

	it("round-trips an override with cache rates, TTL rates and tiers", () => {
		const pricing = {
			input: 0.002, output: 0.01, cache_read: 0.0001, cache_write: 0.0025,
			cache_write_by_ttl: { "60": 0.004 },
			tiers: [{ above: 272_000, input: 0.004, output: 0.015, cache_read: 0.0002 }],
		};
		const result = pricingFromDraft(draftFromPricing(pricing));
		expect(result).toEqual({ ok: true, pricing });
	});

	it("converts per-1M entries to per-1K, leaves blank cache fields unset, and sorts tiers", () => {
		const draft = emptyDraft();
		draft.base = { input: "$3", output: "15", cacheRead: "", cacheWrite: "", ttlRates: [{ ttl: "1h", price: "6" }, { ttl: "", price: "" }] };
		draft.tiers = [
			{ above: "500k", input: "9", output: "30", cacheRead: "", cacheWrite: "", ttlRates: [] },
			{ above: "200000", input: "6", output: "22.5", cacheRead: "0.6", cacheWrite: "", ttlRates: [] },
		];
		const result = pricingFromDraft(draft);
		expect(result).toEqual({
			ok: true,
			pricing: {
				input: 0.003, output: 0.015, cache_write_by_ttl: { "60": 0.006 },
				tiers: [
					{ above: 200_000, input: 0.006, output: 0.0225, cache_read: 0.0006 },
					{ above: 500_000, input: 0.009, output: 0.03 },
				],
			},
		});
	});

	it("accepts a bare number of minutes as a cache lifetime", () => {
		const draft = emptyDraft();
		draft.base = { input: "1", output: "1", cacheRead: "", cacheWrite: "", ttlRates: [{ ttl: "30", price: "1.25" }] };
		const result = pricingFromDraft(draft);
		expect(result.ok && result.pricing.cache_write_by_ttl).toEqual({ "30": 0.00125 });
	});

	it.each([
		[{ input: "", output: "1" }, /enter input and output/],
		[{ input: "1", output: "-2" }, /enter input and output/],
		[{ input: "1", output: "1", cacheRead: "lots" }, /cache prices must be numbers/],
		[{ input: "1", output: "1", ttlRates: [{ ttl: "forever", price: "1" }] }, /isn't a duration/],
		[{ input: "1", output: "1", ttlRates: [{ ttl: "1h", price: "" }] }, /enter a price/],
		[{ input: "1", output: "1", ttlRates: [{ ttl: "1h", price: "1" }, { ttl: "60m", price: "2" }] }, /listed twice/],
	])("rejects invalid base rates %#", (partial, error) => {
		const draft = emptyDraft();
		draft.base = { ...draft.base, ...partial };
		const result = pricingFromDraft(draft);
		expect(result.ok).toBe(false);
		expect(!result.ok && result.error).toMatch(error);
	});

	it("rejects bad and duplicate tier thresholds", () => {
		const base = { input: "1", output: "1", cacheRead: "", cacheWrite: "", ttlRates: [] };
		const bad = { base, tiers: [{ ...base, above: "lots" }] };
		expect(pricingFromDraft(bad)).toMatchObject({ ok: false, error: expect.stringMatching(/isn't a token count/) });
		const dup = { base, tiers: [{ ...base, above: "200k" }, { ...base, above: "200000" }] };
		expect(pricingFromDraft(dup)).toMatchObject({ ok: false, error: expect.stringMatching(/Two tiers/) });
	});

	it("prefills an editable override from bundled pricing", () => {
		const prefilled = pricingFromSchedule(getBundledPricing("global.openai.gpt-6.2-sol")!);
		expect(prefilled).toEqual({
			input: 0.002, output: 0.01, cache_read: 0.0001, cache_write: 0.0025,
			tiers: [{ above: 272_000, input: 0.004, output: 0.015, cache_read: 0.0002, cache_write: 0.005 }],
		});
		expect(summarizePricing(prefilled)).toBe(
			"In $2 · Out $10 · Cache read $0.1 · Cache write $2.5 per 1M · 1 long-context tier",
		);
	});
});
