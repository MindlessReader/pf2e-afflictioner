import { NihilExtraneumService } from '../services/NihilExtraneumService.js';

function isDoomed(item) {
  return item?.type === 'condition' && (item.system?.slug ?? item.slug) === 'doomed';
}

function notifyCapped(actor, cap) {
  ui.notifications.info(game.i18n.format('PF2E_AFFLICTIONER.NIHIL.DOOMED_CAPPED', { name: actor.name, cap }));
}

/** Nihil Extraneum: a protected actor's doomed condition never rises to the value that kills. */
export function onPreUpdateDoomed(item, changes) {
  if (!isDoomed(item)) return;
  const value = changes?.system?.value?.value;
  const actor = item.actor ?? item.parent;
  if (typeof value !== 'number' || !actor) return;
  const capped = NihilExtraneumService.cappedDoomed(actor, value);
  if (capped === value) return;
  changes.system.value.value = capped;
  notifyCapped(actor, capped);
}

export function onPreCreateDoomed(item) {
  if (!isDoomed(item)) return;
  const value = item.system?.value?.value;
  const actor = item.actor ?? item.parent;
  if (typeof value !== 'number' || !actor) return;
  const capped = NihilExtraneumService.cappedDoomed(actor, value);
  if (capped === value) return;
  item.updateSource({ 'system.value.value': capped });
  notifyCapped(actor, capped);
}

export function registerNihilExtraneumHooks() {
  Hooks.on('preUpdateItem', onPreUpdateDoomed);
  Hooks.on('preCreateItem', onPreCreateDoomed);
}
