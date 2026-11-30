/**
 * Inline editor for one model's pricing override: base rates, cache rates
 * (with per-TTL cache-write rows) and long-context tiers. Edits a draft in
 * place and re-renders only its own container.
 */

import { Notice, Setting } from "obsidian";
import type { ModelPricing } from "../types";
import {
	pricingFromDraft,
	type PricingDraft,
	type RatesDraft,
	type TierDraft,
} from "../pricing-draft";

export interface PricingEditorOptions {
	draft: PricingDraft;
	/** Whether the draft was prefilled from Notor's built-in pricing. */
	prefilled: boolean;
	onSave: (pricing: ModelPricing) => void | Promise<void>;
	onCancel: () => void;
}

/** Render the editor into `el` (emptied first). */
export function renderPricingEditor(el: HTMLElement, opts: PricingEditorOptions): void {
	const rerender = () => renderPricingEditor(el, opts);
	el.empty();
	el.addClass("notor-pricing-editor");

	el.createEl("p", {
		cls: "setting-item-description",
		text:
			"Prices are USD per 1M tokens. Leave a cache price blank to estimate it from the input price: " +
			"reads at 10%, writes at 125%, or 200% for cache lifetimes over 5 minutes." +
			(opts.prefilled ? " Prefilled from Notor's built-in pricing." : ""),
	});

	renderRates(el, "Base rates", "Rates for requests below every long-context tier.", opts.draft.base, rerender);

	opts.draft.tiers.forEach((tier, i) => {
		renderTierHeader(el, tier, () => {
			opts.draft.tiers.splice(i, 1);
			rerender();
		});
		renderRates(el, "Tier rates", "The whole request bills at these rates above the threshold.", tier, rerender);
	});

	new Setting(el)
		.setName("Long-context tier")
		.setDesc("Some models bill a request that goes over an input-token threshold at a higher rate.")
		.addButton((btn) =>
			btn.setButtonText("Add tier").onClick(() => {
				opts.draft.tiers.push({ above: "", input: "", output: "", cacheRead: "", cacheWrite: "", ttlRates: [] });
				rerender();
			})
		);

	new Setting(el)
		.addButton((btn) =>
			btn
				.setButtonText("Save")
				.setCta()
				.onClick(async () => {
					const result = pricingFromDraft(opts.draft);
					if (!result.ok) {
						new Notice(result.error);
						return;
					}
					await opts.onSave(result.pricing);
				})
		)
		.addButton((btn) => btn.setButtonText("Cancel").onClick(() => opts.onCancel()));
}

function renderTierHeader(el: HTMLElement, tier: TierDraft, onRemove: () => void): void {
	new Setting(el)
		.setName("Tier threshold")
		.setDesc("Input tokens (cache included) above which this tier applies, e.g. 272k.")
		.addText((text) => {
			text.setPlaceholder("Tokens").setValue(tier.above).onChange((v) => {
				tier.above = v;
			});
			text.inputEl.addClass("notor-input-w-80");
		})
		.addButton((btn) => btn.setButtonText("Remove tier").setWarning().onClick(onRemove));
}

function priceInput(setting: Setting, placeholder: string, get: () => string, set: (v: string) => void): void {
	setting.addText((text) => {
		text.setPlaceholder(placeholder).setValue(get()).onChange(set);
		text.inputEl.addClass("notor-input-w-80");
		text.inputEl.setAttr("aria-label", placeholder);
	});
}

function renderRates(el: HTMLElement, name: string, desc: string, rates: RatesDraft, rerender: () => void): void {
	const setting = new Setting(el).setName(name).setDesc(desc);
	priceInput(setting, "Input $", () => rates.input, (v) => { rates.input = v; });
	priceInput(setting, "Output $", () => rates.output, (v) => { rates.output = v; });
	priceInput(setting, "Cache read $", () => rates.cacheRead, (v) => { rates.cacheRead = v; });
	priceInput(setting, "Cache write $", () => rates.cacheWrite, (v) => { rates.cacheWrite = v; });

	rates.ttlRates.forEach((row, i) => {
		const ttlSetting = new Setting(el)
			.setName("Cache write for a lifetime")
			.setDesc("Overrides the cache write price for writes with this cache lifetime (e.g. 5m or 1h).");
		ttlSetting.addText((text) => {
			text.setPlaceholder("Lifetime").setValue(row.ttl).onChange((v) => { row.ttl = v; });
			text.inputEl.addClass("notor-input-w-80");
		});
		priceInput(ttlSetting, "Price $", () => row.price, (v) => { row.price = v; });
		ttlSetting.addButton((btn) =>
			btn.setButtonText("Remove").setWarning().onClick(() => {
				rates.ttlRates.splice(i, 1);
				rerender();
			})
		);
	});

	new Setting(el).addButton((btn) =>
		btn.setButtonText("Add lifetime price").onClick(() => {
			rates.ttlRates.push({ ttl: "", price: "" });
			rerender();
		})
	);
}
