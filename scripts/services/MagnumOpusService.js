import { MODULE_ID } from '../constants.js';
import { FeatsService } from './FeatsService.js';

// Magnum Opus homebrew (alchemist destiny) on infused alchemical items:
//   Mythic Powerful Alchemy - spend a Mythic Point when creating an infused item to use your
//     class DC calculated with mythic proficiency (class DC + 5) for it
//   Apply Prima Materia - spend a Mythic Point on an item just made with advanced alchemy; a
//     poison gains a stage 0 with stage 1's duration and no effects, and no maximum duration.
//     One item at a time, two with albedo, three with rubedo.
// Items get these either baked in by the Advanced Alchemy toggles (flags.<module>.opus) or from
// the homebrew effects, which tag a chosen item through ItemAlteration other-tags.

export const OPUS_FLAG = 'opus';
export const MYTHIC_DC_TAG = 'alchem-mythic-item';
export const PRIMA_MATERIA_TAG = 'apr-item';
const MAGNUM_OPUS_SLUG = 'magnum-opus-dedication';
const MYTHIC_DC_BONUS = 5;

function otherTags(item) {
  const tags = item?.preparedOtherTags ?? item?.system?.traits?.otherTags ?? [];
  return Array.isArray(tags) ? tags : Array.from(tags);
}

export class MagnumOpusService {
  static hasMagnumOpus(actor) {
    return FeatsService.hasFeat(actor, MAGNUM_OPUS_SLUG);
  }

  static canMythicDC(actor) {
    return this.hasMagnumOpus(actor) && FeatsService.hasFeat(actor, 'powerful-alchemy');
  }

  static classDC(actor) {
    const value = Number(actor?.classDC?.dc?.value ?? actor?.system?.attributes?.classDC?.value);
    return Number.isFinite(value) ? value : null;
  }

  /**
   * Class DC at mythic proficiency, which in this homebrew is the class DC + 5 (the same flat
   * bonus Effect: Mythic Powerful Alchemy adds while toggled).
   */
  static mythicClassDC(actor) {
    const dc = this.classDC(actor);
    if (dc === null) return null;
    // The effect's own toggle already has the +5 in the class DC.
    const toggled = (actor?.getRollOptions?.() ?? []).includes('mythic-dc');
    return toggled ? dc : dc + MYTHIC_DC_BONUS;
  }

  static primaMateriaLimit(actor) {
    const options = new Set(actor?.getRollOptions?.() ?? []);
    return 1 + (options.has('albedo') ? 1 : 0) + (options.has('rubedo') ? 1 : 0);
  }

  static mythicPoints(actor) {
    return Number(actor?.system?.resources?.mythicPoints?.value ?? 0);
  }

  /** Mythic Points a use of Sweet Quintessence restores (2 once Rubedo is perfected); 0 without the feat. */
  static sweetQuintessenceRestores(actor) {
    if (!FeatsService.hasFeat(actor, 'sweet-quintessence')) return 0;
    return (actor?.getRollOptions?.() ?? []).includes('rubedo') ? 2 : 1;
  }

  /**
   * Uses of Sweet Quintessence that cover `short` missing Mythic Points: each costs 1 and
   * restores its points, so only a net gain helps, and the first needs a point to spend.
   */
  static sweetQuintessenceUses(actor, short, points) {
    const gain = this.sweetQuintessenceRestores(actor) - 1;
    if (!(short > 0) || gain < 1 || points < 1) return 0;
    return Math.ceil(short / gain);
  }

  /**
   * Drink one philosopher's quintessence: a Fortitude save against your class DC, 8d8 spirit
   * damage (basic save) and Doomed +1 on a failure. Rolled without a chat card each; the caller
   * sums them up. Returns { save, degree, rolled, damage, doomed }.
   */
  static async drinkSweetQuintessence(actor) {
    const dc = this.classDC(actor);
    const roll = await actor?.saves?.fortitude?.roll?.({ dc: { value: dc }, createMessage: false, skipDialog: true });
    const degree = Number(roll?.degreeOfSuccess ?? roll?.options?.degreeOfSuccess ?? 1);
    const damageRoll = await new Roll('8d8').evaluate();
    const rolled = Number(damageRoll.total);
    const damage = [rolled * 2, rolled, Math.floor(rolled / 2), 0][degree] ?? rolled;
    return { save: roll?.total ?? null, degree, rolled, damage, doomed: degree <= 1 ? 1 : 0 };
  }

  /** What an item carries: { mythicDC: number|true|false, primaMateria: boolean } */
  static itemOpus(item) {
    const baked = item?.flags?.[MODULE_ID]?.[OPUS_FLAG] ?? {};
    const tags = otherTags(item);
    return {
      mythicDC: baked.mythicDC || tags.includes(MYTHIC_DC_TAG) || false,
      primaMateria: !!baked.primaMateria || tags.includes(PRIMA_MATERIA_TAG),
    };
  }

  /** Apply an item's Magnum Opus improvements to its parsed affliction. */
  static applyToAffliction(item, data) {
    if (!data) return data;
    const opus = this.itemOpus(item);
    if (opus.mythicDC) {
      const dc = typeof opus.mythicDC === 'number' ? opus.mythicDC : this.mythicClassDC(item?.parent ?? item?.actor);
      if (Number.isFinite(dc) && !(data.dc >= dc)) data.dc = dc;
      data.mythicPowerfulAlchemy = true;
    }
    if (opus.primaMateria) this.addPrimaMateria(data);
    return data;
  }

  /** Stage 0 with stage 1's duration and no effects; the poison has no maximum duration. */
  static addPrimaMateria(data) {
    data.hasPrimaMateria = true;
    data.maxDuration = null;
    if (Array.isArray(data.stages) && data.stages.length > 0) {
      const stage1Duration = data.stages[0].duration
        ? { ...data.stages[0].duration }
        : { value: 1, unit: 'round', isDice: false };
      data.stageZero = {
        number: 0,
        effects: '',
        rawText: 'Stage 0 (Prima Materia - no effects)',
        duration: stage1Duration,
        damage: [],
        conditions: [],
        weakness: [],
        requiresManualHandling: false,
        isDead: false,
      };
    }
    return data;
  }

  /** The item's saving throw checks (not flat checks) raised to at least `dc`; never lowered. */
  static rewriteDescriptionDC(description, dc) {
    return String(description ?? '')
      .replace(/@Check\[(?!flat)([^\]]*?)\bdc:(\d+)([^\]]*)\]/g, (_m, before, value, after) => `@Check[${before}dc:${Math.max(Number(value), dc)}${after}]`)
      .replace(/\bDC is (\d+)/g, (_m, value) => `DC is ${Math.max(Number(value), dc)}`);
  }

  static hasSave(item) {
    return /@Check\[(?!flat)[^\]]*\bdc:\d+/.test(item?.system?.description?.value ?? '');
  }

  /** Flags and description for a copy of the item that keeps what the homebrew effects tagged. */
  static bakeTagsIntoSource(item, source) {
    const opus = this.itemOpus(item);
    if (!opus.mythicDC && !opus.primaMateria) return source;
    const baked = { ...(source.flags?.[MODULE_ID]?.[OPUS_FLAG] ?? {}) };
    if (opus.mythicDC && !baked.mythicDC) {
      const dc = this.mythicClassDC(item.parent ?? item.actor);
      if (Number.isFinite(dc)) {
        baked.mythicDC = dc;
        source.system = { ...source.system, description: { ...(source.system?.description ?? {}), value: this.rewriteDescriptionDC(source.system?.description?.value, dc) } };
      }
    }
    if (opus.primaMateria) baked.primaMateria = true;
    source.flags = { ...(source.flags ?? {}), [MODULE_ID]: { ...(source.flags?.[MODULE_ID] ?? {}), [OPUS_FLAG]: baked } };
    return source;
  }
}
