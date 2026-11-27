describe('Prima Materia and Mythic Powerful Alchemy (Magnum Opus homebrew)', () => {
  function buildAffliction(currentStage, { primaMateria = true } = {}) {
    const stages = [
      { number: 1, duration: { value: 1, unit: 'round', isDice: false }, damage: [], conditions: [], weakness: [] },
      { number: 2, duration: { value: 1, unit: 'round', isDice: false }, damage: [], conditions: [], weakness: [] },
    ];
    return {
      id: 'affliction-1',
      name: 'Prima Materia Poison',
      type: 'poison',
      level: 5,
      traits: ['poison'],
      currentStage,
      needsInitialSave: false,
      isVirulent: false,
      stages,
      ...(primaMateria && {
        hasPrimaMateria: true,
        maxDuration: null,
        stageZero: { number: 0, effects: '', duration: { ...stages[0].duration }, damage: [], conditions: [], weakness: [] },
      }),
    };
  }

  async function setup(affliction) {
    jest.resetModules();
    global.foundry = {
      applications: { api: { ApplicationV2: class {}, HandlebarsApplicationMixin: Base => Base } },
    };
    const token = {
      id: 'token-1',
      name: 'Test Token',
      actor: { id: 'actor-1', name: 'Test Actor', type: 'character', itemTypes: { effect: [] } },
      document: { actorLink: true, texture: {} },
      _affliction: affliction,
    };
    global.canvas = { tokens: { get: jest.fn(() => token), controlled: [], placeables: [token] } };
    global.Hooks = { on: jest.fn(), once: jest.fn() };
    game.combat = null;
    game.time = { worldTime: 0 };
    game.user.isGM = true;
    game.i18n.localize = jest.fn(key => key);
    game.i18n.format = jest.fn(key => key);
    ui.notifications.info = jest.fn();
    ui.notifications.warn = jest.fn();
    ui.notifications.error = jest.fn();

    const { AfflictionManager } = await import('../scripts/managers/AfflictionManager.js');
    const { AfflictionService } = await import('../scripts/services/AfflictionService.js');
    const AfflictionStore = await import('../scripts/stores/AfflictionStore.js');
    const { AfflictionChatService } = await import('../scripts/services/AfflictionChatService.js');

    jest.spyOn(AfflictionStore, 'getAffliction').mockImplementation(() => token._affliction);
    jest.spyOn(AfflictionStore, 'updateAffliction').mockImplementation(async (_token, _id, updates) => {
      token._affliction = { ...token._affliction, ...updates };
    });
    const removeSpy = jest.spyOn(AfflictionStore, 'removeAffliction').mockImplementation(async () => {
      token._affliction = null;
    });
    jest.spyOn(AfflictionService, 'applyStageEffects').mockResolvedValue(undefined);
    jest.spyOn(AfflictionService, 'removeStageEffects').mockResolvedValue(undefined);
    jest.spyOn(AfflictionChatService, 'postStageChange').mockResolvedValue(undefined);

    return { token, AfflictionManager, AfflictionService, removeSpy };
  }

  async function regress(AfflictionManager) {
    const button = document.createElement('button');
    button.dataset.tokenId = 'token-1';
    button.dataset.afflictionId = 'affliction-1';
    const app = { playerCoatingOnly: false, render: jest.fn() };
    await AfflictionManager.regressStage.call(app, null, button);
  }

  afterEach(() => {
    jest.restoreAllMocks();
    delete global.canvas;
    delete global.foundry;
    delete global.Hooks;
  });

  test('parses Prima Materia and the Mythic Powerful Alchemy DC from item card addendums', async () => {
    const { AfflictionParser } = await import('../scripts/services/AfflictionParser.js');
    const html = `
      <div class="addendum"><h4>Prima Materia</h4><p>...</p></div>
      <div class="addendum"><h4>Mythic Powerful Alchemy</h4><p>The DC is DC 41.</p></div>`;

    expect(AfflictionParser.parseAddendums(html)).toEqual({ hasPrimaMateria: true, mythicDC: 41 });
    expect(AfflictionParser.parseAddendums('<p>No addendums</p>')).toEqual({ hasPrimaMateria: false, mythicDC: null });
  });

  test('stage 0 uses the Prima Materia stage data', async () => {
    const { AfflictionManager } = await setup(buildAffliction(0));

    expect(AfflictionManager._getCurrentStageData(buildAffliction(0))).toEqual(buildAffliction(0).stageZero);
    expect(AfflictionManager._getCurrentStageData(buildAffliction(0, { primaMateria: false }))).toBeUndefined();
  });

  test('manual regression from stage 1 reaches stage 0 and keeps the affliction', async () => {
    const { token, AfflictionManager, removeSpy } = await setup(buildAffliction(1));

    await regress(AfflictionManager);

    expect(token._affliction.currentStage).toBe(0);
    expect(removeSpy).not.toHaveBeenCalled();
  });

  test('manual regression stops at stage 1 without Prima Materia', async () => {
    const { token, AfflictionManager } = await setup(buildAffliction(1, { primaMateria: false }));

    await regress(AfflictionManager);

    expect(token._affliction.currentStage).toBe(1);
    expect(ui.notifications.info).toHaveBeenCalledWith('PF2E_AFFLICTIONER.MANAGER.AT_STAGE_ONE');
  });

  test('a successful save at stage 1 drops to stage 0 instead of curing', async () => {
    const { token, AfflictionService, removeSpy } = await setup(buildAffliction(1));

    await AfflictionService._applyStageChange(token, token._affliction, 0, { actor: token.actor });

    expect(token._affliction.currentStage).toBe(0);
    expect(token._affliction.nextSaveTimestamp).toBe(6);
    expect(removeSpy).not.toHaveBeenCalled();
  });

  test('without Prima Materia, reaching stage 0 still cures the affliction', async () => {
    const { token, AfflictionService, removeSpy } = await setup(buildAffliction(1, { primaMateria: false }));
    const { VisualService } = await import('../scripts/services/VisualService.js');
    jest.spyOn(VisualService, 'removeAfflictionIndicator').mockResolvedValue(undefined);

    await AfflictionService._applyStageChange(token, token._affliction, 0, { actor: token.actor });

    expect(removeSpy).toHaveBeenCalled();
  });
});
