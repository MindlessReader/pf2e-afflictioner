import {
  PoisonLoadoutService,
  doseEffect,
  derivePlan,
  normalizePlan,
  itemMatchesFormula,
  DOSE_EFFECT,
  LOADOUT_KINDS,
} from '../scripts/services/PoisonLoadoutService.js';
import { AfflictionParser } from '../scripts/services/AfflictionParser.js';
import { WeaponCoatingService } from '../scripts/services/WeaponCoatingService.js';
import { AfflictionChatService } from '../scripts/services/AfflictionChatService.js';
import { MagnumOpusService } from '../scripts/services/MagnumOpusService.js';
import { FeatModifierService } from '../scripts/services/FeatModifierService.js';
import { renderAlchemySections, renderStrikeControls, openDoseMenu, dropFormula, clickDoublePoison, removeDose, adjustDouble, toggleOpusDose, toggleOpusDoses, wrapDailyCrafting } from '../scripts/hooks/poisonLoadout.js';

const MODULE_ID = 'pf2e-afflictioner';

// ---------- a small in-memory actor/inventory ----------

let nextId = 1;

function setPath(target, path, value) {
  const keys = path.split('.');
  let node = target;
  for (const key of keys.slice(0, -1)) node = node[key] ??= {};
  node[keys.at(-1)] = value;
}

function mergeFlags(doc, scope, key, value) {
  doc.flags[scope] ??= {};
  const existing = doc.flags[scope][key];
  doc.flags[scope][key] = existing && typeof existing === 'object' && !Array.isArray(existing) && value && typeof value === 'object' && !Array.isArray(value)
    ? { ...existing, ...value }
    : value;
}

class FakeItem {
  constructor(actor, data) {
    this.actor = actor;
    this.parent = actor;
    this.id = data._id ?? `item${nextId++}`;
    this.type = data.type;
    this.name = data.name;
    this.img = data.img ?? null;
    this.system = JSON.parse(JSON.stringify(data.system ?? {}));
    this.system.quantity ??= 1;
    this.system.containerId ??= null;
    this.flags = JSON.parse(JSON.stringify(data.flags ?? {}));
    this.sourceId = data.sourceId ?? null;
  }

  get level() {
    return this.system.level?.value ?? 0;
  }

  async update(changes) {
    for (const [path, value] of Object.entries(changes)) setPath(this, path, value);
    return this;
  }

  async delete() {
    this.actor._items = this.actor._items.filter(item => item !== this);
  }

  toObject() {
    return {
      _id: this.id,
      type: this.type,
      name: this.name,
      img: this.img,
      system: JSON.parse(JSON.stringify(this.system)),
      flags: JSON.parse(JSON.stringify(this.flags)),
      sourceId: this.sourceId,
    };
  }

  getFlag(scope, key) {
    return this.flags[scope]?.[key];
  }

  async setFlag(scope, key, value) {
    mergeFlags(this, scope, key, JSON.parse(JSON.stringify(value)));
  }

  async unsetFlag(scope, key) {
    delete this.flags[scope]?.[key];
  }
}

function makeActor({ level = 19, feats = ['double-poison'], prepared = [] } = {}) {
  const actor = {
    id: 'verana',
    uuid: 'Actor.verana',
    name: 'Verana',
    type: 'character',
    level,
    flags: {},
    system: { details: { level: { value: level } } },
    sheet: { render: jest.fn() },
    _items: [],
    get items() {
      const list = [...actor._items];
      list.get = id => actor._items.find(item => item.id === id);
      return list;
    },
    get itemTypes() {
      return { weapon: actor._items.filter(item => item.type === 'weapon') };
    },
    getFlag(scope, key) {
      return actor.flags[scope]?.[key];
    },
    async setFlag(scope, key, value) {
      mergeFlags(actor, scope, key, JSON.parse(JSON.stringify(value)));
    },
    async createEmbeddedDocuments(_type, datas) {
      actor.calls.push(['create', datas.length]);
      return datas.map(data => {
        const item = new FakeItem(actor, data);
        actor._items.push(item);
        return item;
      });
    },
    async updateEmbeddedDocuments(_type, updates) {
      actor.calls.push(['update', updates.length]);
      for (const { _id, ...changes } of updates) await actor._items.find(item => item.id === _id).update(changes);
    },
    async deleteEmbeddedDocuments(_type, ids) {
      actor.calls.push(['delete', ids.length]);
      actor._items = actor._items.filter(item => !ids.includes(item.id));
    },
    async update(changes) {
      actor.calls.push(['actor', 1]);
      for (const [path, value] of Object.entries(changes)) setPath(actor, path, value);
    },
    calls: [],
    crafting: {
      getFormulas: async () => prepared,
      abilities: Object.assign([{
        slug: 'advanced-alchemy',
        isDailyPrep: true,
        getPreparedCraftingFormulas: async () => prepared,
        canCraft: () => true,
        label: 'Advanced Alchemy',
        prepareFormula: jest.fn(async uuid => {
          const item = global.fromUuid ? await global.fromUuid(uuid) : null;
          prepared.push({ uuid, quantity: 3, item });
        }),
      }], { get: slug => actor.crafting.abilities.find(a => a.slug === slug) }),
    },
  };
  for (const slug of feats) actor._items.push(new FakeItem(actor, { type: 'feat', name: slug, system: { slug } }));
  return actor;
}

function poisonSource(name, { level = 12, save = 'fortitude', temporary = true } = {}) {
  return {
    type: 'consumable',
    name,
    img: `${name}.webp`,
    sourceId: `Compendium.pf2e.equipment-srd.Item.${name.replace(/\W/g, '')}`,
    system: {
      level: { value: level },
      traits: { value: ['alchemical', 'consumable', 'infused', 'injury', 'poison'] },
      temporary,
      save,
    },
  };
}

function formula(name, quantity, options = {}) {
  const source = poisonSource(name, options);
  return {
    uuid: source.sourceId,
    quantity,
    item: { ...source, level: source.system.level.value },
  };
}

function addItem(actor, data, quantity) {
  const item = new FakeItem(actor, { ...data, system: { ...data.system, quantity } });
  actor._items.push(item);
  return item;
}

function contentsOf(actor, key) {
  const container = PoisonLoadoutService.getContainer(actor, key);
  return PoisonLoadoutService.getContainerContents(actor, container)
    .map(item => `${item.name}×${item.system.quantity}`)
    .sort();
}

function looseNames(actor) {
  return actor._items
    .filter(item => item.type === 'consumable' && !item.system.containerId)
    .map(item => `${item.name}×${item.system.quantity}`)
    .sort();
}


const MAGE_BANE = formula('Mage Bane', 4);
const CLUBHEAD = formula('Clubhead Poison', 2);
const CERULEAN = formula('Cerulean Scourge', 1);
const OBLIVION = formula('Oblivion Essence', 1);
const SLOUGHING = formula('Sloughing Toxin', 2);
const ALL = [MAGE_BANE, CLUBHEAD, CERULEAN, OBLIVION, SLOUGHING];

function setupVerana() {
  const actor = makeActor({ prepared: [...ALL] });
  const shuriken = addItem(actor, {
    _id: 'shuriken',
    type: 'weapon',
    name: 'Shuriken of Blows',
    system: { baseItem: 'shuriken', slug: 'shuriken', traits: { value: ['agile', 'monk', 'thrown'] }, damage: { damageType: 'piercing' } },
  }, 100);
  const needle = addItem(actor, {
    _id: 'needle',
    type: 'weapon',
    name: 'Green Needle',
    system: { slug: 'green-needle', traits: { value: ['injection', 'magical', 'venomous'] }, damage: { damageType: 'poison' } },
  }, 1);
  return { actor, shuriken, needle };
}

function craftDailyPoisons(actor) {
  for (const f of ALL) addItem(actor, poisonSource(f.item.name, { save: f.item.system.save }), f.quantity);
}

// Shuriken: Mage Bane (4) paired with Clubhead (2) = 2 Double Poisons + 2 Mage Bane.
// Coating: a dose each of Cerulean + Oblivion = 1 Double Poison. Injection: 1 dose of
// Sloughing Toxin, whose other dose stays in the inventory.
const fullPlan = {
  assignments: [
    { uuid: MAGE_BANE.uuid, target: 'pool:shuriken' },
    { uuid: CLUBHEAD.uuid, target: 'pool:shuriken' },
  ],
  doses: [
    { target: 'coat:needle', uuid: CERULEAN.uuid },
    { target: 'coat:needle', uuid: OBLIVION.uuid },
    { target: 'inject:needle', uuid: SLOUGHING.uuid },
  ],
  pairs: [{ target: 'pool:shuriken', a: MAGE_BANE.uuid, b: CLUBHEAD.uuid, saveType: 'fortitude', count: 2 }],
};

async function loadedVerana() {
  const setup = setupVerana();
  await PoisonLoadoutService.savePlan(setup.actor, fullPlan);
  craftDailyPoisons(setup.actor);
  await PoisonLoadoutService.reconcile(setup.actor);
  return setup;
}

beforeEach(() => {
  nextId = 1;
  game.i18n.format = jest.fn((key, data = {}) => `${key}:${Object.values(data).join(',')}`);
  game.i18n.localize = jest.fn(key => key);
  game.users = [{ id: 'gm', isGM: true }];
  game.user = { id: 'gm', isGM: true, targets: new Set() };
  ChatMessage.create = jest.fn();
  ChatMessage.getSpeaker = jest.fn(() => ({}));
  ui.notifications.warn = jest.fn();
  jest.spyOn(AfflictionParser, 'parseFromItem').mockImplementation(item => ({
    name: item.name,
    type: 'poison',
    level: item.system?.level?.value ?? 0,
    traits: item.system?.traits?.value ?? [],
    saveType: item.system?.save ?? 'fortitude',
    dc: 30,
    stages: [{ number: 1, effects: `${item.name} stage 1`, damage: [], conditions: [], weakness: [], duration: { value: 1, unit: 'round' } }],
  }));
});

afterEach(() => {
  jest.restoreAllMocks();
  delete global.canvas;
});

describe('dose effects', () => {
  test('coatings stay on a miss, thrown weapons go with the throw', () => {
    expect(doseEffect(LOADOUT_KINDS.COAT, false, 'failure')).toBe(DOSE_EFFECT.STAYS);
    expect(doseEffect(LOADOUT_KINDS.COAT, false, 'criticalFailure')).toBe(DOSE_EFFECT.SPENT);
    expect(doseEffect(LOADOUT_KINDS.POOL, true, 'failure')).toBe(DOSE_EFFECT.PENDING);
    expect(doseEffect(LOADOUT_KINDS.POOL, false, 'failure')).toBe(DOSE_EFFECT.SPENT);
    expect(doseEffect(LOADOUT_KINDS.POOL, true, 'success')).toBe(DOSE_EFFECT.SPENT);
    expect(doseEffect(LOADOUT_KINDS.POOL, true, 'criticalFailure')).toBe(DOSE_EFFECT.SPENT);
  });
});

describe('plan bookkeeping', () => {
  test('sections turn into dose counts', () => {
    const derived = derivePlan(normalizePlan(fullPlan), ALL);
    expect(derived.slots).toEqual([
      { target: 'coat:needle', a: CERULEAN.uuid, b: OBLIVION.uuid, saveType: null },
      { target: 'inject:needle', a: SLOUGHING.uuid, b: null, saveType: null },
    ]);
    expect(derived.doubles).toEqual([expect.objectContaining({ target: 'pool:shuriken', a: MAGE_BANE.uuid, b: CLUBHEAD.uuid, count: 2 })]);
    expect(derived.pools).toEqual([{ target: 'pool:shuriken', uuid: MAGE_BANE.uuid, count: 2 }]);
    expect(derived.leftover.get(SLOUGHING.uuid)).toBe(1);
    expect(derived.leftover.get(CLUBHEAD.uuid)).toBe(0);
  });

  test('a stack is in one section, single doses are capped per section, pairs need both members', () => {
    const plan = normalizePlan({
      assignments: [{ uuid: 'a', target: 'pool:x' }, { uuid: 'a', target: 'pool:z' }, { target: 't' }],
      doses: [
        { target: 'coat:y', uuid: 'a' }, { target: 'coat:y', uuid: 'b' }, { target: 'coat:y', uuid: 'c' },
        { target: 'inject:y', uuid: 'a' }, { target: 'inject:y', uuid: 'b' },
      ],
      pairs: [{ target: 'pool:x', a: 'a', b: 'b' }, { target: 'coat:y', a: 'a', b: 'b', saveType: 'will' }],
    });
    expect(plan).toEqual({
      assignments: [{ uuid: 'a', target: 'pool:x' }],
      doses: [{ target: 'coat:y', uuid: 'a' }, { target: 'coat:y', uuid: 'b' }, { target: 'inject:y', uuid: 'a' }],
      pairs: [{ target: 'coat:y', a: 'a', b: 'b', saveType: 'will' }],
      opus: [],
      showCraftedShuriken: false,
      splits: [],
    });
  });

  test('plans saved by the earlier slot layout carry over', () => {
    const plan = normalizePlan({
      assignments: [{ uuid: 'mb', target: 'pool:s', partner: 'cl', saveType: 'reflex' }, { uuid: 'cl', target: 'pool:s' }],
      slots: [{ target: 'coat:n', a: 'ce', b: 'ob', saveType: 'will' }, { target: 'inject:n', a: 'sl' }],
    });
    expect(plan.assignments).toEqual([{ uuid: 'mb', target: 'pool:s' }, { uuid: 'cl', target: 'pool:s' }]);
    expect(plan.doses).toEqual([{ target: 'coat:n', uuid: 'ce' }, { target: 'coat:n', uuid: 'ob' }, { target: 'inject:n', uuid: 'sl' }]);
    expect(plan.pairs).toEqual([
      { target: 'coat:n', a: 'ce', b: 'ob', saveType: 'will' },
      { target: 'pool:s', a: 'mb', b: 'cl', saveType: 'reflex', count: 1 },
    ]);
  });

  test('Double Poison needs the feat and poisons at least 2 levels lower', () => {
    const actor = makeActor({ level: 19 });
    expect(PoisonLoadoutService.doublePoisonProblem(actor, { name: 'A', level: 17 }, { name: 'B', level: 12 })).toBeNull();
    expect(PoisonLoadoutService.doublePoisonProblem(actor, { name: 'A', level: 18 }, { name: 'B', level: 12 }))
      .toEqual({ key: 'LEVEL_TOO_HIGH', name: 'A', level: 18, maxLevel: 17 });
    expect(PoisonLoadoutService.doublePoisonProblem(makeActor({ feats: [] }), { level: 1 }, { level: 1 })).toBe('NO_FEAT');
  });
});

describe('reconcile', () => {
  test('sorts the day\'s poisons into weapon containers by the plan', async () => {
    const { actor } = await loadedVerana();

    expect(contentsOf(actor, 'pool:shuriken')).toEqual([
      'Double Poison: Mage Bane + Clubhead Poison×2',
      'Mage Bane×2',
    ]);
    expect(contentsOf(actor, 'coat:needle')).toEqual(['Double Poison: Cerulean Scourge + Oblivion Essence×1']);
    expect(contentsOf(actor, 'inject:needle')).toEqual(['Sloughing Toxin×1']);
    expect(looseNames(actor)).toEqual(['Sloughing Toxin×1']);

    const containers = PoisonLoadoutService.getContainers(actor);
    expect(containers).toHaveLength(3);
    for (const container of containers) expect(container.system).toMatchObject({ stowing: true, bulk: { value: 0, ignored: 10 } });

    const double = PoisonLoadoutService.getContainerContents(actor, PoisonLoadoutService.getContainer(actor, 'coat:needle'))[0];
    const data = double.flags[MODULE_ID].doublePoison;
    expect(data.afflictionData.doublePoison).toBe(true);
    expect(data.afflictionData.traits).toEqual(expect.arrayContaining(['infused', 'injury', 'poison']));
    expect(double.system.temporary).toBe(true);
    expect(double.system.equipped.carryType).toBe('stowed');
  });

  test('running it again changes nothing', async () => {
    const { actor } = await loadedVerana();
    const before = actor._items.map(item => `${item.id}:${item.system.containerId}:${item.system.quantity}`).sort();

    await PoisonLoadoutService.reconcile(actor);

    expect(actor._items.map(item => `${item.id}:${item.system.containerId}:${item.system.quantity}`).sort()).toEqual(before);
  });

  test('doses the plan no longer wants go back to the inventory, doubles split', async () => {
    const { actor } = await loadedVerana();

    await PoisonLoadoutService.savePlan(actor, { ...fullPlan, assignments: [], pairs: [] });
    await PoisonLoadoutService.reconcile(actor);

    expect(contentsOf(actor, 'pool:shuriken')).toEqual([]);
    expect(looseNames(actor)).toEqual(['Clubhead Poison×2', 'Mage Bane×4', 'Sloughing Toxin×1']);
  });

  test('a Double Poison over the level limit is skipped with a warning', async () => {
    const actor = makeActor({ level: 13, prepared: [MAGE_BANE, CLUBHEAD] });
    addItem(actor, { _id: 'needle', type: 'weapon', name: 'Green Needle', system: { slug: 'green-needle', traits: { value: ['injection'] } } }, 1);
    await PoisonLoadoutService.savePlan(actor, { doses: [{ target: 'coat:needle', uuid: MAGE_BANE.uuid }, { target: 'coat:needle', uuid: CLUBHEAD.uuid }] });
    addItem(actor, poisonSource('Mage Bane'), 4);
    addItem(actor, poisonSource('Clubhead Poison'), 2);

    await PoisonLoadoutService.reconcile(actor);

    expect(contentsOf(actor, 'coat:needle')).toEqual([]);
    expect(ui.notifications.warn).toHaveBeenCalledWith(expect.stringContaining('DOUBLE_SKIPPED'));
  });

  test('permanent poisons and items the user put in a container are left alone', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, { assignments: [{ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' }] });
    addItem(actor, poisonSource('Mage Bane', { temporary: false }), 3);
    await PoisonLoadoutService.reconcile(actor);
    const container = PoisonLoadoutService.getContainer(actor, 'pool:shuriken');
    const venom = poisonSource('Blackened Venom', { temporary: false });
    addItem(actor, { ...venom, system: { ...venom.system, containerId: container.id } }, 1);

    await PoisonLoadoutService.reconcile(actor);

    expect(contentsOf(actor, 'pool:shuriken')).toEqual(['Blackened Venom×1']);
    expect(looseNames(actor)).toEqual(['Mage Bane×3']);
  });
});

describe('thrown Strikes', () => {
  async function selectMageBane() {
    const setup = await loadedVerana();
    const mageBane = PoisonLoadoutService.getPoolDoses(setup.actor, setup.shuriken).find(item => item.name === 'Mage Bane');
    await PoisonLoadoutService.selectDose(setup.shuriken, mageBane);
    return setup;
  }

  test('a hit spends the dose and the shuriken; the coating goes to the hit flow', async () => {
    const { actor, shuriken } = await selectMageBane();

    const result = await PoisonLoadoutService.resolveStrike(actor, shuriken, 'success', { messageId: 'm1' });

    expect(result.effect).toBe(DOSE_EFFECT.SPENT);
    expect(result.coating.poisonName).toBe('Mage Bane');
    expect(result.coating.afflictionData.name).toBe('Mage Bane');
    expect(shuriken.system.quantity).toBe(99);
    expect(contentsOf(actor, 'pool:shuriken')).toContain('Mage Bane×1');
    expect(PoisonLoadoutService.getThrownState(shuriken)).toMatchObject({ count: 1, coated: [] });
  });

  test('a miss keeps the coated shuriken for the bandolier, retrieve brings both back', async () => {
    const { actor, shuriken } = await selectMageBane();

    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm1' });
    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'success', { messageId: 'm2' });
    expect(shuriken.system.quantity).toBe(98);
    expect(PoisonLoadoutService.getPoolDoses(actor, shuriken).map(i => i.name)).not.toContain('Mage Bane');
    expect(PoisonLoadoutService.getSelectedDose(actor, shuriken)).toBeNull();

    const result = await PoisonLoadoutService.retrieveThrown(actor);

    expect(result).toEqual({ returned: 2, coated: 1 });
    expect(shuriken.system.quantity).toBe(100);
    expect(contentsOf(actor, 'pool:shuriken')).toContain('Mage Bane×1');
    expect(PoisonLoadoutService.getSelectedDose(actor, shuriken)?.name).toBe('Mage Bane');
    expect(PoisonLoadoutService.getThrownState(shuriken)).toMatchObject({ count: 0, coated: [] });
    expect(ChatMessage.create).toHaveBeenCalledTimes(1);
  });

  test('the same attack message is only counted once', async () => {
    const { actor, shuriken } = await selectMageBane();

    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm1' });
    const again = await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm1' });

    expect(again.repeat).toBe(true);
    expect(shuriken.system.quantity).toBe(99);
    expect(PoisonLoadoutService.getThrownState(shuriken).coated).toHaveLength(1);
  });

  test('a reroll from a miss to a hit spends the pending dose instead', async () => {
    const { actor, shuriken } = await selectMageBane();

    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm1' });
    const reroll = await PoisonLoadoutService.resolveStrike(actor, shuriken, 'success', { messageId: 'm2', isReroll: true });

    expect(reroll.effect).toBe(DOSE_EFFECT.SPENT);
    expect(reroll.coating.poisonName).toBe('Mage Bane');
    expect(shuriken.system.quantity).toBe(99);
    expect(PoisonLoadoutService.getThrownState(shuriken)).toMatchObject({ count: 1, coated: [] });
    expect(contentsOf(actor, 'pool:shuriken')).toContain('Mage Bane×1');
  });

  test('a reroll from a hit to a miss puts the dose back on the shuriken', async () => {
    const { actor, shuriken } = await selectMageBane();

    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'success', { messageId: 'm1' });
    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm2', isReroll: true });

    expect(PoisonLoadoutService.getThrownState(shuriken).coated).toHaveLength(1);
    expect(contentsOf(actor, 'pool:shuriken')).toContain('Mage Bane×1');
  });

  test('throws without a selected poison still count for the bandolier', async () => {
    const { actor, shuriken } = await loadedVerana();

    const result = await PoisonLoadoutService.resolveStrike(actor, shuriken, 'success', { messageId: 'm1' });

    expect(result).toBeNull();
    expect(shuriken.system.quantity).toBe(99);
    expect(contentsOf(actor, 'pool:shuriken')).toContain('Mage Bane×2');
  });

  test('a Double Poison dose carries the merged affliction', async () => {
    const { actor, shuriken } = await loadedVerana();
    const double = PoisonLoadoutService.getPoolDoses(actor, shuriken).find(item => PoisonLoadoutService.isDoublePoisonItem(item));
    await PoisonLoadoutService.selectDose(shuriken, double);

    const result = await PoisonLoadoutService.resolveStrike(actor, shuriken, 'criticalSuccess', { messageId: 'm1' });

    expect(result.coating.afflictionData.name).toBe('Double Poison: Mage Bane + Clubhead Poison');
    expect(result.coating.afflictionData.componentPoisons).toHaveLength(2);
    expect(contentsOf(actor, 'pool:shuriken')).toContain('Double Poison: Mage Bane + Clubhead Poison×1');
  });

  test('resting picks up thrown shuriken and drops their expired coatings', async () => {
    const { actor, shuriken } = await selectMageBane();
    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm1' });

    await PoisonLoadoutService.collectAfterRest(actor);

    expect(shuriken.system.quantity).toBe(100);
    expect(PoisonLoadoutService.getThrownState(shuriken)).toMatchObject({ count: 0, coated: [] });
  });
});

describe('Green Needle', () => {
  test('a miss leaves the coating, a hit spends it', async () => {
    const { actor, needle } = await loadedVerana();

    const miss = await PoisonLoadoutService.resolveStrike(actor, needle, 'failure', { messageId: 'm1' });
    expect(miss.effect).toBe(DOSE_EFFECT.STAYS);
    expect(contentsOf(actor, 'coat:needle')).toHaveLength(1);

    const hit = await PoisonLoadoutService.resolveStrike(actor, needle, 'success', { messageId: 'm2' });
    expect(hit.coating.afflictionData.doublePoison).toBe(true);
    expect(contentsOf(actor, 'coat:needle')).toEqual([]);
    expect(needle.system.quantity).toBe(1);
  });

  test('the loaded injection is read from its container and used up once', async () => {
    const { actor, needle } = await loadedVerana();

    const injection = PoisonLoadoutService.getLoadedInjection(actor, needle);
    expect(injection.poisonName).toBe('Sloughing Toxin');

    await PoisonLoadoutService.consumeLoadoutItem(actor, injection.loadoutItemId);
    expect(PoisonLoadoutService.getLoadedInjection(actor, needle)).toBeNull();
  });

  test('Green Needle takes injury poisons despite dealing poison damage', () => {
    expect(WeaponCoatingService._acceptsInjuryPoison({ system: { slug: 'green-needle', damage: { damageType: 'poison' } } })).toBe(true);
    expect(WeaponCoatingService._acceptsInjuryPoison({ system: { slug: 'club', damage: { damageType: 'bludgeoning' } } })).toBe(false);
    expect(WeaponCoatingService._acceptsInjuryPoison({ system: { damage: { damageType: 'piercing' } } })).toBe(true);
  });
});

describe('Greater Field Discovery spray', () => {
  test('lists adjacent creatures other than the poisoned token and the attacker', () => {
    const poisoned = { id: 't1', actor: { id: 'ogre', uuid: 'Actor.ogre' }, distanceTo: other => other.distance };
    const ally = { id: 't2', name: 'Ally', actor: { id: 'ally', uuid: 'Actor.ally' }, distance: 5 };
    const attacker = { id: 't3', name: 'Verana', actor: { id: 'verana', uuid: 'Actor.verana' }, distance: 5 };
    const far = { id: 't4', name: 'Far', actor: { id: 'far', uuid: 'Actor.far' }, distance: 10 };
    global.canvas = { tokens: { placeables: [poisoned, ally, attacker, far] } };

    const candidates = AfflictionChatService.getSprayCandidates(poisoned, { originActorUuid: 'Actor.verana' });

    expect(candidates).toEqual([ally]);
  });
});

describe('attack roll messages', () => {
  async function setupAttack() {
    const setup = await loadedVerana();
    const mageBane = PoisonLoadoutService.getPoolDoses(setup.actor, setup.shuriken).find(item => item.name === 'Mage Bane');
    await PoisonLoadoutService.selectDose(setup.shuriken, mageBane);
    const target = { id: 'target-1', name: 'Ogre' };
    global.canvas = { tokens: { get: jest.fn(id => (id === 'target-1' ? target : null)), placeables: [] } };
    global.fromUuid = jest.fn(async uuid => {
      if (uuid === 'Item.shuriken') return setup.shuriken;
      if (uuid === 'Item.needle') return setup.needle;
      if (uuid === 'Scene.s.Token.target-1') return { id: 'target-1' };
      return null;
    });
    game.settings.get = jest.fn((moduleId, key) => moduleId === MODULE_ID && key === 'autoDetectAfflictions');
    game.users = Object.assign([{ id: 'gm', isGM: true }], { activeGM: null });
    setup.actor.isOwner = true;
    return setup;
  }

  function attack(id, weaponUuid, outcome, actor) {
    return {
      id,
      actor,
      flags: { pf2e: { context: { type: 'attack-roll', outcome, target: { token: 'Scene.s.Token.target-1' } }, origin: { uuid: weaponUuid } } },
    };
  }

  afterEach(() => {
    delete global.fromUuid;
  });

  test('a shuriken hit with a selected poison posts the apply-poison prompt', async () => {
    const { actor, shuriken } = await setupAttack();
    const { onCreateChatMessage } = await import('../scripts/hooks/chat.js');

    await onCreateChatMessage(attack('msg-1', 'Item.shuriken', 'success', actor));

    const contents = ChatMessage.create.mock.calls.map(([data]) => data.content);
    expect(contents.some(content => content.includes('pf2e-afflictioner-apply-weapon-poison'))).toBe(true);
    expect(shuriken.system.quantity).toBe(99);
  });

  test('a shuriken miss reports the coated shuriken for the bandolier', async () => {
    const { actor } = await setupAttack();
    const { onCreateChatMessage } = await import('../scripts/hooks/chat.js');

    await onCreateChatMessage(attack('msg-2', 'Item.shuriken', 'failure', actor));

    const contents = ChatMessage.create.mock.calls.map(([data]) => data.content).join('\n');
    expect(contents).toContain('PF2E_AFFLICTIONER.LOADOUT.MISS_RETRIEVABLE');
  });

  test('a Green Needle hit posts both the coating and the loaded injection prompts', async () => {
    const { actor } = await setupAttack();
    const { onCreateChatMessage } = await import('../scripts/hooks/chat.js');

    await onCreateChatMessage(attack('msg-3', 'Item.needle', 'success', actor));

    const contents = ChatMessage.create.mock.calls.map(([data]) => data.content).join('\n');
    expect(contents).toContain('pf2e-afflictioner-inject-weapon-poison');
    expect(contents).toMatch(/data-loadout-item-id="item\d+"/);
    expect(contents).toContain('pf2e-afflictioner-apply-weapon-poison');
    expect(contents).not.toContain('HIT_WRONG_DAMAGE');
  });
});

describe('character sheet', () => {
  function formulaRow(f, index) {
    return `
      <li class="item formula-item" data-item-uuid="${f.uuid}" data-item-index="${index}" data-ability="advanced-alchemy" data-is-formula>
        <div class="item-name"><h4 class="name">${f.item.name}</h4></div>
        <div class="dc"></div><div class="cost"></div>
        <div class="quantity"><input type="number" data-craft-quantity value="${f.quantity}"></div>
        <div class="item-controls"><a data-action="craft-item"></a><a data-action="unprepare-formula"></a></div>
        <div class="item-summary" hidden></div>
      </li>`;
  }

  function sheetRoot(formulas, { entryClass = 'crafting-entry item-container alchemical-entry' } = {}) {
    const root = document.createElement('form');
    root.innerHTML = `
      <div class="tab crafting" data-tab="crafting">
        <ol class="crafting-entry-list">
          <li class="${entryClass}" data-container-type="craftingEntry" data-ability="advanced-alchemy">
            <div class="action-header"><h3>Advanced Alchemy</h3><span class="level">Level 20</span></div>
            <ol class="directory-list item-list formula-list">
              ${formulas.map(formulaRow).join('')}
              <li class="formula-item empty"><a data-action="prepare-formula">Empty Slot</a></li>
            </ol>
          </li>
        </ol>
      </div>
      <ol class="strikes-list">
        <li class="strike" data-strike data-action-index="0"><section></section></li>
        <li class="strike" data-strike data-action-index="1"><section></section></li>
      </ol>`;
    document.body.appendChild(root);
    return root;
  }

  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const listLayout = root => [...root.querySelectorAll('ol.formula-list > li')].map(li => {
    if (li.classList.contains('afl-header')) return `# ${li.dataset.aflTarget}`;
    if (li.classList.contains('afl-placeholder')) return `- ${li.dataset.aflTarget}`;
    if (li.classList.contains('empty')) return 'empty slot';
    return `${li.querySelector('h4').textContent} @ ${li.dataset.aflTarget}`;
  });

  afterEach(() => {
    document.body.innerHTML = '';
    delete global.fromUuid;
  });

  test('rows stay in PF2e\'s list, grouped under section header rows', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    // Clubhead before Mage Bane in PF2e's order: the pair still shows first poison on top.
    const root = sheetRoot([CLUBHEAD, CERULEAN, MAGE_BANE, OBLIVION, SLOUGHING]);

    await renderAlchemySections(actor, root);

    // Stacks stay where they were put: Cerulean and Oblivion lend their one dose each to the
    // coating, Sloughing Toxin one of its 2 to the injection.
    expect(listLayout(root)).toEqual([
      '# none',
      'Cerulean Scourge @ none',
      'Oblivion Essence @ none',
      'Sloughing Toxin @ none',
      '# coat:needle',
      'Cerulean Scourge @ coat:needle',
      'Oblivion Essence @ coat:needle',
      '# inject:needle',
      'Sloughing Toxin @ inject:needle',
      '# pool:shuriken',
      'Clubhead Poison @ pool:shuriken',
      'Mage Bane @ pool:shuriken',
      'PF2E_AFFLICTIONER.LOADOUT.DOUBLE_ROW:Mage Bane,Clubhead Poison @ pool:shuriken',
      'empty slot',
    ]);
    expect(root.querySelector('li.crafting-entry').style.getPropertyValue('--controls-width')).toBe('4.5rem');

    const stack = root.querySelector(`li.formula-item[data-item-uuid="${SLOUGHING.uuid}"]`);
    const input = stack.querySelector('input[data-craft-quantity]');
    expect(input.value).toBe('1');
    const seen = [];
    input.addEventListener('change', () => seen.push(input.value));
    input.value = '3';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(seen).toEqual(['4']);

    const dose = root.querySelector(`li.afl-dose-row[data-afl-dose-uuid="${SLOUGHING.uuid}"]`);
    expect(dose.dataset.aflTarget).toBe('inject:needle');
    expect(dose.querySelector('.afl-dose-qty').textContent).toBe('1');
    expect(dose.draggable).toBe(true);
  });

  test('stacks show what Double Poisons leave, double rows show their count, 2× only where a dose is left', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const root = sheetRoot(ALL);

    await renderAlchemySections(actor, root);

    const row = f => root.querySelector(`li.formula-item[data-item-uuid="${f.uuid}"]`);
    expect(row(MAGE_BANE).querySelector('input[data-craft-quantity]').value).toBe('2');
    expect(row(CLUBHEAD).querySelector('input[data-craft-quantity]').value).toBe('0');
    const double = root.querySelector('li.afl-double-row');
    expect(double.querySelector('.afl-dose-qty').textContent).toBe('2');
    expect(double.querySelector('.cost').textContent.trim()).toBe('PF2E.SavesFortitudeShort');
    expect(row(MAGE_BANE).querySelector('.afl-x2').className).toBe('afl-x2 afl-x2-idle');
    expect(row(CLUBHEAD).querySelector('.afl-x2').className).toBe('afl-x2 afl-x2-disabled');
    const dose = f => root.querySelector(`li.afl-dose-row[data-afl-dose-uuid="${f.uuid}"]`);
    expect(row(CERULEAN).querySelector('input[data-craft-quantity]').value).toBe('0');
    expect(dose(CERULEAN).querySelector('.dc .afl-bracket-top')).not.toBeNull();
    expect(dose(OBLIVION).querySelector('.dc .afl-bracket-bottom')).not.toBeNull();
    expect(dose(CERULEAN).querySelector('[data-afl="remove-dose"]')).not.toBeNull();
    expect(dose(CERULEAN).querySelector('.afl-x2')).toBeNull();
    expect(root.querySelector('.afl-header[data-afl-target="coat:needle"]').textContent).toContain('DOUBLE_POISON');
  });

  test('2× pairs one dose of each, and a poison can be in Double Poisons with different partners', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, {
      assignments: [MAGE_BANE, CLUBHEAD, CERULEAN].map(f => ({ uuid: f.uuid, target: 'pool:shuriken' })),
    });

    const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);
    expect(await clickDoublePoison(actor, 'pool:shuriken', MAGE_BANE.uuid, poisons)).toBe('picked');
    const root = sheetRoot([MAGE_BANE, CLUBHEAD, CERULEAN]);
    await renderAlchemySections(actor, root);
    const states = [...root.querySelectorAll('.afl-x2')].map(b => b.className.replace('afl-x2 afl-x2-', ''));
    expect(states).toEqual(['pending', 'candidate', 'candidate']);
    expect(root.querySelector('.afl-header[data-afl-target="pool:shuriken"]').textContent).toContain('HINT_PICK_PARTNER');

    expect(await clickDoublePoison(actor, 'pool:shuriken', CERULEAN.uuid, poisons)).toBe('paired');
    expect(await clickDoublePoison(actor, 'pool:shuriken', MAGE_BANE.uuid, poisons)).toBe('picked');
    expect(await clickDoublePoison(actor, 'pool:shuriken', CLUBHEAD.uuid, poisons)).toBe('paired');
    expect(PoisonLoadoutService.getPlan(actor).pairs).toEqual([
      { target: 'pool:shuriken', a: MAGE_BANE.uuid, b: CERULEAN.uuid, saveType: 'fortitude', count: 1 },
      { target: 'pool:shuriken', a: MAGE_BANE.uuid, b: CLUBHEAD.uuid, saveType: 'fortitude', count: 1 },
    ]);
    const derived = derivePlan(PoisonLoadoutService.getPlan(actor), poisons);
    expect(derived.pools.find(p => p.uuid === MAGE_BANE.uuid).count).toBe(2);

    // Cerulean has 1 dose and it is used: another pair with it is refused.
    expect(await clickDoublePoison(actor, 'pool:shuriken', CLUBHEAD.uuid, poisons)).toBe('picked');
    expect(await clickDoublePoison(actor, 'pool:shuriken', CERULEAN.uuid, poisons)).toBeNull();
    expect(ui.notifications.warn).toHaveBeenLastCalledWith(expect.stringContaining('NO_DOSE_TO_PAIR'));
    expect(PoisonLoadoutService.getPlan(actor).pairs).toHaveLength(2);

    expect(await clickDoublePoison(actor, 'pool:shuriken', CLUBHEAD.uuid, poisons)).toBe('picked');
    expect(await clickDoublePoison(actor, 'pool:shuriken', CLUBHEAD.uuid, poisons)).toBe('cancelled');
  });

  test('a double row counts up while doses last, down, and gives its doses back', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);
    const pairCount = () => PoisonLoadoutService.getPlan(actor).pairs.find(p => p.target === 'pool:shuriken')?.count ?? 0;

    expect(await adjustDouble(actor, 'pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 'fortitude', 1, poisons)).toBe(false);
    expect(pairCount()).toBe(2);
    await adjustDouble(actor, 'pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 'fortitude', -1, poisons);
    expect(pairCount()).toBe(1);
    await adjustDouble(actor, 'pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 'fortitude', null, poisons);
    expect(pairCount()).toBe(0);
  });

  test('pairing poisons with different saves asks which save to use', async () => {
    const reflex = formula('Reflex Toxin', 2, { save: 'reflex' });
    const actor = makeActor({ prepared: [MAGE_BANE, reflex] });
    addItem(actor, { _id: 'shuriken', type: 'weapon', name: 'Shuriken of Blows', system: { baseItem: 'shuriken', traits: { value: ['thrown'] } } }, 10);
    const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);
    await PoisonLoadoutService.savePlan(actor, { assignments: [MAGE_BANE, reflex].map(f => ({ uuid: f.uuid, target: 'pool:shuriken' })) });
    jest.spyOn(WeaponCoatingService, '_chooseDoublePoisonSaveType').mockResolvedValue('reflex');

    await clickDoublePoison(actor, 'pool:shuriken', MAGE_BANE.uuid, poisons);
    await clickDoublePoison(actor, 'pool:shuriken', reflex.uuid, poisons);

    expect(PoisonLoadoutService.getPlan(actor).pairs[0].saveType).toBe('reflex');
  });

  test('works in a slot-prepared Advanced Alchemy entry and leaves other abilities alone', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    actor.crafting.abilities.push({ slug: 'munitions-crafter', isDailyPrep: true, getPreparedCraftingFormulas: async () => [], canCraft: () => false });
    const root = sheetRoot([MAGE_BANE], { entryClass: 'crafting-entry item-container item' });
    const munitions = document.createElement('li');
    munitions.className = 'crafting-entry item-container item';
    munitions.dataset.containerType = 'craftingEntry';
    munitions.dataset.ability = 'munitions-crafter';
    munitions.innerHTML = '<ol class="directory-list item-list formula-list"></ol>';
    root.querySelector('.crafting-entry-list').appendChild(munitions);

    await renderAlchemySections(actor, root);

    expect(root.querySelector('li.formula-item[data-item-uuid] ').dataset.aflTarget).toBe('pool:shuriken');
    expect(munitions.querySelector('.afl-header')).toBeNull();
  });

  test('a stack moves whole, a Green Needle section takes one dose off it and gives it back', async () => {
    const { actor } = setupVerana();
    const mythotoxin = formula('Mythotoxin', 3);
    global.fromUuid = jest.fn(async uuid => (uuid === mythotoxin.uuid ? mythotoxin.item : null));
    const ability = actor.crafting.abilities[0];
    const plan = () => PoisonLoadoutService.getPlan(actor);

    await dropFormula(actor, 'advanced-alchemy', 'pool:shuriken', mythotoxin.uuid);
    expect(ability.prepareFormula).toHaveBeenCalledWith(mythotoxin.uuid);
    expect(plan().assignments).toEqual([{ uuid: mythotoxin.uuid, target: 'pool:shuriken' }]);

    await dropFormula(actor, 'advanced-alchemy', 'inject:needle', mythotoxin.uuid, { from: 'pool:shuriken' });
    expect(ability.prepareFormula).toHaveBeenCalledTimes(1);
    expect(plan().assignments).toEqual([{ uuid: mythotoxin.uuid, target: 'pool:shuriken' }]);
    expect(plan().doses).toEqual([{ target: 'inject:needle', uuid: mythotoxin.uuid }]);

    await dropFormula(actor, 'advanced-alchemy', 'coat:needle', mythotoxin.uuid, { from: 'inject:needle', wholeStack: false });
    expect(plan().doses).toEqual([{ target: 'coat:needle', uuid: mythotoxin.uuid }]);

    // The dose stays in the section it is dropped on, apart from its stack.
    await dropFormula(actor, 'advanced-alchemy', 'none', mythotoxin.uuid, { from: 'coat:needle' });
    expect(plan().doses).toEqual([]);
    expect(plan().assignments).toEqual([{ uuid: mythotoxin.uuid, target: 'pool:shuriken' }]);
    expect(plan().splits).toEqual([{ uuid: mythotoxin.uuid, target: 'none', count: 1 }]);

    await dropFormula(actor, 'advanced-alchemy', 'none', mythotoxin.uuid, { from: 'pool:shuriken' });
    expect(plan().assignments).toEqual([]);
  });

  test('a dose dragged out of a Green Needle section stays where it is dropped, apart from its stack', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, { ...fullPlan, assignments: [...fullPlan.assignments, { uuid: SLOUGHING.uuid, target: 'pool:shuriken' }] });
    global.fromUuid = jest.fn(async uuid => ALL.find(f => f.uuid === uuid)?.item);
    const plan = () => PoisonLoadoutService.getPlan(actor);

    await dropFormula(actor, 'advanced-alchemy', 'none', SLOUGHING.uuid, { from: 'inject:needle' });
    expect(plan().doses.map(d => d.uuid)).toEqual([CERULEAN.uuid, OBLIVION.uuid]);
    expect(plan().splits).toEqual([{ uuid: SLOUGHING.uuid, target: 'none', count: 1 }]);
    const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);
    const derived = derivePlan(plan(), poisons);
    expect(derived.pools.filter(p => p.uuid === SLOUGHING.uuid)).toEqual([{ target: 'pool:shuriken', uuid: SLOUGHING.uuid, count: 1 }]);

    const root = sheetRoot(ALL);
    await renderAlchemySections(actor, root);
    const split = root.querySelector(`li.afl-split-row[data-afl-split-uuid="${SLOUGHING.uuid}"]`);
    expect(split.dataset.aflTarget).toBe('none');
    expect(split.querySelector('.afl-split-qty').textContent).toBe('1');
    expect(root.querySelector(`li[data-item-uuid="${SLOUGHING.uuid}"] input[data-craft-quantity]`).value).toBe('1');

    // Dragged back to its stack's section it joins the stack again; ✕ on a dose sends it to not
    // applied, which for a stack already there is the stack.
    await dropFormula(actor, 'advanced-alchemy', 'pool:shuriken', SLOUGHING.uuid, { from: 'none', split: true });
    expect(plan().splits).toEqual([]);
    await removeDose(actor, 'coat:needle', CERULEAN.uuid);
    expect(plan().splits).toEqual([]);
    await dropFormula(actor, 'advanced-alchemy', 'inject:needle', MAGE_BANE.uuid, { from: 'pool:shuriken' });
    await removeDose(actor, 'inject:needle', MAGE_BANE.uuid);
    expect(plan().splits).toEqual([{ uuid: MAGE_BANE.uuid, target: 'none', count: 1 }]);
  });

  test('a section cannot take a dose the stack does not have', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    global.fromUuid = jest.fn(async uuid => ALL.find(f => f.uuid === uuid)?.item);

    expect(await dropFormula(actor, 'advanced-alchemy', 'inject:needle', CERULEAN.uuid)).toBe(false);
    await removeDose(actor, 'inject:needle', SLOUGHING.uuid);
    expect(await dropFormula(actor, 'advanced-alchemy', 'inject:needle', CERULEAN.uuid)).toBe(false);
    expect(ui.notifications.warn).toHaveBeenLastCalledWith(expect.stringContaining('NO_DOSE_LEFT'));
  });

  test('a full Green Needle section refuses another poison', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    global.fromUuid = jest.fn(async () => MAGE_BANE.item);

    expect(await dropFormula(actor, 'advanced-alchemy', 'coat:needle', MAGE_BANE.uuid)).toBe(false);
    expect(ui.notifications.warn).toHaveBeenCalledWith(expect.stringContaining('SECTION_FULL'));
  });

  test('a drop that PF2e refuses for lack of slots is not assigned', async () => {
    const { actor } = setupVerana();
    const mythotoxin = formula('Mythotoxin', 3);
    global.fromUuid = jest.fn(async () => mythotoxin.item);
    actor.crafting.abilities[0].prepareFormula = jest.fn(async () => {});

    expect(await dropFormula(actor, 'advanced-alchemy', 'pool:shuriken', mythotoxin.uuid)).toBe(false);
    expect(PoisonLoadoutService.getPlan(actor).assignments).toEqual([]);
  });

  test('only injury poisons can be dropped on a weapon', async () => {
    const { actor } = setupVerana();
    const vial = { uuid: 'Compendium.vial', name: 'Versatile Vial', type: 'weapon', system: { traits: { value: ['bomb'] } } };
    global.fromUuid = jest.fn(async () => vial);

    expect(await dropFormula(actor, 'advanced-alchemy', 'pool:shuriken', vial.uuid)).toBe(false);
    expect(ui.notifications.warn).toHaveBeenCalledWith(expect.stringContaining('NOT_INJURY_POISON'));
  });

  test('a drop on a section row is handled there and kept from the sheet', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const root = sheetRoot(ALL);
    await renderAlchemySections(actor, root);
    global.fromUuid = jest.fn(async uuid => ALL.find(f => f.uuid === uuid)?.item);
    const sheetDrop = jest.fn();
    root.addEventListener('drop', sheetDrop);

    const event = new Event('drop', { bubbles: true, cancelable: true });
    event.dataTransfer = { getData: () => JSON.stringify({ pf2e: { type: 'CraftingFormula', itemUuid: SLOUGHING.uuid }, uuid: SLOUGHING.uuid, ability: 'advanced-alchemy' }) };
    root.querySelector(`li.formula-item[data-item-uuid="${MAGE_BANE.uuid}"] h4`).dispatchEvent(event);
    await flush();
    await flush();

    expect(sheetDrop).not.toHaveBeenCalled();
    expect(PoisonLoadoutService.getPlan(actor).assignments.find(a => a.uuid === SLOUGHING.uuid).target).toBe('pool:shuriken');
  });

  test('the strike picker lists doses with icons and hoverable links, and selects on click', async () => {
    const { actor, shuriken, needle } = await loadedVerana();
    for (const item of actor._items) item.uuid = `Actor.verana.Item.${item.id}`;
    actor.system.actions = [{ item: shuriken }, { item: needle }];
    const root = sheetRoot([]);

    renderStrikeControls(actor, root);

    const [shurikenRow, needleRow] = root.querySelectorAll('li.strike');
    expect(needleRow.querySelectorAll('.afl-slot-info a.content-link')).toHaveLength(2);
    expect(needleRow.querySelector('[data-afl-strike="inject"]')).not.toBeNull();

    shurikenRow.querySelector('[data-afl-strike="pick"]').click();
    const menu = document.body.querySelector('.afl-dose-menu');
    const options = [...menu.querySelectorAll('.afl-dose-option')];
    expect(options.map(o => o.textContent.replace(/\s+/g, ' ').trim())).toEqual([
      'PF2E_AFFLICTIONER.LOADOUT.NO_POISON',
      'Mage Bane×2',
      'Double Poison: Mage Bane + Clubhead Poison×2',
    ]);
    expect(options[1].querySelector('img.afl-icon')).not.toBeNull();
    expect(options[1].querySelector('a.content-link').dataset.uuid).toMatch(/^Actor\.verana\.Item\./);

    const bodyClick = jest.fn();
    document.body.addEventListener('click', bodyClick);
    options[1].querySelector('a.content-link').click();
    await flush();
    expect(bodyClick).not.toHaveBeenCalled();
    expect(document.body.querySelector('.afl-dose-menu')).toBeNull();
    expect(PoisonLoadoutService.getSelectedDose(actor, shuriken)?.name).toBe('Mage Bane');
  });

  test('clicking the picker again closes its menu', () => {
    const { actor, shuriken } = setupVerana();
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    expect(openDoseMenu(actor, shuriken, anchor)).not.toBeNull();
    expect(openDoseMenu(actor, shuriken, anchor)).toBeNull();
    expect(document.body.querySelector('.afl-dose-menu')).toBeNull();
  });
});

describe('saved plans', () => {
  afterEach(() => {
    delete global.fromUuid;
  });

  test('a plan saved in the earlier slot layout can be changed afterwards', async () => {
    const { actor } = setupVerana();
    // Foundry merges flag updates, so the old slots key stays unless it is cleared.
    await actor.setFlag(MODULE_ID, 'poisonLoadout', {
      assignments: [{ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' }],
      slots: [{ target: 'coat:needle', a: CERULEAN.uuid, b: OBLIVION.uuid }],
    });
    global.fromUuid = jest.fn(async uuid => ALL.find(f => f.uuid === uuid)?.item);

    expect(await dropFormula(actor, 'advanced-alchemy', 'none', CERULEAN.uuid, { from: 'coat:needle' })).toBe(true);
    expect(await dropFormula(actor, 'advanced-alchemy', 'pool:shuriken', OBLIVION.uuid, { from: 'coat:needle' })).toBe(true);

    expect(PoisonLoadoutService.getPlan(actor).doses).toEqual([]);
    expect(PoisonLoadoutService.getPlan(actor).assignments).toEqual([{ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' }]);
    expect(PoisonLoadoutService.getPlan(actor).splits).toEqual([{ uuid: OBLIVION.uuid, target: 'pool:shuriken', count: 1 }]);
  });

  test('formulas no longer prepared do not fill a section', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, {
      doses: [{ target: 'coat:needle', uuid: 'Compendium.gone.one' }, { target: 'coat:needle', uuid: 'Compendium.gone.two' }],
    });
    global.fromUuid = jest.fn(async uuid => ALL.find(f => f.uuid === uuid)?.item);

    expect(await dropFormula(actor, 'advanced-alchemy', 'coat:needle', CERULEAN.uuid)).toBe(true);
    expect(PoisonLoadoutService.getPlan(actor).doses).toEqual([{ target: 'coat:needle', uuid: CERULEAN.uuid }]);
  });
});

describe('Magnum Opus at daily crafting', () => {
  function opusActor({ points = 3, rollOptions = ['albedo', 'rubedo'] } = {}) {
    const setup = setupVerana();
    const { actor } = setup;
    for (const slug of ['magnum-opus-dedication', 'powerful-alchemy']) actor._items.push(new FakeItem(actor, { type: 'feat', name: slug, system: { slug } }));
    actor.system.resources = { mythicPoints: { value: points } };
    actor.level = 20;
    actor.classDC = { dc: { value: 44 }, modifiers: [{ slug: 'proficiency', modifier: 26 }] };
    actor.getRollOptions = () => rollOptions;
    actor.update = jest.fn(async changes => {
      for (const [path, value] of Object.entries(changes)) setPath(actor, path, value);
    });
    game.pf2e = { settings: { variants: { pwol: { enabled: false } } } };
    return setup;
  }

  function withCheck(f) {
    const source = poisonSource(f.item.name);
    source.system.description = { value: '<p>Saving Throw @Check[fortitude|dc:31]; flat @Check[flat|dc:5]</p>' };
    return source;
  }

  afterEach(() => {
    delete game.pf2e;
  });

  test('mythic class DC is the class DC + 5, not twice with the effect\'s toggle on', () => {
    const { actor } = opusActor();
    expect(MagnumOpusService.mythicClassDC(actor)).toBe(49);
    actor.classDC.dc.value = 49;
    actor.getRollOptions = () => ['mythic-dc'];
    expect(MagnumOpusService.mythicClassDC(actor)).toBe(49);
  });

  const MYTHIC = 'PF2E_AFFLICTIONER.OPUS.MYTHIC_NAME:Mage Bane';

  test('M splits the planned doses off the batch into a mythic stack, a Mythic Point each', async () => {
    const { actor } = opusActor();
    addItem(actor, withCheck(MAGE_BANE), 4);
    await PoisonLoadoutService.savePlan(actor, { opus: [{ uuid: MAGE_BANE.uuid, mythic: 2 }] });

    await PoisonLoadoutService.bakeOpus(actor);
    await PoisonLoadoutService.bakeOpus(actor);

    expect(looseNames(actor)).toEqual(['Mage Bane×2', `${MYTHIC}×2`]);
    const mythic = actor._items.find(item => item.name === MYTHIC);
    expect(mythic.flags[MODULE_ID].opus).toEqual({ mythicDC: 49, formulaUuid: MAGE_BANE.uuid });
    expect(mythic.system.description.value).toBe('<p>Saving Throw @Check[fortitude|dc:49]; flat @Check[flat|dc:5]</p>');
    expect(actor._items.find(item => item.name === 'Mage Bane').system.description.value).toContain('dc:31');
    expect(actor.system.resources.mythicPoints.value).toBe(1);
    expect(ChatMessage.create).toHaveBeenCalledTimes(1);
  });

  test('M stops when the Mythic Points run out; an old whole-batch toggle means the whole batch', async () => {
    const { actor } = opusActor({ points: 3 });
    addItem(actor, withCheck(MAGE_BANE), 4);
    await PoisonLoadoutService.savePlan(actor, { opus: [{ uuid: MAGE_BANE.uuid, mythicDC: true }] });
    expect(PoisonLoadoutService.getPlan(actor).opus[0].mythic).toBe(99);

    await PoisonLoadoutService.bakeOpus(actor);

    expect(looseNames(actor)).toEqual(['Mage Bane×1', `${MYTHIC}×3`]);
    expect(actor.system.resources.mythicPoints.value).toBe(0);
    expect(ui.notifications.warn).toHaveBeenCalledWith(expect.stringContaining('NO_POINTS'));
  });

  test('a mythic stack is its own formula in the loadout, and its own choice on the shuriken', async () => {
    const { actor, shuriken } = opusActor({ points: 5 });
    await PoisonLoadoutService.savePlan(actor, {
      assignments: [{ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' }, { uuid: `${MAGE_BANE.uuid}#mythic`, target: 'pool:shuriken' }],
      doses: [{ target: 'inject:needle', uuid: `${MAGE_BANE.uuid}#mythic` }],
      opus: [{ uuid: MAGE_BANE.uuid, mythic: 2 }],
    });
    const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);
    expect(poisons.filter(f => f.uuid.startsWith(MAGE_BANE.uuid)).map(f => [f.uuid, f.quantity])).toEqual([
      [MAGE_BANE.uuid, 2],
      [`${MAGE_BANE.uuid}#mythic`, 2],
    ]);
    addItem(actor, withCheck(MAGE_BANE), 4);

    await PoisonLoadoutService.prepareDaily(actor);

    expect(contentsOf(actor, 'pool:shuriken')).toEqual(['Mage Bane×2', `${MYTHIC}×1`]);
    expect(contentsOf(actor, 'inject:needle')).toEqual([`${MYTHIC}×1`]);
    expect(PoisonLoadoutService.getPoolDoses(actor, shuriken).map(item => item.name).sort()).toEqual(['Mage Bane', MYTHIC]);
  });

  test('M on a batch moves a dose to its mythic stack, in the same section; M on that stack moves it back', async () => {
    const { actor } = opusActor();
    await PoisonLoadoutService.savePlan(actor, { assignments: [{ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' }] });
    const key = `${MAGE_BANE.uuid}#mythic`;
    const toggle = (k, section = 'pool:shuriken') => toggleOpusDose(actor, k, section, 'mythic', 2, 3);

    expect(await toggle(MAGE_BANE.uuid)).toBe(true);
    expect(await toggle(MAGE_BANE.uuid)).toBe(true);
    expect(await toggle(MAGE_BANE.uuid)).toBe(false);
    let plan = PoisonLoadoutService.getPlan(actor);
    expect(plan.opus).toEqual([{ uuid: MAGE_BANE.uuid, mythic: 2, prima: null }]);
    expect(plan.assignments).toContainEqual({ uuid: key, target: 'pool:shuriken' });

    await toggle(key);
    await toggle(key);
    plan = PoisonLoadoutService.getPlan(actor);
    expect(plan.opus).toEqual([]);
    expect(plan.assignments).toEqual([{ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' }]);
  });

  test('M and PM on a dose keep it where it is: on the needle, or split off in its section', async () => {
    const { actor } = opusActor({ points: 4, rollOptions: [] });
    await PoisonLoadoutService.savePlan(actor, {
      assignments: [{ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' }],
      doses: [{ target: 'inject:needle', uuid: MAGE_BANE.uuid }],
      splits: [{ uuid: MAGE_BANE.uuid, target: 'none', count: 1 }],
    });
    const plan = () => PoisonLoadoutService.getPlan(actor);
    const mythic = `${MAGE_BANE.uuid}#mythic`;

    // The injection dose becomes the mythic one, still on the needle.
    await toggleOpusDose(actor, MAGE_BANE.uuid, 'inject:needle', 'mythic', 4, 1);
    expect(plan().doses).toEqual([{ target: 'inject:needle', uuid: mythic }]);
    // The not-applied dose becomes a mythic one, still not applied (the mythic stack's section).
    await toggleOpusDose(actor, MAGE_BANE.uuid, 'none', 'mythic', 4, 1);
    expect(plan().splits).toEqual([]);
    expect(plan().assignments.some(a => a.uuid === mythic)).toBe(false);
    // A shuriken dose gets Prima Materia; its row starts in the shuriken section.
    await toggleOpusDose(actor, MAGE_BANE.uuid, 'pool:shuriken', 'prima', 4, 1);
    expect(plan().assignments).toContainEqual({ uuid: `${MAGE_BANE.uuid}#prima`, target: 'pool:shuriken' });
    expect(plan().opus).toEqual([{ uuid: MAGE_BANE.uuid, mythic: 2, prima: 'regular' }]);
    expect(await toggleOpusDose(actor, mythic, 'inject:needle', 'prima', 4, 1)).toBe(false);
    // M on the Prima Materia dose makes it a mythic Prima Materia dose.
    await toggleOpusDose(actor, `${MAGE_BANE.uuid}#prima`, 'pool:shuriken', 'mythic', 4, 1);
    expect(plan().opus).toEqual([{ uuid: MAGE_BANE.uuid, mythic: 3, prima: 'mythic' }]);
    expect(plan().assignments).toContainEqual({ uuid: `${MAGE_BANE.uuid}#mythic#prima`, target: 'pool:shuriken' });
    expect(plan().assignments.some(a => a.uuid === `${MAGE_BANE.uuid}#prima`)).toBe(false);

    // Daily crafting puts each kind of dose where it was planned.
    addItem(actor, withCheck(MAGE_BANE), 4);
    await PoisonLoadoutService.prepareDaily(actor);
    const PRIMA_MYTHIC = 'PF2E_AFFLICTIONER.OPUS.PRIMA_NAME:PF2E_AFFLICTIONER.OPUS.MYTHIC_NAME:Mage Bane';
    expect(contentsOf(actor, 'pool:shuriken')).toEqual(['Mage Bane×1', `${PRIMA_MYTHIC}×1`]);
    expect(contentsOf(actor, 'inject:needle')).toEqual([`${MYTHIC}×1`]);
    expect(looseNames(actor)).toEqual([`${MYTHIC}×1`]);
  });

  test('PM splits off one dose with Prima Materia, up to the limit, while points last', async () => {
    const { actor } = opusActor({ points: 1, rollOptions: [] });
    addItem(actor, withCheck(MAGE_BANE), 4);
    addItem(actor, withCheck(CLUBHEAD), 2);
    await PoisonLoadoutService.savePlan(actor, { opus: [{ uuid: MAGE_BANE.uuid, primaMateria: true }, { uuid: CLUBHEAD.uuid, primaMateria: true }] });

    await PoisonLoadoutService.bakeOpus(actor);

    expect(looseNames(actor)).toEqual(['Clubhead Poison×2', 'Mage Bane×3', 'PF2E_AFFLICTIONER.OPUS.PRIMA_NAME:Mage Bane×1']);
    expect(actor.system.resources.mythicPoints.value).toBe(0);
    // The spent point stays out of the maximum, as an effect the player removes.
    const lowered = actor._items.filter(item => item.type === 'effect');
    expect(lowered.map(item => [item.name, item.system.rules, item.system.duration.unit])).toEqual([
      ['PF2E_AFFLICTIONER.OPUS.PRIMA_POINT_EFFECT:Mage Bane', [{ key: 'ActiveEffectLike', mode: 'add', path: 'system.resources.mythicPoints.max', value: -1 }], 'unlimited'],
    ]);
    expect(ui.notifications.warn).toHaveBeenCalledWith(expect.stringContaining('PRIMA_LIMIT'));
    const dose = actor._items.find(item => item.name.startsWith('PF2E_AFFLICTIONER.OPUS.PRIMA_NAME'));
    expect(itemMatchesFormula(dose, MAGE_BANE)).toBe(true);
  });

  test('baked items become afflictions with the mythic DC and stage 0', () => {
    jest.restoreAllMocks();
    const item = {
      flags: { [MODULE_ID]: { opus: { mythicDC: 48, primaMateria: true } } },
      system: { traits: { otherTags: [] } },
    };
    const data = MagnumOpusService.applyToAffliction(item, { dc: 31, stages: [{ number: 1, duration: { value: 1, unit: 'round' } }] });
    expect(data.dc).toBe(48);
    expect(data.hasPrimaMateria).toBe(true);
    expect(data.stageZero.duration).toEqual({ value: 1, unit: 'round' });
    expect(data.maxDuration).toBeNull();
  });

  test('items tagged by the homebrew effects count too, and a split copy keeps it as flags', () => {
    const { actor } = opusActor();
    const tagged = addItem(actor, { ...withCheck(MAGE_BANE), system: { ...withCheck(MAGE_BANE).system, traits: { value: ['alchemical', 'infused', 'injury', 'poison'], otherTags: ['alchem-mythic-item', 'apr-item'] } } }, 2);
    tagged.parent = actor;

    expect(MagnumOpusService.applyToAffliction(tagged, { dc: 31, stages: [] })).toMatchObject({ dc: 49, hasPrimaMateria: true });
    const copy = PoisonLoadoutService._itemSource(tagged, 1);
    expect(copy.flags[MODULE_ID].opus).toEqual({ mythicDC: 49, primaMateria: true });
    expect(copy.system.description.value).toContain('dc:49');
  });

  test('Powerful Alchemy raises an infused alchemical poison to the class DC at exposure', () => {
    const source = { items: [{ type: 'feat', system: { slug: 'powerful-alchemy' } }], classDC: { dc: { value: 44 } } };
    const low = FeatModifierService.applyExposureFeats({ name: 'Mage Bane', type: 'poison', traits: ['alchemical', 'infused', 'poison'], dc: 31, stages: [] }, { sourceActor: source });
    const high = FeatModifierService.applyExposureFeats({ name: 'X', type: 'poison', traits: ['alchemical', 'infused', 'poison'], dc: 48, stages: [] }, { sourceActor: source });
    const permanent = FeatModifierService.applyExposureFeats({ name: 'Y', type: 'poison', traits: ['alchemical', 'poison'], dc: 26, stages: [] }, { sourceActor: source });
    expect([low.dc, high.dc, permanent.dc]).toEqual([44, 48, 26]);
  });

  test('the M and PM toggles sit in the cost column and respect the Prima Materia limit', async () => {
    const { actor } = opusActor({ rollOptions: [] });
    for (const f of ALL) f.item.system.description = { value: '<p>@Check[fortitude|dc:31]</p>' };
    let root = document.createElement('form');
    root.innerHTML = `<div class="tab crafting" data-tab="crafting"><ol class="crafting-entry-list">
      <li class="crafting-entry item-container item" data-container-type="craftingEntry" data-ability="advanced-alchemy">
        <ol class="directory-list item-list formula-list">${ALL.map(f => `<li class="item formula-item" data-item-uuid="${f.uuid}"><div class="item-name"><h4>${f.item.name}</h4></div><div class="dc"></div><div class="cost"></div><div class="item-controls"></div></li>`).join('')}</ol>
      </li></ol></div>`;
    const markup = root.innerHTML;

    await renderAlchemySections(actor, root);

    const toggles = root.querySelector(`li[data-item-uuid="${MAGE_BANE.uuid}"] .cost .afl-opus-toggles`);
    expect([...toggles.querySelectorAll('.afl-opus')].map(b => b.textContent)).toEqual(['M', 'PM']);
    expect(await toggleOpusDose(actor, MAGE_BANE.uuid, 'none', 'prima', 3, 1)).toBe(true);
    expect(await toggleOpusDose(actor, CLUBHEAD.uuid, 'none', 'prima', 3, 1)).toBe(false);
    expect(await toggleOpusDose(actor, CLUBHEAD.uuid, 'none', 'mythic', 3, 1)).toBe(true);
    expect(PoisonLoadoutService.getPlan(actor).opus).toEqual([
      { uuid: MAGE_BANE.uuid, mythic: 0, prima: 'regular' },
      { uuid: CLUBHEAD.uuid, mythic: 1, prima: null },
    ]);

    root = document.createElement('form');
    root.innerHTML = markup;
    await renderAlchemySections(actor, root);
    const mythicRow = root.querySelector(`li[data-afl-variant-uuid="${CLUBHEAD.uuid}#mythic"]`);
    expect(mythicRow.querySelector('.name').textContent).toBe('PF2E_AFFLICTIONER.OPUS.MYTHIC_NAME:Clubhead Poison');
    expect([...mythicRow.querySelectorAll('.afl-opus')].map(b => `${b.textContent}${b.classList.contains('active') ? '*' : ''}`)).toEqual(['M*', 'PM']);
    expect(mythicRow.previousElementSibling.dataset.itemUuid).toBe(CLUBHEAD.uuid);
    for (const f of ALL) delete f.item.system.description;
  });
  test('short of Mythic Points, daily crafting drinks Sweet Quintessence as often as confirmed and sums it up', async () => {
    const { actor } = opusActor({ points: 1, rollOptions: ['rubedo'] });
    actor._items.push(new FakeItem(actor, { type: 'feat', name: 'Sweet Quintessence', system: { slug: 'sweet-quintessence' } }));
    actor.system.attributes = { doomed: { value: 2, max: 4 } };
    addItem(actor, withCheck(MAGE_BANE), 4);
    await PoisonLoadoutService.savePlan(actor, { opus: [{ uuid: MAGE_BANE.uuid, mythic: 3 }] });
    const results = [{ save: 30, degree: 1, rolled: 40, damage: 40, doomed: 1 }, { save: 45, degree: 2, rolled: 30, damage: 15, doomed: 0 }];
    const drink = jest.spyOn(MagnumOpusService, 'drinkSweetQuintessence').mockImplementation(async () => results.shift());
    expect(MagnumOpusService.sweetQuintessenceUses(actor, 2, 1)).toBe(2);

    await PoisonLoadoutService.prepareDaily(actor, { sweet: 2 });
    drink.mockRestore();

    expect(looseNames(actor)).toEqual(['Mage Bane×1', `${MYTHIC}×3`]);
    expect(actor.system.resources.mythicPoints.value).toBe(0);
    const summary = ChatMessage.create.mock.calls.map(([data]) => data.content).find(content => content.includes('SWEET.TITLE'));
    expect(summary).toContain('PF2E_AFFLICTIONER.SWEET.LINE:1,30');
    expect(summary).toContain('PF2E_AFFLICTIONER.SWEET.TOTAL:55,1');
    expect(summary).toContain('@Damage[55[spirit]]{PF2E_AFFLICTIONER.SWEET.DAMAGE_LINK:55}');
    expect(summary).toContain(`data-afl-sweet-doomed="1" data-actor-uuid="${actor.uuid}"`);
    expect(ui.notifications.warn).not.toHaveBeenCalledWith(expect.stringContaining('NO_POINTS'));
  });

  test('daily crafting says up front how many Mythic Points Magnum Opus will spend', async () => {
    const { actor } = opusActor({ points: 2, rollOptions: [] });
    for (const f of ALL) f.item.system.description = { value: '<p>@Check[fortitude|dc:31]</p>' };
    await PoisonLoadoutService.savePlan(actor, { opus: [{ uuid: MAGE_BANE.uuid, mythic: 2 }, { uuid: CLUBHEAD.uuid, primaMateria: true }] });
    expect(await PoisonLoadoutService.opusCost(actor)).toEqual({ mythic: 2, prima: 1, total: 3, points: 2 });

    const confirm = jest.fn(async () => false);
    global.foundry = { applications: { api: { DialogV2: { confirm } } } };
    const perform = jest.fn(async function () { this.actor.flags.pf2e = { dailyCraftingComplete: true }; return 'crafted'; });
    class Crafting {}
    Crafting.prototype.performDailyCrafting = perform;
    Object.setPrototypeOf(actor.crafting, Crafting.prototype);
    actor.crafting.actor = actor;
    game.actors = [actor];
    wrapDailyCrafting();

    expect(await actor.crafting.performDailyCrafting()).toBeNull();
    expect(perform).not.toHaveBeenCalled();
    expect(confirm.mock.calls[0][0].content).toContain('COST_CONFIRM');
    expect(confirm.mock.calls[0][0].content).toContain('COST_SHORT:1');

    confirm.mockResolvedValue(true);
    addItem(actor, withCheck(MAGE_BANE), 4);
    addItem(actor, withCheck(CLUBHEAD), 2);
    perform.mockImplementation(async function () { this.actor.flags.pf2e = { dailyCraftingComplete: true }; return 'crafted'; });
    expect(await actor.crafting.performDailyCrafting()).toBe('crafted');
    expect(actor.system.resources.mythicPoints.value).toBe(0);
    expect(await PoisonLoadoutService.opusCost(actor, { crafted: true })).toMatchObject({ mythic: 0, prima: 1, total: 1 });

    delete global.foundry;
    delete game.actors;
    for (const f of ALL) delete f.item.system.description;
  });

  test('the Green Needle only takes a second poison that makes a legal Double Poison', async () => {
    const { actor } = setupVerana();
    actor._items = actor._items.filter(item => item.system?.slug !== 'double-poison');
    global.fromUuid = jest.fn(async uuid => ALL.find(f => f.uuid === uuid)?.item);

    expect(await dropFormula(actor, 'advanced-alchemy', 'coat:needle', CERULEAN.uuid)).toBe(true);
    expect(await dropFormula(actor, 'advanced-alchemy', 'coat:needle', OBLIVION.uuid)).toBe(false);
    expect(ui.notifications.warn).toHaveBeenCalledWith('PF2E_AFFLICTIONER.LOADOUT.PROBLEM_NO_FEAT');
    expect(PoisonLoadoutService.getPlan(actor).doses).toEqual([{ target: 'coat:needle', uuid: CERULEAN.uuid }]);
  });

  test('two Prima Materia doses on the needle make a Double Poison with stage 0; a mixed pair is refused', async () => {
    const { actor } = opusActor({ points: 2, rollOptions: ['albedo'] });
    global.fromUuid = jest.fn(async uuid => ALL.find(f => f.uuid === uuid)?.item);
    await PoisonLoadoutService.savePlan(actor, { doses: [{ target: 'coat:needle', uuid: CERULEAN.uuid }, { target: 'coat:needle', uuid: OBLIVION.uuid }] });
    await toggleOpusDose(actor, CERULEAN.uuid, 'coat:needle', 'prima', 1, 2);
    await toggleOpusDose(actor, OBLIVION.uuid, 'coat:needle', 'prima', 1, 2);
    const prima = f => `${f.uuid}#prima`;
    expect(PoisonLoadoutService.getPlan(actor).doses).toEqual([{ target: 'coat:needle', uuid: prima(CERULEAN) }, { target: 'coat:needle', uuid: prima(OBLIVION) }]);

    addItem(actor, poisonSource('Cerulean Scourge'), 1);
    addItem(actor, poisonSource('Oblivion Essence'), 1);
    const stagesOf = jest.spyOn(PoisonLoadoutService, 'getItemAffliction').mockImplementation((_actor, item) => ({
      name: item.name, dc: 30, saveType: 'fortitude', traits: ['poison'],
      stages: [{ number: 1, effects: 'x', duration: { value: 1, unit: 'round' } }],
      ...(MagnumOpusService.itemOpus(item).primaMateria ? { hasPrimaMateria: true, stageZero: { number: 0 } } : {}),
    }));
    await PoisonLoadoutService.prepareDaily(actor);
    stagesOf.mockRestore();

    const [double] = PoisonLoadoutService.getContainerContents(actor, PoisonLoadoutService.getContainer(actor, 'coat:needle'));
    expect(PoisonLoadoutService.isDoublePoisonItem(double)).toBe(true);
    expect(double.flags[MODULE_ID].doublePoison.afflictionData).toMatchObject({ hasPrimaMateria: true, stageZero: { number: 0 } });

    await PoisonLoadoutService.savePlan(actor, { doses: [{ target: 'coat:needle', uuid: prima(CERULEAN) }], opus: [{ uuid: CERULEAN.uuid, prima: 'regular' }] });
    expect(await dropFormula(actor, 'advanced-alchemy', 'coat:needle', SLOUGHING.uuid)).toBe(false);
    expect(ui.notifications.warn).toHaveBeenCalledWith('PF2E_AFFLICTIONER.LOADOUT.PRIMA_BOTH');
  });

  test('a Green Needle coating\'s two doses take M and PM together, a Mythic Point each', async () => {
    const { actor } = opusActor({ rollOptions: ['albedo'] });
    await PoisonLoadoutService.savePlan(actor, { doses: [{ target: 'coat:needle', uuid: `${CERULEAN.uuid}#mythic` }, { target: 'coat:needle', uuid: OBLIVION.uuid }], opus: [{ uuid: CERULEAN.uuid, mythic: 1 }] });
    const totals = new Map([[CERULEAN.uuid, 1], [OBLIVION.uuid, 1]]);
    const keys = () => PoisonLoadoutService.getPlan(actor).doses.map(d => d.uuid);
    const toggle = what => toggleOpusDoses(actor, keys(), 'coat:needle', what, totals, 2);

    // Mixed: the one not yet mythic joins the other.
    await toggle('mythic');
    expect(keys()).toEqual([`${CERULEAN.uuid}#mythic`, `${OBLIVION.uuid}#mythic`]);
    expect(PoisonLoadoutService.getPlan(actor).opus).toEqual([{ uuid: CERULEAN.uuid, mythic: 1, prima: null }, { uuid: OBLIVION.uuid, mythic: 1, prima: null }]);
    await toggle('prima');
    expect(keys()).toEqual([`${CERULEAN.uuid}#mythic#prima`, `${OBLIVION.uuid}#mythic#prima`]);
    await toggle('mythic');
    expect(keys()).toEqual([`${CERULEAN.uuid}#prima`, `${OBLIVION.uuid}#prima`]);
    await toggle('prima');
    expect(keys()).toEqual([CERULEAN.uuid, OBLIVION.uuid]);
    expect(PoisonLoadoutService.getPlan(actor).opus).toEqual([]);
  });

  test('a shuriken Double Poison row has M and PM, which change one of its Double Poisons', async () => {
    const { actor } = opusActor({ points: 3, rollOptions: ['albedo'] });
    for (const f of ALL) f.item.system.description = { value: '<p>@Check[fortitude|dc:31]</p>' };
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const root = document.createElement('form');
    root.innerHTML = `<div class="tab crafting" data-tab="crafting"><ol class="crafting-entry-list">
      <li class="crafting-entry item-container item" data-container-type="craftingEntry" data-ability="advanced-alchemy">
        <ol class="directory-list item-list formula-list">${ALL.map(f => `<li class="item formula-item" data-item-uuid="${f.uuid}"><div class="item-name"><h4>${f.item.name}</h4></div><div class="dc"></div><div class="cost"></div><div class="item-controls"></div></li>`).join('')}</ol>
      </li></ol></div>`;
    await renderAlchemySections(actor, root);
    expect([...root.querySelectorAll('li.afl-double-row .afl-opus')].map(b => b.textContent)).toEqual(['M', 'PM']);
    expect(root.querySelector(`li.afl-dose-row[data-afl-dose-uuid="${CERULEAN.uuid}"]`).dataset.aflGroup).toBe(`${CERULEAN.uuid}|${OBLIVION.uuid}`);
    for (const f of ALL) delete f.item.system.description;

    const totals = new Map(ALL.map(f => [f.uuid, f.quantity]));
    const pair = { a: MAGE_BANE.uuid, b: CLUBHEAD.uuid, saveType: 'fortitude' };
    await toggleOpusDoses(actor, [pair.a, pair.b], 'pool:shuriken', 'mythic', totals, 2, { pair });
    const plan = PoisonLoadoutService.getPlan(actor);
    expect(plan.pairs.filter(p => p.target === 'pool:shuriken')).toEqual([
      { target: 'pool:shuriken', a: MAGE_BANE.uuid, b: CLUBHEAD.uuid, saveType: 'fortitude', count: 1 },
      { target: 'pool:shuriken', a: `${MAGE_BANE.uuid}#mythic`, b: `${CLUBHEAD.uuid}#mythic`, saveType: 'fortitude', count: 1 },
    ]);
    expect(plan.opus).toEqual([{ uuid: MAGE_BANE.uuid, mythic: 1, prima: null }, { uuid: CLUBHEAD.uuid, mythic: 1, prima: null }]);

    craftDailyPoisons(actor);
    await PoisonLoadoutService.prepareDaily(actor);
    expect(actor.system.resources.mythicPoints.value).toBe(1);
    const doubles = PoisonLoadoutService.getContainerContents(actor, PoisonLoadoutService.getContainer(actor, 'pool:shuriken'))
      .filter(item => PoisonLoadoutService.isDoublePoisonItem(item));
    expect(doubles.map(item => [item.flags[MODULE_ID].doublePoison.components.map(c => c.name).join(' + '), item.system.quantity]).sort()).toEqual([
      ['Mage Bane + Clubhead Poison', 1],
      [`${MYTHIC} + PF2E_AFFLICTIONER.OPUS.MYTHIC_NAME:Clubhead Poison`, 1],
    ]);
    expect(contentsOf(actor, 'pool:shuriken')).toContain('Mage Bane×2');
  });

  test('a poison cannot be doubled with its own mythic stack, on the needle or with 2×', async () => {
    const { actor } = opusActor();
    await PoisonLoadoutService.savePlan(actor, {
      assignments: [{ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' }, { uuid: `${MAGE_BANE.uuid}#mythic`, target: 'pool:shuriken' }],
      opus: [{ uuid: MAGE_BANE.uuid, mythic: 2 }],
    });
    global.fromUuid = jest.fn(async uuid => ALL.find(f => f.uuid === uuid)?.item);
    const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);

    expect(await dropFormula(actor, 'advanced-alchemy', 'coat:needle', MAGE_BANE.uuid)).toBe(true);
    expect(await dropFormula(actor, 'advanced-alchemy', 'coat:needle', `${MAGE_BANE.uuid}#mythic`)).toBe(false);
    expect(ui.notifications.warn).toHaveBeenCalledWith('PF2E_AFFLICTIONER.LOADOUT.SAME_POISON');
    expect(await clickDoublePoison(actor, 'pool:shuriken', MAGE_BANE.uuid, poisons)).toBe('picked');
    expect(await clickDoublePoison(actor, 'pool:shuriken', `${MAGE_BANE.uuid}#mythic`, poisons)).toBeNull();
    expect(PoisonLoadoutService.getPlan(actor).pairs).toEqual([]);
    await clickDoublePoison(actor, 'pool:shuriken', MAGE_BANE.uuid, poisons);
  });

  test('an unapplied stack made partly mythic stays unapplied when its last regular dose is on the needle', async () => {
    const { actor } = opusActor();
    for (const f of ALL) f.item.system.description = { value: '<p>@Check[fortitude|dc:31]</p>' };
    await PoisonLoadoutService.savePlan(actor, { doses: [{ target: 'coat:needle', uuid: CLUBHEAD.uuid }] });
    await toggleOpusDose(actor, CLUBHEAD.uuid, 'none', 'mythic', 2, 1);
    const root = document.createElement('form');
    root.innerHTML = `<div class="tab crafting" data-tab="crafting"><ol class="crafting-entry-list">
      <li class="crafting-entry item-container item" data-container-type="craftingEntry" data-ability="advanced-alchemy">
        <ol class="directory-list item-list formula-list">${ALL.map(f => `<li class="item formula-item" data-item-uuid="${f.uuid}"><div class="item-name"><h4>${f.item.name}</h4></div><div class="dc"></div><div class="cost"></div><div class="item-controls"></div></li>`).join('')}</ol>
      </li></ol></div>`;

    await renderAlchemySections(actor, root);

    expect(root.querySelector(`li[data-item-uuid="${CLUBHEAD.uuid}"]`).dataset.aflTarget).toBe('none');
    expect(root.querySelector(`li[data-afl-variant-uuid="${CLUBHEAD.uuid}#mythic"]`).dataset.aflTarget).toBe('none');
    const dose = root.querySelector(`li.afl-dose-row[data-afl-dose-uuid="${CLUBHEAD.uuid}"]`);
    expect([...dose.querySelectorAll('.afl-opus')].map(b => b.textContent)).toEqual(['M', 'PM']);
    for (const f of ALL) delete f.item.system.description;
  });

  test('a shuriken stack stays in its section when its last regular dose is on the needle', async () => {
    const { actor } = opusActor();
    for (const f of ALL) f.item.system.description = { value: '<p>@Check[fortitude|dc:31]</p>' };
    await PoisonLoadoutService.savePlan(actor, {
      assignments: [{ uuid: CLUBHEAD.uuid, target: 'pool:shuriken' }],
      doses: [{ target: 'coat:needle', uuid: CLUBHEAD.uuid }],
    });
    await toggleOpusDose(actor, CLUBHEAD.uuid, 'pool:shuriken', 'mythic', 2, 1);
    const root = document.createElement('form');
    root.innerHTML = `<div class="tab crafting" data-tab="crafting"><ol class="crafting-entry-list">
      <li class="crafting-entry item-container item" data-container-type="craftingEntry" data-ability="advanced-alchemy">
        <ol class="directory-list item-list formula-list">${ALL.map(f => `<li class="item formula-item" data-item-uuid="${f.uuid}"><div class="item-name"><h4>${f.item.name}</h4></div><div class="dc"></div><div class="cost"></div><div class="item-controls"></div></li>`).join('')}</ol>
      </li></ol></div>`;

    await renderAlchemySections(actor, root);

    expect(root.querySelector(`li[data-item-uuid="${CLUBHEAD.uuid}"]`).dataset.aflTarget).toBe('pool:shuriken');
    expect(root.querySelector(`li[data-afl-variant-uuid="${CLUBHEAD.uuid}#mythic"]`).dataset.aflTarget).toBe('pool:shuriken');
    expect(root.querySelector(`li[data-afl-dose-uuid="${CLUBHEAD.uuid}"]`).dataset.aflTarget).toBe('coat:needle');
    for (const f of ALL) delete f.item.system.description;
  });
});

describe('daily crafting in one batch', () => {
  test('gives the same loadout as item-by-item writes, in at most three calls', async () => {
    const direct = setupVerana();
    await PoisonLoadoutService.savePlan(direct.actor, fullPlan);
    craftDailyPoisons(direct.actor);
    await PoisonLoadoutService.reconcile(direct.actor);

    nextId = 1;
    const batched = setupVerana();
    await PoisonLoadoutService.savePlan(batched.actor, fullPlan);
    craftDailyPoisons(batched.actor);
    const updateSpies = batched.actor._items.map(item => jest.spyOn(item, 'update'));
    batched.actor.calls = [];

    await PoisonLoadoutService.prepareDaily(batched.actor);

    for (const key of ['pool:shuriken', 'coat:needle', 'inject:needle']) {
      expect(contentsOf(batched.actor, key)).toEqual(contentsOf(direct.actor, key));
    }
    expect(looseNames(batched.actor)).toEqual(looseNames(direct.actor));
    expect(batched.actor.calls.map(([kind]) => kind).sort()).toEqual(['create', 'delete', 'update']);
    // Every item change went through the one batched update, not item.update on its own.
    for (const spy of updateSpies) {
      expect(spy.mock.calls.every(([changes]) => Object.keys(changes).length > 0)).toBe(true);
    }
    const containerIds = new Set(PoisonLoadoutService.getContainers(batched.actor).map(c => c.id));
    expect(containerIds.size).toBe(3);
    for (const item of batched.actor._items.filter(i => i.system.containerId)) expect(containerIds.has(item.system.containerId)).toBe(true);
  });

  test('nothing is written when there is nothing to change', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    craftDailyPoisons(actor);
    await PoisonLoadoutService.prepareDaily(actor);
    actor.calls = [];

    await PoisonLoadoutService.prepareDaily(actor);

    expect(actor.calls).toEqual([]);
  });

  test('Powerful Alchemy raises today\'s infused items to the class DC, never lowers, skips permanent ones', async () => {
    const { actor } = setupVerana();
    actor._items.push(new FakeItem(actor, { type: 'feat', name: 'Powerful Alchemy', system: { slug: 'powerful-alchemy' } }));
    actor.classDC = { dc: { value: 44 } };
    const describe = (name, dcs, temporary = true) => {
      const source = poisonSource(name, { temporary });
      source.system.description = { value: dcs.map(dc => `@Check[fortitude|dc:${dc}]`).join(' ') + ' @Check[flat|dc:5]' };
      return addItem(actor, source, 1);
    };
    const low = describe('Mythotoxin', [31, 31]);
    const high = describe('Oblivion Essence', [46]);
    const permanent = describe('Blackened Venom', [26], false);
    permanent.system.traits.value = ['alchemical', 'consumable', 'injury', 'poison'];

    await PoisonLoadoutService.prepareDaily(actor);

    expect(low.system.description.value).toBe('@Check[fortitude|dc:44] @Check[fortitude|dc:44] @Check[flat|dc:5]');
    expect(high.system.description.value).toBe('@Check[fortitude|dc:46] @Check[flat|dc:5]');
    expect(permanent.system.description.value).toBe('@Check[fortitude|dc:26] @Check[flat|dc:5]');
    expect(actor.calls).toEqual([['update', 1]]);
  });
});
