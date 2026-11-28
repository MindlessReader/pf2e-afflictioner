import { MODULE_ID } from '../constants.js';
import {
  PoisonLoadoutService,
  LOADOUT_KINDS,
  derivePlan,
  isInjuryPoisonItem,
} from '../services/PoisonLoadoutService.js';
import { WeaponCoatingService } from '../services/WeaponCoatingService.js';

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
    if (!wasComplete && this.actor?.flags?.pf2e?.dailyCraftingComplete && PoisonLoadoutService.hasPlan(this.actor)) {
      try {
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

/** Where a formula's doses go, as a short note under its row. */
function usageNote(uses, sectionKey, targets, leftover) {
  const i = game.i18n;
  const label = key => targets.find(t => t.key === key)?.label ?? key;
  const notes = (uses ?? [])
    .filter(use => !(use.kind === 'pool' && use.target === sectionKey))
    .map(use => i.format(use.kind === 'double' ? `${K}.USE_DOUBLE` : `${K}.USE_TARGET`, { count: use.count, target: label(use.target) }));
  if (notes.length && sectionKey === NOT_APPLIED && leftover > 0) {
    notes.push(i.format(`${K}.USE_INVENTORY`, { count: leftover }));
  }
  return notes.join(' · ');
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
  const i = game.i18n;
  const knownPoison = (await actor.crafting?.getFormulas?.() ?? []).find(f => isInjuryPoisonItem(f.item))?.item ?? null;
  const poisonUuids = new Set(poisons.map(f => f.uuid));

  for (const entry of entries) {
    const list = entry.querySelector(':scope > ol.formula-list');
    if (!list || list.querySelector(':scope > .afl-alchemy')) continue;
    const abilitySlug = entry.dataset.ability;
    const ability = actor.crafting?.abilities?.get?.(abilitySlug);
    if (!ability?.isDailyPrep) continue;
    const rows = Array.from(list.querySelectorAll(':scope > li.formula-item[data-item-uuid]'));
    const holdsPoisons = rows.some(row => poisonUuids.has(row.dataset.itemUuid)) ||
      (knownPoison && ability.canCraft?.(knownPoison, { warn: false }));
    if (!holdsPoisons) continue;
    const emptySlotRows = Array.from(list.querySelectorAll(':scope > li.formula-item.empty'));

    const sectionKeys = [NOT_APPLIED, ...targets.map(t => t.key)];
    const sectionHtml = key => {
      const target = targets.find(t => t.key === key);
      const label = target ? target.label : i.localize(`${K}.NOT_APPLIED`);
      const kind = target?.kind ?? 'none';
      const body = kind === LOADOUT_KINDS.COAT || kind === LOADOUT_KINDS.INJECT
        ? slotBoxes(actor, target, plan, poisons, canDouble)
        : `<ol class="directory-list item-list formula-list afl-rows"></ol><div class="afl-drop-hint">${escapeHtml(i.localize(key === NOT_APPLIED ? `${K}.DROP_NOT_APPLIED` : `${K}.DROP_POOL`))}</div>`;
      return `<div class="afl-section" data-target="${escapeHtml(key)}" data-kind="${kind}"><h4 class="afl-section-title">${escapeHtml(label)}</h4>${body}</div>`;
    };

    const container = document.createElement('li');
    container.className = 'afl-alchemy';
    container.innerHTML = `
      <div class="afl-alchemy-header">
        ${shuriken.length ? `<label class="afl-toggle"><input type="checkbox" data-afl="toggle-crafted"${plan.showCraftedShuriken ? ' checked' : ''}> ${escapeHtml(i.localize(`${K}.SHOW_CRAFTED_SHURIKEN`))}</label>` : ''}
        ${complete ? `<button type="button" class="afl-apply" data-afl="apply" data-tooltip="${escapeHtml(i.localize(`${K}.APPLY_TOOLTIP`))}"><i class="fa-solid fa-boxes-packing"></i> ${escapeHtml(i.localize(`${K}.APPLY`))}</button>` : ''}
      </div>
      ${sectionKeys.map(sectionHtml).join('')}`;
    list.appendChild(container);
    for (const row of emptySlotRows) list.appendChild(row);
    isolate(container);

    // Move PF2e's own rows into their sections; their controls keep working since PF2e
    // finds the formula from the row's data attributes.
    for (const row of rows) {
      const uuid = row.dataset.itemUuid;
      const assignment = plan.assignments.find(a => a.uuid === uuid);
      const key = assignment && targets.some(t => t.key === assignment.target && t.kind === LOADOUT_KINDS.POOL) ? assignment.target : NOT_APPLIED;
      const section = Array.from(container.querySelectorAll('.afl-section')).find(el => el.dataset.target === key);
      section?.querySelector('.afl-rows')?.appendChild(row);
      decorateRow(actor, row, { uuid, key, assignment, poisons, targets, derived, canDouble });
    }
    for (const section of container.querySelectorAll('.afl-section')) {
      if (section.querySelector('.afl-rows > li')) section.classList.add('afl-has-rows');
      bindDrop(actor, abilitySlug, section);
    }
    bindAlchemyControls(actor, container, poisons);
  }
}

function slotBoxes(actor, target, plan, poisons, canDouble) {
  const i = game.i18n;
  const slot = plan.slots.find(s => s.target === target.key) ?? {};
  const keys = target.kind === LOADOUT_KINDS.COAT && canDouble ? ['a', 'b'] : ['a'];
  const boxes = keys.map(key => {
    const formula = poisons.find(f => f.uuid === slot[key]);
    const content = formula
      ? `<img class="afl-icon" src="${escapeHtml(formula.img)}">${itemLink(formula.uuid, formula.name)}<a class="afl-clear" data-afl="clear-slot" data-tooltip="${escapeHtml(i.localize(`${K}.CLEAR_SLOT`))}"><i class="fa-solid fa-xmark"></i></a>`
      : `<span class="afl-drop-hint">${escapeHtml(i.localize(key === 'b' ? `${K}.DROP_SECOND` : `${K}.DROP_SLOT`))}</span>`;
    return `<div class="afl-slot${formula ? ' filled' : ''}" data-slot="${key}">${content}</div>`;
  }).join('');

  let extra = '';
  const first = poisons.find(f => f.uuid === slot.a);
  const second = poisons.find(f => f.uuid === slot.b);
  if (target.kind === LOADOUT_KINDS.COAT && first && second) {
    const problem = PoisonLoadoutService.doublePoisonProblem(actor, first, second);
    if (problem) extra += `<div class="afl-warning"><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(PoisonLoadoutService.describeProblem(problem))}</div>`;
    if (first.saveType !== second.saveType) {
      const save = slot.saveType || first.saveType;
      extra += `<label class="afl-save">${escapeHtml(i.localize(`${K}.DOUBLE_SAVE`))} <select data-afl="slot-save">${[first.saveType, second.saveType].map(type => `<option value="${type}"${type === save ? ' selected' : ''}>${escapeHtml(saveLabel(type))}</option>`).join('')}</select></label>`;
    }
  }
  return `<div class="afl-slots">${boxes}</div>${extra}`;
}

function decorateRow(actor, row, { uuid, key, assignment, poisons, targets, derived, canDouble }) {
  const i = game.i18n;
  const formula = poisons.find(f => f.uuid === uuid);
  const parts = [];
  if (formula && key !== NOT_APPLIED && canDouble) {
    const partner = assignment?.partner ? poisons.find(f => f.uuid === assignment.partner) : null;
    if (partner) {
      parts.push(`<span class="afl-partner"><i class="fa-solid fa-clone"></i> ${escapeHtml(i.format(`${K}.PARTNER`, { save: saveLabel(assignment.saveType || formula.saveType) }))} <img class="afl-icon" src="${escapeHtml(partner.img)}">${itemLink(partner.uuid, partner.name)}<a class="afl-clear" data-afl="clear-partner" data-tooltip="${escapeHtml(i.localize(`${K}.CLEAR_PARTNER`))}"><i class="fa-solid fa-xmark"></i></a></span>`);
    } else {
      parts.push(`<a class="afl-make-double" data-afl="make-double"><i class="fa-solid fa-clone"></i> ${escapeHtml(i.localize(`${K}.MAKE_DOUBLE`))}</a>`);
    }
  }
  const note = formula ? usageNote(derived.uses.get(uuid), key, targets, derived.leftover.get(uuid) ?? 0) : '';
  if (note) parts.push(`<span class="afl-usage">${escapeHtml(note)}</span>`);
  if (!parts.length) return;
  const extra = document.createElement('div');
  extra.className = 'afl-row-extra';
  extra.dataset.uuid = uuid;
  extra.innerHTML = parts.join('');
  const summary = row.querySelector(':scope > .item-summary');
  if (summary) row.insertBefore(extra, summary);
  else row.appendChild(extra);
}

function bindDrop(actor, abilitySlug, section) {
  const targetKey = section.dataset.target;
  const zones = section.dataset.kind === LOADOUT_KINDS.COAT || section.dataset.kind === LOADOUT_KINDS.INJECT
    ? Array.from(section.querySelectorAll('.afl-slot'))
    : [section];
  for (const zone of zones) {
    zone.addEventListener('dragover', event => {
      event.preventDefault();
      zone.classList.add('afl-drop-over');
    });
    zone.addEventListener('dragleave', event => {
      if (!zone.contains(event.relatedTarget)) zone.classList.remove('afl-drop-over');
    });
    zone.addEventListener('drop', async event => {
      zone.classList.remove('afl-drop-over');
      const data = readDragData(event);
      const uuid = formulaUuidFromDrag(data);
      if (!uuid) return;
      // Keep PF2e from also preparing or re-sorting the formula.
      event.preventDefault();
      event.stopPropagation();
      await dropFormula(actor, data.ability || abilitySlug, targetKey, zone.dataset.slot ?? null, uuid);
    });
  }
}

/** Prepare the dropped formula if needed, then send it to the section it was dropped on. */
export async function dropFormula(actor, abilitySlug, targetKey, slotKey, uuid) {
  const i = game.i18n;
  const ability = actor.crafting?.abilities?.get?.(abilitySlug);
  if (!ability) return false;
  const item = await fromUuid(uuid);
  if (!item) return false;
  if (targetKey !== NOT_APPLIED && !isInjuryPoisonItem(item)) {
    ui.notifications.warn(i.format(`${K}.NOT_INJURY_POISON`, { name: item.name }));
    return false;
  }
  const prepared = (await ability.getPreparedCraftingFormulas()).some(f => f.uuid === uuid);
  if (!prepared) {
    if (!ability.canCraft(item)) return false;
    await ability.prepareFormula(uuid);
    // PF2e refuses (with its own warning) when the ability has no free slot.
    if (!(await ability.getPreparedCraftingFormulas()).some(f => f.uuid === uuid)) return false;
  }

  const plan = PoisonLoadoutService.getPlan(actor);
  if (slotKey) {
    let slot = plan.slots.find(s => s.target === targetKey);
    if (!slot) plan.slots.push(slot = { target: targetKey, a: null, b: null, saveType: null });
    slot[slotKey] = uuid;
  } else {
    const existing = plan.assignments.find(a => a.uuid === uuid);
    plan.assignments = plan.assignments.filter(a => a.uuid !== uuid);
    if (targetKey !== NOT_APPLIED) {
      const keepPartner = existing?.target === targetKey;
      plan.assignments.push({
        uuid,
        target: targetKey,
        partner: keepPartner ? existing.partner : null,
        saveType: keepPartner ? existing.saveType : null,
      });
    }
  }
  await PoisonLoadoutService.savePlan(actor, plan);
  return true;
}

function bindAlchemyControls(actor, container, poisons) {
  const update = async mutate => {
    const plan = PoisonLoadoutService.getPlan(actor);
    if (mutate(plan) === false) return;
    await PoisonLoadoutService.savePlan(actor, plan);
  };
  const targetOf = element => element.closest('.afl-section')?.dataset.target;

  container.querySelector('[data-afl="toggle-crafted"]')?.addEventListener('change', event => update(plan => {
    plan.showCraftedShuriken = event.currentTarget.checked;
  }));

  container.querySelector('[data-afl="apply"]')?.addEventListener('click', async () => {
    await PoisonLoadoutService.reconcile(actor);
    ui.notifications.info(game.i18n.localize(`${K}.APPLIED`));
  });

  for (const button of container.querySelectorAll('[data-afl="clear-slot"]')) {
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      update(plan => {
        const slot = plan.slots.find(s => s.target === targetOf(button));
        if (!slot) return false;
        slot[button.closest('.afl-slot').dataset.slot] = null;
      });
    });
  }

  container.querySelector('[data-afl="slot-save"]')?.addEventListener('change', event => update(plan => {
    const slot = plan.slots.find(s => s.target === targetOf(event.currentTarget));
    if (!slot) return false;
    slot.saveType = event.currentTarget.value;
  }));

  for (const button of container.querySelectorAll('[data-afl="clear-partner"]')) {
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      const uuid = button.closest('.afl-row-extra').dataset.uuid;
      update(plan => {
        const assignment = plan.assignments.find(a => a.uuid === uuid);
        if (!assignment) return false;
        assignment.partner = null;
        assignment.saveType = null;
      });
    });
  }

  for (const button of container.querySelectorAll('[data-afl="make-double"]')) {
    button.addEventListener('click', async event => {
      event.preventDefault();
      event.stopPropagation();
      const uuid = button.closest('.afl-row-extra').dataset.uuid;
      const choice = await promptDoublePartner(actor, poisons, uuid);
      if (!choice) return;
      await update(plan => {
        const assignment = plan.assignments.find(a => a.uuid === uuid);
        if (!assignment) return false;
        assignment.partner = choice.partner;
        assignment.saveType = choice.saveType;
      });
    });
  }
}

/** Pick the second poison (and the save, when the two differ) for a Double Poison. */
async function promptDoublePartner(actor, poisons, uuid) {
  const i = game.i18n;
  const first = poisons.find(f => f.uuid === uuid);
  if (!first) return null;
  const firstProblem = PoisonLoadoutService.doublePoisonProblem(actor, first, first);
  if (firstProblem) {
    ui.notifications.warn(PoisonLoadoutService.describeProblem(firstProblem));
    return null;
  }
  const partners = poisons.filter(formula =>
    (formula.uuid !== uuid || formula.quantity >= 2) &&
    !PoisonLoadoutService.doublePoisonProblem(actor, first, formula)
  );
  if (!partners.length) {
    ui.notifications.warn(i.localize(`${K}.NO_PARTNERS`));
    return null;
  }

  const partner = await foundry.applications.api.DialogV2.prompt({
    window: { title: i.localize(`${K}.DOUBLE_TITLE`) },
    content: `
      <p>${escapeHtml(i.format(`${K}.DOUBLE_PROMPT`, { poisonName: first.name }))}</p>
      <select name="partner" style="width: 100%">
        ${partners.map(formula => `<option value="${escapeHtml(formula.uuid)}">${escapeHtml(formula.name)} (${escapeHtml(saveLabel(formula.saveType))})</option>`).join('')}
      </select>
      <p class="hint">${escapeHtml(i.localize(`${K}.DOUBLE_HINT`))}</p>`,
    ok: {
      label: i.localize(`${K}.DOUBLE_CONFIRM`),
      callback: (_event, button) => button.form.elements.partner.value,
    },
    rejectClose: false,
  }).catch(() => null);
  if (!partner) return null;

  const second = poisons.find(f => f.uuid === partner);
  let saveType = first.saveType;
  if (second && second.saveType !== first.saveType) {
    saveType = await WeaponCoatingService._chooseDoublePoisonSaveType(
      { name: first.name, saveType: first.saveType },
      { name: second.name, saveType: second.saveType },
    );
    if (!saveType || saveType === 'cancel') return null;
  }
  return { partner, saveType };
}
