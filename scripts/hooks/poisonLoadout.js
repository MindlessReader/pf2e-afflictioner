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
} from '../services/PoisonLoadoutService.js';
import { WeaponCoatingService } from '../services/WeaponCoatingService.js';
import { MagnumOpusService } from '../services/MagnumOpusService.js';

const K = 'PF2E_AFFLICTIONER.LOADOUT';
const WRAPPED = Symbol.for(`${MODULE_ID}.poisonLoadoutWrapped`);
const NOT_APPLIED = 'none';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function saveLabel(saveType) {
  return game.i18n.localize(`PF2E.Saves${String(saveType || 'fortitude').replace(/^./, c => c.toUpperCase())}Short`);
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
    const result = await perform.apply(this, args);
    if (!wasComplete && this.actor?.flags?.pf2e?.dailyCraftingComplete && (PoisonLoadoutService.hasPlan(this.actor) || PoisonLoadoutService.hasOpus(this.actor))) {
      try {
        await PoisonLoadoutService.bakeOpus(this.actor);
        await PoisonLoadoutService.reconcile(this.actor);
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
}

async function onRenderCharacterSheet(app, html) {
  const actor = app?.actor;
  if (!actor?.isOwner) return;
  const root = html?.[0] ?? html;
  if (!root?.querySelector) return;
  try {
    renderStrikeControls(actor, root);
    await renderAlchemySections(actor, root);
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
  if (problem) {
    html = `<i class="fa-solid fa-triangle-exclamation afl-warning" data-tooltip="${escapeHtml(PoisonLoadoutService.describeProblem(problem))}"></i> ${html}`;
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

export async function renderAlchemySections(actor, root) {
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
  const opus = MagnumOpusService.hasMagnumOpus(actor)
    ? { items: await PoisonLoadoutService._preparedItemsByUuid(actor), mythicDC: MagnumOpusService.canMythicDC(actor) ? MagnumOpusService.mythicClassDC(actor) : null, limit: MagnumOpusService.primaMateriaLimit(actor) }
    : null;

  const targetKeys = new Set(targets.map(t => t.key));
  const doses = plan.doses.filter(d => targetKeys.has(d.target) && poisonUuids.has(d.uuid));
  const quantityOf = uuid => poisons.find(f => f.uuid === uuid)?.quantity ?? 0;
  // A stack whose every dose is in coating/injection sections moves there whole.
  const movedTo = uuid => {
    const own = doses.filter(d => d.uuid === uuid);
    return own.length && quantityOf(uuid) <= own.length ? own[0].target : null;
  };
  const sectionOf = uuid => {
    const moved = movedTo(uuid);
    if (moved) return moved;
    const assignment = plan.assignments.find(a => a.uuid === uuid);
    return assignment && targetKeys.has(assignment.target) ? assignment.target : NOT_APPLIED;
  };

  for (const entry of entries) {
    const list = entry.querySelector(':scope > ol.formula-list');
    if (!list || list.querySelector(':scope > .afl-header')) continue;
    const abilitySlug = entry.dataset.ability;
    const ability = actor.crafting?.abilities?.get?.(abilitySlug);
    if (!ability?.isDailyPrep) continue;
    const rows = Array.from(list.querySelectorAll(':scope > li.formula-item[data-item-uuid]'));
    const holdsPoisons = rows.some(row => poisonUuids.has(row.dataset.itemUuid)) ||
      (knownPoison && ability.canCraft?.(knownPoison, { warn: false }));
    if (!holdsPoisons) continue;
    const emptySlotRows = Array.from(list.querySelectorAll(':scope > li.formula-item.empty'));
    const rowFor = uuid => rows.find(row => row.dataset.itemUuid === uuid) ?? null;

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
        elements = uuids.map(uuid => (movedTo(uuid) === key && rowFor(uuid)) || doseRow(key, poisons.find(f => f.uuid === uuid)));
      } else {
        elements = rows.filter(row => sectionOf(row.dataset.itemUuid) === key);
        uuids = elements.map(row => row.dataset.itemUuid);
        for (const double of derived.doubles.filter(d => d.target === key)) {
          elements.push(doubleRow(key, double, poisons));
        }
      }
      list.appendChild(makeLi('formula-level-header afl-header', key, `
        <div class="item-name"><h3>${escapeHtml(target?.label ?? i.localize(`${K}.NOT_APPLIED`))}</h3></div>
        <div class="afl-header-info">${sectionHeaderInfo(actor, key, plan, poisons, uuids)}</div>`));
      if (!elements.length) {
        const placeholder = key === NOT_APPLIED ? `${K}.DROP_NOT_APPLIED` : kind === LOADOUT_KINDS.POOL ? `${K}.DROP_POOL` : `${K}.DROP_SLOT`;
        list.appendChild(makeLi('formula-item empty afl-placeholder', key, `<span>${escapeHtml(i.localize(placeholder))}</span>`));
      }
      for (const element of elements) {
        element.dataset.aflTarget = key;
        list.appendChild(element);
        decorateRow(actor, element, { key, kind, uuids, plan, poisons, derived, canDouble, doses });
        if (opus && element.dataset.itemUuid) decorateOpus(element, plan, opus);
      }
    }
    for (const row of emptySlotRows) list.appendChild(row);

    for (const select of list.querySelectorAll('[data-afl="coat-save"]')) isolate(select);
    bindOpusControls(actor, list, opus);
    bindDrop(actor, abilitySlug, list);
    bindRowControls(actor, list, poisons);
  }
}

/** A single dose in a coating or injection section, drawn like a PF2e formula row. */
function doseRow(key, formula) {
  const i = game.i18n;
  const li = document.createElement('li');
  li.className = 'item formula-item afl-dose-row';
  li.draggable = true;
  li.dataset.aflDoseUuid = formula.uuid;
  li.innerHTML = `
    <div class="item-name">
      <a class="item-image framed"><img class="item-icon" src="${escapeHtml(formula.img)}"></a>
      <h4 class="name">${escapeHtml(formula.name)}</h4>
    </div>
    <div class="dc"></div>
    <div class="cost"></div>
    <div class="quantity"><span class="afl-dose-qty">1</span></div>
    <div class="item-controls"><a data-afl="remove-dose" data-tooltip="${escapeHtml(i.localize(`${K}.REMOVE_DOSE`))}"><i class="fa-solid fa-xmark"></i></a></div>`;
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

/** A shuriken section's Double Poisons of two poisons, with their own count. */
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
      <h4 class="name">${escapeHtml(i.format(`${K}.DOUBLE_ROW`, { first: first?.name ?? '?', second: second?.name ?? '?' }))}</h4>
    </div>
    <div class="dc"><i class="fa-solid fa-clone afl-double-mark" data-tooltip="${escapeHtml(i.localize(`${K}.DOUBLE_POISON`))}"></i></div>
    <div class="cost"><span class="afl-note">${escapeHtml(saveLabel(double.saveType || first?.saveType))}</span></div>
    <div class="quantity">
      <a class="adjust decrease" data-afl="double-dec">&ndash;</a>
      <span class="afl-dose-qty">${double.count}</span>
      <a class="adjust increase" data-afl="double-inc">+</a>
    </div>
    <div class="item-controls"><a data-afl="double-remove" data-tooltip="${escapeHtml(i.localize(`${K}.DOUBLE_REMOVE`))}"><i class="fa-solid fa-xmark"></i></a></div>`;
  return li;
}

function decorateRow(actor, row, { key, kind, uuids, plan, poisons, derived, canDouble, doses }) {
  const i = game.i18n;
  const uuid = row.dataset.itemUuid ?? row.dataset.aflDoseUuid;
  const formula = poisons.find(f => f.uuid === uuid);
  const dc = row.querySelector(':scope > .dc');
  const cost = row.querySelector(':scope > .cost');

  // PF2e's row shows the doses still on the stack after single doses taken to other sections
  // and Double Poisons; typed quantities are turned back into totals.
  const input = row.dataset.itemUuid ? row.querySelector('input[data-craft-quantity]') : null;
  const elsewhere = (derived.uses.get(uuid) ?? [])
    .filter(u => u.kind === 'double' || (u.kind === 'slot' && u.target !== key))
    .reduce((sum, u) => sum + u.count, 0);
  if (input && formula && elsewhere > 0) {
    input.value = String(Math.max(formula.quantity - elsewhere, 0));
    row.addEventListener('change', event => {
      if (event.target === input) input.value = String((Number(input.value) || 0) + elsewhere);
    }, true);
  }

  // Bracket joining the coating section's two doses into its Double Poison
  if (dc && kind === LOADOUT_KINDS.COAT && uuids.length === 2 && canDouble) {
    dc.innerHTML = `<span class="afl-bracket afl-bracket-${uuids[0] === uuid ? 'top' : 'bottom'}"></span>`;
  }

  // A whole stack shown in a coating or injection section still returns there with ✕.
  if (row.dataset.itemUuid && (kind === LOADOUT_KINDS.COAT || kind === LOADOUT_KINDS.INJECT)) {
    const controls = row.querySelector(':scope > .item-controls');
    if (controls && !controls.querySelector('[data-afl="remove-dose"]')) {
      const remove = document.createElement('a');
      remove.dataset.afl = 'remove-dose';
      remove.dataset.tooltip = i.localize(`${K}.REMOVE_DOSE`);
      remove.innerHTML = '<i class="fa-solid fa-xmark"></i>';
      controls.prepend(remove);
    }
  }

  // 2× button: pick this poison, then another, to make a Double Poison of one dose of each
  if (kind !== LOADOUT_KINDS.POOL || !canDouble || !formula || !row.dataset.itemUuid) return;
  const controls = row.querySelector(':scope > .item-controls');
  if (!controls) return;
  const picking = pendingPair?.actor === actor && pendingPair.target === key;
  const problem = PoisonLoadoutService.doublePoisonProblem(actor, formula, formula);
  const left = formula.quantity - (derived.uses.get(uuid) ?? [])
    .filter(u => u.kind === 'double' || u.kind === 'slot')
    .reduce((sum, u) => sum + u.count, 0);
  let state = 'idle';
  let tooltip = i.localize(`${K}.X2_TOOLTIP`);
  if (picking && pendingPair.uuid === uuid) {
    state = 'pending';
    tooltip = i.localize(`${K}.X2_CANCEL`);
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

/**
 * Magnum Opus toggles in the formula row's empty cost column: M crafts the batch at the mythic
 * class DC, PM gives one dose Prima Materia. Both are baked in at daily crafting.
 */
function decorateOpus(row, plan, opus) {
  const i = game.i18n;
  const uuid = row.dataset.itemUuid;
  const item = opus.items.get(uuid)?.item;
  if (!item) return;
  const entry = plan.opus.find(o => o.uuid === uuid) ?? {};
  const buttons = [];
  if (Number.isFinite(opus.mythicDC) && MagnumOpusService.hasSave(item)) {
    buttons.push(`<a class="afl-opus${entry.mythicDC ? ' active' : ''}" data-afl="opus" data-opus="mythicDC" data-tooltip="${escapeHtml(i.format('PF2E_AFFLICTIONER.OPUS.MYTHIC_TOOLTIP', { dc: opus.mythicDC }))}">M</a>`);
  }
  const traits = item.system?.traits?.value ?? [];
  if (Array.from(traits).includes('poison')) {
    const planned = plan.opus.filter(o => o.primaMateria).length;
    buttons.push(`<a class="afl-opus${entry.primaMateria ? ' active' : ''}" data-afl="opus" data-opus="primaMateria" data-tooltip="${escapeHtml(i.format('PF2E_AFFLICTIONER.OPUS.PRIMA_TOOLTIP', { planned, limit: opus.limit }))}">PM</a>`);
  }
  if (!buttons.length) return;
  const cost = row.querySelector(':scope > .cost');
  if (!cost) return;
  const span = document.createElement('span');
  span.className = 'afl-opus-toggles';
  span.innerHTML = buttons.join('');
  cost.prepend(span);
}

/** Turn a Magnum Opus toggle on or off for a formula; Prima Materia respects its limit. */
export async function toggleOpus(actor, uuid, key, limit) {
  const plan = PoisonLoadoutService.getPlan(actor);
  let entry = plan.opus.find(o => o.uuid === uuid);
  if (!entry) plan.opus.push(entry = { uuid, mythicDC: false, primaMateria: false });
  const on = !entry[key];
  if (on && key === 'primaMateria' && plan.opus.filter(o => o.primaMateria).length >= limit) {
    ui.notifications.warn(game.i18n.format('PF2E_AFFLICTIONER.OPUS.PRIMA_PLAN_LIMIT', { limit }));
    return false;
  }
  entry[key] = on;
  await PoisonLoadoutService.savePlan(actor, plan);
  return on;
}

function bindOpusControls(actor, list, opus) {
  if (!opus) return;
  for (const button of list.querySelectorAll('[data-afl="opus"]')) {
    button.addEventListener('click', async event => {
      event.preventDefault();
      event.stopPropagation();
      const uuid = button.closest('li[data-item-uuid]').dataset.itemUuid;
      await toggleOpus(actor, uuid, button.dataset.opus, opus.limit);
    });
  }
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
    dragSource = row ? { uuid: row.dataset.aflDoseUuid ?? row.dataset.itemUuid, from: row.dataset.aflTarget } : null;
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
    const from = data.aflDoseFrom ?? (dragSource?.uuid === uuid ? dragSource.from : null);
    const wholeStack = !data.aflDoseFrom;
    dragSource = null;
    await dropFormula(actor, abilitySlug, key, uuid, { from, wholeStack });
  });
}

/**
 * Prepare the dropped formula if needed and put it in the section it was dropped on. Coating
 * and injection sections take one dose off the stack; dropping such a dose anywhere else gives
 * it back to the stack, and the stack itself only moves when it was the row being dragged.
 */
export async function dropFormula(actor, abilitySlug, targetKey, uuid, { from = null, wholeStack = true } = {}) {
  const i = game.i18n;
  const ability = actor.crafting?.abilities?.get?.(abilitySlug);
  if (!ability) return false;
  const item = await fromUuid(uuid);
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

  if (isSingleDoseTarget(targetKey)) {
    if (plan.doses.some(d => d.target === targetKey && d.uuid === uuid)) return false;
    const limit = SECTION_LIMITS[targetKind(targetKey)];
    if (plan.doses.filter(d => d.target === targetKey).length >= limit) {
      ui.notifications.warn(i.format(`${K}.SECTION_FULL`, { count: limit }));
      return false;
    }
  }

  if (!(await ability.getPreparedCraftingFormulas()).some(f => f.uuid === uuid)) {
    if (!ability.canCraft(item)) return false;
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
  } else if (!fromDose || wholeStack) {
    plan.assignments = plan.assignments.filter(a => a.uuid !== uuid);
    if (targetKey !== NOT_APPLIED) plan.assignments.push({ uuid, target: targetKey });
  }
  await PoisonLoadoutService.savePlan(actor, plan);
  return true;
}

export async function removeDose(actor, target, uuid) {
  const plan = PoisonLoadoutService.getPlan(actor);
  plan.doses = plan.doses.filter(d => !(d.target === target && d.uuid === uuid));
  await PoisonLoadoutService.savePlan(actor, plan);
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

/** Change how many of a shuriken section's Double Poisons of two poisons there are. */
export async function adjustDouble(actor, target, a, b, saveType, delta, poisons) {
  const plan = PoisonLoadoutService.getPlan(actor);
  const pair = plan.pairs.find(p => p.target === target && p.a === a && p.b === b && (p.saveType ?? '') === (saveType ?? ''));
  if (!pair) return false;
  pair.count = delta === null ? 0 : pair.count + delta;
  if (pair.count <= 0) plan.pairs = plan.pairs.filter(p => p !== pair);
  if (delta > 0) return saveIfDosesLast(actor, plan, poisons, poisons.filter(f => f.uuid === a || f.uuid === b));
  await PoisonLoadoutService.savePlan(actor, plan);
  return true;
}

function bindRowControls(actor, list, poisons) {
  for (const row of list.querySelectorAll('li.afl-double-row')) {
    const { aflTarget: target, aflPairA: a, aflPairB: b, aflPairSave: save } = row.dataset;
    const bind = (action, delta) => row.querySelector(`[data-afl="${action}"]`)?.addEventListener('click', async event => {
      event.preventDefault();
      event.stopPropagation();
      await adjustDouble(actor, target, a, b, save || null, delta, poisons);
    });
    bind('double-inc', 1);
    bind('double-dec', -1);
    bind('double-remove', null);
  }
  for (const button of list.querySelectorAll('[data-afl="remove-dose"]')) {
    button.addEventListener('click', async event => {
      event.preventDefault();
      event.stopPropagation();
      const row = button.closest('li[data-afl-target]');
      await removeDose(actor, row.dataset.aflTarget, row.dataset.aflDoseUuid ?? row.dataset.itemUuid);
    });
  }
  for (const button of list.querySelectorAll('[data-afl="x2"]')) {
    button.addEventListener('click', async event => {
      event.preventDefault();
      event.stopPropagation();
      if (button.classList.contains('afl-x2-disabled')) return;
      const row = button.closest('li.formula-item');
      await clickDoublePoison(actor, row.dataset.aflTarget, row.dataset.itemUuid, poisons);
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
    await PoisonLoadoutService.bakeOpus(actor);
    await PoisonLoadoutService.reconcile(actor);
    ui.notifications.info(game.i18n.localize(`${K}.APPLIED`));
  });
}
