import { Notice } from "obsidian";
import type NotorPlugin from "../main";
import type { NotorChatView } from "./chat-view";
import type { ChatOrchestrator } from "../chat/orchestrator";
import type { Persona } from "../types";
import { autoApproveReasonOf } from "../chat/dispatcher";
import { conversationFilename } from "../chat/history";
import { parseOptionValue, buildOptionValue } from "../providers/model-grouping";
import { resolvePersonaOverrides } from "../personas/persona-overrides";
import { resolvePreset } from "../presets/preset-resolver";
import { describeSelection } from "../chat/model-selection";
import { extractJsonlFromHtml, reassignIds } from "../export/html-importer";
import { RenameModal } from "./rename-modal";
import { ConfirmModal } from "./confirm-modal";
import { showOsNotification, revealChatPanel } from "./os-notification";
import { logger } from "../utils/logger";

const log = logger("WireView");

/**
 * Wire a newly created chat view to the orchestrator.
 *
 * Called when the view is registered and every time the view is opened
 * (Obsidian may recreate views on workspace restore). Each panel gets
 * its own orchestrator instance (sharing infrastructure singletons).
 */
export function wireView(view: NotorChatView, orchestrator: ChatOrchestrator, plugin: NotorPlugin): void {
	const historyManager = plugin.getHistoryManager();
	const providerRegistry = plugin.getProviderRegistry();

	// Wire orchestrator ↔ view
	orchestrator.setView(view);

	// A7.3: Wire close cleanup
	const leafId = view.leaf.id;

	const updateThisView = () => view.updateActivityIndicator();

	/**
	 * Commit the FULL model selection from the orchestrator's active state to
	 * the displayed conversation (header in memory + JSONL) and to its running
	 * session, if any. All model-selection handlers (provider / model / preset /
	 * thinking / persona) call this instead of writing partial subsets.
	 * Mutate orchestrator active-state FIRST, then call this to snapshot it.
	 */
	const applyModelSelectionToHeader = (opts?: { personaName?: string | null }) =>
		orchestrator.commitModelSelection(opts);

	/**
	 * Quick Settings changes affect ONLY this panel and its conversation — never
	 * `providerRegistry` active state, `settings.active_provider` or a
	 * provider's stored default `model_id` (those change only from the settings
	 * tab). Commit, then confirm what the next LLM call will use.
	 */
	const commitAndNotify = () => {
		const { selection, running } = applyModelSelectionToHeader();
		new Notice(`Model: ${describeSelection(selection, providerRegistry)}${running ? " — applies from next step" : ""}`);
	};

	view.setOnCloseCleanup(async () => {
		view._loadConversationAbort?.abort();
		window.clearTimeout(view._loadFallbackTimeout);
		orchestrator.setView(undefined);
		view._unregisterSessionsChanged?.();
		view._unregisterPlanReview?.();
		view._unregisterPersonaChanged?.();
		view._removeActivityCallback?.();
		view._unregisterVoiceStatus?.();
		await plugin.peekVoiceManager()?.stopForLeaf(leafId);
		plugin.removeOrchestrator(leafId);
		await orchestrator.destroy();
	});

	// H-006: Wire workflow activity tracker
	const workflowActivityTracker = plugin.getWorkflowActivityTracker();
	if (workflowActivityTracker) {
		view.setWorkflowActivityTracker(workflowActivityTracker);
	}

	// Wire global session accessor
	view.setGetActiveSessions(() => plugin.getAllActiveSessions());
	view.setGetCurrentConversationId(() => view.getActiveConversationId());

	// Register this panel's indicator updater in the global set
	view._removeActivityCallback?.();
	plugin.addActivityIndicatorCallback(updateThisView);
	view._removeActivityCallback = () => plugin.removeActivityIndicatorCallback(updateThisView);

	// A3.5: Wire session-change listener
	view._unregisterSessionsChanged?.();
	view._unregisterSessionsChanged = orchestrator.onSessionsChanged(() => {
		plugin.fireActivityIndicatorCallbacks();
	});

	// H-005: Wire conversation-by-ID switching
	// (the orchestrator syncs the view's id/header on every switch)
	view.setOnSwitchToConversationById((conversationId: string) => orchestrator.switchToConversationById(conversationId));

	// Wire persona manager to view (A-013: picker + label)
	const personaManager = plugin.getPersonaManager();
	view.setPersonaManager(personaManager);

	/** Apply a persona's preferred preset/provider/model to this panel. */
	const applyPersonaModelOverrides = (persona: Persona) => {
		const resolution = resolvePersonaOverrides(
			persona,
			providerRegistry,
			plugin.settings.model_presets ?? [],
			orchestrator.getActiveProviderId(),
		);
		if (resolution) {
			orchestrator.setActiveProvider(resolution.providerId);
			orchestrator.setActiveModel(resolution.modelId, resolution.useExtendedContext, resolution.thinkingLevel);
			// A legacy provider/model override is not a preset → "Custom".
			orchestrator.setActivePresetName(resolution.presetName);
			view.clearDisplayOverrides();
		}
	};

	/** Swap in a persona for this panel's next turn and refresh the chip + inspector. */
	const setPanelPersona = (persona: Persona | null) => {
		view.updatePersonaLabel(persona);
		orchestrator.setActivePersona(persona);
		void orchestrator.refreshDisplayConfig();
	};

	// Wire persona-changed callbacks. The panel persona is per-panel, so each
	// of these updates only what *this* panel is using.
	view._unregisterPersonaChanged?.();
	const unregisterPersonaListeners = [
		personaManager.setOnPersonaChanged((persona) => {
			const panelPersonaName = orchestrator.getActivePersona()?.name ?? null;
			if (persona && persona.name === panelPersonaName) {
				setPanelPersona(persona);
			} else if (persona === null && panelPersonaName !== null) {
				setPanelPersona(null);
			}
		}),
		// A persona file changed on disk: re-pin this panel's persona to the
		// fresh copy, so a tool-config edit applies from the next turn even when
		// the panel's persona isn't the manager's active one (picked in-panel).
		personaManager.setOnPersonasRefreshed((personas) => {
			const current = orchestrator.getActivePersona();
			if (!current) return;
			const fresh = personas.find((p) => p.name === current.name);
			if (fresh && fresh !== current) setPanelPersona(fresh);
		}),
		// The startup restore finished after this panel was created: adopt the
		// restored persona unless the conversation already has one of its own.
		personaManager.setOnPersonaRestored((persona) => {
			if (orchestrator.getActivePersona()) return;
			const convManager = orchestrator.getConversationManager();
			if (convManager.getActiveConversation()?.persona_name || convManager.getMessages().length > 0) return;
			applyPersonaModelOverrides(persona);
			setPanelPersona(persona);
		}),
	];
	view._unregisterPersonaChanged = () => {
		for (const unregister of unregisterPersonaListeners) unregister();
	};


	view.setOnPersonaChange((persona) => {
		orchestrator.setActivePersona(persona);
		const before = describeSelection(orchestrator.getActiveSelection(), providerRegistry);

		if (persona) applyPersonaModelOverrides(persona);

		// A persona override may have changed provider/model/preset/thinking, so
		// commit the full selection alongside persona_name (single write path).
		const { selection, running } = applyModelSelectionToHeader({ personaName: persona?.name ?? null });
		const after = describeSelection(selection, providerRegistry);
		if (after !== before) {
			new Notice(`Model: ${after}${running ? " — applies from next step" : ""}`);
		}

		plugin.settings.active_persona = persona?.name ?? "";
		void plugin.saveData(plugin.settings);

		// The persona's tool config changes what the inspector should show
		void orchestrator.refreshDisplayConfig();
	});


	// E-012 / E-015: Wire workflow send callback
	view.setOnSendWorkflow(async (workflow, supplementaryText, attachments) => {
		await orchestrator.executeWorkflow(workflow, supplementaryText, { attachments });
	});

	// Workflow chip — deactivate: drop the workflow's tool-config overrides for
	// future turns (keep workflow_path/name for history; persona untouched).
	// Patches the in-memory conversation so the next turn's snapshot sees the
	// flag (the manager's onConversationChanged persists the header).
	view.setOnDeactivateWorkflow(() => {
		const convManager = orchestrator.getConversationManager();
		const conv = convManager.getActiveConversation();
		if (!conv) return;
		convManager.setWorkflowMetadata({ workflow_deactivated: true });
		view.updateWorkflowLabel({ ...conv, workflow_deactivated: true });
		void orchestrator.refreshDisplayConfig();
	});

	// Workflow chip — switch: apply the chosen workflow fully into the current
	// conversation (tool configs, persona, provider/model, hooks) as the next turn.
	view.setOnSwitchWorkflow(async (workflow) => {
		await orchestrator.switchWorkflow(workflow);
	});

	// E-015: Workflow discovery callback for slash-command suggest
	view.setGetWorkflows(() => plugin.getDiscoveredWorkflows());

	// Send message
	view.setOnSendMessage(async (content: string, attachments?) => {
		await orchestrator.handleUserMessage(content, attachments);
	});

	// Retry the turn that failed with the trailing (retryable) error
	view.setOnRetryLastTurn(async () => {
		await orchestrator.retryLastTurn();
	});

	// Voice mode (macOS): mic toggle + status relay for this panel
	view.setOnToggleVoice(() => {
		void plugin.getVoiceManager().toggle(orchestrator);
	});
	view._unregisterVoiceStatus?.();
	view._unregisterVoiceStatus = plugin.getVoiceManager().onStatusChange((statusLeafId, status) => {
		if (statusLeafId === leafId) view.setVoiceStatus(status);
	});
	view.setVoiceStatus(plugin.getVoiceManager().getStatus(leafId));

	// Stop response
	view.setOnStopResponse(() => {
		const displayedConvId = orchestrator.getConversationManager().getActiveConversation()?.id;
		if (displayedConvId) {
			const session = orchestrator.getActiveSession(displayedConvId);
			if (session) {
				session.abortController.abort();
				return;
			}
		}
	});

	// New conversation
	view.setOnNewConversation(() => {
		const staleTracker = plugin.getStaleTracker();
		staleTracker.clear?.();
		const vaultRuleManager = plugin.getVaultRuleManager();
		vaultRuleManager.clearAccessedNotes();

		plugin.loadSettings().then(() => {
			orchestrator.updateSettings(plugin.settings);
			plugin.updateMcpHubSettings();

			return orchestrator.newConversation();
		}).catch((e) => {
			log.error("Failed to create new conversation", { error: String(e) });
			new Notice(`Failed to create conversation: ${e instanceof Error ? e.message : String(e)}`);
		});
	});

	// Open conversation list — refresh from disk
	view.setOnOpenConversationList(() => {
		return historyManager.listConversations();
	});

	// Search conversations by query
	view.setOnSearchConversations((query: string) => {
		return historyManager.searchConversations(query);
	});

	// Switch conversation
	view.setOnSwitchConversation((filename: string) => {
		orchestrator.switchConversation(filename).then(() => {
			plugin.getStaleTracker().clear?.();
			plugin.getVaultRuleManager().clearAccessedNotes();
		}).catch((e) => {
			log.error("Failed to switch conversation", { error: String(e) });
		});
	});

	// Fork conversation at a specific message
	view.setOnForkConversation(async (messageId: string) => {
		const result = await orchestrator.forkConversation(messageId);
		if (!result) return;

		await orchestrator.switchConversation(result.filename);

		plugin.getStaleTracker().clear?.();
		plugin.getVaultRuleManager().clearAccessedNotes();

		new Notice(`Forked: ${result.conversation.title}`);
	});

	// Fork & re-run the tool at a specific message (same panel). Slices to
	// just before the tool ran (dropping its result) and re-dispatches it.
	view.setOnForkConversationRerun(async (messageId: string) => {
		const result = await orchestrator.forkConversation(messageId, "rerun");
		if (!result) return;

		await orchestrator.switchConversation(result.filename);

		plugin.getStaleTracker().clear?.();
		plugin.getVaultRuleManager().clearAccessedNotes();

		// Surface which tool is being re-run (the trailing tool_call).
		const messages = orchestrator.getConversationManager().getMessages();
		const lastCall = [...messages].reverse().find((m) => m.role === "tool_call");
		const toolName = lastCall?.tool_call?.tool_name;
		new Notice(toolName ? `Re-running ${toolName}…` : "Re-running tool…");

		// Auto-dispatch the trailing pending tool_call(s) and continue the loop.
		await orchestrator.resumePendingToolCalls();
	});

	// /btw — fork conversation to a new panel
	view.setOnForkToNewPanel(async (messageId, initialText) => {
		const messages = orchestrator.getConversationManager().getMessages();
		const forkMessageId = messageId ?? messages[messages.length - 1]?.id;
		if (!forkMessageId) return;

		const result = await orchestrator.forkConversation(forkMessageId);
		if (!result) return;

		plugin.openChatInNewTab(result.filename, false, initialText);
		new Notice(`Side conversation: ${result.conversation.title}`);
	});

	// Export conversation from history list
	view.setOnExportConversation((filename: string) => {
		historyManager.loadConversation(filename).then(({ conversation, messages }) => {
			plugin.showExportModal(conversation, messages);
		}).catch((e) => {
			log.error("Failed to load conversation for export", { error: String(e) });
			new Notice(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
		});
	});

	// Toggle favorite
	view.setOnToggleFavorite(async (filename: string) => {
		const newValue = await historyManager.toggleFavorite(filename);
		const convManager = orchestrator.getConversationManager();
		const activeConv = convManager.getActiveConversation();
		if (activeConv && filename.includes(activeConv.id)) {
			convManager.setFavorite(newValue);
			view.updateHeaderFavorite(activeConv.id, newValue);
		}
		const entries = await historyManager.listConversations();
		view.renderConversationList(
			view.isFavFilterActive() ? entries.filter((e) => e.is_favorite) : entries
		);
	});

	// Rename conversation
	view.setOnRenameConversation((filename: string, currentTitle: string) => {
		new RenameModal(
			plugin.app,
			currentTitle,
			async (newTitle: string) => {
				const { conversation } = await historyManager.loadConversation(filename);
				conversation.title = newTitle;
				await historyManager.updateConversationHeader(conversation);

				const convManager = orchestrator.getConversationManager();
				const activeConv = convManager.getActiveConversation();
				if (activeConv && activeConv.id === conversation.id) {
					convManager.setTitle(newTitle);
				} else {
					view.updateConversationTitleInList(conversation.id, newTitle);
				}
			},
		).open();
	});

	// Direct rename (inline header title editing)
	view.setOnDirectRename(async (filename: string, newTitle: string) => {
		const { conversation } = await historyManager.loadConversation(filename);
		conversation.title = newTitle;
		await historyManager.updateConversationHeader(conversation);

		const convManager = orchestrator.getConversationManager();
		const activeConv = convManager.getActiveConversation();
		if (activeConv && activeConv.id === conversation.id) {
			convManager.setTitle(newTitle);
		} else {
			view.updateConversationTitleInList(conversation.id, newTitle);
		}
	});

	// Active conversation metadata
	view.setGetActiveConversationMeta(() => {
		const conv = orchestrator.getConversationManager().getActiveConversation();
		if (!conv) return null;
		return {
			id: conv.id,
			title: conv.title ?? "Untitled",
			filename: conversationFilename(conv),
			is_favorite: !!conv.is_favorite,
		};
	});

	// Open conversation in a new tab
	view.setOnOpenInNewTab((filename: string) => {
		plugin.openChatInNewTab(filename);
	});

	// Delete conversation with confirmation
	view.setOnDeleteConversation((filename: string) => {
		const activeSessions = orchestrator.getActiveSessions();
		const streamingSession = activeSessions.find(s => filename.includes(s.conversationId));
		if (streamingSession) {
			new Notice("Cannot delete — conversation is still streaming. Stop it first.");
			return;
		}
		new ConfirmModal(
			plugin.app,
			"Delete conversation",
			"This conversation will be permanently deleted. This action cannot be undone.",
			async () => {
				const convManager = orchestrator.getConversationManager();
				const activeConv = convManager.getActiveConversation();
				await historyManager.deleteConversationFile(filename);
				const entries = await historyManager.listConversations();
				view.renderConversationList(entries);
				const nextEntry = entries[0];
				if (activeConv && nextEntry && filename.includes(activeConv.id)) {
					await orchestrator.switchConversation(nextEntry.filename);
				} else if (entries.length === 0) {
					await orchestrator.newConversation();
				}
			},
			"Delete",
			true
		).open();
	});

	// Import conversation from exported HTML
	view.setOnImportConversation(async (htmlContent: string) => {
		const extracted = extractJsonlFromHtml(htmlContent);
		if (!extracted) {
			new Notice("This HTML file does not contain embedded conversation data");
			return;
		}
		const { conversation, messages } = reassignIds(
			extracted.conversation,
			extracted.messages
		);
		try {
			const filename = await historyManager.importConversation(conversation, messages);
			await orchestrator.switchConversation(filename);
			new Notice(`Imported conversation: ${conversation.title ?? "Untitled"}`);
		} catch (e) {
			log.error("Failed to import conversation", { error: String(e) });
			new Notice(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
		}
	});

	// Plan review: while a submit_plan review is pending for the displayed
	// conversation, a typed reply resolves it as "request changes" feedback.
	const planReview = plugin.getPlanReviewController();
	const displayedConversationId = () => orchestrator.getConversationManager().getActiveConversation()?.id;
	view.setPlanReviewHooks({
		isPending: () => {
			const id = displayedConversationId();
			return !!id && planReview.hasPending(id);
		},
		interceptSend: (content) => {
			const id = displayedConversationId();
			if (!id || !planReview.hasPending(id)) return false;
			const resolved = planReview.resolve(id, { kind: "request-changes", feedback: content });
			if (resolved) new Notice("Sent as feedback on the plan");
			return resolved;
		},
	});
	view._unregisterPlanReview?.();
	view._unregisterPlanReview = planReview.onChange(() => view.refreshPlanReviewState());

	// Inline comments: persist on the conversation header. Dual-write the
	// display manager and the live session's manager (same as the mode toggle)
	// so the session's end-of-run sync doesn't clobber the field.
	view.setPendingCommentsStorage({
		load: () => orchestrator.getConversationManager().getActiveConversation()?.pending_comments ?? [],
		save: (comments) => {
			const convManager = orchestrator.getConversationManager();
			convManager.setPendingComments(comments);
			const displayedConvId = convManager.getActiveConversation()?.id;
			if (displayedConvId) {
				orchestrator.getActiveSession(displayedConvId)?.conversationManager.setPendingComments(comments);
			}
		},
	});

	// Mode toggle
	view.setOnModeToggle((mode) => {
		const convManager = orchestrator.getConversationManager();
		convManager.setMode(mode);
		const displayedConvId = convManager.getActiveConversation()?.id;
		if (displayedConvId) {
			const session = orchestrator.getActiveSession(displayedConvId);
			session?.conversationManager.setMode(mode);
		}
	});

	// Settings open
	view.setOnSettingsOpen(() => {
		(plugin.app as import("obsidian").App & {
			setting?: { open: () => void; openTabById: (id: string) => void };
		}).setting?.openTabById("notor");
	});

	// Settings deep-link
	view.setOnOpenSettingsGroup((groupTitle: string, subsection?: string) => {
		const appSetting = (plugin.app as import("obsidian").App & {
			setting?: { open: () => void; openTabById: (id: string) => void };
		}).setting;
		appSetting?.open();
		appSetting?.openTabById("notor");
		window.setTimeout(() => {
			plugin.scrollSettingsToGroup(groupTitle, subsection);
		}, 100);
	});

	// Provider change
	view.setOnProviderChange((providerId) => {
		// setActiveProvider picks a valid model for the new provider, so commit
		// the whole selection (not just provider_id).
		orchestrator.setActiveProvider(providerId);
		commitAndNotify();
	});

	// Model change
	view.setOnModelChange((selectedValue) => {
		const { modelId, isExtendedContext } = parseOptionValue(selectedValue);
		orchestrator.setActiveModel(modelId, isExtendedContext);
		commitAndNotify();
	});

	// Refresh models (for THIS panel's provider, not the global active one)
	view.setOnRefreshModels(async () => {
		return providerRegistry.refreshModels(orchestrator.getActiveProviderId());
	});

	// Available providers
	view.setGetAvailableProviders(() => {
		return providerRegistry.getConfiguredIds().map((id) => {
			const config = providerRegistry.getConfig(id)!;
			return {
				id: config.id,
				type: config.type,
				displayName: config.display_name,
			};
		});
	});

	// Available models
	view.setGetAvailableModels(() => {
		const activeId = orchestrator.getActiveProviderId();
		try {
			const cached = providerRegistry.getCachedModels(activeId);
			if (cached.length > 0) {
				return cached;
			}
			// Populate the open popover once the fetch lands (non-empty only, so
			// an empty result can't re-trigger this fetch in a loop).
			providerRegistry.getModels(activeId)
				.then((models) => { if (models.length > 0) view.refreshModelList(); })
				.catch(() => {});
			const config = providerRegistry.getConfig(activeId);
			if (config?.model_id) {
				return [{ id: config.model_id, display_name: config.model_id }];
			}
			return [];
		} catch {
			return [];
		}
	});

	// Current provider
	view.setGetCurrentProvider(() => {
		return orchestrator.getActiveProviderId();
	});

	// Current model
	view.setGetCurrentModel(() => {
		const modelId = orchestrator.getActiveModelId();
		const useExtended = orchestrator.getActiveUseExtendedContext();
		return buildOptionValue(modelId, useExtended);
	});

	// Preset change
	view.setOnPresetChange((presetName, providerId, modelId, useExtendedContext) => {
		let thinkingLevel: string | null | undefined;
		if (presetName !== null) {
			const resolved = resolvePreset(presetName, plugin.settings.model_presets);
			if (!resolved) {
				log.warn("Preset not configured", { presetName });
				return;
			}
			providerId = resolved.providerId;
			modelId = resolved.modelId;
			useExtendedContext = resolved.useExtendedContext;
			thinkingLevel = resolved.thinkingLevel;
		}

		if (providerId) {
			orchestrator.setActiveProvider(providerId);
		}
		if (modelId !== undefined) {
			orchestrator.setActiveModel(modelId, useExtendedContext ?? false, thinkingLevel);
		}

		orchestrator.setActivePresetName(presetName);
		commitAndNotify();
	});

	// Available presets
	view.setGetAvailablePresets(() => {
		return plugin.settings.model_presets;
	});

	// Current preset
	view.setGetCurrentPreset(() => {
		return orchestrator.getActivePresetName();
	});

	// Thinking level
	view.setGetActiveModelId(() => {
		return orchestrator.getActiveModelId();
	});
	view.setGetActiveThinkingLevel(() => {
		return orchestrator.getActiveThinkingLevel();
	});
	view.setOnThinkingLevelChange((level) => {
		// Keeps the preset label: the header records exactly what was picked,
		// and the stored-first resolver restores this level on reopen.
		orchestrator.setActiveThinkingLevel(level);
		commitAndNotify();
	});

	// Checkpoint callbacks
	const checkpointMgr = orchestrator.getCheckpointManager();
	view.setOnListCheckpoints(async () => {
		return checkpointMgr?.listCheckpoints() ?? [];
	});

	view.setOnRestoreCheckpoint(async (checkpointId) => {
		return checkpointMgr?.restore(checkpointId) ?? false;
	});

	view.setOnGetCurrentContent(async (notePath) => {
		return checkpointMgr?.getCurrentContent(notePath) ?? null;
	});

	// Wire approval callback
	orchestrator.setApprovalCallback(async (toolCall, abortSignal?, messageId?, autoApproved?) => {
		if (autoApproved) {
			const toolCallEl = messageId
				? view.getToolCallEl(messageId) ?? view.getLastToolCallEl()
				: view.getLastToolCallEl();
			if (toolCallEl) {
				void view.renderDiffApprovalPrompt(toolCallEl, toolCall.tool_name, toolCall.parameters ?? {}, true, autoApproveReasonOf(autoApproved))
					.catch((err) => {
						// Best-effort diff card for auto-approved calls; control flow
						// already returns "approved", so just swallow + log the
						// unhandled rejection rather than letting it float.
						log.error("auto-approved renderDiffApprovalPrompt failed", {
							toolName: toolCall.tool_name,
							error: String(err),
						});
					});
			}
			return "approved";
		}

		const session = orchestrator.getActiveSessions()[0];

		const decision = await new Promise<"approved" | "rejected">((resolve) => {
			if (messageId && session) {
				session.pendingApprovals.set(messageId, {
					resolve,
					toolCallId: toolCall.id ?? "",
					messageId,
					toolName: toolCall.tool_name,
					parameters: toolCall.parameters ?? {},
				});
				session.setStatus("waiting_approval");

				// OS-level desktop notification — conversation is now blocked on
				// the user. In "coalesce" mode, fire only once per blocked episode
				// (when the first approval becomes pending) so a batch of tool calls
				// produces a single notification; in "per_call" mode, fire one per
				// call naming the tool.
				const coalesce = plugin.settings.os_notifications_coalesce_approvals === "coalesce";
				if (!coalesce) {
					showOsNotification(plugin.settings, {
						kind: "approval_required",
						title: "Notor — Approval needed",
						body: toolCall.tool_name,
						onClick: () => revealChatPanel(plugin.app, true),
					});
				} else if (session.pendingApprovals.size === 1) {
					showOsNotification(plugin.settings, {
						kind: "approval_required",
						title: "Notor — Approval needed",
						body: "One or more actions need your approval.",
						onClick: () => revealChatPanel(plugin.app, true),
					});
				}
			}

			const toolCallEl = messageId
				? view.getToolCallEl(messageId) ?? view.getLastToolCallEl()
				: view.getLastToolCallEl();
			if (toolCallEl) {
				view.renderDiffApprovalPrompt(toolCallEl, toolCall.tool_name, toolCall.parameters ?? {}, false)
					.then((result) => resolve(result))
					.catch((err) => {
						// A thrown/rejected render must never leave the approval
						// promise unsettled — that hangs the whole conversation (the
						// dispatcher awaits this decision). Fail closed: reject so the
						// model gets a clean, recoverable result.
						log.error("renderDiffApprovalPrompt failed; rejecting tool call", {
							toolName: toolCall.tool_name,
							error: String(err),
						});
						resolve("rejected");
					});
			}

			if (abortSignal) {
				// The signal also fires when the approval race settles another way
				// (an on_approval_required hook or the approval timeout), so drop the
				// now-stale prompt from this call's card.
				const dismiss = () => {
					toolCallEl?.querySelectorAll(".notor-approval-prompt").forEach((el) => el.remove());
					resolve("rejected");
				};
				if (abortSignal.aborted) { dismiss(); return; }
				abortSignal.addEventListener("abort", dismiss, { once: true });
			}
		});

		if (messageId && session) {
			session.pendingApprovals.delete(messageId);
			if (session.pendingApprovals.size === 0 && session.status === "waiting_approval") {
				session.setStatus("running");
			}
		}

		return decision;
	});

	// Wire interaction callback (follow-up questions). Unlike approval, this is
	// never raced against a timeout or hook — it always awaits explicit input.
	orchestrator.setInteractionCallback(async (request, abortSignal?, messageId?) => {
		// Requests that carry their conversation (plan-review) route to that
		// session; others fall back to the first active session.
		const session = (request.type === "plan-review" ? orchestrator.getActiveSession(request.conversationId) : undefined)
			?? orchestrator.getActiveSessions()[0];

		const toolCallEl = messageId
			? view.getToolCallEl(messageId) ?? view.getLastToolCallEl()
			: view.getLastToolCallEl();

		if (!toolCallEl) {
			throw new Error("No tool-call element available to render interaction.");
		}

		if (messageId && session) {
			session.setStatus("waiting_approval");
		}

		// OS-level desktop notification — the agent is asking a follow-up
		// question and cannot proceed until the user answers.
		const firstQuestion = request.type === "ask" ? request.questions[0]?.question : undefined;
		const notificationBody = request.type === "plan-review"
			? `Plan ready for review: ${request.title}`.slice(0, 100)
			: firstQuestion ? firstQuestion.slice(0, 100) : "The assistant needs your input.";
		showOsNotification(plugin.settings, {
			kind: "input_required",
			title: "Notor — Input needed",
			body: notificationBody,
			onClick: () => revealChatPanel(plugin.app, true),
		});

		try {
			const response = await new Promise<import("./interaction-ui").InteractionResponse>((resolve, reject) => {
				if (messageId && session) {
					session.pendingInteractions.set(messageId, { resolve, reject, request, messageId });
				}
				view.renderInteractionPrompt(toolCallEl, request, abortSignal)
					.then(resolve)
					.catch(reject);
			});
			return response;
		} finally {
			if (messageId && session) {
				session.pendingInteractions.delete(messageId);
				if (session.pendingInteractions.size === 0 && session.status === "waiting_approval") {
					session.setStatus("running");
				}
			}
		}
	});
}
