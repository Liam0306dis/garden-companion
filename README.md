# Garden Companion

Garden Companion is a public userscript for Magic Garden. It adds information,
alerts, room browsing, pet team shortcuts, and deliberate click or keypress
actions. It does not perform unattended gameplay.

## Features

- Detailed garden overview with growth, value, mutation progress, granter estimates, plant focus, tracked species, keybind, and completion alarms
- Pet team creation, editing, deletion, activation, per-team keybinds, and next or previous team cycling using the games native teams, with a full-window pet chooser showing sprites, abilities, and locations, plus letter, icon, and pet emblems saved to the games own team UI
- Active pet dashboard with game sprites, hunger bars, combined ability effects, proc chances, estimated time until maximum strength, and XP potions required to reach it
- Pet ability history with selectable tracking filters and a search box, keeping up to 100 records per ability
- Per-ability pet notification and sound silencing
- Journal tab showing every plant and pet on one screen with the variants you have logged, plants grouped by rarity and pets grouped by the egg they hatch from, with first-found dates, search, and a filter for what is still missing
- Joinable public room browser for rooms with four or five players, showing each players Discord profile picture
- Calculators tab with dust, crop value, granter, and food estimates driven by your own pets, eggs, and garden data
- Bad Luck tab with Pets, Plants, and Capsules views showing how close every egg, crop, and capsule is to its guaranteed outcome, read from the game, plus your hatch tally per egg against the listed odds
- Searchable shop alarms grouped into Seeds, Spooky, Amber, Dawn, Thunder, Snow, Rain, Eggs, Tools, and Decor tabs
- Shop alarm item icons, explicit Buy all and Stop buttons, persistent siren audio, and queued alerts when several items trigger together, firing whenever a shop restocks rather than only when an item reappears
- Weather alarms for each weather and for night, with the time left counted down
- Crop values and pet-adjusted crop or egg growth estimates (Turtle-Timer)
- Pet food buttons docked beside the games own pet panel, one per active pet, with per-species preferred foods, held produce counts on each food icon, one-click feeding, and automatic hiding while a pet card is open
- Crop Protection tab that blocks harvests on protected crops, chosen by mutation, maximum size, or species, with a padlock shown on the game's own crop card
- Produce locks docked above the open inventory: right-click a species to lock or unlock every crop of it
- Preserve All button at the preservation station that preserves every ready slot on the held plant, showing the total coin cost before you commit
- Crop Cleanser helper for finding mature crops by mutation and cleansing individual slots
- Optional auto-store moving seeds into the Seed Silo, decor into the Decor Shed, and tools into the Tool Shack, only where the storage already holds a matching stack; anything pinned in the Tool Pouch stays in your bag
- Journal logger listing the crops and pets you could log and have not yet, each logged with a click and no Camera
- Lighting tab for your own screen: lock the weather or time of day, and adjust night strength, glow, and colours
- Pumpkin carving import from a picture
- Fishing and Garden Defence minigames drawn over your own garden
- Optional throw animation when pets are swapped
- Layout planner for arranging plants and decor on your own tiles, with mutations, crop sizes, and saved layouts
- Celestial layout guide for arranging Moonbinder, Dawnbinder, Dawnbreaker, and Starweaver plants on either farm side, with game-rendered plant overlays, Amberbound, Dawnbound, or combined coverage, and live red or green placement feedback
- Farm Manager window with a top-down map of your garden for moving plants by drag and drop, potting them into your inventory, and planting potted plants or seeds from your inventory or Seed Silo
- Plant drag movement by holding, dragging, and releasing a plant, consumes planter pot on each successful move
- Optional selection keeper prevents a manually used Planter Pot from switching to the picked-up plant
- Instant harvest - Spacebar triggers instant harvest for mature Gold or Rainbow crops (Default OFF)
- Configurable global keybinds for Garden Companion, Garden Overview, the layout planner, Farm Manager, weather station, seed, egg, and tool shops
- Draggable UTC lunar-event countdown that remembers its position, with a settings button and WebSocket health indicator
- Configurable background operation and automatic game-update refresh
- Species, pets, eggs, and mutations added by the game are picked up from the running client, so new content appears without waiting for a script update
- One options panel for feature toggles, interface shortcuts, pet tools, alerts, rooms, and tracking

## Install

From a fresh clone, run:

```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
```

The build reads the game's catalogs out of a captured copy of the game's own
client bundle in `bundles/`. Every build first asks the game for its current
version and pulls the live bundle when it is newer than the newest capture (or
when there is none, as in a fresh clone). If the game can't be reached, the
newest capture is used as it is; `npm.cmd run build -- --offline` skips the
check. The captures are the game's code, so they are gitignored and never
published.

Two drift checks compare the script against a captured bundle, and `npm test`
runs both:

- `npm.cmd run check-bundle` (or `check-bundle.bat`) pulls a fresh capture and
  checks that every command the script sends is still sent the same way
  (wrapped or bare), that the command envelope and weather forecast fields are
  unchanged, and that the catalogs can still be read. Add
  `-- --dir bundles\bundle-<version>-<date>` to check an existing capture offline.
- `npm.cmd run check-atoms` (or `check-atoms.bat`) checks that every game atom
  the script hooks is still defined in the newest capture.

Then install `dist/garden-companion.user.js` in Tampermonkey or another
compatible userscript manager. The compiled distribution file is JavaScript;
all maintained implementation code in `src/` is TypeScript.

The update indicator checks the published userscript version and becomes
clickable when a newer build is available. The published raw URL must exist at
the location declared in the userscript metadata before this can work.

Game client updates are detected from WebSocket close code 4710 or the game's
update dialog. Automatic refresh waits five seconds and can be disabled in the
options. Background mode keeps the game-visible state active and starts a
near-silent audio context after the first user interaction. It can also be
disabled, with changes taking effect after a reload.

Plant drag movement, Planter Pot selection, crop and egg estimates, and instant harvest can be enabled
or disabled without reloading. Background mode changes apply after a reload.
When recording a keybind, press Escape to clear it. Assigning an existing key
to a new action clears its previous assignment.

The build extracts the game catalogs from the newest captured game bundle and
bundles the project into one userscript with esbuild. The sprite pipeline's
Basis texture transcoder JS is bundled from npm; its wasm and the Rive runtimes
are fetched from unpkg only when sprites need building, pinned to exact
versions (the wasm also to the hash of the installed npm copy), and kept in
IndexedDB afterwards.

The shared game-state and command models are declared in `src/types.ts`, and
the complete source tree is checked by TypeScript before release builds.

## Safety model

Commands that change game state are only sent from a visible button, a configured
keybind, the drag gesture, or the instant-harvest keypress. Two options, both off
by default, send commands of their own: auto-store moves matching items from your
inventory into storage, and the Planter Pot keeper selects the pot again after you
pick up a plant with it.

Garden Companion does not automatically purchase shop items. A shop alarm only
sends purchase requests after the user presses its Buy all button.

## Network use

Once a day the script sends your player id and the script version to
`stats.liammg.workers.dev`, so the number of people using it can be counted.
Nothing else is included. The sprite libraries are fetched from
`unpkg.com` at fixed versions. The Rooms tab reads its room list from the public
AriesMod API at `ariesmod-api.ariedam.fr`, and the update indicator reads the
published userscript to compare versions.
