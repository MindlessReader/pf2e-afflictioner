import { MODULE_ID } from '../constants.js';
import { FeatsService } from './FeatsService.js';

// Nihil Extraneum (alchemist destiny): while you possess a philosopher's stone or are under the
// effect of an item enhanced by Apply Prima Materia, you cannot die: a doomed or dying value
// high enough to kill you doesn't come about, and nothing marks you dead. Effects made from Prima Materia items carry
// flags.<module>.primaMateriaEffect, which is what "under the effect" keys off.

export const PRIMA_EFFECT_FLAG = 'primaMateriaEffect';
const PHYSICAL_TYPES = ['armor', 'backpack', 'book', 'consumable', 'equipment', 'shield', 'treasure', 'weapon'];

export class NihilExtraneumService {
  static hasNihilExtraneum(actor) {
    return FeatsService.hasFeat(actor, 'nihil-extraneum');
  }

  static isPrimaMateriaEffect(item) {
    return item?.type === 'effect' && !!item.flags?.[MODULE_ID]?.[PRIMA_EFFECT_FLAG];
  }

  /** Whether the actor can't be killed by its doomed value right now. */
  static isProtected(actor) {
    if (!this.hasNihilExtraneum(actor)) return false;
    return Array.from(actor.items ?? []).some(item =>
      (PHYSICAL_TYPES.includes(item.type) && (item.system?.slug === 'philosophers-stone' || /philosopher'?s stone/i.test(item.name ?? ''))) ||
      this.isPrimaMateriaEffect(item)
    );
  }

  /** The highest doomed value that doesn't kill: one below PF2e's doomed maximum (the base maximum dying value). */
  static doomedCap(actor) {
    const max = Number(actor?.system?.attributes?.doomed?.max ?? actor?.system?.attributes?.dying?.max);
    return (Number.isFinite(max) ? max : 4) - 1;
  }

  /** The highest dying value that doesn't kill: one below PF2e's dying maximum, which doomed already lowers. */
  static dyingCap(actor) {
    const max = Number(actor?.system?.attributes?.dying?.max);
    return (Number.isFinite(max) ? max : 4) - 1;
  }

  /** `value` for the actor's doomed condition, lowered to the cap while it is protected. */
  static cappedDoomed(actor, value) {
    if (!(Number(value) > 0) || !this.isProtected(actor)) return value;
    return Math.min(Number(value), this.doomedCap(actor));
  }

  /**
   * Give a Prima Materia item (its source, before it is created) an effect that carries the flag:
   * a copy of the effect its description links, renamed and lasting until the next daily
   * preparations, or a new one when it links none. The copy is a world item the description
   * links instead, so applying it from the item card puts the flag on whoever takes it.
   */
  static async addPrimaMateriaEffect(actor, source) {
    const i = game.i18n;
    const description = source.system?.description?.value ?? '';
    let effect = null;
    let link = null;
    for (const match of description.matchAll(/@UUID\[([^\]]+)\](?:\{[^}]*\})?/g)) {
      const doc = await fromUuid(match[1]).catch(() => null);
      if (doc?.type === 'effect') {
        effect = doc;
        link = match[0];
        break;
      }
    }
    const data = effect ? effect.toObject() : {
      type: 'effect',
      name: i.format('PF2E_AFFLICTIONER.NIHIL.PRIMA_EFFECT_NAME', { name: source.name }),
      img: source.img,
      system: { description: { value: `<p>${i.localize('PF2E_AFFLICTIONER.NIHIL.PRIMA_EFFECT_DESCRIPTION')}</p>` }, rules: [] },
    };
    delete data._id;
    delete data.folder;
    delete data._stats;
    if (effect) data.name = i.format('PF2E_AFFLICTIONER.OPUS.PRIMA_NAME', { name: effect.name });
    data.system = { ...data.system, duration: { value: -1, unit: 'unlimited', expiry: null, sustained: false } };
    data.flags = { ...(data.flags ?? {}), [MODULE_ID]: { ...(data.flags?.[MODULE_ID] ?? {}), [PRIMA_EFFECT_FLAG]: true, actorId: actor?.id ?? null } };
    const created = await this._createWorldItem(data);
    if (!created) return null;
    const ref = `@UUID[${created.uuid}]{${data.name}}`;
    source.system = { ...source.system, description: { ...(source.system?.description ?? {}), value: link ? description.replace(link, ref) : `${description}<p>${ref}</p>` } };
    return created;
  }

  static async _createWorldItem(data) {
    const cls = globalThis.CONFIG?.Item?.documentClass ?? globalThis.Item;
    return cls?.create ? cls.create(data) : null;
  }

  /**
   * Prima Materia lasts until the next daily preparations: the actor's flagged effects end, and
   * the world copies made for its items go.
   */
  static async endPrimaMateriaEffects(actor) {
    const effects = Array.from(actor?.items ?? []).filter(item => this.isPrimaMateriaEffect(item)).map(item => item.id);
    if (effects.length) await actor.deleteEmbeddedDocuments('Item', effects);
    const copies = Array.from(game.items ?? []).filter(item =>
      item.flags?.[MODULE_ID]?.[PRIMA_EFFECT_FLAG] && item.flags[MODULE_ID].actorId === actor?.id && item.isOwner
    ).map(item => item.id);
    const cls = globalThis.CONFIG?.Item?.documentClass ?? globalThis.Item;
    if (copies.length && cls?.deleteDocuments) await cls.deleteDocuments(copies);
  }
}
