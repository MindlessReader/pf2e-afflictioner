import { MODULE_ID, DEGREE_OF_SUCCESS } from '../constants.js';
import { AfflictionParser } from './AfflictionParser.js';
import { WeaponCoatingService } from './WeaponCoatingService.js';
import { MagnumOpusService, OPUS_FLAG } from './MagnumOpusService.js';
import { FeatsService } from './FeatsService.js';
import { NihilExtraneumService } from './NihilExtraneumService.js';

// Poison Loadout: daily-prepared injury poisons are planned onto weapons from the Crafting tab.
// Each target is a 0-Bulk container on the actor; its contents are the doses on that weapon.
//   pool   - thrown weapons (shuriken); the Strike row picks which poison the next throw carries
//   coat   - a melee coating (up to two poisons, which makes a Double Poison)
//   inject - an injection weapon's loaded poison
// Plan and per-weapon state are stored as arrays/objects without uuid keys, since Foundry
// expands dotted keys in flag updates.

const PLAN_FLAG = 'poisonLoadout';
const CONTAINER_FLAG = 'loadoutContainer';
const DOUBLE_FLAG = 'doublePoison';
const SELECTION_FLAG = 'loadoutSelection';
const THROWN_FLAG = 'loadoutThrown';
const CONTAINER_IMG = 'systems/pf2e/icons/equipment/adventuring-gear/belt-pouch.webp';

export const LOADOUT_KINDS = { POOL: 'pool', COAT: 'coat', INJECT: 'inject' };

// What one Strike does to the dose it carries.
export const DOSE_EFFECT = { SPENT: 'spent', STAYS: 'stays', PENDING: 'pending' };

function traitsOf(item) {
  const traits = item?.system?.traits?.value ?? [];
  return traits instanceof Set ? Array.from(traits) : Array.isArray(traits) ? traits : [];
}

function quantityOf(item) {
  return Number(item?.system?.quantity ?? 1);
}

function clone(data) {
  return JSON.parse(JSON.stringify(data));
}

// What PF2e itself writes when an item is stowed in a container or taken out of one.
function placement(containerId) {
  return {
    'system.containerId': containerId ?? null,
    'system.equipped.carryType': containerId ? 'stowed' : 'worn',
    'system.equipped.handsHeld': 0,
    'system.equipped.inSlot': false,
  };
}

export function isInjuryPoisonItem(item) {
  const traits = traitsOf(item);
  return item?.type === 'consumable' && traits.includes('poison') && traits.includes('injury');
}

export function isShurikenWeapon(item) {
  return item?.type === 'weapon' && (item.system?.baseItem === 'shuriken' || item.system?.slug === 'shuriken');
}

function isTemporary(item) {
  return !!(item?.system?.temporary || item?.isTemporary);
}

function isRetrievableShuriken(item) {
  return isShurikenWeapon(item) && !isTemporary(item) && !traitsOf(item).includes('consumable');
}

function sourceIdOf(item) {
  return item?.sourceId ?? item?._stats?.compendiumSource ?? item?.flags?.core?.sourceId ?? null;
}

function opusOf(item) {
  return item?.flags?.[MODULE_ID]?.[OPUS_FLAG] ?? {};
}

// A batch with Magnum Opus planned on some doses is planned as up to four formulas, one per
// kind of dose: the regular doses keep the formula's uuid, the others get `<uuid>#mythic`,
// `<uuid>#prima` (Prima Materia) or `<uuid>#mythic#prima`.
const MYTHIC_TAG = '#mythic';
const PRIMA_TAG = '#prima';

export function opusKey(uuid, { mythic = false, prima = false } = {}) {
  return `${uuid}${mythic ? MYTHIC_TAG : ''}${prima ? PRIMA_TAG : ''}`;
}

export function parseOpusKey(key) {
  let base = String(key ?? '');
  const prima = base.endsWith(PRIMA_TAG);
  if (prima) base = base.slice(0, -PRIMA_TAG.length);
  const mythic = base.endsWith(MYTHIC_TAG);
  if (mythic) base = base.slice(0, -MYTHIC_TAG.length);
  return { base, mythic, prima };
}

export function mythicKey(uuid) {
  return opusKey(uuid, { mythic: true });
}

export function isMythicKey(key) {
  return parseOpusKey(key).mythic;
}

export function baseUuidOf(key) {
  return parseOpusKey(key).base;
}

/**
 * How a batch of `total` doses splits by its plan entry: the regular, mythic, Prima Materia and
 * mythic Prima Materia doses, as [{ mythic, prima, quantity }] in that order.
 */
export function opusParts(entry, total) {
  const mythic = Math.min(Math.max(0, entry?.mythic ?? 0), total);
  const regular = total - mythic;
  const prima = entry?.prima === 'mythic' ? (mythic > 0 ? 'mythic' : null)
    : entry?.prima === 'regular' ? (regular > 0 ? 'regular' : null) : null;
  return [
    { mythic: false, prima: false, quantity: regular - (prima === 'regular' ? 1 : 0) },
    { mythic: true, prima: false, quantity: mythic - (prima === 'mythic' ? 1 : 0) },
    { mythic: false, prima: true, quantity: prima === 'regular' ? 1 : 0 },
    { mythic: true, prima: true, quantity: prima === 'mythic' ? 1 : 0 },
  ];
}

/** The name a dose's Magnum Opus improvements give it, as baked into the item. */
export function opusName(name, { mythic = false, prima = false } = {}) {
  const i = game.i18n;
  let result = name;
  if (mythic) result = i.format('PF2E_AFFLICTIONER.OPUS.MYTHIC_NAME', { name: result });
  if (prima) result = i.format('PF2E_AFFLICTIONER.OPUS.PRIMA_NAME', { name: result });
  return result;
}

/**
 * Split each formula with Magnum Opus planned into its regular part (marked opusSplit, keeping
 * its uuid) and a formula per other kind of dose that has any (baseUuid, mythic, prima).
 */
export function splitOpusFormulas(formulas, plan) {
  const result = [];
  for (const formula of formulas) {
    const entry = plan.opus.find(o => o.uuid === formula.uuid);
    if (!entry) {
      result.push(formula);
      continue;
    }
    for (const part of opusParts(entry, formula.quantity)) {
      if (!part.mythic && !part.prima) {
        result.push({ ...formula, quantity: part.quantity, opusSplit: true });
      } else if (part.quantity > 0) {
        result.push({ ...formula, uuid: opusKey(formula.uuid, part), baseUuid: formula.uuid, name: opusName(formula.name, part), mythic: part.mythic, prima: part.prima, quantity: part.quantity });
      }
    }
  }
  return result;
}

export function itemMatchesFormula(item, formula) {
  if (!item || !formula) return false;
  // Once a batch is split, each kind of dose belongs to its own formula only.
  if (formula.opusSplit || formula.baseUuid) {
    const opus = MagnumOpusService.itemOpus(item);
    if (!!opus.mythicDC !== !!formula.mythic || !!opus.primaMateria !== !!formula.prima) return false;
  }
  const uuid = formula.baseUuid ?? formula.uuid;
  if (opusOf(item).formulaUuid) return opusOf(item).formulaUuid === uuid;
  const sourceId = sourceIdOf(item);
  if (sourceId && sourceId === uuid) return true;
  const name = String(item.name).trim().toLowerCase();
  return name === String(formula.name).trim().toLowerCase() || name === String(formula.item?.name ?? '').trim().toLowerCase();
}

/**
 * The dose's fate for a Strike outcome. Coatings follow the normal rules (a miss leaves the
 * poison on the weapon). A thrown weapon is gone on a miss: retrievable ones keep the poison
 * until the bandolier brings them back, consumable ones lose it.
 */
export function doseEffect(kind, retrievable, outcome) {
  const hit = outcome === DEGREE_OF_SUCCESS.SUCCESS || outcome === DEGREE_OF_SUCCESS.CRITICAL_SUCCESS;
  if (hit || outcome === DEGREE_OF_SUCCESS.CRITICAL_FAILURE) return DOSE_EFFECT.SPENT;
  if (kind === LOADOUT_KINDS.COAT) return DOSE_EFFECT.STAYS;
  return retrievable ? DOSE_EFFECT.PENDING : DOSE_EFFECT.SPENT;
}

// The stored plan says where each prepared formula goes; the dose counts come from the
// crafting quantities at the time it is applied.
//   assignments: [{ uuid, target }] - the section a formula's stack is in (a shuriken section;
//     none means crafted normally), one per formula
//   doses: [{ target, uuid }] - single doses in a coating (up to two) or injection (one)
//     section, taken off the formula's stack wherever that is
//   pairs: [{ target, a, b, saveType, count }] - in a shuriken section, `count` Double Poisons
//     each made of one dose of two formulas whose stacks are in that section (a formula can be
//     in several pairs); in a coating section, the save picked for its two doses
//   splits: [{ uuid, target, count }] - `count` single doses of a formula kept in another
//     stack section (a shuriken section, or none = not applied) than its own stack
export const SECTION_LIMITS = { coat: 2, inject: 1 };
export const NOT_APPLIED = 'none';

//   opus: [{ uuid, mythic, prima }] - Magnum Opus improvements baked into the formula's items at
//     daily crafting, a Mythic Point per dose: `mythic` of its doses at the mythic DC, and
//     Prima Materia on one dose, a regular or a mythic one (prima 'regular'|'mythic'|null);
//     each kind of dose is planned as its own formula (opusKey)
const WHOLE_BATCH = 99;

export function emptyPlan() {
  return { assignments: [], doses: [], pairs: [], splits: [], opus: [], showCraftedShuriken: false };
}

export function targetKind(key) {
  return String(key ?? '').startsWith('coat:') ? LOADOUT_KINDS.COAT
    : String(key ?? '').startsWith('inject:') ? LOADOUT_KINDS.INJECT
      : LOADOUT_KINDS.POOL;
}

export function isSingleDoseTarget(key) {
  return targetKind(key) !== LOADOUT_KINDS.POOL;
}

export function normalizePlan(plan) {
  const base = emptyPlan();
  if (!plan || typeof plan !== 'object') return base;
  const assignments = [];
  const assigned = new Set();
  const doses = [];
  const addDose = (uuid, target) => {
    if (!uuid || !target || !isSingleDoseTarget(target)) return;
    if (doses.some(d => d.target === target && baseUuidOf(d.uuid) === baseUuidOf(uuid))) return;
    if (doses.filter(d => d.target === target).length >= SECTION_LIMITS[targetKind(target)]) return;
    doses.push({ target, uuid });
  };
  const add = (uuid, target) => {
    if (!uuid || !target) return;
    if (isSingleDoseTarget(target)) return addDose(uuid, target);
    if (assigned.has(uuid)) return;
    assigned.add(uuid);
    assignments.push({ uuid, target });
  };
  const pairs = [];
  // Earlier versions kept coating/injection slots and per-assignment partners; a plan saved
  // since then has pairs, and its slots are only a leftover of the flag merge.
  const legacy = !Array.isArray(plan.pairs);
  for (const slot of legacy && Array.isArray(plan.slots) ? plan.slots : []) {
    add(slot?.a, slot?.target);
    add(slot?.b, slot?.target);
    if (slot?.a && slot?.b && slot.saveType) pairs.push({ target: slot.target, a: slot.a, b: slot.b, saveType: slot.saveType });
  }
  for (const dose of Array.isArray(plan.doses) ? plan.doses : []) addDose(dose?.uuid, dose?.target);
  for (const entry of Array.isArray(plan.assignments) ? plan.assignments : []) add(entry?.uuid, entry?.target);
  for (const entry of Array.isArray(plan.assignments) ? plan.assignments : []) {
    if (entry?.partner) pairs.push({ target: entry.target, a: entry.uuid, b: entry.partner, saveType: entry.saveType || null });
  }
  for (const pair of Array.isArray(plan.pairs) ? plan.pairs : []) {
    if (pair?.target && pair.a && pair.b) pairs.push({ target: pair.target, a: pair.a, b: pair.b, saveType: pair.saveType || null, count: pair.count });
  }
  // A pair only stands while both formulas are in its section. Shuriken pairs of the same two
  // poisons and save add up; a coating section has one pair, its save.
  const sectionOf = new Map(assignments.map(entry => [entry.uuid, entry.target]));
  // Doses split off into the stack's own section are just part of the stack again.
  const splits = [];
  for (const split of Array.isArray(plan.splits) ? plan.splits : []) {
    const count = Math.floor(Number(split?.count) || 0);
    if (!split?.uuid || !split.target || isSingleDoseTarget(split.target) || count < 1) continue;
    if ((sectionOf.get(split.uuid) ?? NOT_APPLIED) === split.target) continue;
    const same = splits.find(s => s.uuid === split.uuid && s.target === split.target);
    if (same) same.count += count;
    else splits.push({ uuid: split.uuid, target: split.target, count });
  }
  // A mythic or Prima Materia dose's Double Poison stands where its batch's stack is.
  const inSection = (uuid, target) => isSingleDoseTarget(target)
    ? doses.some(d => d.target === target && d.uuid === uuid)
    : [uuid, baseUuidOf(uuid)].some(key => sectionOf.get(key) === target || splits.some(s => s.uuid === key && s.target === target));
  const validPairs = [];
  for (const pair of pairs) {
    if (baseUuidOf(pair.a) === baseUuidOf(pair.b) || !inSection(pair.a, pair.target) || !inSection(pair.b, pair.target)) continue;
    if (isSingleDoseTarget(pair.target)) {
      if (!validPairs.some(p => p.target === pair.target)) validPairs.push({ target: pair.target, a: pair.a, b: pair.b, saveType: pair.saveType });
      continue;
    }
    const count = Math.max(1, Math.floor(Number(pair.count) || 1));
    const same = validPairs.find(p => p.target === pair.target && p.saveType === pair.saveType &&
      ((p.a === pair.a && p.b === pair.b) || (p.a === pair.b && p.b === pair.a)));
    if (same) same.count += count;
    else validPairs.push({ target: pair.target, a: pair.a, b: pair.b, saveType: pair.saveType, count });
  }
  const opus = [];
  for (const entry of Array.isArray(plan.opus) ? plan.opus : []) {
    if (!entry?.uuid || opus.some(o => o.uuid === entry.uuid)) continue;
    // Before mythic doses were counted, M made the whole batch mythic.
    const mythic = Math.max(0, Math.floor(Number(entry.mythic ?? (entry.mythicDC ? WHOLE_BATCH : 0)) || 0));
    const prima = ['regular', 'mythic'].includes(entry.prima) ? entry.prima : entry.primaMateria ? 'regular' : null;
    if (!mythic && !prima) continue;
    opus.push({ uuid: entry.uuid, mythic, prima });
  }
  return { assignments, doses, pairs: validPairs, splits, opus, showCraftedShuriken: !!plan.showCraftedShuriken };
}

/**
 * Turn the plan into dose counts for today's prepared formulas. Coating and injection sections
 * take their single doses first, from the formula's stack. In a shuriken section, each pair
 * takes one dose of both formulas per Double Poison, as far as the stacks allow, and every
 * other dose of its stacks goes on the shuriken as it is. Whatever is left stays in the
 * inventory.
 * Returns { pools, doubles, slots, uses, leftover }, where uses maps a formula uuid to
 * [{ target, kind: 'slot'|'double'|'pool', count }].
 */
export function derivePlan(plan, formulas) {
  const remaining = new Map(formulas.map(formula => [formula.uuid, formula.quantity]));
  const uses = new Map();
  const take = (uuid, count) => {
    const have = remaining.get(uuid) ?? 0;
    const got = Math.max(0, Math.min(have, count));
    remaining.set(uuid, have - got);
    return got;
  };
  const use = (uuid, target, kind, count) => {
    if (!(count > 0)) return;
    const list = uses.get(uuid) ?? [];
    list.push({ target, kind, count });
    uses.set(uuid, list);
  };

  const slots = [];
  const doseTargets = [...new Set(plan.doses.map(d => d.target))];
  for (const target of doseTargets) {
    const chosen = plan.doses.filter(d => d.target === target).map(d => d.uuid).filter(uuid => take(uuid, 1));
    for (const uuid of chosen) use(uuid, target, 'slot', 1);
    if (chosen.length) {
      const pair = plan.pairs.find(p => p.target === target);
      slots.push({ target, a: chosen[0], b: chosen[1] ?? null, saveType: pair?.saveType ?? null });
    }
  }

  // Split-off doses next, then each section's Double Poisons, then the stacks take the rest.
  const pools = [];
  for (const split of plan.splits ?? []) {
    const count = take(split.uuid, split.count);
    if (!(count > 0)) continue;
    use(split.uuid, split.target, 'split', count);
    if (split.target !== NOT_APPLIED) pools.push({ target: split.target, uuid: split.uuid, count });
  }

  const sections = new Map();
  for (const split of plan.splits ?? []) {
    if (split.target !== NOT_APPLIED && !sections.has(split.target)) sections.set(split.target, []);
  }
  for (const entry of plan.assignments) {
    if (!remaining.has(entry.uuid)) continue;
    if (!sections.has(entry.target)) sections.set(entry.target, []);
    sections.get(entry.target).push(entry.uuid);
  }
  // Every section's Double Poisons before any stack takes the rest, since a mythic or Prima
  // Materia stack's own section can be another one.
  const doubles = [];
  for (const [target] of sections) {
    for (const pair of plan.pairs.filter(p => p.target === target)) {
      const count = Math.min(pair.count ?? 1, remaining.get(pair.a) ?? 0, remaining.get(pair.b) ?? 0);
      if (!(count > 0)) continue;
      take(pair.a, count);
      take(pair.b, count);
      use(pair.a, target, 'double', count);
      use(pair.b, target, 'double', count);
      doubles.push({ id: `${target}|${pair.a}|${pair.b}|${pair.saveType}`, target, a: pair.a, b: pair.b, saveType: pair.saveType, count });
    }
  }
  for (const [target, uuids] of sections) {
    for (const uuid of uuids) {
      const count = take(uuid, Infinity);
      if (!(count > 0)) continue;
      use(uuid, target, 'pool', count);
      pools.push({ target, uuid, count });
    }
  }

  return { pools, doubles, slots, uses, leftover: remaining };
}

function setPath(target, path, value) {
  const keys = path.split('.');
  let node = target;
  for (const key of keys.slice(0, -1)) {
    if (!node[key] || typeof node[key] !== 'object') node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}

function newItemId() {
  const random = globalThis.foundry?.utils?.randomID;
  if (typeof random === 'function') return random(16);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from({ length: 16 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

/**
 * An in-memory stand-in for an owned item while a batch runs: reads see the pending changes,
 * and update/delete only record them.
 */
class LedgerItem {
  constructor(ledger, doc, source) {
    this.ledger = ledger;
    this.doc = doc;
    this.source = source ?? doc.toObject();
    // Other tags added by rule elements (Magnum Opus effects) live only in prepared data.
    this.preparedOtherTags = doc ? Array.from(doc.system?.traits?.otherTags ?? []) : null;
    this.changes = {};
    this.deleted = false;
    this.parent = ledger.actor;
  }

  get id() { return this.doc?.id ?? this.source._id; }
  get uuid() { return this.doc?.uuid ?? null; }
  get type() { return this.source.type; }
  get name() { return this.source.name; }
  get img() { return this.source.img; }
  get system() { return this.source.system; }
  get flags() { return this.source.flags ?? (this.source.flags = {}); }
  get sourceId() { return this.doc?.sourceId ?? sourceIdOf(this.source); }
  get level() { return Number(this.source.system?.level?.value ?? 0); }

  toObject() {
    return clone(this.source);
  }

  async update(changes) {
    for (const [path, value] of Object.entries(changes)) {
      setPath(this.source, path, clone(value));
      this.changes[path] = value;
    }
    return this;
  }

  async delete() {
    this.deleted = true;
  }
}

/**
 * Collects a batch of item changes and writes them in at most three calls, without a render
 * each: every single item write makes PF2e prepare the actor again and re-render its sheet.
 */
class ItemLedger {
  constructor(actor) {
    this.actor = actor;
    this.records = Array.from(actor.items ?? []).map(doc => new LedgerItem(this, doc, null));
    this.actorChanges = {};
  }

  get items() {
    return this.records.filter(record => !record.deleted);
  }

  create(data) {
    const source = clone(data);
    source._id = newItemId();
    const record = new LedgerItem(this, null, source);
    this.records.push(record);
    return record;
  }

  async flush() {
    const deletes = this.records.filter(r => r.doc && r.deleted).map(r => r.doc.id);
    const updates = this.records
      .filter(r => r.doc && !r.deleted && Object.keys(r.changes).length)
      .map(r => ({ _id: r.doc.id, ...r.changes }));
    const creates = this.records.filter(r => !r.doc && !r.deleted).map(r => r.toObject());
    const options = { render: false };
    if (deletes.length) await this.actor.deleteEmbeddedDocuments('Item', deletes, options);
    if (updates.length) await this.actor.updateEmbeddedDocuments('Item', updates, options);
    if (creates.length) await this.actor.createEmbeddedDocuments('Item', creates, { ...options, keepId: true });
    if (Object.keys(this.actorChanges).length) await this.actor.update(this.actorChanges, options);
    const wrote = deletes.length + updates.length + creates.length + Object.keys(this.actorChanges).length;
    if (wrote && this.actor.sheet?.rendered) this.actor.sheet.render(false);
    return { deletes: deletes.length, updates: updates.length, creates: creates.length };
  }
}

export class PoisonLoadoutService {
  // ---------- batching ----------

  static _ledgers = new Map();

  /** The actor's items, as the running batch sees them. */
  static _items(actor) {
    const ledger = this._ledgers.get(actor);
    return ledger ? ledger.items : Array.from(actor?.items ?? []);
  }

  static async _create(actor, data) {
    const ledger = this._ledgers.get(actor);
    if (ledger) return ledger.create(data);
    const [created] = await actor.createEmbeddedDocuments('Item', [data]);
    return created;
  }

  static async _updateActor(actor, changes) {
    const ledger = this._ledgers.get(actor);
    if (ledger) Object.assign(ledger.actorChanges, changes);
    else await actor.update(changes);
  }

  /** Run `fn` with the actor's item changes collected and written together at the end. */
  static async batch(actor, fn) {
    if (this._ledgers.has(actor)) return fn();
    const ledger = new ItemLedger(actor);
    this._ledgers.set(actor, ledger);
    let result;
    try {
      result = await fn();
    } finally {
      this._ledgers.delete(actor);
    }
    await ledger.flush();
    return result;
  }

  // ---------- plan ----------

  static getPlan(actor) {
    return normalizePlan(actor?.getFlag?.(MODULE_ID, PLAN_FLAG));
  }

  static async savePlan(actor, plan) {
    // Flag updates merge into the stored object, so the earlier layout's slots key is cleared
    // explicitly; arrays are replaced whole.
    await actor.setFlag(MODULE_ID, PLAN_FLAG, { ...normalizePlan(plan), slots: null });
  }

  static hasPlan(actor) {
    const plan = this.getPlan(actor);
    return plan.assignments.length > 0 || plan.doses.length > 0;
  }

  /** Injury poisons and shuriken prepared in daily-prep crafting abilities, summed by formula. */
  static async getPreparedFormulas(actor) {
    const poisons = new Map();
    const shuriken = new Map();
    const abilities = Array.from(actor?.crafting?.abilities?.values?.() ?? actor?.crafting?.abilities ?? []);
    for (const ability of abilities) {
      if (!ability?.isDailyPrep) continue;
      const prepared = await ability.getPreparedCraftingFormulas();
      for (const formula of prepared) {
        const item = formula.item;
        const bucket = isInjuryPoisonItem(item) ? poisons : isShurikenWeapon(item) ? shuriken : null;
        if (!bucket) continue;
        const existing = bucket.get(formula.uuid);
        if (existing) {
          existing.quantity += formula.quantity;
        } else {
          bucket.set(formula.uuid, {
            uuid: formula.uuid,
            name: item.name,
            img: item.img,
            level: Number(item.level ?? item.system?.level?.value ?? 0),
            saveType: AfflictionParser.parseFromItem(item)?.saveType || 'fortitude',
            quantity: formula.quantity,
            item,
          });
        }
      }
    }
    let list = Array.from(poisons.values());
    if (MagnumOpusService.hasMagnumOpus(actor)) list = splitOpusFormulas(list, this.getPlan(actor));
    return { poisons: list, shuriken: Array.from(shuriken.values()) };
  }

  /** The weapons poisons can be planned onto. */
  static getTargets(actor, plan, craftedShuriken = []) {
    const targets = [];
    const i = game.i18n;
    const weapons = actor?.itemTypes?.weapon ?? [];

    for (const weapon of weapons) {
      if (!WeaponCoatingService._isInjectionWeapon(weapon)) continue;
      targets.push({
        key: `coat:${weapon.id}`,
        kind: LOADOUT_KINDS.COAT,
        weaponId: weapon.id,
        weaponName: weapon.name,
        label: i.format('PF2E_AFFLICTIONER.LOADOUT.TARGET_COAT', { weaponName: weapon.name }),
        retrievable: false,
      });
      targets.push({
        key: `inject:${weapon.id}`,
        kind: LOADOUT_KINDS.INJECT,
        weaponId: weapon.id,
        weaponName: weapon.name,
        label: i.format('PF2E_AFFLICTIONER.LOADOUT.TARGET_INJECT', { weaponName: weapon.name }),
        retrievable: false,
      });
    }

    for (const weapon of weapons) {
      if (!isRetrievableShuriken(weapon)) continue;
      targets.push({
        key: `pool:${weapon.id}`,
        kind: LOADOUT_KINDS.POOL,
        weaponId: weapon.id,
        weaponName: weapon.name,
        label: weapon.name,
        retrievable: true,
      });
    }

    // Shuriken crafted today get new item ids every day, so their targets follow the formula
    // and match the crafted weapon by name.
    const planned = new Set(plan.assignments.map(entry => entry.target));
    for (const formula of craftedShuriken) {
      const key = `crafted:${formula.uuid}`;
      if (!plan.showCraftedShuriken && !planned.has(key)) continue;
      targets.push({
        key,
        kind: LOADOUT_KINDS.POOL,
        weaponId: null,
        weaponName: formula.name,
        label: formula.name,
        retrievable: false,
        crafted: true,
      });
    }

    return targets;
  }

  // ---------- containers ----------

  static getContainers(actor) {
    return this._items(actor).filter(item => item.type === 'backpack' && item.flags?.[MODULE_ID]?.[CONTAINER_FLAG]);
  }

  static getContainer(actor, key) {
    return this.getContainers(actor).find(item => item.flags[MODULE_ID][CONTAINER_FLAG].key === key) ?? null;
  }

  static getContainerContents(actor, container) {
    if (!container) return [];
    return this._items(actor).filter(item => item.system?.containerId === container.id);
  }

  static async ensureContainer(actor, target) {
    const existing = this.getContainer(actor, target.key);
    if (existing) return existing;
    return this._create(actor, {
      type: 'backpack',
      name: game.i18n.format('PF2E_AFFLICTIONER.LOADOUT.CONTAINER_NAME', { target: target.label }),
      img: CONTAINER_IMG,
      system: {
        quantity: 1,
        stowing: true,
        bulk: { value: 0, heldOrStowed: 0, capacity: 10, ignored: 10 },
        equipped: { carryType: 'worn' },
        usage: { value: 'worn' },
      },
      flags: {
        [MODULE_ID]: {
          [CONTAINER_FLAG]: {
            key: target.key,
            kind: target.kind,
            weaponId: target.weaponId,
            weaponName: target.weaponName,
            retrievable: !!target.retrievable,
            crafted: !!target.crafted,
          },
        },
      },
    });
  }

  /** The loadout container of a kind that holds poisons for this weapon. */
  static getContainerForWeapon(actor, weapon, kind) {
    if (!weapon) return null;
    return this.getContainers(actor).find(container => {
      const data = container.flags[MODULE_ID][CONTAINER_FLAG];
      if (data.kind !== kind) return false;
      if (data.weaponId) return data.weaponId === weapon.id;
      return data.crafted && isTemporary(weapon) &&
        String(data.weaponName).trim().toLowerCase() === String(weapon.name).trim().toLowerCase();
    }) ?? null;
  }

  // ---------- items ----------

  static isDoublePoisonItem(item) {
    return !!item?.flags?.[MODULE_ID]?.[DOUBLE_FLAG];
  }

  static getItemAffliction(actor, item) {
    const double = item?.flags?.[MODULE_ID]?.[DOUBLE_FLAG];
    if (double?.afflictionData) return clone(double.afflictionData);
    const data = AfflictionParser.parseFromItem(item);
    return data ? WeaponCoatingService._withOriginActor(actor, data) : null;
  }

  static _sameDose(a, b) {
    if (!a || !b) return false;
    if (this.isDoublePoisonItem(a) !== this.isDoublePoisonItem(b)) return false;
    if (this.isDoublePoisonItem(a)) {
      const da = a.flags[MODULE_ID][DOUBLE_FLAG];
      const db = b.flags[MODULE_ID][DOUBLE_FLAG];
      return da.key === db.key;
    }
    const opusA = opusOf(a);
    const opusB = opusOf(b);
    return a.name === b.name && !!isTemporary(a) === !!isTemporary(b) &&
      (opusA.mythicDC || null) === (opusB.mythicDC || null) && !!opusA.primaMateria === !!opusB.primaMateria;
  }

  static _itemSource(item, quantity) {
    const source = typeof item.toObject === 'function' ? item.toObject() : clone(item);
    delete source._id;
    source.system = { ...(source.system ?? {}), quantity };
    // Magnum Opus effects tag one item by id; a split-off copy keeps their result as flags.
    return item.toObject ? MagnumOpusService.bakeTagsIntoSource(item, source) : source;
  }

  /** Put `quantity` doses described by `source` into a container, stacking onto a matching dose. */
  static async addDoses(actor, source, quantity, containerId) {
    if (!(quantity > 0)) return;
    const stack = this._items(actor).find(item =>
      item.system?.containerId === (containerId ?? null) &&
      this._sameDose(item, source)
    );
    if (stack) {
      await stack.update({ 'system.quantity': quantityOf(stack) + quantity });
      return;
    }
    const data = clone(source);
    delete data._id;
    data.system = {
      ...(data.system ?? {}),
      quantity,
      containerId: containerId ?? null,
      equipped: { ...(data.system?.equipped ?? {}), carryType: containerId ? 'stowed' : 'worn', handsHeld: 0, inSlot: false },
    };
    await this._create(actor, data);
  }

  /** Take doses off an item stack, deleting it when empty. */
  static async removeDoses(item, quantity = 1) {
    const remaining = quantityOf(item) - quantity;
    if (remaining > 0) await item.update({ 'system.quantity': remaining });
    else await item.delete();
  }

  static async moveDoses(actor, item, quantity, containerId) {
    if (!(quantity > 0)) return;
    if (quantity >= quantityOf(item)) {
      const stack = this._items(actor).find(other =>
        other !== item && other.system?.containerId === (containerId ?? null) && this._sameDose(other, item)
      );
      if (stack) {
        await stack.update({ 'system.quantity': quantityOf(stack) + quantityOf(item) });
        await item.delete();
      } else {
        await item.update(placement(containerId));
      }
      return;
    }
    const source = this._itemSource(item, quantity);
    await this.removeDoses(item, quantity);
    await this.addDoses(actor, source, quantity, containerId);
  }

  static _doubleKey(first, second, saveType) {
    return [first.name, second.name, saveType].join('|');
  }

  /** Checks Double Poison's requirements for two poison items or formulas. */
  static doublePoisonProblem(actor, first, second) {
    if (!WeaponCoatingService._canUseDoublePoison(actor)) return 'NO_FEAT';
    const maxLevel = Number(actor?.system?.details?.level?.value ?? actor?.level) - 2;
    for (const poison of [first, second]) {
      const level = Number(poison?.level ?? poison?.system?.level?.value ?? 0);
      if (!WeaponCoatingService._isPoisonLowEnoughForDoublePoison(actor, { level })) {
        return { key: 'LEVEL_TOO_HIGH', name: poison.name, level, maxLevel };
      }
    }
    return null;
  }

  /** Combine one dose of each item into a Double Poison dose inside the container. */
  static async createDoubleDose(actor, first, second, saveType, containerId, count = 1) {
    const firstData = this.getItemAffliction(actor, first);
    const secondData = this.getItemAffliction(actor, second);
    if (!firstData || !secondData) return false;
    const resolvedSave = saveType || firstData.saveType || 'fortitude';
    const afflictionData = WeaponCoatingService._buildDoublePoisonAffliction(firstData, secondData, resolvedSave);
    const traits = Array.from(new Set([...traitsOf(first), ...traitsOf(second)]));
    const level = Math.max(Number(first.level ?? first.system?.level?.value ?? 0), Number(second.level ?? second.system?.level?.value ?? 0));
    const source = {
      type: 'consumable',
      name: afflictionData.name,
      img: first.img,
      system: {
        category: 'poison',
        level: { value: level },
        traits: { value: traits, rarity: 'common' },
        temporary: isTemporary(first) || isTemporary(second),
        description: {
          value: `<p>${game.i18n.format('PF2E_AFFLICTIONER.LOADOUT.DOUBLE_DESCRIPTION', {
            first: first.name,
            second: second.name,
          })}</p>${first.system?.description?.value ?? ''}<hr>${second.system?.description?.value ?? ''}`,
        },
        bulk: { value: 0 },
        price: { value: {} },
      },
      flags: {
        [MODULE_ID]: {
          [DOUBLE_FLAG]: {
            key: this._doubleKey(first, second, resolvedSave),
            saveType: resolvedSave,
            afflictionData,
            components: [this._itemSource(first, 1), this._itemSource(second, 1)],
          },
        },
      },
    };
    await this.removeDoses(first, count);
    await this.removeDoses(second, count);
    await this.addDoses(actor, source, count, containerId);
    return true;
  }

  /** Turn Double Poison doses back into their two poisons, in the same container. */
  static async splitDoubleDose(actor, item, containerId = item.system?.containerId ?? null) {
    const double = item.flags?.[MODULE_ID]?.[DOUBLE_FLAG];
    if (!double) return;
    const count = quantityOf(item);
    await item.delete();
    for (const component of double.components ?? []) await this.addDoses(actor, component, count, containerId);
  }

  // ---------- daily crafting ----------

  /** Whether daily crafting has anything to do for this actor beyond PF2e's own work. */
  static needsDailyWork(actor) {
    return this.hasPlan(actor) || this.hasOpus(actor) || FeatsService.hasFeat(actor, 'powerful-alchemy');
  }

  /**
   * Everything after Perform Daily Crafting, written to the actor in one batch: Powerful
   * Alchemy and Magnum Opus baked into the new items, then the loadout sorted.
   */
  static async prepareDaily(actor, { sweet = 0 } = {}) {
    return this.batch(actor, async () => {
      await this.bakePowerfulAlchemy(actor);
      await this.bakeOpus(actor, { sweet });
      if (this.hasPlan(actor)) await this.reconcile(actor);
    });
  }

  /**
   * Powerful Alchemy: today's infused alchemical items show and use the class DC where their
   * printed save DC is lower. Free, and the exposure check (FeatModifierService) still covers
   * items made some other way.
   */
  static async bakePowerfulAlchemy(actor) {
    if (!FeatsService.hasFeat(actor, 'powerful-alchemy')) return 0;
    const classDC = MagnumOpusService.classDC(actor);
    if (classDC === null) return 0;
    let changed = 0;
    for (const item of this._items(actor)) {
      const traits = traitsOf(item);
      if (!isTemporary(item) || this.isDoublePoisonItem(item)) continue;
      if (!traits.includes('infused') || !traits.includes('alchemical') || !MagnumOpusService.hasSave(item)) continue;
      const description = item.system?.description?.value ?? '';
      const raised = MagnumOpusService.rewriteDescriptionDC(description, classDC);
      if (raised === description) continue;
      await item.update({ 'system.description.value': raised });
      changed += 1;
    }
    return changed;
  }

  // ---------- Magnum Opus at daily crafting ----------

  static hasOpus(actor) {
    return this.getPlan(actor).opus.length > 0;
  }

  /**
   * The Mythic Points bakeOpus would spend: { mythic, prima, total, points }. Before daily
   * crafting (`crafted` false) every planned dose counts, since yesterday's items expire;
   * afterwards only what is not baked into today's items yet.
   */
  static async opusCost(actor, { crafted = false } = {}) {
    const plan = this.getPlan(actor);
    const cost = { mythic: 0, prima: 0, total: 0, points: MagnumOpusService.mythicPoints(actor) };
    if (!plan.opus.length || !MagnumOpusService.hasMagnumOpus(actor)) return cost;
    const formulas = await this._preparedItemsByUuid(actor);
    const isMythic = item => !!MagnumOpusService.itemOpus(item).mythicDC;
    const itemsOf = uuid => this._items(actor).filter(item => isTemporary(item) && !this.isDoublePoisonItem(item) &&
      item.type !== 'backpack' && itemMatchesFormula(item, formulas.get(uuid)) && quantityOf(item) > 0);

    if (Number.isFinite(MagnumOpusService.mythicClassDC(actor)) && MagnumOpusService.canMythicDC(actor)) {
      for (const entry of plan.opus.filter(o => o.mythic > 0)) {
        const formula = formulas.get(entry.uuid);
        if (!formula || !MagnumOpusService.hasSave(formula.item)) continue;
        if (!crafted) {
          cost.mythic += Math.min(entry.mythic, formula.quantity);
          continue;
        }
        const items = itemsOf(entry.uuid);
        const have = items.filter(isMythic).reduce((sum, item) => sum + quantityOf(item), 0);
        const total = items.filter(item => isMythic(item) || !opusOf(item).primaMateria).reduce((sum, item) => sum + quantityOf(item), 0);
        cost.mythic += Math.max(0, Math.min(entry.mythic, total) - have);
      }
    }

    const limit = MagnumOpusService.primaMateriaLimit(actor);
    let active = crafted ? this._items(actor).filter(item => isTemporary(item) && MagnumOpusService.itemOpus(item).primaMateria).length : 0;
    for (const entry of plan.opus.filter(o => o.prima)) {
      if (!formulas.has(entry.uuid) || active >= limit) continue;
      if (crafted && (!itemsOf(entry.uuid).length || itemsOf(entry.uuid).some(item => opusOf(item).primaMateria))) continue;
      cost.prima += 1;
      active += 1;
    }
    cost.total = cost.mythic + cost.prima;
    return cost;
  }

  /**
   * Bake the plan's Magnum Opus toggles into today's crafted items, a Mythic Point each:
   * Mythic Powerful Alchemy sets the formula's whole batch to the mythic class DC; Prima
   * Materia goes on one dose, split off and named for it, up to the albedo/rubedo limit.
   * Items already baked are left alone, so running it again charges nothing.
   */
  static async bakeOpus(actor, { sweet = 0 } = {}) {
    const plan = this.getPlan(actor);
    if (!plan.opus.length) return [];
    const { poisons } = await this.getPreparedFormulas(actor);
    const formulas = await this._preparedItemsByUuid(actor);
    const i = game.i18n;
    const done = [];
    const startPoints = MagnumOpusService.mythicPoints(actor);
    let points = startPoints;
    // Sweet Quintessence, `sweet` times as the confirmation said: drunk when one point is left,
    // it turns that point into its restored points.
    let sweetLeft = sweet;
    const drinks = [];
    const spend = async () => {
      if (points === 1 && sweetLeft > 0) {
        sweetLeft -= 1;
        drinks.push(await MagnumOpusService.drinkSweetQuintessence(actor));
        points += MagnumOpusService.sweetQuintessenceRestores(actor) - 1;
      }
      if (points < 1) return false;
      points -= 1;
      await this._updateActor(actor, { 'system.resources.mythicPoints.value': points });
      return true;
    };
    const isMythic = item => !!MagnumOpusService.itemOpus(item).mythicDC;
    const itemsOf = uuid => {
      const formula = formulas.get(uuid) ?? poisons.find(f => f.uuid === uuid);
      return this._items(actor).filter(item => isTemporary(item) && !this.isDoublePoisonItem(item) &&
        item.type !== 'backpack' && itemMatchesFormula(item, formula) && quantityOf(item) > 0);
    };

    // Mythic Powerful Alchemy: split the planned number of doses off the batch into a mythic
    // stack, loose doses first, one Mythic Point per dose.
    const mythicDC = MagnumOpusService.mythicClassDC(actor);
    for (const entry of plan.opus.filter(o => o.mythic > 0)) {
      if (!Number.isFinite(mythicDC)) break;
      const items = itemsOf(entry.uuid);
      const regular = items.filter(item => !isMythic(item) && !opusOf(item).primaMateria)
        .sort((a, b) => (a.system?.containerId ? 1 : 0) - (b.system?.containerId ? 1 : 0));
      const have = items.filter(isMythic).reduce((sum, item) => sum + quantityOf(item), 0);
      const total = have + regular.reduce((sum, item) => sum + quantityOf(item), 0);
      const need = Math.min(entry.mythic, total) - have;
      if (need <= 0) continue;
      let made = 0;
      for (const item of regular) {
        let count = 0;
        while (made + count < need && count < quantityOf(item) && (await spend())) count += 1;
        if (!count) break;
        const source = this._itemSource(item, count);
        source.name = opusName(item.name, { mythic: true });
        source.system.description = { ...(source.system.description ?? {}), value: MagnumOpusService.rewriteDescriptionDC(source.system.description?.value, mythicDC) };
        source.flags = { ...(source.flags ?? {}), [MODULE_ID]: { ...(source.flags?.[MODULE_ID] ?? {}), [OPUS_FLAG]: { ...opusOf(item), mythicDC, formulaUuid: entry.uuid } } };
        await this.removeDoses(item, count);
        await this.addDoses(actor, source, count, null);
        made += count;
      }
      const name = regular[0]?.name ?? items[0]?.name;
      if (made < need) ui.notifications.warn(i.format('PF2E_AFFLICTIONER.OPUS.NO_POINTS', { name }));
      if (made) done.push(i.format('PF2E_AFFLICTIONER.OPUS.BAKED_MYTHIC', { name, count: made, dc: mythicDC }));
    }

    const limit = MagnumOpusService.primaMateriaLimit(actor);
    let active = this._items(actor).filter(item => isTemporary(item) && MagnumOpusService.itemOpus(item).primaMateria).length;
    for (const entry of plan.opus.filter(o => o.prima)) {
      const all = itemsOf(entry.uuid);
      if (all.some(item => opusOf(item).primaMateria)) continue;
      // The planned kind of dose: a mythic one keeps its mythic DC under Prima Materia.
      const items = all.filter(item => isMythic(item) === (entry.prima === 'mythic'));
      if (!items.length) continue;
      if (active >= limit) {
        ui.notifications.warn(i.format('PF2E_AFFLICTIONER.OPUS.PRIMA_LIMIT', { name: items[0].name, limit }));
        continue;
      }
      if (!(await spend())) {
        ui.notifications.warn(i.format('PF2E_AFFLICTIONER.OPUS.NO_POINTS', { name: items[0].name }));
        continue;
      }
      const item = items[0];
      const name = i.format('PF2E_AFFLICTIONER.OPUS.PRIMA_NAME', { name: item.name });
      const source = this._itemSource(item, 1);
      source.name = name;
      source.flags = { ...(source.flags ?? {}), [MODULE_ID]: { ...(source.flags?.[MODULE_ID] ?? {}), [OPUS_FLAG]: { ...opusOf(item), primaMateria: true, formulaUuid: entry.uuid } } };
      // Taking an item you used on yourself puts you under Prima Materia (Nihil Extraneum).
      if (!traitsOf(item).includes('poison')) await NihilExtraneumService.addPrimaMateriaEffect(actor, source);
      await this.removeDoses(item, 1);
      await this._create(actor, source);
      // Its Mythic Point can't be regained while the item lasts: the maximum drops by 1, for as
      // long as the player keeps the effect.
      await this._create(actor, this._primaMateriaPointEffect(item.name, source.img));
      active += 1;
      done.push(i.format('PF2E_AFFLICTIONER.OPUS.BAKED_PRIMA', { name: item.name }));
    }

    if (drinks.length) await this._postSweetQuintessence(actor, drinks);
    if (done.length) {
      await ChatMessage.create({
        content: `<div class="pf2e-afflictioner-save-request"><h3><i class="fas fa-flask"></i> ${i.localize('PF2E_AFFLICTIONER.OPUS.TITLE')}</h3><p>${done.join('<br>')}</p><p>${i.format('PF2E_AFFLICTIONER.OPUS.POINTS_LEFT', { count: startPoints - points, left: points })}</p></div>`,
        speaker: ChatMessage.getSpeaker({ actor }),
        whisper: [...new Set([...game.users.filter(u => u.isGM).map(u => u.id), game.user.id])],
      });
    }
    return done;
  }

  /** The effect lowering the maximum Mythic Points by the one spent on a Prima Materia item. */
  static _primaMateriaPointEffect(itemName, img) {
    const i = game.i18n;
    return {
      type: 'effect',
      name: i.format('PF2E_AFFLICTIONER.OPUS.PRIMA_POINT_EFFECT', { name: itemName }),
      img: img ?? 'icons/svg/aura.svg',
      system: {
        description: { value: `<p>${i.localize('PF2E_AFFLICTIONER.OPUS.PRIMA_POINT_DESCRIPTION')}</p>` },
        rules: [{ key: 'ActiveEffectLike', mode: 'add', path: 'system.resources.mythicPoints.max', value: -1 }],
        duration: { value: -1, unit: 'unlimited', expiry: null, sustained: false },
      },
      flags: { [MODULE_ID]: { primaMateriaPoint: true } },
    };
  }

  /**
   * Sum up the uses of Sweet Quintessence: the total spirit damage as a PF2e damage link (its card
   * has the apply buttons) and a button that raises Doomed by the total.
   */
  static async _postSweetQuintessence(actor, drinks) {
    const i = game.i18n;
    const degrees = ['criticalFailure', 'failure', 'success', 'criticalSuccess'];
    const lines = drinks.map((drink, index) => i.format('PF2E_AFFLICTIONER.SWEET.LINE', {
      n: index + 1,
      save: drink.save ?? '?',
      result: i.localize(`PF2E.Check.Result.Degree.Check.${degrees[drink.degree] ?? 'failure'}`),
      damage: drink.damage,
      rolled: drink.rolled,
    }));
    const damage = drinks.reduce((sum, drink) => sum + drink.damage, 0);
    const doomed = drinks.reduce((sum, drink) => sum + drink.doomed, 0);
    const total = i.format('PF2E_AFFLICTIONER.SWEET.TOTAL', { damage, doomed, dc: MagnumOpusService.classDC(actor) ?? '?' });
    const damageLink = damage > 0 ? `@Damage[${damage}[spirit]]{${i.format('PF2E_AFFLICTIONER.SWEET.DAMAGE_LINK', { damage })}}` : '';
    const doomedButton = doomed > 0
      ? `<button type="button" data-afl-sweet-doomed="${doomed}" data-actor-uuid="${actor?.uuid ?? ''}"><i class="fas fa-skull"></i> ${i.format('PF2E_AFFLICTIONER.SWEET.APPLY_DOOMED', { doomed })}</button>`
      : '';
    await ChatMessage.create({
      content: `<div class="pf2e-afflictioner-save-request"><h3><i class="fas fa-droplet"></i> ${i.localize('PF2E_AFFLICTIONER.SWEET.TITLE')}</h3><p>${lines.join('<br>')}</p><p><strong>${total}</strong></p>${damageLink ? `<p>${damageLink}</p>` : ''}${doomedButton}</div>`,
      speaker: ChatMessage.getSpeaker({ actor }),
      whisper: [...new Set([...game.users.filter(u => u.isGM).map(u => u.id), game.user.id])],
    });
  }

  /** Every prepared formula's item, poisons or not, by uuid. */
  static async _preparedItemsByUuid(actor) {
    const byUuid = new Map();
    const abilities = Array.from(actor?.crafting?.abilities?.values?.() ?? actor?.crafting?.abilities ?? []);
    for (const ability of abilities) {
      if (!ability?.isDailyPrep) continue;
      for (const formula of await ability.getPreparedCraftingFormulas()) {
        const known = byUuid.get(formula.uuid);
        if (known) known.quantity += formula.quantity ?? 0;
        else byUuid.set(formula.uuid, { uuid: formula.uuid, name: formula.item?.name, item: formula.item, quantity: formula.quantity ?? 0 });
      }
    }
    return byUuid;
  }

  // ---------- reconcile ----------

  /**
   * Make the loadout containers match the plan as far as today's poisons allow: send doses the
   * plan no longer wants back to the inventory, then fill shortfalls from loose crafted poisons.
   * Only temporary (daily-prepared) doses of planned formulas are moved; anything else the user
   * puts in a container stays where it is.
   */
  static async reconcile(actor) {
    const stored = this.getPlan(actor);
    const { poisons, shuriken } = await this.getPreparedFormulas(actor);
    const targets = this.getTargets(actor, stored, shuriken);
    const plan = derivePlan(stored, poisons);
    const formulaFor = item => poisons.find(formula => itemMatchesFormula(item, formula)) ?? null;
    const containerIds = new Set(this.getContainers(actor).map(c => c.id));
    const managed = item => isTemporary(item) && (this.isDoublePoisonItem(item) || (isInjuryPoisonItem(item) && formulaFor(item)));

    // 1. Excess out of containers.
    for (const target of targets) {
      const container = this.getContainer(actor, target.key);
      if (!container) continue;
      const wanted = this._wantedDoses(plan, target);
      for (const item of this.getContainerContents(actor, container)) {
        if (!managed(item)) continue;
        const want = this._wantedFor(wanted, item, formulaFor);
        const have = quantityOf(item);
        if (have <= want.count) {
          want.count -= have;
          continue;
        }
        const excess = have - want.count;
        want.count = 0;
        if (this.isDoublePoisonItem(item)) {
          if (excess >= have) {
            await this.splitDoubleDose(actor, item, null);
          } else {
            const source = this._itemSource(item, excess);
            await this.removeDoses(item, excess);
            for (const component of source.flags[MODULE_ID][DOUBLE_FLAG].components) {
              await this.addDoses(actor, component, excess, null);
            }
          }
        } else {
          await this.moveDoses(actor, item, excess, null);
        }
      }
    }

    // 2. Fill shortfalls from loose poisons. Single-weapon slots first, then doubles, then pools.
    const loose = uuid => this._items(actor).filter(item =>
      isInjuryPoisonItem(item) && isTemporary(item) && !this.isDoublePoisonItem(item) &&
      !containerIds.has(item.system?.containerId) &&
      itemMatchesFormula(item, poisons.find(f => f.uuid === uuid)) && quantityOf(item) > 0
    );
    const take = async (uuid, count, containerId) => {
      let moved = 0;
      for (const item of loose(uuid)) {
        if (moved >= count) break;
        const amount = Math.min(count - moved, quantityOf(item));
        await this.moveDoses(actor, item, amount, containerId);
        moved += amount;
      }
      return moved;
    };
    const problems = [];
    const ordered = [
      ...targets.filter(t => t.kind !== LOADOUT_KINDS.POOL),
      ...targets.filter(t => t.kind === LOADOUT_KINDS.POOL),
    ];

    for (const target of ordered) {
      const wanted = this._wantedDoses(plan, target);
      if (!wanted.length) continue;
      const container = await this.ensureContainer(actor, target);
      containerIds.add(container.id);
      const contents = this.getContainerContents(actor, container);
      for (const want of wanted) {
        const have = contents
          .filter(item => this._matchesWant(want, item, formulaFor))
          .reduce((sum, item) => sum + quantityOf(item), 0);
        let missing = want.count - have;
        if (missing <= 0) continue;
        if (want.type === 'single') {
          await take(want.uuid, missing, container.id);
          continue;
        }
        const formulaA = poisons.find(f => f.uuid === want.a);
        const formulaB = poisons.find(f => f.uuid === want.b);
        const problem = this.doublePoisonProblem(actor, formulaA, formulaB);
        if (problem) {
          problems.push({ target, problem });
          continue;
        }
        while (missing > 0) {
          // Prima Materia's stage 0 only carries into a Double Poison of two Prima Materia doses.
          const bothPrima = parseOpusKey(want.a).prima && parseOpusKey(want.b).prima;
          const pairable = uuid => loose(uuid).filter(item => bothPrima || !MagnumOpusService.itemOpus(item).primaMateria);
          const [first] = pairable(want.a);
          const second = pairable(want.b).find(item => item !== first || quantityOf(item) > 1);
          if (!first || !second) break;
          await this.createDoubleDose(actor, first, second, want.saveType, container.id, 1);
          missing -= 1;
        }
      }
    }

    for (const { target, problem } of problems) {
      ui.notifications.warn(game.i18n.format('PF2E_AFFLICTIONER.LOADOUT.DOUBLE_SKIPPED', {
        target: target.label,
        reason: this.describeProblem(problem),
      }));
    }
  }

  static describeProblem(problem) {
    const i = game.i18n;
    if (problem === 'NO_FEAT') return i.localize('PF2E_AFFLICTIONER.LOADOUT.PROBLEM_NO_FEAT');
    return i.format('PF2E_AFFLICTIONER.LOADOUT.PROBLEM_LEVEL', problem);
  }

  /** What a target's container should hold: [{type:'single', uuid, count} | {type:'double', a, b, saveType, count}] */
  static _wantedDoses(plan, target) {
    const wanted = [];
    if (target.kind === LOADOUT_KINDS.POOL) {
      for (const pool of plan.pools.filter(p => p.target === target.key)) {
        wanted.push({ type: 'single', uuid: pool.uuid, count: pool.count });
      }
      for (const double of plan.doubles.filter(d => d.target === target.key)) {
        wanted.push({ type: 'double', a: double.a, b: double.b, saveType: double.saveType, count: double.count });
      }
      return wanted;
    }
    const slot = plan.slots.find(s => s.target === target.key);
    if (!slot) return wanted;
    if (target.kind === LOADOUT_KINDS.COAT && slot.a && slot.b) {
      wanted.push({ type: 'double', a: slot.a, b: slot.b, saveType: slot.saveType, count: 1 });
    } else if (slot.a || slot.b) {
      wanted.push({ type: 'single', uuid: slot.a || slot.b, count: 1 });
    }
    return wanted;
  }

  static _matchesWant(want, item, formulaFor) {
    if (want.type === 'single') {
      return !this.isDoublePoisonItem(item) && formulaFor(item)?.uuid === want.uuid;
    }
    const double = item.flags?.[MODULE_ID]?.[DOUBLE_FLAG];
    if (!double) return false;
    const [first, second] = double.components ?? [];
    const firstUuid = formulaFor(first)?.uuid;
    const secondUuid = formulaFor(second)?.uuid;
    return firstUuid === want.a && secondUuid === want.b && (!want.saveType || double.saveType === want.saveType);
  }

  static _wantedFor(wanted, item, formulaFor) {
    return wanted.find(want => this._matchesWant(want, item, formulaFor)) ?? { count: 0 };
  }

  // ---------- strike selection ----------

  static getPoolDoses(actor, weapon) {
    const container = this.getContainerForWeapon(actor, weapon, LOADOUT_KINDS.POOL);
    return this.getContainerContents(actor, container).filter(item => quantityOf(item) > 0);
  }

  static getSelectedDose(actor, weapon) {
    const doses = this.getPoolDoses(actor, weapon);
    const selection = weapon?.flags?.[MODULE_ID]?.[SELECTION_FLAG];
    if (!selection) return null;
    return doses.find(item => item.id === selection.id) ??
      doses.find(item => item.name === selection.name) ?? null;
  }

  static async selectDose(weapon, item) {
    if (!item) return weapon.unsetFlag(MODULE_ID, SELECTION_FLAG);
    return weapon.setFlag(MODULE_ID, SELECTION_FLAG, { id: item.id, name: item.name });
  }

  static getSlotDose(actor, weapon, kind) {
    const container = this.getContainerForWeapon(actor, weapon, kind);
    return this.getContainerContents(actor, container).find(item => quantityOf(item) > 0) ?? null;
  }

  static getThrownState(weapon) {
    const state = weapon?.flags?.[MODULE_ID]?.[THROWN_FLAG];
    return {
      count: Number(state?.count ?? 0),
      coated: Array.isArray(state?.coated) ? state.coated : [],
      last: state?.last ?? null,
    };
  }

  static async _setThrownState(weapon, state) {
    await weapon.setFlag(MODULE_ID, THROWN_FLAG, state);
  }

  // ---------- strike resolution ----------

  /**
   * Called for every attack roll before the coating store is consulted. Tracks thrown shuriken,
   * takes the dose for this Strike out of the loadout and returns a coating record for the
   * existing hit flow, or null when the loadout has nothing on this weapon.
   */
  static async resolveStrike(actor, weapon, outcome, { messageId = null, isReroll = false } = {}) {
    if (!actor || !weapon) return null;
    const pool = this.getContainerForWeapon(actor, weapon, LOADOUT_KINDS.POOL);
    if (pool) return this._resolvePoolStrike(actor, weapon, pool, outcome, { messageId, isReroll });
    const coat = this.getContainerForWeapon(actor, weapon, LOADOUT_KINDS.COAT);
    if (coat) return this._resolveCoatStrike(actor, weapon, coat, outcome, { messageId, isReroll });
    return null;
  }

  static async _resolvePoolStrike(actor, weapon, container, outcome, { messageId, isReroll }) {
    const state = this.getThrownState(weapon);
    if (messageId && state.last?.messageId === messageId) return this._coatingFromLast(state.last);
    const retrievable = !!container.flags[MODULE_ID][CONTAINER_FLAG].retrievable;

    if (isReroll && state.last) {
      return this._reresolve(actor, weapon, container, state, outcome, { messageId, kind: LOADOUT_KINDS.POOL, retrievable });
    }

    if (retrievable) {
      state.count += 1;
      if (quantityOf(weapon) > 0) await weapon.update({ 'system.quantity': quantityOf(weapon) - 1 });
    }

    const dose = this.getSelectedDose(actor, weapon);
    if (!dose) {
      state.last = { messageId, effect: null, source: null, coating: null, kind: LOADOUT_KINDS.POOL };
      await this._setThrownState(weapon, state);
      return null;
    }

    const effect = doseEffect(LOADOUT_KINDS.POOL, retrievable, outcome);
    const coating = this._coatingRecord(actor, weapon, dose);
    if (!coating.afflictionData) {
      ui.notifications.warn(game.i18n.format('PF2E_AFFLICTIONER.LOADOUT.PARSE_FAILED', { poisonName: dose.name }));
      state.last = { messageId, effect: null, source: null, coating: null, kind: LOADOUT_KINDS.POOL };
      await this._setThrownState(weapon, state);
      return null;
    }
    const source = this._itemSource(dose, 1);
    await this.removeDoses(dose, 1);
    if (effect === DOSE_EFFECT.PENDING) state.coated.push({ source });
    state.last = { messageId, effect, source, coating, kind: LOADOUT_KINDS.POOL };
    await this._setThrownState(weapon, state);
    return { kind: LOADOUT_KINDS.POOL, retrievable, effect, coating };
  }

  static async _resolveCoatStrike(actor, weapon, container, outcome, { messageId, isReroll }) {
    const state = this.getThrownState(weapon);
    if (messageId && state.last?.messageId === messageId) return this._coatingFromLast(state.last);

    if (isReroll && state.last?.source) {
      return this._reresolve(actor, weapon, container, state, outcome, { messageId, kind: LOADOUT_KINDS.COAT, retrievable: false });
    }

    const dose = this.getContainerContents(actor, container).find(item => quantityOf(item) > 0);
    if (!dose) return null;
    const effect = doseEffect(LOADOUT_KINDS.COAT, false, outcome);
    const coating = this._coatingRecord(actor, weapon, dose);
    if (!coating.afflictionData) {
      ui.notifications.warn(game.i18n.format('PF2E_AFFLICTIONER.LOADOUT.PARSE_FAILED', { poisonName: dose.name }));
      return null;
    }
    const source = this._itemSource(dose, 1);
    if (effect === DOSE_EFFECT.SPENT) await this.removeDoses(dose, 1);
    state.last = { messageId, effect, source, coating, kind: LOADOUT_KINDS.COAT };
    await this._setThrownState(weapon, state);
    return { kind: LOADOUT_KINDS.COAT, retrievable: false, effect, coating };
  }

  /** A reroll replaces the first outcome: undo what it did to the dose, then apply the new one. */
  static async _reresolve(actor, weapon, container, state, outcome, { messageId, kind, retrievable }) {
    const last = state.last;
    if (!last.source) {
      state.last = { ...last, messageId };
      await this._setThrownState(weapon, state);
      return null;
    }
    const effect = doseEffect(kind, retrievable, outcome);
    if (effect !== last.effect) {
      // Undo
      if (last.effect === DOSE_EFFECT.SPENT) await this.addDoses(actor, last.source, 1, container.id);
      if (last.effect === DOSE_EFFECT.PENDING) {
        const index = state.coated.findIndex(entry => entry.source?.name === last.source.name);
        if (index >= 0) state.coated.splice(index, 1);
        await this.addDoses(actor, last.source, 1, container.id);
      }
      // Apply
      if (effect === DOSE_EFFECT.SPENT || effect === DOSE_EFFECT.PENDING) {
        const dose = this.getContainerContents(actor, container).find(item => this._sameDose(item, last.source));
        if (dose) await this.removeDoses(dose, 1);
        if (effect === DOSE_EFFECT.PENDING) state.coated.push({ source: last.source });
      }
    }
    state.last = { ...last, messageId, effect };
    await this._setThrownState(weapon, state);
    return { kind, retrievable, effect, coating: last.coating };
  }

  static _coatingFromLast(last) {
    if (!last?.coating) return null;
    return { kind: last.kind, retrievable: last.kind === LOADOUT_KINDS.POOL, effect: last.effect, coating: last.coating, repeat: true };
  }

  static _coatingRecord(actor, weapon, dose) {
    const afflictionData = this.getItemAffliction(actor, dose);
    return {
      poisonName: dose.name,
      weaponName: weapon.name,
      afflictionData,
      fromLoadout: true,
    };
  }

  // ---------- injection ----------

  static getLoadedInjection(actor, weapon) {
    const container = this.getContainerForWeapon(actor, weapon, LOADOUT_KINDS.INJECT);
    const dose = this.getContainerContents(actor, container).find(item => quantityOf(item) > 0);
    if (!dose) return null;
    const afflictionData = this.getItemAffliction(actor, dose);
    if (!afflictionData) return null;
    return {
      poisonName: dose.name,
      weaponName: weapon.name,
      afflictionData,
      loadoutItemId: dose.id,
    };
  }

  static async consumeLoadoutItem(actor, itemId) {
    const item = actor?.items?.get?.(itemId);
    if (item) await this.removeDoses(item, 1);
  }

  // ---------- thrower's bandolier ----------

  /** Every thrown loadout weapon returns; misses come back still coated. */
  static async retrieveThrown(actor, { silent = false } = {}) {
    let returned = 0;
    const coatedNames = [];
    for (const weapon of actor?.itemTypes?.weapon ?? []) {
      const state = this.getThrownState(weapon);
      if (!state.count && !state.coated.length) continue;
      const container = this.getContainerForWeapon(actor, weapon, LOADOUT_KINDS.POOL);
      if (state.count) await weapon.update({ 'system.quantity': quantityOf(weapon) + state.count });
      for (const entry of state.coated) {
        if (container && entry.source) {
          await this.addDoses(actor, entry.source, 1, container.id);
          coatedNames.push(entry.source.name);
        }
      }
      returned += state.count;
      await weapon.unsetFlag(MODULE_ID, THROWN_FLAG);
    }
    if (!silent && (returned || coatedNames.length)) {
      const i = game.i18n;
      const coated = coatedNames.length
        ? i.format('PF2E_AFFLICTIONER.LOADOUT.RETRIEVE_COATED', { count: coatedNames.length, poisons: coatedNames.join(', ') })
        : '';
      await ChatMessage.create({
        content: `<div class="pf2e-afflictioner-save-request"><h3><i class="fas fa-rotate-left"></i> ${i.localize('PF2E_AFFLICTIONER.LOADOUT.RETRIEVE_TITLE')}</h3><p>${i.format('PF2E_AFFLICTIONER.LOADOUT.RETRIEVE_DESC', { actorName: actor.name, count: returned })} ${coated}</p></div>`,
        speaker: ChatMessage.getSpeaker({ actor }),
        whisper: [...new Set([...game.users.filter(u => u.isGM).map(u => u.id), game.user.id])],
      });
    }
    return { returned, coated: coatedNames.length };
  }

  /** Resting picks the thrown shuriken back up; their poisons expired with the day. */
  static async collectAfterRest(actor) {
    for (const weapon of actor?.itemTypes?.weapon ?? []) {
      const state = this.getThrownState(weapon);
      if (!state.count && !state.coated.length && !state.last) continue;
      if (state.count) await weapon.update({ 'system.quantity': quantityOf(weapon) + state.count });
      await weapon.unsetFlag(MODULE_ID, THROWN_FLAG);
    }
  }
}
