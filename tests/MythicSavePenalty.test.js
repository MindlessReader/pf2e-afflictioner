import { AfflictionParser } from '../scripts/services/AfflictionParser.js';
import { FeatModifierService } from '../scripts/services/FeatModifierService.js';
import { WeaponCoatingService } from '../scripts/services/WeaponCoatingService.js';
import { buildSaveRollModifiers } from '../scripts/handlers/saveButtons.js';

const MYTHOTOXIN = '<p>Mythotoxin is exceedingly difficult to produce. Mythic creatures take a &ndash;2 circumstance penalty to saves against mythotoxin.</p>'
  .replace('&ndash;', '–');

describe('mythic save penalty (Mythotoxin)', () => {
  test('reads the penalty from the item text', () => {
    expect(AfflictionParser.extractMythicSavePenalty(MYTHOTOXIN)).toBe(2);
    expect(AfflictionParser.extractMythicSavePenalty('<p>Mythic creatures take a -3 circumstance penalty to saving throws against it.</p>')).toBe(3);
    expect(AfflictionParser.extractMythicSavePenalty('<p>Mythic creatures take a &ndash;2 circumstance penalty to saves against it.</p>')).toBe(2);
    expect(AfflictionParser.extractMythicSavePenalty('<p>A plain poison.</p>')).toBe(0);
  });

  test('parsed poisons carry it', () => {
    jest.spyOn(AfflictionParser, 'parseItemAffliction').mockReturnValue({ name: 'Mythotoxin', type: 'poison' });
    expect(AfflictionParser.parseFromItem({ system: { description: { value: MYTHOTOXIN } } }).mythicSavePenalty).toBe(2);
    jest.restoreAllMocks();
  });

  test('a mythic target gets a lasting circumstance penalty, others none', () => {
    const data = { name: 'Mythotoxin', type: 'poison', traits: ['poison', 'injury'], mythicSavePenalty: 2, stages: [] };
    const mythic = FeatModifierService.applyExposureFeats(data, { targetActor: { traits: new Set(['humanoid', 'mythic']) } });
    const mortal = FeatModifierService.applyExposureFeats(data, { targetActor: { traits: new Set(['humanoid']) } });
    const pc = FeatModifierService.applyExposureFeats(data, { targetActor: { system: { traits: { value: ['mythic'] } } } });

    expect(mythic.persistentSaveModifiers).toEqual([{ label: 'PF2E_AFFLICTIONER.FEATS.MYTHIC_SAVE_PENALTY', value: -2, type: 'circumstance' }]);
    expect(mortal.persistentSaveModifiers).toBeUndefined();
    expect(pc.persistentSaveModifiers).toHaveLength(1);
  });

  test('a Double Poison with Mythotoxin keeps the penalty', () => {
    const stage = { number: 1, effects: 'x', damage: [], conditions: [], weakness: [], duration: { value: 1, unit: 'round' } };
    const merged = WeaponCoatingService._buildDoublePoisonAffliction(
      { name: 'Mage Bane', type: 'poison', stages: [stage] },
      { name: 'Mythotoxin', type: 'poison', stages: [stage], mythicSavePenalty: 2 },
      'fortitude',
    );
    expect(merged.mythicSavePenalty).toBe(2);
  });

  test('every save roll includes it, alongside one-shot modifiers', () => {
    game.pf2e = { Modifier: class { constructor(data) { Object.assign(this, data); } } };
    const affliction = {
      saveModifiers: [{ label: 'Pinpoint Poisoner', value: -2, type: 'circumstance' }],
      persistentSaveModifiers: [{ label: 'Mythotoxin (mythic creature)', value: -2, type: 'circumstance' }],
    };
    expect(buildSaveRollModifiers(affliction).map(m => m.label)).toEqual(['Pinpoint Poisoner', 'Mythotoxin (mythic creature)']);
    expect(buildSaveRollModifiers({ ...affliction, saveModifiers: [] }).map(m => m.modifier)).toEqual([-2]);
    delete game.pf2e;
  });
});

describe('Mythic Powerful Alchemy note on an item card', () => {
  const card = dc => `<div class="addendum"><h4>Effect: Mythic Powerful Alchemy</h4><p>The item uses your class DC, calculated with mythic proficiency: DC ${dc}</p></div>`;

  beforeEach(() => {
    ui.notifications.info = jest.fn();
  });

  test('raises a lower DC to the one in the note', async () => {
    const { applyAddendumModifications } = await import('../scripts/handlers/afflictionButtons.js');
    const data = { name: 'Mage Bane', dc: 31 };
    applyAddendumModifications(data, card(44));
    expect(data.dc).toBe(44);
  });

  test('never lowers the item\'s own mythic DC (toggle off: the note shows the plain class DC)', async () => {
    const { applyAddendumModifications } = await import('../scripts/handlers/afflictionButtons.js');
    const data = { name: 'Mage Bane', dc: 49 };
    applyAddendumModifications(data, card(44));
    expect(data.dc).toBe(49);
    expect(ui.notifications.info).not.toHaveBeenCalled();
  });
});
