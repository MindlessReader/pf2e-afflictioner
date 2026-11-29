// Ways other modules extend the poison loadout (pf2e-mythic-homebrew's Magnum Opus uses all of
// them), through game.modules.get('pf2e-afflictioner').api.loadout.
//
// Dose kinds: a module can split a formula's batch into kinds of dose, each planned and placed
// like a formula of its own. The regular doses keep the formula's uuid; another kind's key is the
// uuid plus a suffix starting with '#' (`<uuid>#mythic`). One provider at a time:
//   split(actor, formulas) -> the formulas with each split batch as its regular part (marked
//     kindSplit) and a formula per other kind with doses ({ ...formula, uuid: key, baseUuid,
//     kind: suffix, name, quantity })
//   itemKind(item) -> the suffix of the kind of dose an item is ('' for a regular one)
//   canPair(keyA, keyB) -> why two kinds can't make a Double Poison together, or null
//   pairable(item, keyA, keyB) -> whether an item may go into that Double Poison (default true)
//   decorateRow({ actor, row, keys, section, pair, available, plan, totals, formulas }) -> add the
//     kind's controls to an Advanced Alchemy row of doses (keys: the doses that change together;
//     totals: batch size by formula uuid; formulas: the prepared formulas by uuid, with their item)
//   resize(actor, changes) -> async; doses of kinds are made or dropped as items of their own
//     (changes: [{ key, delta, total }], total being the batch's new size): keep the kinds' counts
//     in step, or return false (after saying why) to refuse, in which case nothing changes
//
// Daily crafting steps, run by Perform Daily Crafting and the loadout's Apply now:
//   { id, needed(actor), before(actor, { crafted }), after(actor, context) }
//   before runs ahead of crafting (crafted false) or of Apply now (crafted true) and returns the
//   context its after gets, or null to cancel; after runs once today's items exist, inside the
//   loadout's batched write, before the loadout is sorted.

const KIND_SEPARATOR = '#';
const state = { doseKinds: null, dailySteps: [] };

export function baseUuidOf(key) {
  return String(key ?? '').split(KIND_SEPARATOR)[0];
}

export function doseKindOf(key) {
  const text = String(key ?? '');
  return text.slice(baseUuidOf(text).length);
}

export const LoadoutExtensions = {
  get doseKinds() {
    return state.doseKinds;
  },

  get dailySteps() {
    return state.dailySteps;
  },

  registerDoseKinds(provider) {
    state.doseKinds = provider ?? null;
  },

  registerDailyStep(step) {
    if (!step?.id) return;
    state.dailySteps = [...state.dailySteps.filter(s => s.id !== step.id), step];
  },

  /** For tests: forget every registration. */
  reset() {
    state.doseKinds = null;
    state.dailySteps = [];
  },
};
