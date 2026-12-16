import { initCatalogCapture } from './game-catalogs.js';
import { initCompanion } from './companion.js';
import { initAbilitySilencer } from './features/ability-silencer.js';
import { initLevelUpSilencer } from './features/levelup-silencer.js';
import { initGardenOverview } from './features/garden-overview.js';
import { initGardenPlanner } from './features/garden-planner.js';
import { initFishing } from './features/fishing.js';
import { initGardenDefence } from './features/garden-defence.js';
import { initPlantDragMove } from './features/plant-drag-move.js';
import { initPlanterPotSelection } from './features/planter-pot-selection.js';
import { initCropCleanserHelper } from './features/crop-cleanser-helper.js';
import { initFarmManager } from './features/farm-manager.js';
import { initJournalLogger } from './features/journal-logger.js';
import { initPreserveAll } from './features/preserve-all.js';
import { installPetSpriteLoader } from './pet-sprites-injector.js';
import { feature } from './config.js';
import { exposeAddonApi } from './addon-api.js';
import { initSky } from './features/sky.js';
import { initUsagePing } from './usage-ping.js';
import { installDocumentReopenGuard, recordingListeners } from './document-reopen.js';

/**
 * In the Discord activity the game now loads itself a second time, into a same-origin iframe marked
 * with `mc_shell_frame`, and the outer page is only a wrapper around it. The userscript matches both,
 * and the wrapper has no room connection, so a copy running there drew its launchers over the game
 * with no data behind them. This mirrors the game's own test for which frame is the real one.
 */
function isGameFrame(): boolean {
  try { return !location.hostname.includes('discord') || new URLSearchParams(location.search).has('mc_shell_frame'); }
  catch { return true; }
}

if (isGameFrame()) {
  // Before anything adds a listener, so a page that reopens its document can have them back.
  installDocumentReopenGuard();
  recordingListeners(() => {
    // First, so the game's own catalogs are seen before it finishes starting up.
    initCatalogCapture();
    initCompanion();
    initAbilitySilencer();
    initLevelUpSilencer();
    installPetSpriteLoader();

    if (feature('overview')) initGardenOverview();
    initPlantDragMove();
    initPlanterPotSelection();
    initCropCleanserHelper();
    initJournalLogger();
    initFarmManager();
    initGardenPlanner();
    initSky();
    initFishing();
    initGardenDefence();
    initPreserveAll();
    initUsagePing();
  });

  // Last, so an add-on userscript only ever sees a companion that has finished starting up.
  exposeAddonApi();
}
