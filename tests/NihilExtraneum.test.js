import { MODULE_ID } from '../scripts/constants.js';
import { NihilExtraneumService, PRIMA_EFFECT_FLAG } from '../scripts/services/NihilExtraneumService.js';
import { MagnumOpusService } from '../scripts/services/MagnumOpusService.js';
import { onPreUpdateNihilCondition as onPreUpdateDoomed, onPreCreateNihilCondition as onPreCreateDoomed, onPreCreateDeadStatus, onPreUpdateDefeated } from '../scripts/hooks/nihilExtraneum.js';

function actorWith(items, { doomedMax = 4, dyingMax = 4, rollOptions = [] } = {}) {
  return {
    name: 'Verana',
    items: items.map(item => ({ flags: {}, system: {}, ...item })),
    system: { attributes: { doomed: { value: 0, max: doomedMax }, dying: { value: 0, max: dyingMax } }, resources: { mythicPoints: { value: 1 } } },
    getRollOptions: () => rollOptions,
    hasCondition: jest.fn(() => false),
    increaseCondition: jest.fn(),
  };
}
const NIHIL = { type: 'feat', name: 'Nihil Extraneum', system: { slug: 'nihil-extraneum' } };
const STONE = { type: 'consumable', name: "Philosopher's Stone", system: { slug: 'philosophers-stone' } };
const PRIMA_EFFECT = { type: 'effect', name: 'Effect: Elixir of Life (Prima Materia)', flags: { [MODULE_ID]: { [PRIMA_EFFECT_FLAG]: true } } };

describe('Nihil Extraneum', () => {
  beforeEach(() => {
    game.i18n.format = jest.fn((key, data = {}) => `${key}:${Object.values(data).join(',')}`);
    ui.notifications.info = jest.fn();
  });

  test('protects with a philosopher\'s stone or a Prima Materia effect, only with the feat', () => {
    expect(NihilExtraneumService.isProtected(actorWith([NIHIL, STONE]))).toBe(true);
    expect(NihilExtraneumService.isProtected(actorWith([NIHIL, PRIMA_EFFECT]))).toBe(true);
    expect(NihilExtraneumService.isProtected(actorWith([NIHIL]))).toBe(false);
    expect(NihilExtraneumService.isProtected(actorWith([STONE, PRIMA_EFFECT]))).toBe(false);
    // The Craft Philosopher's Stone feat is not a stone.
    expect(NihilExtraneumService.isProtected(actorWith([NIHIL, { type: 'feat', name: "Craft Philosopher's Stone", system: { slug: 'craft-philosophers-stone' } }]))).toBe(false);
  });

  test('doomed stops one below the value that kills (PF2e\'s doomed maximum)', () => {
    const actor = actorWith([NIHIL, STONE]);
    const item = { type: 'condition', system: { slug: 'doomed', value: { value: 2 } }, actor };
    const changes = { system: { value: { value: 4 } } };
    onPreUpdateDoomed(item, changes);
    expect(changes.system.value.value).toBe(3);
    expect(ui.notifications.info).toHaveBeenCalledWith(expect.stringContaining('DOOMED_CAPPED'));

    const diehard = actorWith([NIHIL, STONE], { doomedMax: 5 });
    const more = { system: { value: { value: 5 } } };
    onPreUpdateDoomed({ ...item, actor: diehard }, more);
    expect(more.system.value.value).toBe(4);

    const fine = { system: { value: { value: 2 } } };
    onPreUpdateDoomed(item, fine);
    expect(fine.system.value.value).toBe(2);

    const unprotected = { system: { value: { value: 4 } } };
    onPreUpdateDoomed({ ...item, actor: actorWith([NIHIL]) }, unprotected);
    expect(unprotected.system.value.value).toBe(4);

    const created = { type: 'condition', system: { slug: 'doomed', value: { value: 6 } }, actor, updateSource: jest.fn() };
    onPreCreateDoomed(created);
    expect(created.updateSource).toHaveBeenCalledWith({ 'system.value.value': 3 });
  });

  test('at Doomed 3, 0 HP leaves her unconscious without Dying, and nothing marks her dead', () => {
    jest.useFakeTimers();
    // Doomed 3 leaves PF2e's dying maximum at 1: Dying 1 would kill.
    const actor = actorWith([NIHIL, STONE], { dyingMax: 1 });
    const dying = { type: 'condition', system: { slug: 'dying', value: { value: 1 } }, actor, updateSource: jest.fn() };
    expect(onPreCreateDoomed(dying)).toBe(false);
    jest.runAllTimers();
    expect(actor.increaseCondition).toHaveBeenCalledWith('unconscious');
    expect(ui.notifications.info).toHaveBeenCalledWith(expect.stringContaining('KNOCKED_OUT'));

    const dead = { parent: actor, statuses: new Set(['dead']) };
    expect(onPreCreateDeadStatus(dead, {})).toBe(false);
    expect(onPreUpdateDefeated({ actor }, { defeated: true })).toBe(false);
    expect(onPreUpdateDefeated({ actor }, { defeated: false })).toBeUndefined();
    expect(onPreCreateDeadStatus({ parent: actorWith([NIHIL]), statuses: new Set(['dead']) }, {})).toBeUndefined();

    // Not doomed: Dying stops at 3, one below the 4 that kills.
    const healthy = actorWith([NIHIL, STONE]);
    const worse = { system: { value: { value: 4 } } };
    onPreUpdateDoomed({ type: 'condition', system: { slug: 'dying', value: { value: 2 } }, actor: healthy }, worse);
    expect(worse.system.value.value).toBe(3);
    const first = { type: 'condition', system: { slug: 'dying', value: { value: 2 } }, actor: healthy, updateSource: jest.fn() };
    expect(onPreCreateDoomed(first)).toBeUndefined();
    expect(first.updateSource).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  test('a Prima Materia item gets a flagged copy of its effect, or a new effect, until the next daily preparations', async () => {
    const effect = { type: 'effect', name: 'Effect: Elixir of Life', toObject: () => ({ _id: 'x', type: 'effect', name: 'Effect: Elixir of Life', system: { duration: { value: 1, unit: 'minutes' }, rules: [{ key: 'FlatModifier' }] }, flags: {} }) };
    global.fromUuid = jest.fn(async uuid => (uuid === 'Compendium.pf2e.equipment-effects.Item.life' ? effect : null));
    const created = [];
    jest.spyOn(NihilExtraneumService, '_createWorldItem').mockImplementation(async data => {
      created.push(data);
      return { uuid: `Item.new${created.length}` };
    });
    const actor = { id: 'verana' };

    const elixir = { name: 'Elixir of Life (Prima Materia)', img: 'e.webp', system: { description: { value: '<p>Heal. @UUID[Compendium.pf2e.equipment-effects.Item.life]{Effect: Elixir of Life}</p>' } } };
    await NihilExtraneumService.addPrimaMateriaEffect(actor, elixir);
    expect(created[0]).toMatchObject({
      name: 'PF2E_AFFLICTIONER.OPUS.PRIMA_NAME:Effect: Elixir of Life',
      system: { duration: { value: -1, unit: 'unlimited' }, rules: [{ key: 'FlatModifier' }] },
      flags: { [MODULE_ID]: { [PRIMA_EFFECT_FLAG]: true, actorId: 'verana' } },
    });
    expect(created[0]._id).toBeUndefined();
    expect(elixir.system.description.value).toBe('<p>Heal. @UUID[Item.new1]{PF2E_AFFLICTIONER.OPUS.PRIMA_NAME:Effect: Elixir of Life}</p>');

    const bomb = { name: 'Frost Vial (Prima Materia)', img: 'b.webp', system: { description: { value: '<p>Cold.</p>' } } };
    await NihilExtraneumService.addPrimaMateriaEffect(actor, bomb);
    expect(created[1]).toMatchObject({ type: 'effect', name: 'PF2E_AFFLICTIONER.NIHIL.PRIMA_EFFECT_NAME:Frost Vial (Prima Materia)', img: 'b.webp' });
    expect(bomb.system.description.value).toBe('<p>Cold.</p><p>@UUID[Item.new2]{PF2E_AFFLICTIONER.NIHIL.PRIMA_EFFECT_NAME:Frost Vial (Prima Materia)}</p>');
    delete global.fromUuid;
  });

  test('Sweet Quintessence covers a shortfall only with a net gain and a point to start', () => {
    const feat = { type: 'feat', name: 'Sweet Quintessence', system: { slug: 'sweet-quintessence' } };
    expect(MagnumOpusService.sweetQuintessenceUses(actorWith([feat], { rollOptions: ['rubedo'] }), 3, 1)).toBe(3);
    expect(MagnumOpusService.sweetQuintessenceUses(actorWith([feat], { rollOptions: ['rubedo'] }), 3, 0)).toBe(0);
    expect(MagnumOpusService.sweetQuintessenceUses(actorWith([feat]), 3, 2)).toBe(0);
    expect(MagnumOpusService.sweetQuintessenceUses(actorWith([], { rollOptions: ['rubedo'] }), 3, 2)).toBe(0);
  });
});
