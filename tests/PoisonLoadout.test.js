import {
  PoisonLoadoutService,
  doseEffect,
  unassignedCounts,
  normalizePlan,
  DOSE_EFFECT,
  LOADOUT_KINDS,
} from '../scripts/services/PoisonLoadoutService.js';
import { AfflictionParser } from '../scripts/services/AfflictionParser.js';
import { WeaponCoatingService } from '../scripts/services/WeaponCoatingService.js';
import { AfflictionChatService } from '../scripts/services/AfflictionChatService.js';
import { renderCraftingPanel, renderStrikeControls } from '../scripts/hooks/poisonLoadout.js';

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
      return datas.map(data => {
        const item = new FakeItem(actor, data);
        actor._items.push(item);
        return item;
      });
    },
    crafting: {
      abilities: [{
        isDailyPrep: true,
        getPreparedCraftingFormulas: async () => prepared,
      }],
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
const CLUBHEAD = formula('Clubhead Poison', 2, { save: 'fortitude' });
const CERULEAN = formula('Cerulean Scourge', 1, { save: 'fortitude' });
const OBLIVION = formula('Oblivion Essence', 1);

function setupVerana() {
  const actor = makeActor({ prepared: [MAGE_BANE, CLUBHEAD, CERULEAN, OBLIVION] });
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
  for (const f of [MAGE_BANE, CLUBHEAD, CERULEAN, OBLIVION]) addItem(actor, poisonSource(f.item.name, { save: f.item.system.save }), f.quantity);
}

const fullPlan = {
  pools: [{ target: 'pool:shuriken', uuid: MAGE_BANE.uuid, count: 2 }],
  doubles: [{ id: 'd1', target: 'pool:shuriken', a: MAGE_BANE.uuid, b: CLUBHEAD.uuid, saveType: 'fortitude', count: 1 }],
  slots: [
    { target: 'coat:needle', a: CLUBHEAD.uuid, b: CERULEAN.uuid, saveType: 'fortitude' },
    { target: 'inject:needle', a: OBLIVION.uuid },
  ],
};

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
  test('unassigned counts subtract pools, both halves of doubles and slots', () => {
    const counts = unassignedCounts([MAGE_BANE, CLUBHEAD, CERULEAN, OBLIVION], normalizePlan(fullPlan));
    expect(counts.get(MAGE_BANE.uuid)).toBe(1);
    expect(counts.get(CLUBHEAD.uuid)).toBe(0);
    expect(counts.get(CERULEAN.uuid)).toBe(0);
    expect(counts.get(OBLIVION.uuid)).toBe(0);
  });

  test('normalizePlan drops empty entries', () => {
    const plan = normalizePlan({ pools: [{ target: 't', uuid: 'u', count: 0 }], doubles: [{ target: 't', a: 'a', b: 'b', count: 0 }], slots: [{ target: 't' }] });
    expect(plan).toEqual({ pools: [], doubles: [], slots: [], showCraftedShuriken: false });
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
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    craftDailyPoisons(actor);

    await PoisonLoadoutService.reconcile(actor);

    expect(contentsOf(actor, 'pool:shuriken')).toEqual([
      'Double Poison: Mage Bane + Clubhead Poison×1',
      'Mage Bane×2',
    ]);
    expect(contentsOf(actor, 'coat:needle')).toEqual(['Double Poison: Clubhead Poison + Cerulean Scourge×1']);
    expect(contentsOf(actor, 'inject:needle')).toEqual(['Oblivion Essence×1']);
    expect(looseNames(actor)).toEqual(['Mage Bane×1']);

    const containers = PoisonLoadoutService.getContainers(actor);
    expect(containers).toHaveLength(3);
    for (const container of containers) expect(container.system.bulk).toMatchObject({ value: 0, ignored: 10 });

    const double = PoisonLoadoutService.getContainerContents(actor, PoisonLoadoutService.getContainer(actor, 'coat:needle'))[0];
    const data = double.flags[MODULE_ID].doublePoison;
    expect(data.afflictionData.doublePoison).toBe(true);
    expect(data.afflictionData.traits).toEqual(expect.arrayContaining(['infused', 'injury', 'poison']));
    expect(double.system.temporary).toBe(true);
  });

  test('running it again changes nothing', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    craftDailyPoisons(actor);
    await PoisonLoadoutService.reconcile(actor);
    const before = actor._items.map(item => `${item.id}:${item.system.containerId}:${item.system.quantity}`).sort();

    await PoisonLoadoutService.reconcile(actor);

    expect(actor._items.map(item => `${item.id}:${item.system.containerId}:${item.system.quantity}`).sort()).toEqual(before);
  });

  test('doses the plan no longer wants go back to the inventory, doubles split', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    craftDailyPoisons(actor);
    await PoisonLoadoutService.reconcile(actor);

    await PoisonLoadoutService.savePlan(actor, { ...fullPlan, pools: [{ target: 'pool:shuriken', uuid: MAGE_BANE.uuid, count: 1 }], doubles: [] });
    await PoisonLoadoutService.reconcile(actor);

    expect(contentsOf(actor, 'pool:shuriken')).toEqual(['Mage Bane×1']);
    expect(looseNames(actor)).toEqual(['Clubhead Poison×1', 'Mage Bane×3']);
  });

  test('a Double Poison over the level limit is skipped with a warning', async () => {
    const actor = makeActor({ level: 13, prepared: [MAGE_BANE, CLUBHEAD] });
    addItem(actor, { _id: 'needle', type: 'weapon', name: 'Green Needle', system: { slug: 'green-needle', traits: { value: ['injection'] } } }, 1);
    await PoisonLoadoutService.savePlan(actor, { slots: [{ target: 'coat:needle', a: MAGE_BANE.uuid, b: CLUBHEAD.uuid, saveType: 'fortitude' }] });
    addItem(actor, poisonSource('Mage Bane'), 4);
    addItem(actor, poisonSource('Clubhead Poison'), 2);

    await PoisonLoadoutService.reconcile(actor);

    expect(contentsOf(actor, 'coat:needle')).toEqual([]);
    expect(ui.notifications.warn).toHaveBeenCalledWith(expect.stringContaining('DOUBLE_SKIPPED'));
  });

  test('permanent poisons and items the user put in a container are left alone', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, { pools: [{ target: 'pool:shuriken', uuid: MAGE_BANE.uuid, count: 1 }] });
    addItem(actor, poisonSource('Mage Bane', { temporary: false }), 3);
    await PoisonLoadoutService.reconcile(actor);
    const container = PoisonLoadoutService.getContainer(actor, 'pool:shuriken');
    addItem(actor, { ...poisonSource('Blackened Venom', { temporary: false }), system: { ...poisonSource('Blackened Venom', { temporary: false }).system, containerId: container.id } }, 1);

    await PoisonLoadoutService.reconcile(actor);

    expect(contentsOf(actor, 'pool:shuriken')).toEqual(['Blackened Venom×1']);
    expect(looseNames(actor)).toEqual(['Mage Bane×3']);
  });
});

describe('thrown Strikes', () => {
  async function loadedVerana() {
    const setup = setupVerana();
    await PoisonLoadoutService.savePlan(setup.actor, fullPlan);
    craftDailyPoisons(setup.actor);
    await PoisonLoadoutService.reconcile(setup.actor);
    const mageBane = PoisonLoadoutService.getPoolDoses(setup.actor, setup.shuriken).find(item => item.name === 'Mage Bane');
    await PoisonLoadoutService.selectDose(setup.shuriken, mageBane);
    return setup;
  }

  test('a hit spends the dose and the shuriken; the coating goes to the hit flow', async () => {
    const { actor, shuriken } = await loadedVerana();

    const result = await PoisonLoadoutService.resolveStrike(actor, shuriken, 'success', { messageId: 'm1' });

    expect(result.effect).toBe(DOSE_EFFECT.SPENT);
    expect(result.coating.poisonName).toBe('Mage Bane');
    expect(result.coating.afflictionData.name).toBe('Mage Bane');
    expect(shuriken.system.quantity).toBe(99);
    expect(contentsOf(actor, 'pool:shuriken')).toContain('Mage Bane×1');
    expect(PoisonLoadoutService.getThrownState(shuriken)).toMatchObject({ count: 1, coated: [] });
  });

  test('a miss keeps the coated shuriken for the bandolier, retrieve brings both back', async () => {
    const { actor, shuriken } = await loadedVerana();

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
    const { actor, shuriken } = await loadedVerana();

    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm1' });
    const again = await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm1' });

    expect(again.repeat).toBe(true);
    expect(shuriken.system.quantity).toBe(99);
    expect(PoisonLoadoutService.getThrownState(shuriken).coated).toHaveLength(1);
  });

  test('a reroll from a miss to a hit spends the pending dose instead', async () => {
    const { actor, shuriken } = await loadedVerana();

    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm1' });
    const reroll = await PoisonLoadoutService.resolveStrike(actor, shuriken, 'success', { messageId: 'm2', isReroll: true });

    expect(reroll.effect).toBe(DOSE_EFFECT.SPENT);
    expect(reroll.coating.poisonName).toBe('Mage Bane');
    expect(shuriken.system.quantity).toBe(99);
    expect(PoisonLoadoutService.getThrownState(shuriken)).toMatchObject({ count: 1, coated: [] });
    expect(contentsOf(actor, 'pool:shuriken')).toContain('Mage Bane×1');
  });

  test('a reroll from a hit to a miss puts the dose back on the shuriken', async () => {
    const { actor, shuriken } = await loadedVerana();

    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'success', { messageId: 'm1' });
    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm2', isReroll: true });

    expect(PoisonLoadoutService.getThrownState(shuriken).coated).toHaveLength(1);
    expect(contentsOf(actor, 'pool:shuriken')).toContain('Mage Bane×1');
  });

  test('throws without a selected poison still count for the bandolier', async () => {
    const { actor, shuriken } = await loadedVerana();
    await PoisonLoadoutService.selectDose(shuriken, null);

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
    expect(PoisonLoadoutService.getPoolDoses(actor, shuriken).some(item => PoisonLoadoutService.isDoublePoisonItem(item))).toBe(false);
  });

  test('resting picks up thrown shuriken and drops their expired coatings', async () => {
    const { actor, shuriken } = await loadedVerana();
    await PoisonLoadoutService.resolveStrike(actor, shuriken, 'failure', { messageId: 'm1' });

    await PoisonLoadoutService.collectAfterRest(actor);

    expect(shuriken.system.quantity).toBe(100);
    expect(PoisonLoadoutService.getThrownState(shuriken)).toMatchObject({ count: 0, coated: [] });
  });
});

describe('Green Needle', () => {
  async function loadedNeedle() {
    const setup = setupVerana();
    await PoisonLoadoutService.savePlan(setup.actor, fullPlan);
    craftDailyPoisons(setup.actor);
    await PoisonLoadoutService.reconcile(setup.actor);
    return setup;
  }

  test('a miss leaves the coating, a hit spends it', async () => {
    const { actor, needle } = await loadedNeedle();

    const miss = await PoisonLoadoutService.resolveStrike(actor, needle, 'failure', { messageId: 'm1' });
    expect(miss.effect).toBe(DOSE_EFFECT.STAYS);
    expect(contentsOf(actor, 'coat:needle')).toHaveLength(1);

    const hit = await PoisonLoadoutService.resolveStrike(actor, needle, 'success', { messageId: 'm2' });
    expect(hit.coating.afflictionData.doublePoison).toBe(true);
    expect(contentsOf(actor, 'coat:needle')).toEqual([]);
    expect(needle.system.quantity).toBe(1);
  });

  test('the loaded injection is read from its container and used up once', async () => {
    const { actor, needle } = await loadedNeedle();

    const injection = PoisonLoadoutService.getLoadedInjection(actor, needle);
    expect(injection.poisonName).toBe('Oblivion Essence');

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
    const setup = setupVerana();
    await PoisonLoadoutService.savePlan(setup.actor, fullPlan);
    craftDailyPoisons(setup.actor);
    await PoisonLoadoutService.reconcile(setup.actor);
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
  function sheetRoot() {
    const root = document.createElement('form');
    root.innerHTML = `
      <div class="tab crafting" data-tab="crafting">
        <ol class="crafting-entry-list"><li class="crafting-entry" data-container-type="craftingEntryGroup"></li></ol>
      </div>
      <ol class="strikes-list">
        <li class="strike" data-strike data-action-index="0"><section></section></li>
        <li class="strike" data-strike data-action-index="1"><section></section></li>
      </ol>`;
    return root;
  }

  test('the crafting panel shows the plan and saves changes to it', async () => {
    const { actor } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, { pools: [{ target: 'pool:shuriken', uuid: MAGE_BANE.uuid, count: 2 }] });
    const root = sheetRoot();
    const formChange = jest.fn();
    root.addEventListener('change', formChange);

    await renderCraftingPanel(actor, root);

    const panel = root.querySelector('.afl-loadout');
    expect(panel).not.toBeNull();
    expect(panel.previousElementSibling.dataset.containerType).toBe('craftingEntryGroup');
    expect(panel.querySelectorAll('.afl-loadout-target[data-kind="coat"] select[data-afl="slot"]')).toHaveLength(2);
    expect(panel.querySelector('.afl-row[data-uuid] .afl-count').textContent).toBe('2');
    expect(panel.querySelector('.afl-unassigned').textContent).toContain('Mage Bane ×2');

    panel.querySelector('.afl-row[data-uuid] [data-afl="inc"]').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(PoisonLoadoutService.getPlan(actor).pools[0].count).toBe(3);

    const slot = panel.querySelector('[data-target="inject:needle"] select[data-afl="slot"]');
    slot.value = OBLIVION.uuid;
    slot.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(PoisonLoadoutService.getPlan(actor).slots).toEqual([{ target: 'inject:needle', a: OBLIVION.uuid, b: null, saveType: null }]);
    expect(formChange).not.toHaveBeenCalled();
  });

  test('strike rows get the poison dropdown and the Green Needle slots', async () => {
    const { actor, shuriken, needle } = setupVerana();
    await PoisonLoadoutService.savePlan(actor, fullPlan);
    craftDailyPoisons(actor);
    await PoisonLoadoutService.reconcile(actor);
    actor.system.actions = [{ item: shuriken }, { item: needle }];
    const root = sheetRoot();

    renderStrikeControls(actor, root);

    const [shurikenRow, needleRow] = root.querySelectorAll('li.strike');
    const options = [...shurikenRow.querySelectorAll('select option')].map(option => option.textContent);
    expect(options).toEqual(['PF2E_AFFLICTIONER.LOADOUT.NO_POISON', 'Mage Bane (2)', 'Double Poison: Mage Bane + Clubhead Poison (1)']);
    expect(needleRow.textContent).toContain('STRIKE_COATED');
    expect(needleRow.querySelector('[data-afl-strike="inject"]')).not.toBeNull();

    const select = shurikenRow.querySelector('select');
    select.value = select.options[1].value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(PoisonLoadoutService.getSelectedDose(actor, shuriken)?.name).toBe('Mage Bane');
  });
});
