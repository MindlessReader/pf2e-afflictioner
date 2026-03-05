# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

PF2e Afflictioner is a Foundry VTT module that automates affliction (poison/disease/curse) management for Pathfinder 2e. It tracks stages, onset timers, saving throws, treatments, and integrates with PF2e rules including feat automation (Blowgun Poisoner, Pernicious Poison, Vishkanya ancestry, etc.).

**Runtime requirements:** FoundryVTT v13+, PF2e system v7.0.0+, lib-wrapper, socketlib.

## Commands

```bash
npm test                  # Run tests (Jest, jsdom, 50% max workers)
npm run test:watch        # Watch mode
npm run test:coverage     # With coverage report
npm run lint              # ESLint
npm run lint:fix          # ESLint auto-fix
npm run format            # Prettier format
npm run format:check      # Prettier check
```

There is **no build step** — this is a pure ES module Foundry VTT module loaded directly by the runtime. The entry point is `scripts/main.js` declared in `module.json`.

Node 20.19.4 is pinned via Volta. Husky pre-commit and pre-push hooks run `npm run lint`.

## Architecture

### Layered structure under `scripts/`

- **Entry:** `main.js` — Registers settings, hooks, API, and socket service on Foundry `init`/`ready` hooks.
- **API:** `api.js` — `Pf2eAfflictionerApi` class, exposed at `game.modules.get('pf2e-afflictioner').api`.
- **Hooks** (`hooks/`) — Foundry event handlers registered in `registration.js`. Listens to `pf2e.rollDamage`, `createChatMessage`, combat turn/round, `updateWorldTime`, token HUD, etc.
- **Services** (`services/`) — Business logic. Key services:
  - `AfflictionService` — Core lifecycle: saves, stage progression, timers.
  - `AfflictionParser` — Parses PF2e item HTML descriptions into structured affliction data.
  - `AfflictionEffectBuilder` — Converts stage effects into conditions/damage.
  - `SocketService` — Wraps socketlib for GM↔Player communication.
  - `FeatsService` — Auto-detects and applies feat mechanics.
  - `WeaponCoatingService`, `VishkanyaService`, `TreatmentService`, `CounteractService` — Domain-specific logic.
- **Stores** (`stores/`) — Data persistence via Foundry flags/settings:
  - `AfflictionStore` — Token flags (`token.document.getFlag('pf2e-afflictioner', 'afflictions')`).
  - `AfflictionDefinitionStore` — World settings for GM-edited affliction definitions.
  - `WeaponCoatingStore` — Actor flags for weapon coatings.
- **Managers** (`managers/`) — UI dialogs using Foundry ApplicationV2 + Handlebars templates from `templates/`.
- **Handlers** (`handlers/`) — Chat message button click handlers (save rolls, treatments, counteract, etc.).
- **Locales** (`locales/`) — Parser localization for English (`parser-locale-en.js`) and Chinese (`parser-locale-zh.js`).

### Key patterns

- **GM-only operations:** Flag writes and affliction mutations require `game.user.isGM`. Non-GM clients delegate via `SocketService`.
- **Timer system:** In-combat uses `combat.round`/`combatant.initiative`; out-of-combat uses `game.time.worldTime` (seconds). Onset, save intervals, and effect intervals are tracked separately.
- **Affliction data** is stored as an array of objects on token flags with fields: `id`, `name`, `type`, `dc`, `stages[]`, `currentStage`, `onset`, `inOnset`, `nextSaveRound`, `nextSaveTimestamp`, `isVirulent`, etc.

## Code Style

- Prettier: 100 char width, 2-space indent, single quotes, trailing commas, semicolons.
- ESLint flat config (`eslint.config.mjs`) with Foundry VTT globals declared as readonly.
- `no-unused-vars` is currently relaxed to `off` for `scripts/` and tests.

## Testing

- Jest with jsdom environment. Setup file: `tests/setup.js`.
- Path alias: `@/` maps to `scripts/`.
- Coverage thresholds enforced for `scripts/stores/` (75%+ lines/branches, 95% functions) and `scripts/utils.js` (30-50%).
- Global thresholds are minimal (~2%) — coverage is being built up incrementally.

## Localization

- UI strings in `lang/en.json` and `lang/cn.json`, referenced as `game.i18n.localize('pf2e-afflictioner.key')`.
- Parser keyword localization in `scripts/locales/` — separate from UI strings, used by `AfflictionParser` to recognize affliction text in different languages.
