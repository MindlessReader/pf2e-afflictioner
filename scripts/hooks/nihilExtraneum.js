import { NihilExtraneumService } from '../services/NihilExtraneumService.js';

function conditionSlug(item) {
  return item?.type === 'condition' ? item.system?.slug ?? item.slug : null;
}

function notify(key, data) {
  ui.notifications.info(game.i18n.format(`PF2E_AFFLICTIONER.NIHIL.${key}`, data));
}

/**
 * Where a protected actor's doomed or dying condition may go: { value } capped below the value
 * that kills, or { value: null } when even 1 dying would kill (it is then left out).
 */
function capFor(actor, slug, value) {
  if (!['doomed', 'dying'].includes(slug) || typeof value !== 'number' || !actor) return null;
  if (!NihilExtraneumService.isProtected(actor)) return null;
  const cap = slug === 'doomed' ? NihilExtraneumService.doomedCap(actor) : NihilExtraneumService.dyingCap(actor);
  if (value <= cap) return null;
  return { cap, value: cap >= 1 ? cap : null };
}

/** Kept from dying at 0 HP, the actor still falls unconscious (PF2e counts 0 HP with neither as dead). */
function knockOut(actor) {
  notify('KNOCKED_OUT', { name: actor.name });
  setTimeout(() => {
    if (!actor.hasCondition?.('unconscious')) actor.increaseCondition?.('unconscious');
  }, 0);
}

/** Nihil Extraneum: a protected actor's doomed and dying conditions never rise to the value that kills. */
export function onPreUpdateNihilCondition(item, changes) {
  const actor = item.actor ?? item.parent;
  const slug = conditionSlug(item);
  const capped = capFor(actor, slug, changes?.system?.value?.value);
  if (!capped) return;
  if (capped.value === null) {
    knockOut(actor);
    return false;
  }
  changes.system.value.value = capped.value;
  notify(slug === 'doomed' ? 'DOOMED_CAPPED' : 'DYING_CAPPED', { name: actor.name, cap: capped.value });
}

export function onPreCreateNihilCondition(item) {
  const actor = item.actor ?? item.parent;
  const slug = conditionSlug(item);
  const capped = capFor(actor, slug, item.system?.value?.value);
  if (!capped) return;
  if (capped.value === null) {
    knockOut(actor);
    return false;
  }
  item.updateSource({ 'system.value.value': capped.value });
  notify(slug === 'doomed' ? 'DOOMED_CAPPED' : 'DYING_CAPPED', { name: actor.name, cap: capped.value });
}

/** Nothing marks a protected actor dead: not the dead status, not a defeated combatant. */
export function onPreCreateDeadStatus(effect, data) {
  const actor = effect.parent;
  const statuses = effect.statuses ?? new Set(data?.statuses ?? []);
  if (!statuses.has?.('dead') || !NihilExtraneumService.isProtected(actor)) return;
  notify('DEATH_PREVENTED', { name: actor.name });
  return false;
}

export function onPreUpdateDefeated(combatant, changes) {
  if (changes?.defeated !== true || !NihilExtraneumService.isProtected(combatant.actor)) return;
  return false;
}

export function registerNihilExtraneumHooks() {
  Hooks.on('preUpdateItem', onPreUpdateNihilCondition);
  Hooks.on('preCreateItem', onPreCreateNihilCondition);
  Hooks.on('preCreateActiveEffect', onPreCreateDeadStatus);
  Hooks.on('preUpdateCombatant', onPreUpdateDefeated);
}
