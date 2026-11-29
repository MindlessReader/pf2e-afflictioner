import { MODULE_ID } from '../constants.js';
import {
  PoisonLoadoutService,
  LOADOUT_KINDS,
  derivePlan,
  isInjuryPoisonItem,
  targetKind,
  isSingleDoseTarget,
  normalizePlan as normalizePlanForCheck,
  SECTION_LIMITS,
  NOT_APPLIED,
  baseUuidOf,
  doseKindOf,
} from '../services/PoisonLoadoutService.js';
import { WeaponCoatingService } from '../services/WeaponCoatingService.js';
import { LoadoutExtensions } from '../services/LoadoutExtensions.js';

const K = 'PF2E_AFFLICTIONER.LOADOUT';
const WRAPPED = Symbol.for(`${MODULE_ID}.poisonLoadoutWrapped`);

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function saveLabel(saveType) {
  return game.i18n.localize(`PF2E.Saves${String(saveType || 'fortitude').replace(/^./, c => c.toUpperCase())}Short`);
}

/** The formula key of a stack row: a PF2e formula row or another kind of dose's stack row. */
function rowUuid(row) {
  return row.dataset.itemUuid ?? row.dataset.aflVariantUuid;
}

/** An item name as a content link, so PF2e Hover Preview (and a click) show the item. */
function itemLink(uuid, name) {
  return `<a class="content-link afl-link" draggable="false" data-uuid="${escapeHtml(uuid)}" data-type="Item">${escapeHtml(name)}</a>`;
}

function doseLabel(item, { quantity = true } = {}) {
  return `<img class="afl-icon" src="${escapeHtml(item.img)}">${itemLink(item.uuid, item.name)}${quantity ? `<span class="afl-qty">×${item.system.quantity}</span>` : ''}`;
}

// The sheet is a form that submits on change; keep the loadout controls to themselves.
function isolate(root) {
  for (const type of ['change', 'input', 'submit']) root.addEventListener(type, event => event.stopPropagation());
}

export function registerPoisonLoadoutHooks() {
  Hooks.on('renderCharacterSheetPF2e', onRenderCharacterSheet);
  Hooks.on('pf2e.restForTheNight', actor => {
    if (actor?.isOwner) PoisonLoadoutService.collectAfterRest(actor);
  });
  Hooks.on('ready', wrapDailyCrafting);
}

/**
 * PF2e has no hook after daily crafting, so the CharacterCrafting prototype is patched: once
 * Perform Daily Crafting adds the day's items, the loadout plan sorts them into containers.
 */
export function wrapDailyCrafting() {
  const sample = game.actors?.find?.(actor => actor.type === 'character' && actor.crafting);
  const proto = sample ? Object.getPrototypeOf(sample.crafting) : null;
  if (!proto || proto[WRAPPED] || typeof proto.performDailyCrafting !== 'function') return;

  const perform = proto.performDailyCrafting;
  proto.performDailyCrafting = async function (...args) {
    const wasComplete = !!this.actor?.flags?.pf2e?.dailyCraftingComplete;
    // Other modules' daily crafting steps may ask first, and cancel.
    const contexts = !wasComplete && this.actor ? await PoisonLoadoutService.beforeDaily(this.actor, { crafted: false }) : {};
    if (!contexts) return null;
    const result = await perform.apply(this, args);
    if (!wasComplete && this.actor?.flags?.pf2e?.dailyCraftingComplete && PoisonLoadoutService.needsDailyWork(this.actor)) {
      try {
        await PoisonLoadoutService.prepareDaily(this.actor, contexts);
      } catch (error) {
        console.error('PF2e Afflictioner | Poison loadout failed after daily crafting:', error);
      }
    }
    return result;
  };

  const reset = proto.resetDailyCrafting;
  if (typeof reset === 'function') {
    proto.resetDailyCrafting = async function (...args) {
      const result = await reset.apply(this, args);
      await PoisonLoadoutService.collectAfterRest(this.actor);
      return result;
    };
  }
  proto[WRAPPED] = true;
  for (const actor of game.actors ?? []) {
    for (const ability of dailyAbilities(actor)) wrapCraftingAbility(ability);
  }
}

/** Every formula prepared in a daily crafting ability, of any actor's, by uuid. */
async function preparedUuidsOf(actor) {
  const uuids = new Set();
  for (const ability of dailyAbilities(actor)) {
    for (const f of await ability.getPreparedCraftingFormulas()) uuids.add(f.uuid);
  }
  return uuids;
}

/** A formula's places in the plan, its other kinds of dose's included, go. */
export function forgetFormulaInPlan(plan, uuid) {
  const base = baseUuidOf(uuid);
  const mine = key => baseUuidOf(key) === base;
  plan.assignments = plan.assignments.filter(a => !mine(a.uuid));
  plan.doses = plan.doses.filter(d => !mine(d.uuid));
  plan.splits = plan.splits.filter(s => !mine(s.uuid));
  plan.pairs = plan.pairs.filter(p => !mine(p.a) && !mine(p.b));
  return plan;
}

async function forgetFormulas(actor, uuids) {
  if (!uuids.length || !actor?.isOwner) return;
  const plan = PoisonLoadoutService.getPlan(actor);
  const before = JSON.stringify(plan);
  for (const uuid of uuids) forgetFormulaInPlan(plan, uuid);
  if (JSON.stringify(plan) !== before) await PoisonLoadoutService.savePlan(actor, plan);
}

/**
 * Doses added through PF2e's formula picker (an empty slot) to a formula already prepared go to
 * Not applied, kept apart from its stack when that is in another section; taking doses off there
 * takes them from those first.
 */
async function pickerDoses(actor, uuid, delta) {
  if (!delta || !actor?.isOwner) return;
  const plan = PoisonLoadoutService.getPlan(actor);
  const own = plan.assignments.find(a => a.uuid === uuid)?.target ?? NOT_APPLIED;
  if (own === NOT_APPLIED) return;
  const split = plan.splits.find(s => s.uuid === uuid && s.target === NOT_APPLIED);
  if (delta > 0) {
    if (split) split.count += delta;
    else plan.splits.push({ uuid, target: NOT_APPLIED, count: delta });
  } else if (split) {
    split.count = Math.max(0, split.count + delta);
  } else {
    return;
  }
  await PoisonLoadoutService.savePlan(actor, plan);
}

/**
 * A formula newly prepared starts out not applied, so the place it had in the plan before it
 * was taken out of the ability goes: PF2e's own ways of preparing and unpreparing formulas (the
 * formula picker, dropping one on the ability, its – and trash) are patched to say so. PF2e's
 * formula picker names the formula by uuid, its sheet rows by index; only the picker's doses go
 * to Not applied, a row's – and + stay with the row.
 */
export function wrapCraftingAbility(ability) {
  const proto = ability ? Object.getPrototypeOf(ability) : null;
  if (!proto || proto === Object.prototype || proto[WRAPPED] || typeof proto.setFormulaQuantity !== 'function') return;
  const uuidAt = (self, indexOrUuid) => (typeof indexOrUuid === 'number' ? self.preparedFormulaData?.[indexOrUuid]?.uuid : indexOrUuid) ?? null;
  const gone = async (self, uuids) => {
    if (!self.isDailyPrep || !uuids.length) return;
    const still = await preparedUuidsOf(self.actor);
    await forgetFormulas(self.actor, uuids.filter(uuid => !still.has(uuid)));
  };

  const setQuantity = proto.setFormulaQuantity;
  proto.setFormulaQuantity = async function (indexOrUuid, ...args) {
    const uuid = uuidAt(this, indexOrUuid);
    const fromPicker = this.isDailyPrep && typeof indexOrUuid === 'string';
    const quantity = () => (this.preparedFormulaData ?? []).filter(entry => entry.uuid === uuid).reduce((sum, entry) => sum + (entry.quantity ?? 1), 0);
    const wasPrepared = fromPicker && (await preparedUuidsOf(this.actor)).has(uuid);
    if (fromPicker && !wasPrepared) await forgetFormulas(this.actor, [uuid]);
    const before = quantity();
    const result = await setQuantity.call(this, indexOrUuid, ...args);
    if (wasPrepared) await pickerDoses(this.actor, uuid, quantity() - before);
    if (uuid) await gone(this, [uuid]);
    return result;
  };
  if (typeof proto.unprepareFormula === 'function') {
    const unprepare = proto.unprepareFormula;
    proto.unprepareFormula = async function (indexOrUuid, ...args) {
      const uuid = uuidAt(this, indexOrUuid);
      const result = await unprepare.call(this, indexOrUuid, ...args);
      if (uuid) await gone(this, [uuid]);
      return result;
    };
  }
  if (typeof proto.updateFormulas === 'function') {
    const update = proto.updateFormulas;
    proto.updateFormulas = async function (...args) {
      const before = (this.preparedFormulaData ?? []).map(entry => entry.uuid);
      const result = await update.apply(this, args);
      const after = new Set((this.preparedFormulaData ?? []).map(entry => entry.uuid));
      await gone(this, before.filter(uuid => !after.has(uuid)));
      return result;
    };
  }
  proto[WRAPPED] = true;
}

async function onRenderCharacterSheet(app, html) {
  const actor = app?.actor;
  if (!actor?.isOwner) return;
  const root = html?.[0] ?? html;
  if (!root?.querySelector) return;
  try {
    renderStrikeControls(actor, root);
    await renderAlchemySections(actor, root, app);
  } catch (error) {
    console.error('PF2e Afflictioner | Poison loadout sheet render failed:', error);
  }
}

// ---------- Strike rows ----------

export function renderStrikeControls(actor, root) {
  const i = game.i18n;
  for (const row of root.querySelectorAll('li.strike[data-action-index]')) {
    row.querySelector('.afl-strike-poison')?.remove();
    const action = actor.system?.actions?.[Number(row.dataset.actionIndex)];
    const weapon = action?.item ? (actor.items.get(action.item.id) ?? action.item) : null;
    if (weapon?.type !== 'weapon') continue;

    const parts = [];
    const pool = PoisonLoadoutService.getContainerForWeapon(actor, weapon, LOADOUT_KINDS.POOL);
    if (pool) {
      const selected = PoisonLoadoutService.getSelectedDose(actor, weapon);
      parts.push(`
        <button type="button" class="afl-dose-picker" data-afl-strike="pick" data-tooltip="${escapeHtml(i.localize(`${K}.STRIKE_SELECT_TOOLTIP`))}">
          ${selected ? doseLabel(selected) : `<i class="fa-solid fa-flask afl-icon"></i><span>${escapeHtml(i.localize(`${K}.NO_POISON`))}</span>`}
          <i class="fa-solid fa-caret-down afl-caret"></i>
        </button>`);
    }
    const thrown = PoisonLoadoutService.getThrownState(weapon);
    if (thrown.count || thrown.coated.length) {
      parts.push(`
        <button type="button" class="use-action" data-afl-strike="retrieve" data-tooltip="${escapeHtml(i.localize(`${K}.RETRIEVE_TOOLTIP`))}">
          <span>${escapeHtml(i.format(`${K}.RETRIEVE_BUTTON`, { count: thrown.count, coated: thrown.coated.length }))}</span>
          <span class="action-glyph">2</span>
        </button>`);
    }

    const slotLine = (kind, icon, emptyKey, labelKey) => {
      const dose = PoisonLoadoutService.getSlotDose(actor, weapon, kind);
      const text = dose
        ? `${escapeHtml(i.localize(labelKey))} ${doseLabel(dose, { quantity: false })}`
        : escapeHtml(i.localize(emptyKey));
      return { dose, html: `<span class="afl-slot-info"><i class="fa-solid ${icon}"></i> ${text}</span>` };
    };
    if (PoisonLoadoutService.getContainerForWeapon(actor, weapon, LOADOUT_KINDS.COAT)) {
      parts.push(slotLine(LOADOUT_KINDS.COAT, 'fa-flask', `${K}.STRIKE_NOT_COATED`, `${K}.STRIKE_COATED_LABEL`).html);
    }
    if (PoisonLoadoutService.getContainerForWeapon(actor, weapon, LOADOUT_KINDS.INJECT)) {
      const { dose, html } = slotLine(LOADOUT_KINDS.INJECT, 'fa-syringe', `${K}.STRIKE_NOT_LOADED`, `${K}.STRIKE_INJECTION_LABEL`);
      parts.push(html);
      if (dose) {
        parts.push(`
          <button type="button" class="use-action" data-afl-strike="inject" data-tooltip="${escapeHtml(i.localize(`${K}.INJECT_TOOLTIP`))}">
            <span>${escapeHtml(i.localize(`${K}.INJECT_BUTTON`))}</span><span class="action-glyph">1</span>
          </button>`);
      }
    }
    if (!parts.length) continue;

    const div = document.createElement('div');
    div.className = 'afl-strike-poison';
    div.innerHTML = parts.join('');
    (row.querySelector(':scope > section') ?? row).appendChild(div);
    isolate(div);

    const picker = div.querySelector('[data-afl-strike="pick"]');
    picker?.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      openDoseMenu(actor, weapon, picker);
    });
    div.querySelector('[data-afl-strike="retrieve"]')?.addEventListener('click', async () => {
      await PoisonLoadoutService.retrieveThrown(actor);
    });
    div.querySelector('[data-afl-strike="inject"]')?.addEventListener('click', async () => {
      const { postLoadoutInjectionPrompt } = await import('./chat.js');
      await postLoadoutInjectionPrompt(actor, weapon);
    });
  }
}

let openMenu = null;

function closeDoseMenu() {
  openMenu?.cleanup();
  openMenu = null;
}

/** The poison picker: a list with icons and hoverable names, like the Advanced Alchemy rows. */
export function openDoseMenu(actor, weapon, anchor) {
  const wasOpenHere = openMenu?.anchor === anchor;
  closeDoseMenu();
  if (wasOpenHere) return null;

  const i = game.i18n;
  const doses = PoisonLoadoutService.getPoolDoses(actor, weapon);
  const selected = PoisonLoadoutService.getSelectedDose(actor, weapon);
  const menu = document.createElement('div');
  menu.className = 'afl-dose-menu';
  menu.innerHTML = [
    `<div class="afl-dose-option${selected ? '' : ' selected'}" data-item-id=""><i class="fa-solid fa-ban afl-icon"></i><span>${escapeHtml(i.localize(`${K}.NO_POISON`))}</span></div>`,
    ...doses.map(item => `<div class="afl-dose-option${item === selected ? ' selected' : ''}" data-item-id="${item.id}">${doseLabel(item)}</div>`),
  ].join('');

  const rect = anchor.getBoundingClientRect();
  menu.style.left = `${rect.left}px`;
  menu.style.top = `${rect.bottom + 2}px`;
  menu.style.minWidth = `${Math.max(rect.width, 220)}px`;
  document.body.appendChild(menu);
  const below = window.innerHeight - rect.bottom - 8;
  if (menu.offsetHeight > below && rect.top > below) menu.style.top = `${Math.max(8, rect.top - menu.offsetHeight - 2)}px`;

  for (const option of menu.querySelectorAll('.afl-dose-option')) {
    option.addEventListener('click', async event => {
      // The name is a link for hover previews only; a click anywhere on the row selects it.
      event.preventDefault();
      event.stopPropagation();
      closeDoseMenu();
      await PoisonLoadoutService.selectDose(weapon, actor.items.get(option.dataset.itemId) ?? null);
    });
  }

  const onPointerDown = event => {
    if (!menu.contains(event.target) && !anchor.contains(event.target)) closeDoseMenu();
  };
  const onKey = event => {
    if (event.key === 'Escape') closeDoseMenu();
  };
  const onScroll = event => {
    if (!menu.contains(event.target)) closeDoseMenu();
  };
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('scroll', onScroll, true);
  openMenu = {
    anchor,
    menu,
    cleanup() {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('scroll', onScroll, true);
      menu.remove();
    },
  };
  return menu;
}

// ---------- Advanced Alchemy sections ----------
// The prepared formula rows stay in PF2e's own list; section header rows (styled like the
// formula book's level headers) are inserted between them and each row is tagged with its
// section, so spacing, striping and PF2e's row controls are untouched.

let pendingPair = null; // { actor, target, uuid }: the first poison picked for a Double Poison

function rerender(actor) {
  actor?.sheet?.render?.(false);
}

if (typeof document !== 'undefined') {
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !pendingPair) return;
    const { actor } = pendingPair;
    pendingPair = null;
    rerender(actor);
  });
}

function readDragData(event) {
  const TextEditorImpl = globalThis.foundry?.applications?.ux?.TextEditor?.implementation;
  try {
    if (TextEditorImpl?.getDragEventData) return TextEditorImpl.getDragEventData(event);
    return JSON.parse(event.dataTransfer?.getData('text/plain') || 'null');
  } catch {
    return null;
  }
}

function formulaUuidFromDrag(data) {
  if (data?.pf2e?.type !== 'CraftingFormula') return null;
  return data.uuid ?? data.pf2e.itemUuid ?? null;
}

function sectionHeaderInfo(actor, key, plan, poisons, rowsInSection) {
  const i = game.i18n;
  if (key === NOT_APPLIED) return escapeHtml(i.localize(`${K}.HINT_NOT_APPLIED`));
  const kind = targetKind(key);
  if (kind === LOADOUT_KINDS.INJECT) return escapeHtml(i.localize(`${K}.HINT_INJECT`));
  if (kind === LOADOUT_KINDS.POOL) {
    const picking = pendingPair?.actor === actor && pendingPair.target === key;
    return escapeHtml(i.localize(picking ? `${K}.HINT_PICK_PARTNER` : `${K}.HINT_POOL`));
  }
  if (rowsInSection.length < 2) {
    return escapeHtml(i.localize(rowsInSection.length ? `${K}.HINT_COAT_ONE` : `${K}.HINT_COAT`));
  }
  const [first, second] = rowsInSection.map(uuid => poisons.find(f => f.uuid === uuid));
  let html = escapeHtml(i.localize(`${K}.DOUBLE_POISON`));
  const problem = first && second ? PoisonLoadoutService.doublePoisonProblem(actor, first, second) : null;
  // Kinds of dose that don't make a Double Poison together yet (LoadoutExtensions), say while
  // the player changes both one at a time.
  const warning = problem ? PoisonLoadoutService.describeProblem(problem)
    : first && second ? LoadoutExtensions.doseKinds?.canPair?.(first.uuid, second.uuid) ?? null : null;
  if (warning) {
    html = `<i class="fa-solid fa-triangle-exclamation afl-warning" data-tooltip="${escapeHtml(warning)}"></i> ${html}`;
  }
  const saved = plan.pairs.find(p => p.target === key)?.saveType;
  if (first && second && first.saveType !== second.saveType) {
    const save = [first.saveType, second.saveType].includes(saved) ? saved : first.saveType;
    html += ` <select class="afl-save" data-afl="coat-save">${[first.saveType, second.saveType].map(type => `<option value="${type}"${type === save ? ' selected' : ''}>${escapeHtml(saveLabel(type))}</option>`).join('')}</select>`;
  } else if (first) {
    html += ` · ${escapeHtml(saveLabel(first.saveType))}`;
  }
  return html;
}

function makeLi(className, key, html) {
  const li = document.createElement('li');
  li.className = className;
  li.dataset.aflTarget = key;
  li.innerHTML = html;
  return li;
}

export async function renderAlchemySections(actor, root, app = null) {
  // Alchemical (reagent) and slot-prepared abilities render the same rows inside different entries.
  const entries = Array.from(root.querySelectorAll('[data-tab="crafting"] li.crafting-entry[data-container-type="craftingEntry"][data-ability]'));
  if (!entries.length) return;
  const { poisons, shuriken } = await PoisonLoadoutService.getPreparedFormulas(actor);
  const plan = PoisonLoadoutService.getPlan(actor);
  const targets = PoisonLoadoutService.getTargets(actor, plan, shuriken);
  if (!targets.length) return;
  const derived = derivePlan(plan, poisons);
  const complete = !!actor.flags?.pf2e?.dailyCraftingComplete;
  const canDouble = WeaponCoatingService._canUseDoublePoison(actor);
  const knownPoison = (await actor.crafting?.getFormulas?.() ?? []).find(f => isInjuryPoisonItem(f.item))?.item ?? null;
  const poisonUuids = new Set(poisons.map(f => f.uuid));
  const i = game.i18n;
  if (pendingPair && pendingPair.actor !== actor) pendingPair = null;
  // Kinds of dose split off a batch (LoadoutExtensions): poisons come split from
  // getPreparedFormulas, other formulas (bombs, elixirs) are split here and only ever sit in the
  // not-applied section.
  const doseKinds = LoadoutExtensions.doseKinds;
  const prepared = doseKinds ? await PoisonLoadoutService._preparedItemsByUuid(actor) : new Map();
  const totals = new Map(Array.from(prepared.values()).map(f => [f.uuid, f.quantity ?? 0]));
  const variants = poisons.filter(f => f.baseUuid);
  if (doseKinds?.split) {
    const others = Array.from(prepared.values()).filter(f => !poisonUuids.has(f.uuid));
    variants.push(...doseKinds.split(actor, others).filter(f => f.baseUuid));
  }
  // Doses of each batch on its other kinds' rows, which PF2e's row leaves out.
  const kindHidden = new Map();
  for (const variant of variants) kindHidden.set(variant.baseUuid, (kindHidden.get(variant.baseUuid) ?? 0) + variant.quantity);

  // PF2e crosses a formula's row out once it is expended (Perform Daily Crafting does that); the
  // rows of its doses elsewhere follow it.
  const expended = new Set();
  for (const ability of dailyAbilities(actor)) {
    for (const f of await ability.getPreparedCraftingFormulas()) if (f.expended) expended.add(f.uuid);
  }

  const targetKeys = new Set(targets.map(t => t.key));
  const doses = plan.doses.filter(d => targetKeys.has(d.target) && poisonUuids.has(d.uuid));
  // A stack stays in the section it was put in, even with every dose used elsewhere.
  const sectionOf = uuid => {
    const assignment = plan.assignments.find(a => a.uuid === uuid);
    return assignment && targetKeys.has(assignment.target) ? assignment.target : NOT_APPLIED;
  };

  for (const entry of entries) {
    const list = entry.querySelector(':scope > ol.formula-list');
    if (!list || list.querySelector(':scope > .afl-header')) continue;
    const abilitySlug = entry.dataset.ability;
    const ability = actor.crafting?.abilities?.get?.(abilitySlug);
    if (!ability?.isDailyPrep) continue;
    wrapCraftingAbility(ability);
    const rows = Array.from(list.querySelectorAll(':scope > li.formula-item[data-item-uuid]'));
    const holdsPoisons = rows.some(row => poisonUuids.has(row.dataset.itemUuid)) ||
      (knownPoison && ability.canCraft?.(knownPoison, { warn: false }));
    if (!holdsPoisons) continue;
    const emptySlotRows = Array.from(list.querySelectorAll(':scope > li.formula-item.empty'));
    const rowFor = uuid => rows.find(row => row.dataset.itemUuid === uuid) ?? null;
    // A formula's expended flag covers every row of its doses here, so none is expended or
    // crafted on its own.
    for (const row of rows) {
      for (const control of row.querySelectorAll('[data-action="toggle-formula-expended"], [data-action="craft-item"]')) control.remove();
    }

    entry.classList.add('afl-loadout-entry');
    if (canDouble) entry.style.setProperty('--controls-width', '4.5rem');
    const actionHeader = entry.querySelector(':scope > .action-header');
    if (actionHeader && !actionHeader.querySelector('.afl-entry-controls')) {
      const controls = document.createElement('span');
      controls.className = 'afl-entry-controls';
      controls.innerHTML = [
        shuriken.length ? `<label class="afl-toggle"><input type="checkbox" data-afl="toggle-crafted"${plan.showCraftedShuriken ? ' checked' : ''}> ${escapeHtml(i.localize(`${K}.SHOW_CRAFTED_SHURIKEN`))}</label>` : '',
        complete ? `<a class="afl-apply" data-afl="apply" data-tooltip="${escapeHtml(i.localize(`${K}.APPLY_TOOLTIP`))}"><i class="fa-solid fa-boxes-packing"></i></a>` : '',
      ].join('');
      actionHeader.insertBefore(controls, actionHeader.querySelector(':scope > .level'));
      isolate(controls);
      bindEntryControls(actor, controls);
    }

    for (const key of [NOT_APPLIED, ...targets.map(t => t.key)]) {
      const target = targets.find(t => t.key === key);
      const kind = target?.kind ?? null;
      let elements;
      let uuids;
      if (kind === LOADOUT_KINDS.COAT || kind === LOADOUT_KINDS.INJECT) {
        uuids = doses.filter(d => d.target === key).map(d => d.uuid);
        elements = uuids.map(uuid => doseRow(key, poisons.find(f => f.uuid === uuid)));
      } else {
        elements = rows.filter(row => sectionOf(row.dataset.itemUuid) === key);
        // Another kind of dose's stack goes right after its batch's row when both are in this
        // section; one never placed anywhere with every dose elsewhere is not drawn.
        const placedElsewhere = uuid => (derived.uses.get(uuid) ?? []).reduce((sum, u) => sum + u.count, 0);
        const shown = f => plan.assignments.some(a => a.uuid === f.uuid) || placedElsewhere(f.uuid) < f.quantity;
        for (const variant of variants.filter(f => rowFor(f.baseUuid) && sectionOf(f.uuid) === key && shown(f))) {
          const at = elements.findIndex(row => row.dataset.itemUuid === variant.baseUuid);
          elements.splice(at < 0 ? elements.length : at + 1, 0, variantRow(variant));
        }
        for (const split of plan.splits.filter(s => s.target === key && rowFor(baseUuidOf(s.uuid)))) {
          const formula = poisons.find(f => f.uuid === split.uuid);
          if (formula) elements.push(splitRow(key, formula));
        }
        uuids = elements.map(rowUuid);
        for (const double of derived.doubles.filter(d => d.target === key)) {
          elements.push(doubleRow(key, double, poisons));
        }
      }
      const shown = [];
      for (const element of elements) {
        element.dataset.aflTarget = key;
        decorateRow(actor, element, { key, kind, uuids, plan, poisons, derived, canDouble, doses, kindHidden, expended });
        // A stack whose every dose is used elsewhere isn't drawn; it stays in its section.
        if (element.dataset.aflEmpty) {
          element.remove();
          continue;
        }
        shown.push(element);
        if (doseKinds?.decorateRow) {
          const pair = element.dataset.aflPairA ? { a: element.dataset.aflPairA, b: element.dataset.aflPairB, saveType: element.dataset.aflPairSave || null } : null;
          const keys = doseGroup(element);
          if (keys.length) {
            const available = keys.length === 2 ? 1 : Number(element.dataset.aflAvailable) || 0;
            doseKinds.decorateRow({ actor, row: element, keys, section: key, pair, available, plan, totals, formulas: prepared });
          }
        }
      }
      list.appendChild(makeLi('formula-level-header afl-header', key, `
        <div class="item-name"><h3>${escapeHtml(target?.label ?? i.localize(`${K}.NOT_APPLIED`))}</h3></div>
        <div class="afl-header-info">${sectionHeaderInfo(actor, key, plan, poisons, uuids)}</div>`));
      if (!shown.length) {
        const placeholder = key === NOT_APPLIED ? `${K}.DROP_NOT_APPLIED` : kind === LOADOUT_KINDS.POOL ? `${K}.DROP_POOL` : `${K}.DROP_SLOT`;
        list.appendChild(makeLi('formula-item empty afl-placeholder', key, `<span>${escapeHtml(i.localize(placeholder))}</span>`));
      }
      for (const element of shown) list.appendChild(element);
      // A formula prepared from an empty slot is in no section yet, so the slots close that one.
      if (key === NOT_APPLIED) {
        for (const row of emptySlotRows) {
          row.dataset.aflTarget = key;
          list.appendChild(row);
        }
      }
    }

    for (const select of list.querySelectorAll('[data-afl="coat-save"]')) isolate(select);
    bindDrop(actor, abilitySlug, list);
    bindRowControls(actor, list, poisons, abilitySlug, app);
  }
}

// Rows of doses work like PF2e's prepared formula rows: – and + make or drop doses, the trash
// drops all of the row's, each changing the formula's prepared quantity.
function quantityHtml(qtyClass, count) {
  return `
    <div class="quantity">
      <a class="adjust decrease" data-afl="dec">&ndash;</a>
      <span class="afl-dose-qty ${qtyClass}">${count}</span>
      <a class="adjust increase" data-afl="inc">+</a>
    </div>`;
}

// A click on a row's name opens its description below it, like PF2e's formula rows.
function summaryLink(name) {
  return `<a data-afl="summary">${escapeHtml(name)}</a>`;
}

function trashHtml() {
  return `<a data-afl="trash" data-tooltip="${escapeHtml(game.i18n.localize('PF2E.UnprepareItemTitle'))}"><i class="fa-solid fa-trash"></i></a>`;
}

/** A single dose in a coating or injection section, drawn like a PF2e formula row. */
function doseRow(key, formula) {
  const li = document.createElement('li');
  li.className = 'item formula-item afl-dose-row';
  li.draggable = true;
  li.dataset.aflDoseUuid = formula.uuid;
  li.innerHTML = `
    <div class="item-name">
      <a class="item-image framed"><img class="item-icon" src="${escapeHtml(formula.img)}"></a>
      <h4 class="name">${summaryLink(formula.name)}</h4>
    </div>
    <div class="dc"></div>
    <div class="cost"></div>
    <div class="quantity"><span class="afl-dose-qty">1</span></div>
    <div class="item-controls">${trashHtml()}</div>
    <div class="item-summary" hidden></div>`;
  li.addEventListener('dragstart', event => {
    event.stopPropagation();
    event.dataTransfer?.setData('text/plain', JSON.stringify({
      pf2e: { type: 'CraftingFormula', itemUuid: formula.uuid },
      uuid: formula.uuid,
      aflDoseFrom: key,
    }));
  });
  return li;
}

/** Another kind of dose split off a formula's batch, drawn like a PF2e formula row. */
function variantRow(formula) {
  const li = document.createElement('li');
  li.className = 'item formula-item afl-kind-row';
  li.draggable = true;
  li.dataset.aflVariantUuid = formula.uuid;
  li.innerHTML = `
    <div class="item-name">
      <a class="item-image framed"><img class="item-icon" src="${escapeHtml(formula.img ?? formula.item?.img)}"></a>
      <h4 class="name">${summaryLink(formula.name)}</h4>
    </div>
    <div class="dc"></div>
    <div class="cost"></div>
    ${quantityHtml('afl-kind-qty', formula.quantity)}
    <div class="item-controls">${trashHtml()}</div>
    <div class="item-summary" hidden></div>`;
  li.addEventListener('dragstart', event => {
    event.stopPropagation();
    event.dataTransfer?.setData('text/plain', JSON.stringify({
      pf2e: { type: 'CraftingFormula', itemUuid: formula.uuid },
      uuid: formula.uuid,
    }));
  });
  return li;
}

/** Doses of a formula kept in another section than its stack, drawn like a PF2e formula row. */
function splitRow(key, formula) {
  const li = document.createElement('li');
  li.className = 'item formula-item afl-split-row';
  li.draggable = true;
  li.dataset.aflSplitUuid = formula.uuid;
  li.innerHTML = `
    <div class="item-name">
      <a class="item-image framed"><img class="item-icon" src="${escapeHtml(formula.img ?? formula.item?.img)}"></a>
      <h4 class="name">${summaryLink(formula.name)}</h4>
    </div>
    <div class="dc"></div>
    <div class="cost"></div>
    ${quantityHtml('afl-split-qty', 0)}
    <div class="item-controls">${trashHtml()}</div>
    <div class="item-summary" hidden></div>`;
  li.addEventListener('dragstart', event => {
    event.stopPropagation();
    event.dataTransfer?.setData('text/plain', JSON.stringify({
      pf2e: { type: 'CraftingFormula', itemUuid: formula.uuid },
      uuid: formula.uuid,
      aflSplitFrom: key,
    }));
  });
  return li;
}

/**
 * A shuriken section's Double Poisons of two poisons, as items of their own: each counts its two
 * doses toward the slots, and the split button turns one back into its two poisons.
 */
function doubleRow(key, double, poisons) {
  const i = game.i18n;
  const first = poisons.find(f => f.uuid === double.a);
  const second = poisons.find(f => f.uuid === double.b);
  const li = document.createElement('li');
  li.className = 'item formula-item afl-double-row';
  li.dataset.aflPairA = double.a;
  li.dataset.aflPairB = double.b;
  li.dataset.aflPairSave = double.saveType ?? '';
  li.innerHTML = `
    <div class="item-name">
      <a class="item-image framed afl-double-icons"><img class="item-icon" src="${escapeHtml(first?.img)}"><img class="item-icon afl-second-icon" src="${escapeHtml(second?.img)}"></a>
      <h4 class="name">${summaryLink(i.format(`${K}.DOUBLE_ROW`, { first: first?.name ?? '?', second: second?.name ?? '?' }))}</h4>
    </div>
    <div class="dc"></div>
    <div class="cost"><span class="afl-note">${escapeHtml(saveLabel(double.saveType || first?.saveType))}</span></div>
    ${quantityHtml('afl-double-qty', double.count)}
    <div class="item-controls"><a class="afl-split" data-afl="double-split" data-tooltip="${escapeHtml(i.localize(`${K}.DOUBLE_SPLIT`))}"><i class="fa-solid fa-arrows-split-up-and-left"></i></a>${trashHtml()}</div>
    <div class="item-summary" hidden></div>`;
  return li;
}

function decorateRow(actor, row, { key, kind, uuids, plan, poisons, derived, canDouble, doses, kindHidden, expended }) {
  const i = game.i18n;
  const uuid = rowUuid(row) ?? row.dataset.aflDoseUuid ?? row.dataset.aflSplitUuid;
  const formula = poisons.find(f => f.uuid === uuid);
  const dc = row.querySelector(':scope > .dc');
  const cost = row.querySelector(':scope > .cost');

  if (!row.dataset.itemUuid && doseGroup(row).every(k => expended?.has(baseUuidOf(k)))) row.dataset.expendedState = 'true';
  // PF2e's trash would unprepare the whole formula, doses elsewhere too: it drops this row's.
  const unprepare = row.querySelector('[data-action="unprepare-formula"]');
  if (unprepare) {
    delete unprepare.dataset.action;
    unprepare.dataset.afl = 'trash';
  }

  // PF2e's row shows the doses still on the stack after single doses taken to other sections,
  // Double Poisons and other kinds of dose; typed quantities are turned back into totals.
  const input = row.dataset.itemUuid ? row.querySelector('input[data-craft-quantity]') : null;
  const elsewhere = (derived.uses.get(uuid) ?? [])
    .filter(u => u.kind === 'double' || u.kind === 'split' || (u.kind === 'slot' && u.target !== key))
    .reduce((sum, u) => sum + u.count, 0);
  // How many doses this row stands for, which M and PM take one of.
  row.dataset.aflAvailable = '1';
  const splitQty = row.querySelector('.afl-split-qty');
  if (splitQty) {
    splitQty.textContent = String((derived.uses.get(uuid) ?? []).filter(u => u.kind === 'split' && u.target === key).reduce((sum, u) => sum + u.count, 0));
    row.dataset.aflAvailable = splitQty.textContent;
    if (splitQty.textContent === '0') row.dataset.aflEmpty = 'true';
    return;
  }
  const hidden = elsewhere + (input ? kindHidden.get(uuid) ?? 0 : 0);
  if (input && hidden > 0) {
    input.value = String(Math.max((Number(input.value) || 0) - hidden, 0));
    row.addEventListener('change', event => {
      if (event.target === input) input.value = String((Number(input.value) || 0) + hidden);
    }, true);
  }
  if (input) row.dataset.aflAvailable = input.value;
  if (input && hidden > 0 && !(Number(input.value) > 0)) row.dataset.aflEmpty = 'true';
  // A Green Needle coating's two doses are one Double Poison: M and PM change both.
  if (kind === LOADOUT_KINDS.COAT && uuids.length === 2) row.dataset.aflGroup = uuids.join('|');
  const kindQty = row.querySelector('.afl-kind-qty');
  if (kindQty && formula) kindQty.textContent = String(Math.max(formula.quantity - elsewhere, 0));
  if (kindQty) row.dataset.aflAvailable = kindQty.textContent;
  if (kindQty?.textContent === '0') row.dataset.aflEmpty = 'true';


  // Bracket joining the coating section's two doses into its Double Poison
  if (dc && kind === LOADOUT_KINDS.COAT && uuids.length === 2 && canDouble) {
    dc.innerHTML = `<span class="afl-bracket afl-bracket-${uuids[0] === uuid ? 'top' : 'bottom'}"></span>`;
  }

  // 2× button: pick this poison, then another, to make a Double Poison of one dose of each
  if (kind !== LOADOUT_KINDS.POOL || !canDouble || !formula || !rowUuid(row)) return;
  const controls = row.querySelector(':scope > .item-controls');
  if (!controls) return;
  const picking = pendingPair?.actor === actor && pendingPair.target === key;
  const problem = PoisonLoadoutService.doublePoisonProblem(actor, formula, formula);
  const left = formula.quantity - (derived.uses.get(uuid) ?? [])
    .filter(u => u.kind === 'double' || u.kind === 'slot' || u.kind === 'split')
    .reduce((sum, u) => sum + u.count, 0);
  let state = 'idle';
  let tooltip = i.localize(`${K}.X2_TOOLTIP`);
  if (picking && pendingPair.uuid === uuid) {
    state = 'pending';
    tooltip = i.localize(`${K}.X2_CANCEL`);
  } else if (picking && pendingPair.uuid !== uuid && LoadoutExtensions.doseKinds?.canPair?.(pendingPair.uuid, uuid)) {
    state = 'disabled';
    tooltip = LoadoutExtensions.doseKinds.canPair(pendingPair.uuid, uuid);
  } else if (picking && baseUuidOf(pendingPair.uuid) === baseUuidOf(uuid)) {
    state = 'disabled';
    tooltip = i.localize(`${K}.SAME_POISON`);
  } else if (problem) {
    state = 'disabled';
    tooltip = PoisonLoadoutService.describeProblem(problem);
  } else if (left < 1) {
    state = 'disabled';
    tooltip = i.format(`${K}.NO_DOSE_TO_PAIR`, { name: formula.name });
  } else if (picking) {
    state = 'candidate';
    tooltip = i.format(`${K}.X2_PAIR_WITH`, { poisonName: poisons.find(f => f.uuid === pendingPair.uuid)?.name ?? '' });
  }
  const button = document.createElement('a');
  button.className = `afl-x2 afl-x2-${state}`;
  button.dataset.afl = 'x2';
  button.dataset.tooltip = tooltip;
  button.textContent = '2×';
  controls.prepend(button);
}

/** The doses a row's kind controls change together: a Double Poison's two, else the row's own. */
function doseGroup(row) {
  if (row.dataset.aflPairA) return [row.dataset.aflPairA, row.dataset.aflPairB];
  if (row.dataset.aflGroup) return row.dataset.aflGroup.split('|');
  const key = rowUuid(row) ?? row.dataset.aflDoseUuid ?? row.dataset.aflSplitUuid;
  return key ? [key] : [];
}

/**
 * Move one dose of a section's row from one kind of dose to another (`from`, `to` keys),
 * keeping it in that section: a coating or injection dose changes its formula; in a stack
 * section the dose comes off the row's doses there and joins the other kind's stack when that
 * is in this section, else stays here split off from it (a new kind's stack starts here).
 */
function moveDoseKind(plan, from, to, section) {
  if (isSingleDoseTarget(section)) {
    const dose = plan.doses.find(d => d.target === section && d.uuid === from);
    if (dose) dose.uuid = to;
    for (const pair of plan.pairs.filter(p => p.target === section)) {
      if (pair.a === from) pair.a = to;
      if (pair.b === from) pair.b = to;
    }
    return;
  }
  const split = plan.splits.find(s => s.uuid === from && s.target === section);
  if (split) split.count -= 1;
  const own = plan.assignments.find(a => a.uuid === to)?.target ?? NOT_APPLIED;
  if (own === section) return;
  const placed = plan.assignments.some(a => a.uuid === to) || plan.doses.some(d => d.uuid === to) ||
    plan.splits.some(s => s.uuid === to && s.count > 0);
  if (!placed) plan.assignments.push({ uuid: to, target: section });
  else plan.splits.push({ uuid: to, target: section, count: 1 });
}

/**
 * Change doses' kinds in place in the plan (for LoadoutExtensions dose kinds): `moves` maps a
 * key to its new key, for doses in `section`; `pair` is the shuriken Double Poison { a, b,
 * saveType } one of which changes; `forget` lists keys that have no doses any more, whose
 * places go.
 */
export function retypeDosesInPlan(plan, { section, moves, pair = null, forget = [] }) {
  const map = moves instanceof Map ? moves : new Map(moves ?? []);
  if (pair) {
    const sameSave = p => (p.saveType ?? '') === (pair.saveType ?? '');
    const from = plan.pairs.find(p => p.target === section && p.a === pair.a && p.b === pair.b && sameSave(p));
    if (!from) return false;
    from.count -= 1;
    const a = map.get(pair.a) ?? pair.a;
    const b = map.get(pair.b) ?? pair.b;
    const into = plan.pairs.find(p => p.target === section && p.a === a && p.b === b && sameSave(p));
    if (into) into.count += 1;
    else plan.pairs.push({ target: section, a, b, saveType: pair.saveType, count: 1 });
    plan.pairs = plan.pairs.filter(p => isSingleDoseTarget(p.target) || p.count > 0);
  } else {
    for (const [from, to] of map) moveDoseKind(plan, from, to, section);
  }
  for (const gone of forget) {
    plan.assignments = plan.assignments.filter(a => a.uuid !== gone);
    plan.doses = plan.doses.filter(d => d.uuid !== gone);
    plan.splits = plan.splits.filter(s => s.uuid !== gone);
    plan.pairs = plan.pairs.filter(p => p.a !== gone && p.b !== gone);
  }
  return true;
}

export async function retypeDoses(actor, options) {
  const plan = PoisonLoadoutService.getPlan(actor);
  if (!retypeDosesInPlan(plan, options)) return false;
  await PoisonLoadoutService.savePlan(actor, plan);
  return true;
}

let dragSource = null; // { uuid, from }: the section a row was dragged out of

function bindDrop(actor, abilitySlug, list) {
  const keyAt = element => {
    const tagged = element?.closest?.('[data-afl-target]');
    return tagged && list.contains(tagged) ? tagged.dataset.aflTarget : null;
  };
  const clear = () => {
    for (const el of list.querySelectorAll('.afl-drop-over')) el.classList.remove('afl-drop-over');
  };
  list.addEventListener('dragstart', event => {
    const row = event.target?.closest?.('li[data-afl-target]');
    dragSource = row ? { uuid: row.dataset.aflDoseUuid ?? row.dataset.aflSplitUuid ?? rowUuid(row), from: row.dataset.aflTarget } : null;
  }, true);
  list.addEventListener('dragover', event => {
    const key = keyAt(event.target);
    if (key === null) return clear();
    event.preventDefault();
    for (const el of list.querySelectorAll('[data-afl-target]')) el.classList.toggle('afl-drop-over', el.dataset.aflTarget === key);
  });
  list.addEventListener('dragleave', event => {
    if (!list.contains(event.relatedTarget)) clear();
  });
  list.addEventListener('drop', async event => {
    clear();
    const key = keyAt(event.target);
    if (key === null) return;
    const data = readDragData(event);
    const uuid = formulaUuidFromDrag(data);
    if (!uuid) return;
    // Keep PF2e from also preparing or re-sorting the formula.
    event.preventDefault();
    event.stopPropagation();
    const from = data.aflDoseFrom ?? data.aflSplitFrom ?? (dragSource?.uuid === uuid ? dragSource.from : null);
    dragSource = null;
    await dropFormula(actor, abilitySlug, key, uuid, { from, split: !!data.aflSplitFrom });
  });
}

/**
 * Prepare the dropped formula if needed and put it in the section it was dropped on. Sections
 * are separate: coating and injection sections take one dose off the stack (or off doses split
 * from it); a dose or split-off doses dropped on another stack section stay there as their own
 * row, joining the stack only in the stack's own section. The stack itself moves only when its
 * row is dragged.
 */
export async function dropFormula(actor, abilitySlug, targetKey, uuid, { from = null, split = false } = {}) {
  const i = game.i18n;
  const ability = actor.crafting?.abilities?.get?.(abilitySlug);
  if (!ability) return false;
  const base = baseUuidOf(uuid);
  const item = await fromUuid(base);
  if (!item) return false;
  if (targetKey !== NOT_APPLIED && !isInjuryPoisonItem(item)) {
    ui.notifications.warn(i.format(`${K}.NOT_INJURY_POISON`, { name: item.name }));
    return false;
  }
  if (from === targetKey) return false;
  const plan = PoisonLoadoutService.getPlan(actor);
  // Formulas taken out of Advanced Alchemy keep no place in a section.
  const prepared = async () => (await PoisonLoadoutService.getPreparedFormulas(actor)).poisons;
  const before = await prepared();
  const preparedUuids = new Set(before.map(f => f.uuid));
  plan.assignments = plan.assignments.filter(a => preparedUuids.has(a.uuid) || a.uuid === uuid);
  plan.doses = plan.doses.filter(d => preparedUuids.has(d.uuid) || d.uuid === uuid);
  const fromDose = from && isSingleDoseTarget(from) ? from : null;
  const fromSplit = split && from ? plan.splits.find(s => s.uuid === uuid && s.target === from) ?? null : null;

  if (isSingleDoseTarget(targetKey)) {
    if (plan.doses.some(d => d.target === targetKey && d.uuid === uuid)) return false;
    // A poison and its other kinds of dose are the same poison, which cannot be doubled with itself.
    if (plan.doses.some(d => d.target === targetKey && baseUuidOf(d.uuid) === baseUuidOf(uuid))) {
      ui.notifications.warn(i.localize(`${K}.SAME_POISON`));
      return false;
    }
    const limit = SECTION_LIMITS[targetKind(targetKey)];
    if (plan.doses.filter(d => d.target === targetKey).length >= limit) {
      ui.notifications.warn(i.format(`${K}.SECTION_FULL`, { count: limit }));
      return false;
    }
    // A second coating only goes on as a Double Poison, so the two have to be a legal one.
    const other = targetKind(targetKey) === LOADOUT_KINDS.COAT ? plan.doses.find(d => d.target === targetKey) : null;
    const kindProblem = other ? LoadoutExtensions.doseKinds?.canPair?.(other.uuid, uuid) : null;
    if (kindProblem) {
      ui.notifications.warn(kindProblem);
      return false;
    }
    const first = other && (before.find(f => f.uuid === other.uuid) ?? await fromUuid(baseUuidOf(other.uuid)));
    const problem = first ? PoisonLoadoutService.doublePoisonProblem(actor, first, before.find(f => f.uuid === uuid) ?? item) : null;
    if (problem) {
      ui.notifications.warn(PoisonLoadoutService.describeProblem(problem));
      return false;
    }
  }

  if (!(await ability.getPreparedCraftingFormulas()).some(f => f.uuid === base)) {
    // Another kind of dose only exists for a prepared batch.
    if (base !== uuid || !ability.canCraft(item)) return false;
    forgetFormulaInPlan(plan, uuid);
    await ability.prepareFormula(uuid);
    // PF2e refuses (with its own warning) when the ability has no free slot.
    if (!(await ability.getPreparedCraftingFormulas()).some(f => f.uuid === uuid)) return false;
  }
  if (pendingPair?.uuid === uuid) pendingPair = null;
  if (fromDose) plan.doses = plan.doses.filter(d => !(d.target === fromDose && d.uuid === uuid));

  if (isSingleDoseTarget(targetKey)) {
    const quantity = (await prepared()).find(f => f.uuid === uuid)?.quantity ?? 0;
    if (plan.doses.filter(d => d.uuid === uuid).length >= quantity) {
      ui.notifications.warn(i.format(`${K}.NO_DOSE_LEFT`, { name: item.name }));
      return false;
    }
    plan.doses.push({ target: targetKey, uuid });
    if (fromSplit) fromSplit.count -= 1;
  } else if (fromDose) {
    plan.splits.push({ uuid, target: targetKey, count: 1 });
  } else if (fromSplit) {
    plan.splits = plan.splits.filter(s => s !== fromSplit);
    plan.splits.push({ uuid, target: targetKey, count: fromSplit.count });
  } else {
    plan.assignments = plan.assignments.filter(a => a.uuid !== uuid);
    if (targetKey !== NOT_APPLIED) plan.assignments.push({ uuid, target: targetKey });
  }
  await PoisonLoadoutService.savePlan(actor, plan);
  return true;
}

function dailyAbilities(actor) {
  return Array.from(actor?.crafting?.abilities?.values?.() ?? actor?.crafting?.abilities ?? []).filter(a => a?.isDailyPrep);
}

/**
 * Make or drop doses as items of their own (`changes`: [{ key, delta }], keys of formulas or of
 * other kinds of dose): each formula's prepared quantity changes with them, so every dose counts
 * toward the ability's slots, and the dose kinds' provider (LoadoutExtensions) keeps its counts.
 * `plan` is saved along with them. False, changing nothing, when the slots or a kind refuse.
 */
export async function changePreparedDoses(actor, abilitySlug, changes, plan = null) {
  const own = actor.crafting?.abilities?.get?.(abilitySlug) ?? null;
  const abilities = [own, ...dailyAbilities(actor).filter(a => a !== own)].filter(Boolean);
  const byBase = new Map();
  for (const { key, delta } of changes) {
    if (delta) byBase.set(baseUuidOf(key), (byBase.get(baseUuidOf(key)) ?? 0) + delta);
  }

  const writes = new Map(); // ability -> [{ uuid, before, quantity, batchSize }]
  const totals = new Map();
  for (const [uuid, delta] of byBase) {
    let ability = null;
    let found = null;
    for (const candidate of abilities) {
      found = (await candidate.getPreparedCraftingFormulas()).find(f => f.uuid === uuid) ?? null;
      if (found) {
        ability = candidate;
        break;
      }
    }
    if (!ability) {
      const item = delta > 0 ? await fromUuid(uuid) : null;
      if (!own || !item || !own.canCraft(item)) return false;
      ability = own;
    }
    const before = found?.quantity ?? 0;
    const quantity = Math.max(0, before + delta);
    totals.set(uuid, quantity);
    if (!writes.has(ability)) writes.set(ability, []);
    writes.get(ability).push({ uuid, before, quantity, batchSize: found?.batchSize ?? 1 });
  }

  // Each batch takes a slot, as PF2e counts them.
  for (const [ability, list] of writes) {
    if (ability.resource || !ability.maxSlots) continue;
    const consumed = (await ability.getPreparedCraftingFormulas())
      .reduce((sum, f) => sum + (f.batches ?? Math.ceil(f.quantity / (f.batchSize ?? 1))), 0);
    const added = list.reduce((sum, w) => sum + Math.ceil(w.quantity / w.batchSize) - Math.ceil(w.before / w.batchSize), 0);
    if (added > 0 && consumed + added > ability.maxSlots) {
      ui.notifications.warn(game.i18n.localize('PF2E.CraftingTab.Alerts.MaxSlots'));
      return false;
    }
  }

  const kinds = changes.filter(c => c.delta && doseKindOf(c.key)).map(c => ({ ...c, total: totals.get(baseUuidOf(c.key)) ?? 0 }));
  if (kinds.length && !(await LoadoutExtensions.doseKinds?.resize?.(actor, kinds))) return false;
  if (plan) await PoisonLoadoutService.savePlan(actor, plan);
  for (const [ability, list] of writes) {
    const data = (ability.preparedFormulaData ?? []).map(entry => ({ ...entry }));
    for (const write of list) {
      const index = data.findIndex(entry => entry.uuid === write.uuid);
      if (write.quantity <= 0) {
        if (index >= 0) data.splice(index, 1);
      } else if (index >= 0) {
        data[index].quantity = write.quantity;
      } else {
        data.push({ uuid: write.uuid, quantity: write.quantity });
      }
    }
    await ability.updateFormulas(data);
  }
  return true;
}

/** Trash on a coating or injection dose: it is no longer made. */
export async function removeDose(actor, target, uuid, abilitySlug) {
  const plan = PoisonLoadoutService.getPlan(actor);
  plan.doses = plan.doses.filter(d => !(d.target === target && d.uuid === uuid));
  return changePreparedDoses(actor, abilitySlug, [{ key: uuid, delta: -1 }], plan);
}

/** – / + / trash (delta null) on doses kept apart from their stack. */
export async function adjustSplit(actor, target, uuid, delta, abilitySlug) {
  const plan = PoisonLoadoutService.getPlan(actor);
  const split = plan.splits.find(s => s.uuid === uuid && s.target === target);
  if (!split) return false;
  const change = delta === null ? -split.count : delta;
  split.count += change;
  plan.splits = plan.splits.filter(s => s.count > 0);
  return changePreparedDoses(actor, abilitySlug, [{ key: uuid, delta: change }], plan);
}

/** – / + / trash on a stack's row: `delta` doses more or fewer of it. */
export async function adjustStack(actor, uuid, delta, abilitySlug) {
  return changePreparedDoses(actor, abilitySlug, [{ key: uuid, delta }]);
}

/**
 * The split button: one Double Poison goes back to its two poisons, which stay in its section,
 * on their stacks when those are there, else kept apart from them.
 */
export async function splitDouble(actor, target, a, b, saveType) {
  const plan = PoisonLoadoutService.getPlan(actor);
  const pair = plan.pairs.find(p => p.target === target && p.a === a && p.b === b && (p.saveType ?? '') === (saveType ?? ''));
  if (!pair) return false;
  const { poisons } = await PoisonLoadoutService.getPreparedFormulas(actor);
  const leftover = derivePlan(plan, poisons).leftover;
  pair.count -= 1;
  plan.pairs = plan.pairs.filter(p => p.count > 0);
  for (const uuid of [a, b]) {
    const own = plan.assignments.find(x => x.uuid === uuid)?.target;
    if (own === target) continue;
    // A kind of dose that only ever was in Double Poisons has no stack yet: it starts here.
    if (!own && !(leftover.get(uuid) > 0) && !plan.doses.some(d => d.uuid === uuid) && !plan.splits.some(s => s.uuid === uuid)) {
      plan.assignments.push({ uuid, target });
      continue;
    }
    const split = plan.splits.find(s => s.uuid === uuid && s.target === target);
    if (split) split.count += 1;
    else plan.splits.push({ uuid, target, count: 1 });
  }
  await PoisonLoadoutService.savePlan(actor, plan);
  return true;
}

/** A 2× click: pick a poison, or make a Double Poison of the picked one and this one. */
export async function clickDoublePoison(actor, target, uuid, poisons) {
  const plan = PoisonLoadoutService.getPlan(actor);
  if (!pendingPair || pendingPair.actor !== actor || pendingPair.target !== target) {
    pendingPair = { actor, target, uuid };
    rerender(actor);
    return 'picked';
  }
  if (pendingPair.uuid === uuid) {
    pendingPair = null;
    rerender(actor);
    return 'cancelled';
  }
  if (baseUuidOf(pendingPair.uuid) === baseUuidOf(uuid)) {
    ui.notifications.warn(game.i18n.localize(`${K}.SAME_POISON`));
    return null;
  }
  const kindProblem = LoadoutExtensions.doseKinds?.canPair?.(pendingPair.uuid, uuid);
  if (kindProblem) {
    ui.notifications.warn(kindProblem);
    return null;
  }
  const first = poisons.find(f => f.uuid === pendingPair.uuid);
  const second = poisons.find(f => f.uuid === uuid);
  if (!first || !second) return null;
  const problem = PoisonLoadoutService.doublePoisonProblem(actor, first, second);
  if (problem) {
    ui.notifications.warn(PoisonLoadoutService.describeProblem(problem));
    return null;
  }
  let saveType = first.saveType;
  if (second.saveType !== first.saveType) {
    saveType = await WeaponCoatingService._chooseDoublePoisonSaveType(
      { name: first.name, saveType: first.saveType },
      { name: second.name, saveType: second.saveType },
    );
    if (!saveType || saveType === 'cancel') return null;
  }
  pendingPair = null;
  plan.pairs.push({ target, a: first.uuid, b: second.uuid, saveType, count: 1 });
  if (!(await saveIfDosesLast(actor, plan, poisons, [first, second]))) {
    rerender(actor);
    return null;
  }
  return 'paired';
}

/** Save the plan unless it asks for more doses of these poisons than their stacks have. */
async function saveIfDosesLast(actor, plan, poisons, formulas) {
  const normalized = normalizePlanForCheck(plan);
  const asked = new Map();
  for (const dose of normalized.doses) asked.set(dose.uuid, (asked.get(dose.uuid) ?? 0) + 1);
  for (const pair of normalized.pairs.filter(p => !isSingleDoseTarget(p.target))) {
    for (const uuid of [pair.a, pair.b]) asked.set(uuid, (asked.get(uuid) ?? 0) + pair.count);
  }
  for (const formula of formulas) {
    if ((asked.get(formula.uuid) ?? 0) > formula.quantity) {
      ui.notifications.warn(game.i18n.format(`${K}.NO_DOSE_TO_PAIR`, { name: formula.name }));
      return false;
    }
  }
  await PoisonLoadoutService.savePlan(actor, plan);
  return true;
}

/**
 * – / + / trash (delta null) on a shuriken section's Double Poisons of two poisons: they are made
 * or dropped whole, a dose of each poison apiece, without touching the poisons' stacks.
 */
export async function adjustDouble(actor, target, a, b, saveType, delta, abilitySlug) {
  const plan = PoisonLoadoutService.getPlan(actor);
  const pair = plan.pairs.find(p => p.target === target && p.a === a && p.b === b && (p.saveType ?? '') === (saveType ?? ''));
  if (!pair) return false;
  const change = delta === null ? -pair.count : delta;
  pair.count += change;
  plan.pairs = plan.pairs.filter(p => p.count > 0);
  return changePreparedDoses(actor, abilitySlug, [{ key: a, delta: change }, { key: b, delta: change }], plan);
}

/** – / + / trash (delta null) on any row of doses. */
function changeRowDoses(actor, row, delta, abilitySlug) {
  const { aflTarget: target } = row.dataset;
  if (row.dataset.aflPairA) return adjustDouble(actor, target, row.dataset.aflPairA, row.dataset.aflPairB, row.dataset.aflPairSave || null, delta, abilitySlug);
  if (row.dataset.aflDoseUuid) return removeDose(actor, target, row.dataset.aflDoseUuid, abilitySlug);
  if (row.dataset.aflSplitUuid) return adjustSplit(actor, target, row.dataset.aflSplitUuid, delta, abilitySlug);
  return adjustStack(actor, rowUuid(row), delta ?? -(Number(row.dataset.aflAvailable) || 0), abilitySlug);
}

/**
 * The item a row of doses describes: its formula's item, or for a Double Poison row the Double
 * Poison item its two poisons make at daily crafting.
 */
async function summaryItem(actor, row, poisons) {
  if (!row.dataset.aflPairA) {
    const key = row.dataset.aflDoseUuid ?? row.dataset.aflSplitUuid ?? row.dataset.aflVariantUuid;
    return key ? fromUuid(baseUuidOf(key)) : null;
  }
  const [first, second] = [row.dataset.aflPairA, row.dataset.aflPairB].map(key => poisons.find(f => f.uuid === key)?.item);
  const source = first && second ? PoisonLoadoutService.doubleDoseSource(actor, first, second, row.dataset.aflPairSave || null) : null;
  const ItemClass = globalThis.CONFIG?.Item?.documentClass;
  if (!source || !ItemClass) return null;
  return new ItemClass(source, { parent: actor });
}

/** Open or close a row's description, rendered and animated by the sheet as PF2e does its own. */
export async function toggleRowSummary(app, actor, row, poisons) {
  const container = row.querySelector(':scope > .item-summary');
  if (!container) return;
  const renderer = app?.itemRenderer;
  if (!container.hasChildNodes()) {
    const item = await summaryItem(actor, row, poisons);
    if (!item) return;
    if (renderer?.renderItemSummary && item.getChatData) {
      const chatData = await item.getChatData({ secrets: item.isOwner }, { ...row.dataset });
      await renderer.renderItemSummary(container, item, chatData);
    } else {
      const TextEditorImpl = globalThis.foundry?.applications?.ux?.TextEditor?.implementation;
      const description = item.system?.description?.value ?? '';
      container.innerHTML = `<div class="item-description">${TextEditorImpl ? await TextEditorImpl.enrichHTML(description, { relativeTo: item }) : description}</div>`;
    }
  }
  // PF2e's toggle only animates a summary that is already filled in.
  if (renderer?.toggleSummary) return renderer.toggleSummary(row);
  container.hidden = !container.hidden;
}

/** PF2e's question before a formula is unprepared; Ctrl-click skips it, as on PF2e's rows. */
async function confirmTrash(row, event) {
  const Dialog = globalThis.foundry?.applications?.api?.DialogV2;
  if (event.ctrlKey || event.metaKey || !Dialog) return true;
  const name = row.querySelector('h4')?.textContent?.trim() ?? '';
  return Dialog.confirm({
    window: { title: 'PF2E.CraftingTab.UnprepareFormulaDialogTitle' },
    content: `<p class="hint">${escapeHtml(game.i18n.format('PF2E.CraftingTab.UnprepareFormulaDialogQuestion', { name }))}</p>`,
  });
}

function bindRowControls(actor, list, poisons, abilitySlug, app) {
  const on = (selector, handler) => {
    for (const control of list.querySelectorAll(selector)) {
      control.addEventListener('click', async event => {
        event.preventDefault();
        event.stopPropagation();
        await handler(control.closest('li[data-afl-target]'), event);
      });
    }
  };
  on('[data-afl="inc"]', row => changeRowDoses(actor, row, 1, abilitySlug));
  on('[data-afl="dec"]', row => changeRowDoses(actor, row, -1, abilitySlug));
  on('[data-afl="trash"]', async (row, event) => {
    if (await confirmTrash(row, event)) await changeRowDoses(actor, row, null, abilitySlug);
  });
  on('[data-afl="summary"]', row => toggleRowSummary(app, actor, row, poisons));
  on('[data-afl="double-split"]', row => splitDouble(actor, row.dataset.aflTarget, row.dataset.aflPairA, row.dataset.aflPairB, row.dataset.aflPairSave || null));
  for (const button of list.querySelectorAll('[data-afl="x2"]')) {
    button.addEventListener('click', async event => {
      event.preventDefault();
      event.stopPropagation();
      if (button.classList.contains('afl-x2-disabled')) return;
      const row = button.closest('li.formula-item');
      await clickDoublePoison(actor, row.dataset.aflTarget, rowUuid(row), poisons);
    });
  }
  for (const select of list.querySelectorAll('[data-afl="coat-save"]')) {
    select.addEventListener('change', async event => {
      const target = select.closest('[data-afl-target]').dataset.aflTarget;
      const plan = PoisonLoadoutService.getPlan(actor);
      const [a, b] = plan.doses.filter(x => x.target === target).map(x => x.uuid);
      plan.pairs = plan.pairs.filter(p => p.target !== target);
      plan.pairs.push({ target, a, b, saveType: event.currentTarget.value });
      await PoisonLoadoutService.savePlan(actor, plan);
    });
  }
}

function bindEntryControls(actor, controls) {
  controls.querySelector('[data-afl="toggle-crafted"]')?.addEventListener('change', async event => {
    const plan = PoisonLoadoutService.getPlan(actor);
    plan.showCraftedShuriken = event.currentTarget.checked;
    await PoisonLoadoutService.savePlan(actor, plan);
  });
  controls.querySelector('[data-afl="apply"]')?.addEventListener('click', async event => {
    event.preventDefault();
    event.stopPropagation();
    const contexts = await PoisonLoadoutService.beforeDaily(actor, { crafted: true });
    if (!contexts) return;
    await PoisonLoadoutService.prepareDaily(actor, contexts);
    ui.notifications.info(game.i18n.localize(`${K}.APPLIED`));
  });
}
