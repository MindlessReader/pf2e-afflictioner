import { FeatModifierService } from '../scripts/services/FeatModifierService.js';
import { FeatsService, INFUSED_PERNICIOUS_POISON_OPTION } from '../scripts/services/FeatsService.js';
import { AfflictionService } from '../scripts/services/AfflictionService.js';
import * as Store from '../scripts/stores/AfflictionStore.js';
import { AfflictionChatService } from '../scripts/services/AfflictionChatService.js';

function source({ rollOption = true, feats = [] } = {}) {
  return {
    name: 'Verana',
    items: feats.map(slug => ({ type: 'feat', name: slug, system: { slug } })),
    rollOptions: { all: rollOption ? { [INFUSED_PERNICIOUS_POISON_OPTION]: true } : {} },
    classDC: { dc: { value: 40 } },
    hasCondition: () => false,
  };
}

function poison(traits = ['alchemical', 'consumable', 'infused', 'inhaled', 'poison'], extra = {}) {
  return {
    name: 'Brimstone Fumes',
    type: 'poison',
    traits,
    dc: 36,
    level: 16,
    stages: [{ number: 1, duration: { value: 1, unit: 'round', isDice: false }, damage: [], conditions: [] }],
    ...extra,
  };
}

const apply = (data, sourceActor) => FeatModifierService.applyExposureFeats(data, { sourceActor, targetActor: source({ rollOption: false }) });

describe('Pernicious Poison for all infused poisons (roll option)', () => {
  test('the roll option is detected on the source actor', () => {
    expect(FeatsService.hasInfusedPerniciousPoison(source())).toBe(true);
    expect(FeatsService.hasInfusedPerniciousPoison(source({ rollOption: false }))).toBe(false);
    expect(FeatsService.hasInfusedPerniciousPoison(null)).toBe(false);
  });

  test('marks an infused poison with its level, whatever the delivery', () => {
    expect(apply(poison(), source()).perniciousPoisonLevel).toBe(16);
  });

  test('ignores poisons that are not infused', () => {
    expect(apply(poison(['alchemical', 'consumable', 'contact', 'poison']), source()).perniciousPoisonLevel).toBeUndefined();
  });

  test('ignores afflictions that are not poisons', () => {
    const disease = poison(['disease', 'infused'], { type: 'disease' });
    expect(apply(disease, source()).perniciousPoisonLevel).toBeUndefined();
  });

  test('needs the roll option; the Pernicious Poison feat alone keeps its weapon-only behavior', () => {
    expect(apply(poison(), source({ rollOption: false, feats: ['pernicious-poison'] })).perniciousPoisonLevel).toBeUndefined();
  });

  test('keeps a level already set by a weapon coating or injection', () => {
    expect(apply(poison(undefined, { perniciousPoisonLevel: 12 }), source()).perniciousPoisonLevel).toBe(12);
  });
});

describe('Pernicious Poison damage prompt', () => {
  let value;
  let actor;
  beforeEach(() => {
    global.Hooks = { on: jest.fn() };
    game.combat = null;
    game.time = { worldTime: 100 };
    game.settings.get = jest.fn(() => false);
    actor = { name: 'Target', type: 'character', system: { details: { level: { value: 16 } } } };
    value = { ...poison(), id: 'poison', currentStage: -1, needsInitialSave: true, perniciousPoisonLevel: 16 };
    jest.spyOn(Store, 'removeAffliction').mockResolvedValue();
    jest.spyOn(Store, 'removeAfflictionForActor').mockResolvedValue();
    jest.spyOn(Store, 'getAfflictions').mockReturnValue({ other: {} });
    jest.spyOn(AfflictionService, 'removeStageEffects').mockResolvedValue();
    jest.spyOn(AfflictionChatService, 'promptPerniciousPoisonDamage').mockResolvedValue();
  });
  afterEach(() => { jest.restoreAllMocks(); delete global.Hooks; });

  test('a success prompts the damage for an off-scene actor without a token', async () => {
    await AfflictionService.handleInitialSave(null, value, 36, 36, null, actor);
    expect(AfflictionChatService.promptPerniciousPoisonDamage).toHaveBeenCalledWith(null, value, actor);
  });

  test('a critical success does not', async () => {
    await AfflictionService.handleInitialSave(null, value, 46, 36, null, actor);
    expect(AfflictionChatService.promptPerniciousPoisonDamage).not.toHaveBeenCalled();
  });
});
