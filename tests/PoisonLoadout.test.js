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
import { LoadoutExtensions } from '../scripts/services/LoadoutExtensions.js';
import { renderAlchemySections, renderStrikeControls, openDoseMenu, dropFormula, clickDoublePoison, removeDose, adjustDouble, splitDouble, adjustSplit, adjustStack, toggleRowSummary, wrapDailyCrafting, wrapCraftingAbility, retypeDoses } from '../scripts/hooks/poisonLoadout.js';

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
        get preparedFormulaData() {
          return prepared.map(f => ({ uuid: f.uuid, quantity: f.quantity }));
        },
        updateFormulas: jest.fn(async data => {
          const known = [...prepared];
          prepared.length = 0;
          for (const entry of data) {
            const f = known.find(k => k.uuid === entry.uuid);
            const item = f?.item ?? (global.fromUuid ? await global.fromUuid(entry.uuid) : null);
            prepared.push({ ...f, uuid: entry.uuid, quantity: entry.quantity, item });
          }
        }),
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

  test('a stack is in one section, single doses are capped per section, coating pairs need both doses', () => {
    const plan = normalizePlan({
      assignments: [{ uuid: 'a', target: 'pool:x' }, { uuid: 'a', target: 'pool:z' }, { target: 't' }],
      doses: [
        { target: 'coat:y', uuid: 'a' }, { target: 'coat:y', uuid: 'b' }, { target: 'coat:y', uuid: 'c' },
        { target: 'inject:y', uuid: 'a' }, { target: 'inject:y', uuid: 'b' },
      ],
      pairs: [
        { target: 'pool:x', a: 'a', b: 'b' }, { target: 'coat:y', a: 'a', b: 'b', saveType: 'will' },
        { target: 'coat:y', a: 'a', b: 'c', saveType: 'fortitude' }, { target: 'inject:y', a: 'a', b: 'b' },
      ],
    });
    // A shuriken Double Poison is a row of its own: it stands without b's stack in its section.
    expect(plan).toEqual({
      assignments: [{ uuid: 'a', target: 'pool:x' }],
      doses: [{ target: 'coat:y', uuid: 'a' }, { target: 'coat:y', uuid: 'b' }, { target: 'inject:y', uuid: 'a' }],
      pairs: [{ target: 'pool:x', a: 'a', b: 'b', saveType: null, count: 1 }, { target: 'coat:y', a: 'a', b: 'b', saveType: 'will' }],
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

    // Stacks stay where they were put: Sloughing Toxin lends one of its 2 doses to the
    // injection. Cerulean and Oblivion lend their only dose to the coating and Clubhead both of
    // its doses to Double Poisons, so their emptied stacks aren't drawn.
    expect(listLayout(root)).toEqual([
      '# none',
      'Sloughing Toxin @ none',
      'empty slot',
      '# coat:needle',
      'Cerulean Scourge @ coat:needle',
      'Oblivion Essence @ coat:needle',
      '# inject:needle',
      'Sloughing Toxin @ inject:needle',
      '# pool:shuriken',
      'Mage Bane @ pool:shuriken',
      'PF2E_AFFLICTIONER.LOADOUT.DOUBLE_ROW:Mage Bane,Clubhead Poison @ pool:shuriken',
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

  test('stacks show what Double Poisons leave, emptied ones go, double rows show their count', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const root = sheetRoot(ALL);

    await renderAlchemySections(actor, root);

    const row = f => root.querySelector(`li.formula-item[data-item-uuid="${f.uuid}"]`);
    expect(row(MAGE_BANE).querySelector('input[data-craft-quantity]').value).toBe('2');
    expect(row(CLUBHEAD)).toBeNull();
    const double = root.querySelector('li.afl-double-row');
    expect(double.querySelector('.afl-dose-qty').textContent).toBe('2');
    expect(double.querySelector('.cost').textContent.trim()).toBe('PF2E.SavesFortitudeShort');
    expect(double.querySelector('[data-afl="double-split"]')).not.toBeNull();
    expect(double.querySelector('[data-afl="trash"]')).not.toBeNull();
    expect(row(MAGE_BANE).querySelector('.afl-x2').className).toBe('afl-x2 afl-x2-idle');
    // PF2e's trash on a stack drops only that stack's doses; no row is expended or crafted alone.
    expect(row(MAGE_BANE).querySelector('[data-afl="trash"]')).not.toBeNull();
    expect(row(MAGE_BANE).querySelector('[data-action="unprepare-formula"], [data-action="craft-item"]')).toBeNull();
    const dose = f => root.querySelector(`li.afl-dose-row[data-afl-dose-uuid="${f.uuid}"]`);
    expect(row(CERULEAN)).toBeNull();
    expect(dose(CERULEAN).querySelector('.dc .afl-bracket-top')).not.toBeNull();
    expect(dose(OBLIVION).querySelector('.dc .afl-bracket-bottom')).not.toBeNull();
    expect(dose(CERULEAN).querySelector('[data-afl="trash"]')).not.toBeNull();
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

  test('a double row makes and drops whole Double Poisons, each counting two doses', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const pairCount = () => PoisonLoadoutService.getPlan(actor).pairs.find(p => p.target === 'pool:shuriken')?.count ?? 0;
    const quantities = async () => Object.fromEntries((await actor.crafting.abilities[0].getPreparedCraftingFormulas()).map(f => [f.item.name, f.quantity]));
    const stack = async uuid => {
      const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);
      return derivePlan(PoisonLoadoutService.getPlan(actor), poisons).pools.find(p => p.uuid === uuid)?.count ?? 0;
    };

    // + makes a new one without taking Mage Bane's stack.
    expect(await adjustDouble(actor, 'pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 'fortitude', 1, 'advanced-alchemy')).toBe(true);
    expect(pairCount()).toBe(3);
    expect(await quantities()).toMatchObject({ 'Mage Bane': 5, 'Clubhead Poison': 3 });
    expect(await stack(MAGE_BANE.uuid)).toBe(2);
    await adjustDouble(actor, 'pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 'fortitude', -1, 'advanced-alchemy');
    expect(pairCount()).toBe(2);
    expect(await quantities()).toMatchObject({ 'Mage Bane': 4, 'Clubhead Poison': 2 });
    // The trash drops them all; Clubhead had no other dose, so it is no longer prepared.
    await adjustDouble(actor, 'pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 'fortitude', null, 'advanced-alchemy');
    expect(pairCount()).toBe(0);
    expect(await quantities()).toEqual({ 'Mage Bane': 2, 'Cerulean Scourge': 1, 'Oblivion Essence': 1, 'Sloughing Toxin': 2 });
    expect(await stack(MAGE_BANE.uuid)).toBe(2);
  });

  test('+ on a double row is refused when the ability has fewer than two slots left', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const ability = actor.crafting.abilities[0];
    ability.maxSlots = 11; // 10 doses prepared
    expect(await adjustDouble(actor, 'pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 'fortitude', 1, 'advanced-alchemy')).toBe(false);
    expect(ui.notifications.warn).toHaveBeenCalledWith('PF2E.CraftingTab.Alerts.MaxSlots');
    expect(PoisonLoadoutService.getPlan(actor).pairs[0].count).toBe(2);
    expect(ability.updateFormulas).not.toHaveBeenCalled();
    ability.maxSlots = 12;
    expect(await adjustDouble(actor, 'pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 'fortitude', 1, 'advanced-alchemy')).toBe(true);
  });

  test('split turns one Double Poison back into its two poisons, in its section', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    expect(await splitDouble(actor, 'pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 'fortitude')).toBe(true);
    expect(PoisonLoadoutService.getPlan(actor).pairs[0].count).toBe(1);

    const root = sheetRoot(ALL);
    await renderAlchemySections(actor, root);
    const row = f => root.querySelector(`li.formula-item[data-item-uuid="${f.uuid}"]`);
    expect(row(CLUBHEAD).dataset.aflTarget).toBe('pool:shuriken');
    expect(row(CLUBHEAD).querySelector('input[data-craft-quantity]').value).toBe('1');
    expect(row(MAGE_BANE).querySelector('input[data-craft-quantity]').value).toBe('3');
  });

  test('a stack\'s trash drops only its own doses, a split row counts up and down', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, { ...fullPlan, splits: [{ uuid: SLOUGHING.uuid, target: 'pool:shuriken', count: 1 }] });
    const quantities = async () => Object.fromEntries((await actor.crafting.abilities[0].getPreparedCraftingFormulas()).map(f => [f.item.name, f.quantity]));

    await adjustStack(actor, MAGE_BANE.uuid, -2, 'advanced-alchemy');
    expect((await quantities())['Mage Bane']).toBe(2);
    expect(PoisonLoadoutService.getPlan(actor).pairs[0].count).toBe(2);

    await adjustSplit(actor, 'pool:shuriken', SLOUGHING.uuid, 1, 'advanced-alchemy');
    expect(PoisonLoadoutService.getPlan(actor).splits).toEqual([{ uuid: SLOUGHING.uuid, target: 'pool:shuriken', count: 2 }]);
    expect((await quantities())['Sloughing Toxin']).toBe(3);
    await adjustSplit(actor, 'pool:shuriken', SLOUGHING.uuid, null, 'advanced-alchemy');
    expect(PoisonLoadoutService.getPlan(actor).splits).toEqual([]);
    expect((await quantities())['Sloughing Toxin']).toBe(1);
  });

  test('a dose row\'s name opens its formula\'s description, a Double Poison row the Double Poison\'s', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const describe = f => ({ ...f.item, system: { ...f.item.system, description: { value: `<p>${f.item.name} text</p>` } } });
    global.fromUuid = jest.fn(async uuid => describe(ALL.find(f => f.uuid === uuid)));
    const prepared = actor.crafting.abilities[0];
    const formulas = await prepared.getPreparedCraftingFormulas();
    formulas.splice(0, formulas.length, ...ALL.map(f => ({ ...f, item: describe(f) })));
    global.CONFIG = { Item: { documentClass: class { constructor(source) { Object.assign(this, source); } } } };
    const root = sheetRoot(ALL);
    await renderAlchemySections(actor, root);
    const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);

    const dose = root.querySelector(`li.afl-dose-row[data-afl-dose-uuid="${CERULEAN.uuid}"]`);
    expect(dose.querySelector('h4 [data-afl="summary"]')).not.toBeNull();
    await toggleRowSummary(null, actor, dose, poisons);
    const summary = dose.querySelector('.item-summary');
    expect(summary.hidden).toBe(false);
    expect(summary.textContent).toBe('Cerulean Scourge text');

    const double = root.querySelector('li.afl-double-row');
    await toggleRowSummary(null, actor, double, poisons);
    const text = double.querySelector('.item-summary').textContent;
    expect(text).toContain('DOUBLE_DESCRIPTION');
    expect(text).toContain('Mage Bane text');
    expect(text).toContain('Clubhead Poison text');
    await toggleRowSummary(null, actor, double, poisons);
    expect(double.querySelector('.item-summary').hidden).toBe(true);
    delete global.CONFIG;
  });

  test('rows of doses elsewhere are crossed out with their expended formula', async () => {
    const actor = makeActor({ prepared: ALL.map(f => ({ ...f, expended: true })) });
    addItem(actor, { _id: 'shuriken', type: 'weapon', name: 'Shuriken of Blows', system: { baseItem: 'shuriken', slug: 'shuriken', traits: { value: ['thrown'] } } }, 10);
    addItem(actor, { _id: 'needle', type: 'weapon', name: 'Green Needle', system: { slug: 'green-needle', traits: { value: ['injection'] } } }, 1);
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const root = sheetRoot(ALL);
    await renderAlchemySections(actor, root);
    expect(root.querySelector('li.afl-double-row').dataset.expendedState).toBe('true');
    expect(root.querySelector('li.afl-dose-row').dataset.expendedState).toBe('true');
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

    // Dragged back to its stack's section it joins the stack again.
    await dropFormula(actor, 'advanced-alchemy', 'pool:shuriken', SLOUGHING.uuid, { from: 'none', split: true });
    expect(plan().splits).toEqual([]);
    // The trash on a needle dose drops the dose: its formula is prepared one dose fewer.
    await removeDose(actor, 'coat:needle', CERULEAN.uuid, 'advanced-alchemy');
    expect(plan().doses.map(d => d.uuid)).toEqual([OBLIVION.uuid]);
    expect(plan().splits).toEqual([]);
    expect((await PoisonLoadoutService.getPreparedFormulas(actor)).poisons.some(f => f.uuid === CERULEAN.uuid)).toBe(false);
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

  test('a formula prepared again through PF2e starts out not applied', async () => {
    const { actor } = setupVerana();
    const list = actor.crafting.abilities[0];
    class Ability {
      constructor() {
        this.actor = actor;
        this.isDailyPrep = true;
        this.slug = 'advanced-alchemy';
      }
      async getPreparedCraftingFormulas() {
        return list.getPreparedCraftingFormulas();
      }
      get preparedFormulaData() {
        return list.preparedFormulaData;
      }
      async updateFormulas(data) {
        return list.updateFormulas(data);
      }
      async unprepareFormula(uuid) {
        return list.updateFormulas(this.preparedFormulaData.filter(f => f.uuid !== uuid));
      }
      async setFormulaQuantity(indexOrUuid, value) {
        const data = this.preparedFormulaData;
        const uuid = typeof indexOrUuid === 'number' ? data[indexOrUuid].uuid : indexOrUuid;
        const entry = data.find(f => f.uuid === uuid);
        if (value === 'increase') {
          if (entry) entry.quantity += 1;
          else data.push({ uuid, quantity: 2 });
        } else if (entry) entry.quantity = value;
        return list.updateFormulas(data);
      }
      async prepareFormula(uuid) {
        return this.setFormulaQuantity(uuid, 'increase');
      }
    }
    actor.isOwner = true;
    const ability = new Ability();
    actor.crafting.abilities[0] = ability;
    global.fromUuid = jest.fn(async uuid => ALL.find(f => f.uuid === uuid)?.item);
    wrapCraftingAbility(ability);
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const plan = () => PoisonLoadoutService.getPlan(actor);

    // More of a stack from the formula picker goes to Not applied, apart from its stack;
    // the picker's – takes those back first. A sheet row's + (by index) stays with the row.
    await ability.setFormulaQuantity(MAGE_BANE.uuid, 'increase');
    await ability.setFormulaQuantity(MAGE_BANE.uuid, 'increase');
    expect(plan().assignments).toContainEqual({ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' });
    expect(plan().splits).toEqual([{ uuid: MAGE_BANE.uuid, target: 'none', count: 2 }]);
    await ability.setFormulaQuantity(MAGE_BANE.uuid, 5);
    expect(plan().splits).toEqual([{ uuid: MAGE_BANE.uuid, target: 'none', count: 1 }]);
    await ability.setFormulaQuantity(ability.preparedFormulaData.findIndex(f => f.uuid === MAGE_BANE.uuid), 7);
    expect(plan().splits).toEqual([{ uuid: MAGE_BANE.uuid, target: 'none', count: 1 }]);
    // A stack already in Not applied just grows.
    await ability.setFormulaQuantity(SLOUGHING.uuid, 'increase');
    expect(plan().splits).toEqual([{ uuid: MAGE_BANE.uuid, target: 'none', count: 1 }]);

    // Taken out, it keeps no place, and neither does a Double Poison made with it.
    await ability.unprepareFormula(MAGE_BANE.uuid);
    expect(plan().assignments.some(a => a.uuid === MAGE_BANE.uuid)).toBe(false);
    expect(plan().pairs.some(p => p.a === MAGE_BANE.uuid || p.b === MAGE_BANE.uuid)).toBe(false);
    await ability.prepareFormula(MAGE_BANE.uuid);
    expect(plan().assignments.some(a => a.uuid === MAGE_BANE.uuid)).toBe(false);

    // A place left over from before is dropped when the formula is prepared again.
    await ability.unprepareFormula(CERULEAN.uuid);
    await actor.setFlag(MODULE_ID, 'poisonLoadout', { ...plan(), doses: [...plan().doses, { target: 'coat:needle', uuid: CERULEAN.uuid }] });
    await ability.prepareFormula(CERULEAN.uuid);
    expect(plan().doses.some(d => d.uuid === CERULEAN.uuid)).toBe(false);
    expect(plan().doses).toContainEqual({ target: 'inject:needle', uuid: SLOUGHING.uuid });
  });
});

describe('dose kinds and daily steps from other modules (LoadoutExtensions)', () => {
  // A stand-in for pf2e-mythic-homebrew: some doses of a batch are "hot", planned as `<uuid>#hot`.
  let hot;
  let provider;
  const HOT = f => `${f.uuid}#hot`;
  beforeEach(() => {
    hot = new Map();
    provider = {
      split: (_actor, formulas) => formulas.flatMap(f => {
        const count = Math.min(hot.get(f.uuid) ?? 0, f.quantity);
        if (!count) return [f];
        return [{ ...f, quantity: f.quantity - count, kindSplit: true }, { ...f, uuid: HOT(f), baseUuid: f.uuid, kind: '#hot', name: `${f.name} (Hot)`, quantity: count }];
      }),
      itemKind: item => item.flags?.test?.kind ?? '',
      canPair: (a, b) => (a.endsWith('#hot') !== b.endsWith('#hot') ? 'MIXED' : null),
      pairable: jest.fn(() => true),
      decorateRow: jest.fn(),
    };
    LoadoutExtensions.registerDoseKinds(provider);
  });
  afterEach(() => {
    LoadoutExtensions.reset();
    delete global.fromUuid;
    delete global.Hooks;
  });

  function addHot(actor, f, quantity) {
    const source = poisonSource(`${f.item.name} (Hot)`);
    source.flags = { test: { kind: '#hot' }, 'pf2e-afflictioner': { formulaUuid: f.uuid } };
    return addItem(actor, source, quantity);
  }

  test('a split batch plans and places each kind of dose as a formula of its own', async () => {
    const { actor } = setupVerana();
    hot.set(MAGE_BANE.uuid, 1);
    await PoisonLoadoutService.savePlan(actor, {
      assignments: [{ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' }],
      doses: [{ target: 'inject:needle', uuid: HOT(MAGE_BANE) }],
    });
    const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);
    expect(poisons.filter(f => f.uuid.startsWith(MAGE_BANE.uuid)).map(f => [f.uuid, f.quantity])).toEqual([[MAGE_BANE.uuid, 3], [HOT(MAGE_BANE), 1]]);
    addItem(actor, poisonSource('Mage Bane'), 3);
    const hotDose = addHot(actor, MAGE_BANE, 1);
    expect(itemMatchesFormula(hotDose, poisons.find(f => f.uuid === HOT(MAGE_BANE)))).toBe(true);
    expect(itemMatchesFormula(hotDose, poisons.find(f => f.uuid === MAGE_BANE.uuid))).toBe(false);

    await PoisonLoadoutService.reconcile(actor);

    expect(contentsOf(actor, 'pool:shuriken')).toEqual(['Mage Bane×3']);
    expect(contentsOf(actor, 'inject:needle')).toEqual(['Mage Bane (Hot)×1']);
  });

  test('Double Poisons of kinds of dose resize the kinds with the batches, and split into their section', async () => {
    const { actor } = setupVerana();
    hot.set(MAGE_BANE.uuid, 1);
    hot.set(CLUBHEAD.uuid, 1);
    provider.resize = jest.fn(async (_actor, changes) => {
      for (const { key, delta } of changes) hot.set(key.split('#')[0], (hot.get(key.split('#')[0]) ?? 0) + delta);
      return true;
    });
    // The hot doses were only ever paired: they have no stack of their own.
    await PoisonLoadoutService.savePlan(actor, {
      assignments: [MAGE_BANE, CLUBHEAD].map(f => ({ uuid: f.uuid, target: 'pool:shuriken' })),
      pairs: [{ target: 'pool:shuriken', a: HOT(MAGE_BANE), b: HOT(CLUBHEAD), saveType: 'fortitude', count: 1 }],
    });

    await adjustDouble(actor, 'pool:shuriken', HOT(MAGE_BANE), HOT(CLUBHEAD), 'fortitude', 1, 'advanced-alchemy');
    expect(provider.resize).toHaveBeenCalledWith(actor, [
      { key: HOT(MAGE_BANE), delta: 1, total: 5 },
      { key: HOT(CLUBHEAD), delta: 1, total: 3 },
    ]);
    expect([hot.get(MAGE_BANE.uuid), hot.get(CLUBHEAD.uuid)]).toEqual([2, 2]);

    // A refusing provider changes nothing.
    provider.resize.mockResolvedValueOnce(false);
    expect(await adjustDouble(actor, 'pool:shuriken', HOT(MAGE_BANE), HOT(CLUBHEAD), 'fortitude', 1, 'advanced-alchemy')).toBe(false);
    expect(PoisonLoadoutService.getPlan(actor).pairs[0].count).toBe(2);

    await splitDouble(actor, 'pool:shuriken', HOT(MAGE_BANE), HOT(CLUBHEAD), 'fortitude');
    const plan = PoisonLoadoutService.getPlan(actor);
    expect(plan.assignments.filter(a => a.uuid.endsWith('#hot'))).toEqual([
      { uuid: HOT(MAGE_BANE), target: 'pool:shuriken' },
      { uuid: HOT(CLUBHEAD), target: 'pool:shuriken' },
    ]);
  });

  test('rows of doses go to the provider with the doses that change together', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    await renderAlchemySections(actor, sheetForKinds());
    const calls = provider.decorateRow.mock.calls.map(([context]) => context);
    const coat = calls.filter(c => c.section === 'coat:needle');
    expect(coat.map(c => c.keys)).toEqual([[CERULEAN.uuid, OBLIVION.uuid], [CERULEAN.uuid, OBLIVION.uuid]]);
    const double = calls.find(c => c.pair);
    expect(double).toMatchObject({ section: 'pool:shuriken', keys: [MAGE_BANE.uuid, CLUBHEAD.uuid], pair: { a: MAGE_BANE.uuid, b: CLUBHEAD.uuid, saveType: 'fortitude' }, available: 1 });
    expect(calls.find(c => c.keys[0] === SLOUGHING.uuid && c.section === 'none')).toMatchObject({ available: 1 });
  });

  test('kinds that cannot pair are refused on the needle and with 2×', async () => {
    const { actor } = setupVerana();
    hot.set(CERULEAN.uuid, 1);
    hot.set(MAGE_BANE.uuid, 1);
    global.fromUuid = jest.fn(async uuid => ALL.find(f => f.uuid === uuid.split('#')[0])?.item);
    await PoisonLoadoutService.savePlan(actor, { doses: [{ target: 'coat:needle', uuid: HOT(CERULEAN) }], assignments: [{ uuid: MAGE_BANE.uuid, target: 'pool:shuriken' }, { uuid: HOT(MAGE_BANE), target: 'pool:shuriken' }, { uuid: CLUBHEAD.uuid, target: 'pool:shuriken' }] });
    const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);

    expect(await dropFormula(actor, 'advanced-alchemy', 'coat:needle', OBLIVION.uuid)).toBe(false);
    expect(ui.notifications.warn).toHaveBeenCalledWith('MIXED');
    await clickDoublePoison(actor, 'pool:shuriken', HOT(MAGE_BANE), poisons);
    expect(await clickDoublePoison(actor, 'pool:shuriken', CLUBHEAD.uuid, poisons)).toBeNull();
    await clickDoublePoison(actor, 'pool:shuriken', HOT(MAGE_BANE), poisons);
  });

  test('retypeDoses changes doses\' kinds in place', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const plan = () => PoisonLoadoutService.getPlan(actor);

    await retypeDoses(actor, { section: 'coat:needle', moves: [[CERULEAN.uuid, HOT(CERULEAN)], [OBLIVION.uuid, HOT(OBLIVION)]] });
    expect(plan().doses.filter(d => d.target === 'coat:needle').map(d => d.uuid)).toEqual([HOT(CERULEAN), HOT(OBLIVION)]);

    await retypeDoses(actor, { section: 'pool:shuriken', moves: [[MAGE_BANE.uuid, HOT(MAGE_BANE)], [CLUBHEAD.uuid, HOT(CLUBHEAD)]], pair: { a: MAGE_BANE.uuid, b: CLUBHEAD.uuid, saveType: 'fortitude' } });
    expect(plan().pairs.filter(p => p.target === 'pool:shuriken').map(p => [p.a, p.b, p.count])).toEqual([
      [MAGE_BANE.uuid, CLUBHEAD.uuid, 1],
      [HOT(MAGE_BANE), HOT(CLUBHEAD), 1],
    ]);

    // Not applied is where an unplaced kind's stack already is: nothing to store.
    await retypeDoses(actor, { section: 'none', moves: [[SLOUGHING.uuid, HOT(SLOUGHING)]] });
    expect(plan().assignments.some(a => a.uuid === HOT(SLOUGHING))).toBe(false);
    await retypeDoses(actor, { section: 'none', moves: [], forget: [HOT(CERULEAN)] });
    expect(plan().doses.some(d => d.uuid === HOT(CERULEAN))).toBe(false);
  });

  test('a shuriken Double Poison changed back to plain doses stays one, wherever their stacks are', async () => {
    const { actor } = setupVerana();
    hot.set(MAGE_BANE.uuid, 1);
    hot.set(CLUBHEAD.uuid, 1);
    // Only the hot kinds are on the shuriken; the plain stacks are not applied.
    await PoisonLoadoutService.savePlan(actor, {
      assignments: [{ uuid: HOT(MAGE_BANE), target: 'pool:shuriken' }, { uuid: HOT(CLUBHEAD), target: 'pool:shuriken' }],
      doses: [],
      pairs: [{ target: 'pool:shuriken', a: HOT(MAGE_BANE), b: HOT(CLUBHEAD), saveType: 'fortitude', count: 1 }],
    });
    hot.clear();
    await retypeDoses(actor, {
      section: 'pool:shuriken',
      moves: [[HOT(MAGE_BANE), MAGE_BANE.uuid], [HOT(CLUBHEAD), CLUBHEAD.uuid]],
      pair: { a: HOT(MAGE_BANE), b: HOT(CLUBHEAD), saveType: 'fortitude' },
      forget: [HOT(MAGE_BANE), HOT(CLUBHEAD)],
    });
    const plan = PoisonLoadoutService.getPlan(actor);
    expect(plan.pairs.map(p => [p.target, p.a, p.b, p.count])).toEqual([['pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 1]]);
    // The plain stacks stay where they were.
    expect(plan.assignments.some(a => a.uuid === MAGE_BANE.uuid || a.uuid === CLUBHEAD.uuid)).toBe(false);
    const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);
    expect(derivePlan(plan, poisons).doubles.map(d => [d.target, d.a, d.b, d.count])).toEqual([['pool:shuriken', MAGE_BANE.uuid, CLUBHEAD.uuid, 1]]);
  });

  test('daily steps ask before crafting, can cancel it, and write inside the batch', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    const before = jest.fn(async () => null);
    const after = jest.fn(async (who, context) => {
      await PoisonLoadoutService._create(who, { type: 'effect', name: `Step ${context.n}`, system: {} });
      await PoisonLoadoutService._updateActor(who, { 'system.resources.points': 1 });
    });
    LoadoutExtensions.registerDailyStep({ id: 'test', needed: () => true, before, after });
    const perform = jest.fn(async function () { this.actor.flags.pf2e = { dailyCraftingComplete: true }; craftDailyPoisons(this.actor); return 'crafted'; });
    class Crafting {}
    Crafting.prototype.performDailyCrafting = perform;
    Object.setPrototypeOf(actor.crafting, Crafting.prototype);
    actor.crafting.actor = actor;
    game.actors = [actor];
    wrapDailyCrafting();

    expect(await actor.crafting.performDailyCrafting()).toBeNull();
    expect(perform).not.toHaveBeenCalled();
    expect(before).toHaveBeenCalledWith(actor, { crafted: false });

    before.mockResolvedValue({ n: 7 });
    actor.calls = [];
    expect(await actor.crafting.performDailyCrafting()).toBe('crafted');
    expect(after).toHaveBeenCalledWith(actor, { n: 7 });
    expect(actor._items.some(item => item.name === 'Step 7')).toBe(true);
    // Its writes and the loadout's went out together.
    expect(actor.calls.filter(([kind]) => kind === 'create')).toHaveLength(1);
    delete game.actors;
  });

  test('a split-off copy lets other modules keep what applied to the item', () => {
    global.Hooks = { callAll: jest.fn((_name, _item, source) => { source.flags = { kept: true }; }) };
    const { actor } = setupVerana();
    const stack = addItem(actor, poisonSource('Mage Bane'), 3);
    const source = PoisonLoadoutService._itemSource(stack, 1);
    expect(global.Hooks.callAll).toHaveBeenCalledWith('pf2e-afflictioner.splitDoseSource', stack, source);
    expect(source.flags).toEqual({ kept: true });
  });

  function sheetForKinds() {
    const root = document.createElement('form');
    root.innerHTML = `<div class="tab crafting" data-tab="crafting"><ol class="crafting-entry-list">
      <li class="crafting-entry item-container item" data-container-type="craftingEntry" data-ability="advanced-alchemy">
        <ol class="directory-list item-list formula-list">${ALL.map(f => `<li class="item formula-item" data-item-uuid="${f.uuid}"><div class="item-name"><h4>${f.item.name}</h4></div><div class="dc"></div><div class="cost"></div><div class="quantity"><input type="number" data-craft-quantity value="${f.quantity}"></div><div class="item-controls"></div></li>`).join('')}</ol>
      </li></ol></div>`;
    return root;
  }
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
