import { MODULE_ID } from '../constants.js';
import {
  PoisonLoadoutService,
  LOADOUT_KINDS,
  unassignedCounts,
} from '../services/PoisonLoadoutService.js';
import { WeaponCoatingService } from '../services/WeaponCoatingService.js';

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
    await renderCraftingPanel(actor, root);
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
      const doses = PoisonLoadoutService.getPoolDoses(actor, weapon);
      const selected = PoisonLoadoutService.getSelectedDose(actor, weapon);
      const options = doses.map(item => `<option value="${item.id}"${item === selected ? ' selected' : ''}>${escapeHtml(item.name)} (${item.system.quantity})</option>`).join('');
      parts.push(`
        <i class="fa-solid fa-flask" data-tooltip="${escapeHtml(i.localize(`${K}.STRIKE_SELECT_TOOLTIP`))}"></i>
        <select data-afl-strike="select">
          <option value="">${escapeHtml(i.localize(`${K}.NO_POISON`))}</option>${options}
        </select>`);
    }
    const thrown = PoisonLoadoutService.getThrownState(weapon);
    if (thrown.count || thrown.coated.length) {
      parts.push(`
        <button type="button" class="use-action" data-afl-strike="retrieve" data-tooltip="${escapeHtml(i.localize(`${K}.RETRIEVE_TOOLTIP`))}">
          <span>${escapeHtml(i.format(`${K}.RETRIEVE_BUTTON`, { count: thrown.count, coated: thrown.coated.length }))}</span>
          <span class="action-glyph">2</span>
        </button>`);
    }

    const coat = PoisonLoadoutService.getContainerForWeapon(actor, weapon, LOADOUT_KINDS.COAT);
    if (coat) {
      const dose = PoisonLoadoutService.getSlotDose(actor, weapon, LOADOUT_KINDS.COAT);
      parts.push(`<span class="afl-slot-info"><i class="fa-solid fa-flask"></i> ${escapeHtml(dose ? i.format(`${K}.STRIKE_COATED`, { poisonName: dose.name }) : i.localize(`${K}.STRIKE_NOT_COATED`))}</span>`);
    }
    const inject = PoisonLoadoutService.getContainerForWeapon(actor, weapon, LOADOUT_KINDS.INJECT);
    if (inject) {
      const dose = PoisonLoadoutService.getSlotDose(actor, weapon, LOADOUT_KINDS.INJECT);
      parts.push(`<span class="afl-slot-info"><i class="fa-solid fa-syringe"></i> ${escapeHtml(dose ? i.format(`${K}.STRIKE_INJECTION`, { poisonName: dose.name }) : i.localize(`${K}.STRIKE_NOT_LOADED`))}</span>`);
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

    div.querySelector('[data-afl-strike="select"]')?.addEventListener('change', async event => {
      const item = actor.items.get(event.currentTarget.value) ?? null;
      await PoisonLoadoutService.selectDose(weapon, item);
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

// ---------- Crafting tab ----------

function poisonOptions(poisons, unassigned, current) {
  return poisons
    .filter(formula => formula.uuid === current || (unassigned.get(formula.uuid) ?? 0) > 0)
    .map(formula => `<option value="${escapeHtml(formula.uuid)}"${formula.uuid === current ? ' selected' : ''}>${escapeHtml(formula.name)}</option>`)
    .join('');
}

function renderSlotTarget(actor, target, plan, poisons, unassigned) {
  const i = game.i18n;
  const slot = plan.slots.find(s => s.target === target.key) ?? {};
  const canDouble = target.kind === LOADOUT_KINDS.COAT && WeaponCoatingService._canUseDoublePoison(actor);
  const blank = `<option value="">${escapeHtml(i.localize(`${K}.EMPTY_SLOT`))}</option>`;
  let extra = '';
  if (canDouble && slot.a && slot.b) {
    const first = poisons.find(f => f.uuid === slot.a);
    const second = poisons.find(f => f.uuid === slot.b);
    const problem = first && second ? PoisonLoadoutService.doublePoisonProblem(actor, first, second) : null;
    if (problem) {
      extra += `<span class="afl-warning"><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(PoisonLoadoutService.describeProblem(problem))}</span>`;
    }
    if (first && second && first.saveType !== second.saveType) {
      const save = slot.saveType || first.saveType;
      extra += `<select data-afl="slot-save">${[first.saveType, second.saveType].map(type => `<option value="${type}"${type === save ? ' selected' : ''}>${escapeHtml(saveLabel(type))}</option>`).join('')}</select>`;
    }
  }
  return `
    <div class="afl-loadout-target" data-target="${escapeHtml(target.key)}" data-kind="${target.kind}">
      <h4>${escapeHtml(target.label)}</h4>
      <div class="afl-slot-row">
        <select data-afl="slot" data-slot="a">${blank}${poisonOptions(poisons, unassigned, slot.a)}</select>
        ${canDouble ? `<select data-afl="slot" data-slot="b" data-tooltip="${escapeHtml(i.localize(`${K}.SECOND_SLOT_TOOLTIP`))}">${blank}${poisonOptions(poisons, unassigned, slot.b)}</select>` : ''}
        ${extra}
      </div>
    </div>`;
}

function renderPoolTarget(actor, target, plan, poisons, unassigned) {
  const i = game.i18n;
  const canDouble = WeaponCoatingService._canUseDoublePoison(actor);
  const rows = plan.pools.filter(p => p.target === target.key).map(pool => {
    const formula = poisons.find(f => f.uuid === pool.uuid);
    const name = formula?.name ?? i.localize(`${K}.MISSING_FORMULA`);
    return `
      <div class="afl-row" data-uuid="${escapeHtml(pool.uuid)}">
        ${formula?.img ? `<img src="${escapeHtml(formula.img)}">` : ''}
        <span class="afl-name">${escapeHtml(name)}</span>
        <a data-afl="dec"><i class="fa-solid fa-minus"></i></a>
        <span class="afl-count">${pool.count}</span>
        <a data-afl="inc"><i class="fa-solid fa-plus"></i></a>
        ${canDouble ? `<a data-afl="make-double" data-tooltip="${escapeHtml(i.localize(`${K}.MAKE_DOUBLE_TOOLTIP`))}"><i class="fa-solid fa-clone"></i></a>` : ''}
      </div>`;
  });
  for (const double of plan.doubles.filter(d => d.target === target.key)) {
    const first = poisons.find(f => f.uuid === double.a);
    const second = poisons.find(f => f.uuid === double.b);
    const name = i.format(`${K}.DOUBLE_ROW`, {
      first: first?.name ?? '?',
      second: second?.name ?? '?',
      save: saveLabel(double.saveType),
    });
    rows.push(`
      <div class="afl-row afl-double" data-double-id="${escapeHtml(double.id)}">
        <i class="fa-solid fa-clone"></i>
        <span class="afl-name">${escapeHtml(name)}</span>
        <a data-afl="double-dec"><i class="fa-solid fa-minus"></i></a>
        <span class="afl-count">${double.count}</span>
        <a data-afl="double-inc"><i class="fa-solid fa-plus"></i></a>
      </div>`);
  }
  const addOptions = poisonOptions(poisons, unassigned, null);
  return `
    <div class="afl-loadout-target" data-target="${escapeHtml(target.key)}" data-kind="${target.kind}">
      <h4>${escapeHtml(target.label)}</h4>
      ${rows.join('')}
      ${addOptions ? `<select data-afl="add-pool"><option value="">${escapeHtml(i.localize(`${K}.ADD_POISON`))}</option>${addOptions}</select>` : ''}
    </div>`;
}

export async function renderCraftingPanel(actor, root) {
  const list = root.querySelector('.tab.crafting .crafting-entry-list, [data-tab="crafting"] .crafting-entry-list');
  if (!list) return;
  const { poisons, shuriken } = await PoisonLoadoutService.getPreparedFormulas(actor);
  const plan = PoisonLoadoutService.getPlan(actor);
  list.querySelector('.afl-loadout')?.remove();
  if (!poisons.length && !PoisonLoadoutService.hasPlan(actor)) return;

  const i = game.i18n;
  const targets = PoisonLoadoutService.getTargets(actor, plan, shuriken);
  const unassigned = unassignedCounts(poisons, plan);
  const sections = targets.map(target => target.kind === LOADOUT_KINDS.POOL
    ? renderPoolTarget(actor, target, plan, poisons, unassigned)
    : renderSlotTarget(actor, target, plan, poisons, unassigned)).join('');
  const leftovers = poisons.map(formula => {
    const count = unassigned.get(formula.uuid) ?? 0;
    if (count === 0) return '';
    return `<span class="afl-chip${count < 0 ? ' afl-over' : ''}">${escapeHtml(formula.name)} ×${count}</span>`;
  }).join('');
  const complete = !!actor.flags?.pf2e?.dailyCraftingComplete;

  const li = document.createElement('li');
  li.className = 'crafting-entry afl-loadout';
  li.innerHTML = `
    <div class="action-header">
      <h3>${escapeHtml(i.localize(`${K}.TITLE`))}</h3>
      ${shuriken.length ? `<label class="afl-toggle"><input type="checkbox" data-afl="toggle-crafted"${plan.showCraftedShuriken ? ' checked' : ''}> ${escapeHtml(i.localize(`${K}.SHOW_CRAFTED_SHURIKEN`))}</label>` : ''}
      ${complete ? `<button type="button" class="afl-apply" data-afl="apply" data-tooltip="${escapeHtml(i.localize(`${K}.APPLY_TOOLTIP`))}"><i class="fa-solid fa-boxes-packing"></i> ${escapeHtml(i.localize(`${K}.APPLY`))}</button>` : ''}
    </div>
    <div class="afl-loadout-body">
      ${sections || `<p class="afl-hint">${escapeHtml(i.localize(`${K}.NO_TARGETS`))}</p>`}
      <div class="afl-loadout-target afl-unassigned">
        <h4>${escapeHtml(i.localize(`${K}.UNASSIGNED`))}</h4>
        ${leftovers || `<span class="afl-hint">${escapeHtml(i.localize(`${K}.NONE_LEFT`))}</span>`}
      </div>
    </div>`;

  const group = list.querySelector(':scope > [data-container-type="craftingEntryGroup"]');
  if (group) group.after(li);
  else list.prepend(li);
  activatePanel(actor, li, poisons, plan);
}

// The sheet is a form that submits on change; keep the loadout controls to themselves.
function isolate(root) {
  for (const type of ['change', 'input', 'submit']) root.addEventListener(type, event => event.stopPropagation());
}

function activatePanel(actor, panel, poisons, plan) {
  isolate(panel);
  const save = async mutate => {
    const next = JSON.parse(JSON.stringify(plan));
    if (mutate(next) === false) return;
    await PoisonLoadoutService.savePlan(actor, next);
  };
  const available = (next, uuid) => unassignedCounts(poisons, next).get(uuid) ?? 0;
  const targetOf = element => element.closest('[data-target]')?.dataset.target;

  panel.querySelector('[data-afl="toggle-crafted"]')?.addEventListener('change', event => save(next => {
    next.showCraftedShuriken = event.currentTarget.checked;
  }));

  panel.querySelector('[data-afl="apply"]')?.addEventListener('click', async () => {
    await PoisonLoadoutService.reconcile(actor);
    ui.notifications.info(game.i18n.localize(`${K}.APPLIED`));
  });

  for (const select of panel.querySelectorAll('[data-afl="slot"]')) {
    select.addEventListener('change', event => save(next => {
      const target = targetOf(select);
      let slot = next.slots.find(s => s.target === target);
      if (!slot) next.slots.push(slot = { target, a: null, b: null, saveType: null });
      slot[select.dataset.slot] = event.currentTarget.value || null;
      const first = poisons.find(f => f.uuid === slot.a);
      const second = poisons.find(f => f.uuid === slot.b);
      if (first && second && ![first.saveType, second.saveType].includes(slot.saveType)) slot.saveType = first.saveType;
    }));
  }

  panel.querySelector('[data-afl="slot-save"]')?.addEventListener('change', event => save(next => {
    const slot = next.slots.find(s => s.target === targetOf(event.currentTarget));
    if (!slot) return false;
    slot.saveType = event.currentTarget.value;
  }));

  for (const select of panel.querySelectorAll('[data-afl="add-pool"]')) {
    select.addEventListener('change', event => save(next => {
      const uuid = event.currentTarget.value;
      if (!uuid || available(next, uuid) <= 0) return false;
      const target = targetOf(select);
      const pool = next.pools.find(p => p.target === target && p.uuid === uuid);
      if (pool) pool.count += 1;
      else next.pools.push({ target, uuid, count: 1 });
    }));
  }

  for (const row of panel.querySelectorAll('.afl-row[data-uuid]')) {
    const target = targetOf(row);
    const uuid = row.dataset.uuid;
    const find = next => next.pools.find(p => p.target === target && p.uuid === uuid);
    row.querySelector('[data-afl="inc"]')?.addEventListener('click', () => save(next => {
      if (available(next, uuid) <= 0) return false;
      find(next).count += 1;
    }));
    row.querySelector('[data-afl="dec"]')?.addEventListener('click', () => save(next => {
      find(next).count -= 1;
    }));
    row.querySelector('[data-afl="make-double"]')?.addEventListener('click', async () => {
      const choice = await promptDoublePartner(actor, poisons, uuid, plan, target);
      if (!choice) return;
      await save(next => {
        const pool = find(next);
        if (pool) pool.count -= 1;
        const double = next.doubles.find(d => d.target === target && d.a === uuid && d.b === choice.partner && d.saveType === choice.saveType);
        if (double) double.count += 1;
        else next.doubles.push({ id: foundry.utils.randomID(), target, a: uuid, b: choice.partner, saveType: choice.saveType, count: 1 });
        if (available(next, uuid) < 0 || available(next, choice.partner) < 0) return false;
      });
    });
  }

  for (const row of panel.querySelectorAll('.afl-row[data-double-id]')) {
    const id = row.dataset.doubleId;
    const find = next => next.doubles.find(d => d.id === id);
    row.querySelector('[data-afl="double-inc"]')?.addEventListener('click', () => save(next => {
      const double = find(next);
      double.count += 1;
      if (available(next, double.a) < 0 || available(next, double.b) < 0) return false;
    }));
    row.querySelector('[data-afl="double-dec"]')?.addEventListener('click', () => save(next => {
      find(next).count -= 1;
    }));
  }
}

/** Pick the second poison (and the save, when the two differ) for a Double Poison. */
async function promptDoublePartner(actor, poisons, uuid, plan, target) {
  const i = game.i18n;
  const first = poisons.find(f => f.uuid === uuid);
  if (!first) return null;
  // The first poison's dose comes from this row; the partner needs a dose of its own.
  const next = JSON.parse(JSON.stringify(plan));
  const pool = next.pools.find(p => p.target === target && p.uuid === uuid);
  if (pool) pool.count -= 1;
  const unassigned = unassignedCounts(poisons, next);
  const partners = poisons.filter(formula =>
    (unassigned.get(formula.uuid) ?? 0) - (formula.uuid === uuid ? 1 : 0) > 0 &&
    !PoisonLoadoutService.doublePoisonProblem(actor, first, formula)
  );
  const firstProblem = PoisonLoadoutService.doublePoisonProblem(actor, first, first);
  if (firstProblem) {
    ui.notifications.warn(PoisonLoadoutService.describeProblem(firstProblem));
    return null;
  }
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
      </select>`,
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
    const firstData = { name: first.name, saveType: first.saveType };
    const secondData = { name: second.name, saveType: second.saveType };
    saveType = await WeaponCoatingService._chooseDoublePoisonSaveType(firstData, secondData);
    if (!saveType || saveType === 'cancel') return null;
  }
  return { partner, saveType };
}
