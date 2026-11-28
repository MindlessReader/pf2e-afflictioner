import * as AfflictionStore from './stores/AfflictionStore.js';
import { AfflictionService } from './services/AfflictionService.js';
import { TreatmentService } from './services/TreatmentService.js';
import { AfflictionParser } from './services/AfflictionParser.js';
import { AfflictionManager } from './managers/AfflictionManager.js';
import { VisualService } from './services/VisualService.js';
import { AddictionService } from './services/AddictionService.js';
import { PoisonLoadoutService, itemMatchesFormula, raiseSaveDC, FORMULA_FLAG } from './services/PoisonLoadoutService.js';
import { LoadoutExtensions, baseUuidOf, doseKindOf } from './services/LoadoutExtensions.js';
import { retypeDoses } from './hooks/poisonLoadout.js';

/**
 * The poison loadout's extension points and the pieces of it other modules build on
 * (pf2e-mythic-homebrew's Magnum Opus); see services/LoadoutExtensions.js for the contracts.
 * Item writes made inside a daily crafting step's `after` go into the loadout's batched write.
 */
const loadout = Object.freeze({
  registerDoseKinds: provider => LoadoutExtensions.registerDoseKinds(provider),
  registerDailyStep: step => LoadoutExtensions.registerDailyStep(step),
  baseUuidOf,
  doseKindOf,
  itemMatchesFormula,
  raiseSaveDC,
  formulaFlag: FORMULA_FLAG,
  getPlan: actor => PoisonLoadoutService.getPlan(actor),
  retypeDoses,
  preparedFormulas: actor => PoisonLoadoutService._preparedItemsByUuid(actor),
  items: actor => PoisonLoadoutService._items(actor),
  createItem: (actor, data) => PoisonLoadoutService._create(actor, data),
  updateActor: (actor, changes) => PoisonLoadoutService._updateActor(actor, changes),
  itemSource: (item, quantity) => PoisonLoadoutService._itemSource(item, quantity),
  addDoses: (actor, source, quantity, containerId = null) => PoisonLoadoutService.addDoses(actor, source, quantity, containerId),
  removeDoses: (item, quantity) => PoisonLoadoutService.removeDoses(item, quantity),
  isDoublePoisonItem: item => PoisonLoadoutService.isDoublePoisonItem(item),
  isTemporary: item => !!(item?.system?.temporary || item?.isTemporary),
});

export class Pf2eAfflictionerApi {
  static loadout = loadout;

  /** Give an affliction a stage 0 (Prima Materia's): see AfflictionParser.addStageZero. */
  static addStageZero(data) {
    return AfflictionParser.addStageZero(data);
  }

  /** Record drug use; prompt the addiction save without consuming inventory. */
  static async takeDrug(token, drugName, dc, actor = null) {
    return AfflictionService.promptInitialSave(token, AddictionService.createDefinition(drugName, dc), actor);
  }

  static getAddictionMaximum(token, drugName, actor = null) {
    return AfflictionStore.getAddictionMaximum(token, actor, String(drugName).trim().normalize('NFKC').toLowerCase());
  }
  static async openManager(options = {}) {
    if (AfflictionManager.currentInstance) {
      AfflictionManager.currentInstance.close();
    }

    new AfflictionManager(options).render(true);
  }

  /** Open the Edited Afflictions window (GM only). */
  static async openEditedAfflictions() {
    if (!game.user?.isGM) return null;
    const { EditedAfflictionsManager } = await import('./managers/EditedAfflictionsManager.js');
    return new EditedAfflictionsManager().render(true);
  }

  static getAfflictions(token) {
    return AfflictionStore.getAfflictions(token);
  }

  static getAffliction(token, afflictionId) {
    return AfflictionStore.getAffliction(token, afflictionId);
  }

  static async addAffliction(token, afflictionData) {
    await AfflictionStore.addAffliction(token, afflictionData);
    await VisualService.addAfflictionIndicator(token);
  }

  static async removeAffliction(token, afflictionId) {
    const affliction = AfflictionStore.getAffliction(token, afflictionId);
    if (affliction?.isAddiction) return AddictionService.remove(token, token.actor, affliction);
    const oldStageData = affliction?.stages?.[affliction.currentStage - 1];
    await AfflictionStore.removeAffliction(token, afflictionId);
    await AfflictionService.removeStageEffects(token, affliction, oldStageData, null);
    await VisualService.removeAfflictionIndicator(token);
  }

  static async updateAffliction(token, afflictionId, updates) {
    await AfflictionStore.updateAffliction(token, afflictionId, updates);
  }

  static parseAffliction(item) {
    return AfflictionParser.parseFromItem(item);
  }

  static async promptInitialSave(token, afflictionData) {
    await AfflictionService.promptInitialSave(token, afflictionData);
  }

  static async promptSave(token, affliction) {
    await AfflictionService.promptSave(token, affliction);
  }

  static async promptTreatment(token, affliction) {
    await TreatmentService.promptTreatment(token, affliction);
  }

  static getTokensWithAfflictions() {
    return AfflictionStore.getTokensWithAfflictions();
  }

  static refreshAllIndicators() {
    VisualService.refreshAllIndicators();
  }

  /** Thrower's Bandolier activation: thrown loadout shuriken return, misses still coated. */
  static async retrieveThrownWeapons(actor) {
    return PoisonLoadoutService.retrieveThrown(actor);
  }

  /** Re-sort today's poisons into the loadout containers by the actor's plan. */
  static async applyPoisonLoadout(actor) {
    return PoisonLoadoutService.prepareDaily(actor);
  }
}

export const api = Pf2eAfflictionerApi;
