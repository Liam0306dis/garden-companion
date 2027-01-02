/**
 * Replacing the draw and update methods of the game's engine systems.
 *
 * Build 2561 made the engine keep its own list of each system's frame methods, taken when the system
 * is registered, so assigning a new `system.draw` after that is never called. Each system is therefore
 * given a stand-in for those methods as it is registered, before the engine takes them, and the
 * stand-in runs whatever the method is currently set to here.
 */
type System = Record<string, any>;
type Method = (...args: any[]) => unknown;

const METHODS = '__gardenCompanionMethods';
const FRAME_METHODS = ['draw', 'update', 'lateDraw'];

/** Called as the engine registers a system, which is the last moment its methods can be swapped. */
export function prepareSystem(system: System): void {
  if (system[METHODS]) return;
  const methods: Record<string, Method> = {};
  for (const name of FRAME_METHODS) {
    if (typeof system[name] !== 'function') continue;
    methods[name] = system[name];
    system[name] = function(this: unknown, ...args: unknown[]) { return methods[name].apply(this, args); };
  }
  system[METHODS] = methods;
}

/** What a system's method currently runs. Use with setSystemMethod, never `system[name]` directly. */
export function systemMethod(system: System, name: string): Method | undefined {
  const method = system[METHODS]?.[name] ?? system[name];
  return typeof method === 'function' ? method : undefined;
}

export function setSystemMethod(system: System, name: string, method: Method): void {
  if (system[METHODS]?.[name]) system[METHODS][name] = method;
  else system[name] = method;
}
