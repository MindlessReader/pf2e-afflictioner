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
  parseOpusKey,
  opusKey,
  opusParts,
  splitOpusFormulas,
} from '../services/PoisonLoadoutService.js';
import { WeaponCoatingService } from '../services/WeaponCoatingService.js';
import { MagnumOpusService } from '../services/MagnumOpusService.js';
import { NihilExtraneumService } from '../services/NihilExtraneumService.js';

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

/** The formula key of a stack row: a PF2e formula row or a mythic stack row. */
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
 * Ask before daily crafting (or Apply now) spends Mythic Points on Magnum Opus, saying how many
 * and how many short Verana is; Sweet Quintessence covers a shortfall where it can. Returns
 * { sweet } (its uses) when there is nothing to spend or the player goes ahead, else null.
 */
export async function confirmOpusCost(actor, { crafted }) {
  const cost = await PoisonLoadoutService.opusCost(actor, { crafted });
  if (!cost.total) return { sweet: 0 };
  const i = game.i18n;
  const short = cost.total - cost.points;
  const sweet = MagnumOpusService.sweetQuintessenceUses(actor, short, cost.points);
  let content = `<p>${escapeHtml(i.format('PF2E_AFFLICTIONER.OPUS.COST_CONFIRM', cost))}</p>`;
  if (sweet) {
    content += `<p><strong>${escapeHtml(i.format('PF2E_AFFLICTIONER.SWEET.CONFIRM', { short, uses: sweet, dc: MagnumOpusService.classDC(actor) ?? '?' }))}</strong></p>`;
  } else if (short > 0) {
    content += `<p><strong>${escapeHtml(i.format('PF2E_AFFLICTIONER.OPUS.COST_SHORT', { short }))}</strong></p>`;
    if (MagnumOpusService.sweetQuintessenceRestores(actor) > 1 && cost.points < 1) {
      content += `<p>${escapeHtml(i.localize('PF2E_AFFLICTIONER.SWEET.NO_POINT'))}</p>`;
    }
  }
  const ok = await foundry.applications.api.DialogV2.confirm({
    window: { title: i.localize('PF2E_AFFLICTIONER.OPUS.TITLE') },
    content,
    rejectClose: false,
  });
  return ok ? { sweet } : null;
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
    const confirmed = !wasComplete && this.actor ? await confirmOpusCost(this.actor, { crafted: false }) : { sweet: 0 };
    if (!confirmed) return null;
    // Prima Materia from yesterday ends with these daily preparations.
    if (!wasComplete && this.actor) {
      try {
        await NihilExtraneumService.endPrimaMateriaEffects(this.actor);
      } catch (error) {
        console.error('PF2e Afflictioner | Ending Prima Materia effects failed:', error);
      }
    }
    const result = await perform.apply(this, args);
    if (!wasComplete && this.actor?.flags?.pf2e?.dailyCraftingComplete && PoisonLoadoutService.needsDailyWork(this.actor)) {
      try {
        await PoisonLoadoutService.prepareDaily(this.actor, { sweet: confirmed.sweet });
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
  // Prima Materia on one of the two, while the other is still to get it, gives no stage 0.
  const warning = problem ? PoisonLoadoutService.describeProblem(problem)
    : first && second && !!first.prima !== !!second.prima ? i.localize(`${K}.PRIMA_BOTH`) : null;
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

  // Mythic and Prima Materia stacks split off a batch: poisons come split from
  // getPreparedFormulas, other formulas with a save (bombs) are split here and only ever sit in
  // the not-applied section.
  const variants = poisons.filter(f => f.baseUuid);
  if (opus) {
    const others = Array.from(opus.items.values()).filter(f => !poisonUuids.has(f.uuid) &&
      (MagnumOpusService.hasSave(f.item) || Array.from(f.item?.system?.traits?.value ?? []).includes('alchemical')));
    variants.push(...splitOpusFormulas(others, plan).filter(f => f.baseUuid));
  }
  // Doses of each batch on its other kinds' rows, which PF2e's row leaves out.
  const opusHidden = new Map();
  for (const variant of variants) opusHidden.set(variant.baseUuid, (opusHidden.get(variant.baseUuid) ?? 0) + variant.quantity);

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
        elements = uuids.map(uuid => doseRow(key, poisons.find(f => f.uuid === uuid)));
      } else {
        elements = rows.filter(row => sectionOf(row.dataset.itemUuid) === key);
        // A mythic or Prima Materia stack goes right after its batch's row when both are in this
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
        decorateRow(actor, element, { key, kind, uuids, plan, poisons, derived, canDouble, doses, opusHidden });
        if (opus) decorateOpus(element, plan, opus);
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

/** The mythic doses split off a formula's batch, drawn like a PF2e formula row. */
function variantRow(formula) {
  const li = document.createElement('li');
  li.className = 'item formula-item afl-mythic-row';
  li.draggable = true;
  li.dataset.aflVariantUuid = formula.uuid;
  li.innerHTML = `
    <div class="item-name">
      <a class="item-image framed"><img class="item-icon" src="${escapeHtml(formula.img ?? formula.item?.img)}"></a>
      <h4 class="name">${escapeHtml(formula.name)}</h4>
    </div>
    <div class="dc"></div>
    <div class="cost"></div>
    <div class="quantity"><span class="afl-dose-qty afl-mythic-qty">${formula.quantity}</span></div>
    <div class="item-controls"></div>`;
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
      <h4 class="name">${escapeHtml(formula.name)}</h4>
    </div>
    <div class="dc"></div>
    <div class="cost"></div>
    <div class="quantity"><span class="afl-dose-qty afl-split-qty">0</span></div>
    <div class="item-controls"></div>`;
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

function decorateRow(actor, row, { key, kind, uuids, plan, poisons, derived, canDouble, doses, opusHidden }) {
  const i = game.i18n;
  const uuid = rowUuid(row) ?? row.dataset.aflDoseUuid ?? row.dataset.aflSplitUuid;
  const formula = poisons.find(f => f.uuid === uuid);
  const dc = row.querySelector(':scope > .dc');
  const cost = row.querySelector(':scope > .cost');

  // PF2e's row shows the doses still on the stack after single doses taken to other sections,
  // Double Poisons and the mythic stack; typed quantities are turned back into totals.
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
    return;
  }
  const hidden = elsewhere + (input ? opusHidden.get(uuid) ?? 0 : 0);
  if (input && hidden > 0) {
    input.value = String(Math.max((Number(input.value) || 0) - hidden, 0));
    row.addEventListener('change', event => {
      if (event.target === input) input.value = String((Number(input.value) || 0) + hidden);
    }, true);
  }
  if (input) row.dataset.aflAvailable = input.value;
  // A Green Needle coating's two doses are one Double Poison: M and PM change both.
  if (kind === LOADOUT_KINDS.COAT && uuids.length === 2) row.dataset.aflGroup = uuids.join('|');
  const mythicQty = row.querySelector('.afl-mythic-qty');
  if (mythicQty && formula) mythicQty.textContent = String(Math.max(formula.quantity - elsewhere, 0));
  if (mythicQty) row.dataset.aflAvailable = mythicQty.textContent;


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
  } else if (picking && !!parseOpusKey(pendingPair.uuid).prima !== !!formula.prima) {
    state = 'disabled';
    tooltip = i.localize(`${K}.PRIMA_BOTH`);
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

/** The doses a row's M and PM change together: a Double Poison's two, else the row's own. */
function opusGroup(row) {
  if (row.dataset.aflPairA) return [row.dataset.aflPairA, row.dataset.aflPairB];
  if (row.dataset.aflGroup) return row.dataset.aflGroup.split('|');
  const key = rowUuid(row) ?? row.dataset.aflDoseUuid ?? row.dataset.aflSplitUuid;
  return key ? [key] : [];
}

/**
 * Magnum Opus toggles in the cost column of every row of doses: M makes one of them mythic (at
 * the mythic class DC), PM gives one Prima Materia; lit, they turn it back. The two poisons of a
 * Double Poison (a Green Needle coating's two rows, or a shuriken Double Poison row) change
 * together, a Mythic Point each. The doses stay in their section. Baked in at daily crafting.
 */
function decorateOpus(row, plan, opus) {
  const i = game.i18n;
  const keys = opusGroup(row);
  const parts = keys.map(parseOpusKey);
  const items = parts.map(part => opus.items.get(part.base)?.item);
  if (!keys.length || items.some(item => !item)) return;
  const double = keys.length === 2;
  const available = double ? 1 : Number(row.dataset.aflAvailable) || 0;
  const button = (what, label, active, disabled, tooltip) =>
    `<a class="afl-opus${active ? ' active' : ''}${disabled ? ' afl-opus-disabled' : ''}" data-afl="opus" data-opus="${what}" data-tooltip="${escapeHtml(tooltip)}">${label}</a>`;
  const buttons = [];
  if (Number.isFinite(opus.mythicDC) && items.every(item => MagnumOpusService.hasSave(item))) {
    const on = parts.every(part => part.mythic);
    const tooltip = on
      ? i.localize(`PF2E_AFFLICTIONER.OPUS.${double ? 'MYTHIC_DOUBLE_BACK' : 'MYTHIC_BACK_TOOLTIP'}`)
      : i.format(`PF2E_AFFLICTIONER.OPUS.${double ? 'MYTHIC_DOUBLE_TOOLTIP' : 'MYTHIC_TOOLTIP'}`, { dc: opus.mythicDC });
    buttons.push(button('mythic', 'M', on, !on && available < 1, tooltip));
  }
  if (items.every(item => Array.from(item.system?.traits?.value ?? []).includes('alchemical'))) {
    const on = parts.every(part => part.prima);
    const planned = plan.opus.filter(o => o.prima).length;
    const adding = parts.filter(part => !part.prima);
    const taken = adding.some(part => plan.opus.find(o => o.uuid === part.base)?.prima);
    let tooltip = i.format(`PF2E_AFFLICTIONER.OPUS.${double ? 'PRIMA_DOUBLE_TOOLTIP' : 'PRIMA_TOOLTIP'}`, { planned, limit: opus.limit });
    if (!on && taken) tooltip = i.localize('PF2E_AFFLICTIONER.OPUS.PRIMA_TAKEN');
    const disabled = !on && (available < 1 || taken || planned + adding.length > opus.limit);
    buttons.push(button('prima', 'PM', on, disabled, tooltip));
  }
  if (!buttons.length) return;
  const cost = row.querySelector(':scope > .cost');
  if (!cost) return;
  const span = document.createElement('span');
  span.className = 'afl-opus-toggles';
  span.innerHTML = buttons.join('');
  cost.prepend(span);
}

/** One dose changes kind: its plan entry's counts follow. The new key, or null if it cannot. */
function changeKind(plan, key, what, total) {
  const { base, mythic, prima } = parseOpusKey(key);
  let entry = plan.opus.find(o => o.uuid === base);
  if (!entry) plan.opus.push(entry = { uuid: base, mythic: 0, prima: null });
  entry.mythic = Math.min(entry.mythic, total);
  if (what === 'mythic') {
    const next = entry.mythic + (mythic ? -1 : 1);
    if (next < 0 || next > total) return null;
    entry.mythic = next;
    if (prima) entry.prima = mythic ? 'regular' : 'mythic';
    return opusKey(base, { mythic: !mythic, prima });
  }
  entry.prima = prima ? null : mythic ? 'mythic' : 'regular';
  return opusKey(base, { mythic, prima: !prima });
}

/**
 * Move one dose of a section's row from one kind of dose to another (`from`, `to` opus keys),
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
 * M or PM (`what` 'mythic' | 'prima') on doses that go together in `section` (opusGroup): all of
 * them get it, or lose it when all have it; each changes kind in place. `pair` is the shuriken
 * Double Poison { a, b, saveType } one of which changes. `totals` maps a formula's uuid to its
 * batch size; Prima Materia goes on one dose per formula, on at most `limit` formulas.
 */
export async function toggleOpusDoses(actor, keys, section, what, totals, limit, { pair = null } = {}) {
  const i = game.i18n;
  const plan = PoisonLoadoutService.getPlan(actor);
  const on = !keys.every(key => parseOpusKey(key)[what]);
  const changing = keys.filter(key => parseOpusKey(key)[what] !== on);
  if (what === 'prima' && on) {
    if (changing.some(key => plan.opus.find(o => o.uuid === baseUuidOf(key))?.prima)) {
      ui.notifications.warn(i.localize('PF2E_AFFLICTIONER.OPUS.PRIMA_TAKEN'));
      return false;
    }
    if (plan.opus.filter(o => o.prima).length + changing.length > limit) {
      ui.notifications.warn(i.format('PF2E_AFFLICTIONER.OPUS.PRIMA_PLAN_LIMIT', { limit }));
      return false;
    }
  }
  const moved = new Map();
  for (const key of changing) {
    const to = changeKind(plan, key, what, totals.get(baseUuidOf(key)) ?? 0);
    if (!to) return false;
    moved.set(key, to);
  }
  if (pair) {
    const sameSave = p => (p.saveType ?? '') === (pair.saveType ?? '');
    const from = plan.pairs.find(p => p.target === section && p.a === pair.a && p.b === pair.b && sameSave(p));
    if (!from) return false;
    from.count -= 1;
    const a = moved.get(pair.a) ?? pair.a;
    const b = moved.get(pair.b) ?? pair.b;
    const into = plan.pairs.find(p => p.target === section && p.a === a && p.b === b && sameSave(p));
    if (into) into.count += 1;
    else plan.pairs.push({ target: section, a, b, saveType: pair.saveType, count: 1 });
    plan.pairs = plan.pairs.filter(p => isSingleDoseTarget(p.target) || p.count > 0);
  } else {
    for (const [from, to] of moved) moveDoseKind(plan, from, to, section);
  }
  // A kind of dose a batch no longer has leaves the plan.
  for (const base of new Set(keys.map(baseUuidOf))) {
    const entry = plan.opus.find(o => o.uuid === base);
    for (const part of opusParts(entry, totals.get(base) ?? 0)) {
      if (part.quantity > 0 || (!part.mythic && !part.prima)) continue;
      const gone = opusKey(base, part);
      plan.assignments = plan.assignments.filter(a => a.uuid !== gone);
      plan.doses = plan.doses.filter(d => d.uuid !== gone);
      plan.splits = plan.splits.filter(s => s.uuid !== gone);
      plan.pairs = plan.pairs.filter(p => p.a !== gone && p.b !== gone);
    }
    if (entry && !entry.mythic && !entry.prima) plan.opus = plan.opus.filter(o => o !== entry);
  }
  await PoisonLoadoutService.savePlan(actor, plan);
  return true;
}

/** M or PM on one row of doses, `key` in `section`, for a batch of `total` doses. */
export async function toggleOpusDose(actor, key, section, what, total, limit) {
  return toggleOpusDoses(actor, [key], section, what, new Map([[baseUuidOf(key), total]]), limit);
}

function bindOpusControls(actor, list, opus) {
  if (!opus) return;
  const totals = new Map(Array.from(opus.items.values()).map(f => [f.uuid, f.quantity ?? 0]));
  for (const button of list.querySelectorAll('[data-afl="opus"]')) {
    button.addEventListener('click', async event => {
      event.preventDefault();
      event.stopPropagation();
      if (button.classList.contains('afl-opus-disabled')) return;
      const row = button.closest('li.formula-item');
      const pair = row.dataset.aflPairA ? { a: row.dataset.aflPairA, b: row.dataset.aflPairB, saveType: row.dataset.aflPairSave || null } : null;
      await toggleOpusDoses(actor, opusGroup(row), row.dataset.aflTarget, button.dataset.opus, totals, opus.limit, { pair });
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
    // A poison and its mythic stack are the same poison, which cannot be doubled with itself.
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
    if (other && parseOpusKey(other.uuid).prima !== parseOpusKey(uuid).prima) {
      ui.notifications.warn(i.localize(`${K}.PRIMA_BOTH`));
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
    // A mythic stack only exists for a prepared batch.
    if (base !== uuid || !ability.canCraft(item)) return false;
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

/** ✕ on a coating or injection dose: off the weapon, so into the not-applied section. */
export async function removeDose(actor, target, uuid) {
  const plan = PoisonLoadoutService.getPlan(actor);
  plan.doses = plan.doses.filter(d => !(d.target === target && d.uuid === uuid));
  plan.splits.push({ uuid, target: NOT_APPLIED, count: 1 });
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
  if (baseUuidOf(pendingPair.uuid) === baseUuidOf(uuid)) {
    ui.notifications.warn(game.i18n.localize(`${K}.SAME_POISON`));
    return null;
  }
  if (parseOpusKey(pendingPair.uuid).prima !== parseOpusKey(uuid).prima) {
    ui.notifications.warn(game.i18n.localize(`${K}.PRIMA_BOTH`));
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
      await removeDose(actor, row.dataset.aflTarget, row.dataset.aflDoseUuid ?? rowUuid(row));
    });
  }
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
    const confirmed = await confirmOpusCost(actor, { crafted: true });
    if (!confirmed) return;
    await PoisonLoadoutService.prepareDaily(actor, { sweet: confirmed.sweet });
    ui.notifications.info(game.i18n.localize(`${K}.APPLIED`));
  });
}
