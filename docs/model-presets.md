# Model presets

Model presets let you create named aliases — like `tiny`, `small`, `medium`, and `large` — that each map to a specific provider and model. Instead of managing separate provider and model dropdowns, you select a single preset and Notor resolves the rest.

## Default presets

Notor ships with four built-in preset names, all unconfigured:

| Preset | Purpose (suggested) |
|--------|---------------------|
| `tiny` | Cheapest/fastest model for simple tasks |
| `small` | Lightweight model for short interactions |
| `medium` | General-purpose model (default for new conversations) |
| `large` | Most capable model for complex tasks |

These names are suggestions — you can rename them, delete all but the default, or add custom presets with any name you like.

## Configuring presets

Open **Settings → Notor → Models**. Each preset appears as a row with:

- **Name** — editable text field (must be unique across presets)
- **Provider** dropdown — lists only enabled and configured providers
- **Model** dropdown — populated from the selected provider's model list. Extended context (1M) variants appear with an `(1M)` suffix. Models whose 1M window is the default — Claude Opus 5.5, Sonnet 5.5, Fable 5.1 and Fable 5.2, plus new Claude Sonnet, Opus and Fable models that Notor doesn't recognize yet — have no separate `(1M)` variant (see [How Notor determines a model's context window](context.md#how-notor-determines-a-models-context-window)).
- **Prompt caching** dropdown (Claude models on Bedrock and Anthropic only) — **Use provider setting** (the default), **5 minutes**, **1 hour** or **Off**. Overrides the provider's [prompt caching](context.md#prompt-caching) setting for chats, workflows and sub-agents that use this preset; for example, turn it off for a preset that runs one-shot background tasks, where nothing reads the cache back. Changes apply to the next request, including in conversations already using the preset.
- **Reorder** buttons (↑ ↓) — controls display order in the chat panel dropdown
- **Delete** button — removes the preset (disabled for the current default preset)

**Default preset selector** — a dropdown at the top of the section. The selected preset is used for all new conversations. Only presets with both a provider and model assigned appear as options.

**Add preset** — click the button to create a new unconfigured preset. It receives an auto-generated name (`preset-1`, etc.) that you can rename immediately.

### Migration from pre-preset installations

When upgrading an existing Notor installation, the four default presets are auto-initialized and the `medium` preset is configured from your current active provider and model. No manual reconfiguration is needed — existing conversations continue working.

## Using presets in the chat panel

Click the gear icon in the chat panel header to open the settings popover. The **Model Preset** dropdown shows:

- All configured presets with provider and model details in lighter text
- Unconfigured presets greyed out and marked "(Not configured)"
- A separator
- **Custom...** — reveals the legacy provider and model dropdowns for one-off selections

Selecting a preset sets the provider and model for subsequent messages. The current preset is marked with a checkmark.

Quick settings changes are scoped to the chat panel and its conversation:

- A notice confirms the switch, e.g. **Model: AWS Bedrock · global.anthropic.claude-opus-4-8 · 1M (large)**.
- Switching while a response is in progress applies from the next model call (the next tool round) — the notice adds "applies from next step".
- The choice is saved to the conversation immediately. Reopening the conversation restores exactly what it recorded, even if the preset's definition has changed since; the preset's current definition is only used if the recorded provider is no longer configured.
- Global defaults — the default provider and each provider's default model — change only from **Settings → Notor**. Other open chat panels are unaffected.
- A new chat in the same panel starts with the panel's current selection; a newly opened panel starts from the defaults.

### Custom escape hatch

Select **Custom...** to bypass presets entirely and pick a provider and model directly. Custom selections are not saved as a preset — the conversation stores `preset_name: null` and falls back to the concrete provider and model.

## Extended thinking

Extended thinking lets supported models reason internally before producing a response, improving accuracy on complex tasks.

### Configuration

Thinking level is a per-preset setting. Open **Settings → Notor → Models**, select a preset, and choose a thinking level:

| Level | Description |
|-------|-------------|
| Off | Thinking disabled (default) |
| Low | Light reasoning (Anthropic: 1,024 token budget) |
| Medium | Moderate reasoning (Anthropic: 4,096 token budget) |
| High | Deep reasoning (Anthropic: 16,384 token budget) |
| Custom | Enter a specific token budget |

A **Thinking level** dropdown also appears in the chat panel's quick settings popover for models that support thinking, allowing per-conversation adjustment without changing the preset.

### Provider behavior

- **Anthropic** — maps to `budget_tokens`. Models that support adaptive thinking use it automatically when a named level is selected.
- **OpenAI** — maps to `reasoning_effort` (low/medium/high) for o-series models.
- **AWS Bedrock** — passes through as `additionalModelRequestFields` for Anthropic-on-Bedrock.

Temperature is automatically disabled when thinking is active (Anthropic API requirement).

### Display

Thinking content is rendered in the chat panel as smaller, muted text below the main response. In [HTML exports](export-import.md), thinking appears as collapsible `<details>` sections.

Sub-agents inherit the parent conversation's thinking level.

## Stale preset detection

If a conversation was created with a preset that has since been reconfigured (different provider or model), Notor detects the mismatch. The dropdown falls back to **Custom** and shows a notice: *"Preset 'X' has changed since this conversation was created."* The original provider and model are preserved on the conversation.

## Persona preset override

Personas can specify a preferred preset via `notor-preferred-preset` in their frontmatter. When the persona is active, the preset's provider and model are used automatically. See [personas.md](personas.md) for details and resolution priority.

## Memory preset requirements

The [knowledge memory](memory.md) feature requires the **tiny** and **large** presets to be configured. Memory sub-agents use `tiny` for search, capture, and concept resolution tasks (lightweight, fast operations), and `large` for the Dream consolidation pipeline (complex cross-session analysis). Enabling memory validates these presets and shows an error if either is missing.

## Title generation

Notor includes a built-in **Title Generation** automation that uses an LLM call to auto-generate a short descriptive title for new conversations.

**Configuration** — in **Settings → Notor → Extensions**, the Title Generation automation has:

- **Enabled** toggle (default: off)
- **Preset** selector — the model preset used for the title generation call (default: `small`)

When enabled, the automation fires once per conversation on the first user message. If the LLM call fails, the conversation keeps a truncated title from the first message as a fallback.

The title generation automation is a built-in scaffold. To customize the prompt or behavior, click **Open** in its settings row to create a vault file (`notor/automations/title-generation.md`), then edit and reload extensions.

## Voice mode shaping

[Voice mode](voice.md) runs two secondary LLM passes per turn: cleaning up the dictated transcript before it is sent, and condensing the reply into a spoken summary. **Settings → Notor → Voice → Shaping model preset** selects the preset for both; the default ("same as the conversation") uses whatever model the conversation is currently on. Pick a small, fast preset to keep the hands-free loop snappy.
