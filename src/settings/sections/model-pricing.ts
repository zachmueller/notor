/**
 * Model pricing settings section renderer (SET-002).
 *
 * Lists per-model pricing overrides and edits them inline. An override
 * REPLACES Notor's built-in pricing for that model — base, cache rates and
 * long-context tiers — so the add flow prefills the editor from the built-in
 * schedule when one exists. Re-renders in place (never `ctx.redisplay()`) so
 * the pane keeps its scroll position.
 *
 * @see specs/03a-settings-refactor/tasks.md — S-003
 */

import { Notice, Setting, type TextComponent } from "obsidian";
import type { SettingsContext } from "./context";
import { getBundledPricing } from "../../providers/model-metadata";
import {
	draftFromPricing,
	emptyDraft,
	pricingFromSchedule,
	summarizePricing,
	type PricingDraft,
} from "../pricing-draft";
import { renderPricingEditor } from "./model-pricing-editor";

/** Render the "Model pricing" settings section. */
export function renderModelPricingSection(
	containerEl: HTMLElement,
	ctx: SettingsContext
): void {
	new Setting(containerEl).setHeading().setName("Model pricing");
	containerEl.createEl("p", {
		text:
			"Notor estimates costs from built-in prices, including prompt-cache reads and writes and " +
			"long-context tiers. Add an override to set your own prices for a model; it replaces the " +
			"built-in pricing for that model entirely.",
		cls: "setting-item-description",
	});

	// The model whose editor is open, with its in-progress draft.
	let editing: { modelId: string; draft: PricingDraft; prefilled: boolean; isNew: boolean } | null = null;

	const listEl = containerEl.createDiv();
	const render = () => {
		listEl.empty();
		const pricing = ctx.settings.model_pricing;
		const ids = Object.keys(pricing).sort((a, b) => a.localeCompare(b));
		if (editing?.isNew && !ids.includes(editing.modelId)) ids.unshift(editing.modelId);

		for (const modelId of ids) {
			const entry = pricing[modelId];
			const row = new Setting(listEl)
				.setName(modelId)
				.setDesc(entry ? summarizePricing(entry) : "New override");
			if (editing?.modelId === modelId) {
				renderPricingEditor(listEl.createDiv(), {
					draft: editing.draft,
					prefilled: editing.prefilled,
					onSave: async (value) => {
						ctx.settings.model_pricing[modelId] = value;
						await ctx.saveSettings();
						editing = null;
						render();
					},
					onCancel: () => {
						editing = null;
						render();
					},
				});
				continue;
			}
			if (!entry) continue;
			row.addButton((btn) =>
				btn.setButtonText("Edit").onClick(() => {
					editing = { modelId, draft: draftFromPricing(entry), prefilled: false, isNew: false };
					render();
				})
			).addButton((btn) =>
				btn
					.setButtonText("Remove")
					.setWarning()
					.onClick(async () => {
						delete ctx.settings.model_pricing[modelId];
						await ctx.saveSettings();
						if (editing?.modelId === modelId) editing = null;
						render();
					})
			);
		}
	};
	render();

	let newModelId = "";
	let modelInput: TextComponent | undefined;
	new Setting(containerEl)
		.setName("Add model pricing")
		.setDesc("Enter the model ID exactly as it appears in the model list. Known models start from Notor's built-in prices.")
		.addText((text) => {
			text.setPlaceholder("Model ID").onChange((v) => {
				newModelId = v.trim();
			});
			text.inputEl.addClass("notor-input-w-160");
			modelInput = text;
		})
		.addButton((btn) =>
			btn.setButtonText("Add").onClick(() => {
				if (!newModelId) {
					new Notice("Model ID is required.");
					return;
				}
				const existing = ctx.settings.model_pricing[newModelId];
				const bundled = getBundledPricing(newModelId);
				editing = existing
					? { modelId: newModelId, draft: draftFromPricing(existing), prefilled: false, isNew: false }
					: {
						modelId: newModelId,
						draft: bundled ? draftFromPricing(pricingFromSchedule(bundled)) : emptyDraft(),
						prefilled: bundled !== null,
						isNew: true,
					};
				newModelId = "";
				modelInput?.setValue("");
				render();
			})
		);
}
