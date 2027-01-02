/**
 * Drawing a pet's icon from the game's own rig files.
 *
 * Current pets are in no atlas. Build 2561 replaced their Rive files with a format of the game's own:
 * `mcro/pets/<species>` holds a skeleton and its animations, `mcro/pets/<species>-p0` the sheet of
 * body parts it moves, and every pet builds on the shared `mcro/pets/pet-motion` rig. An icon is one
 * still frame, so this reads only what the resting pose needs: the first frame of a few clips, the
 * bones, and the parts hung on them. Shared by the sprite worker and the main-thread fallback.
 */
type Canvas = HTMLCanvasElement | OffscreenCanvas;
/** Where a slab of numbers sits in the file: its offset past the header, and how many it holds. */
type Slab = [offset: number, count: number];

interface Constraint {
  node: number; target: number; kind: 'T' | 'R' | 'S'; strength: number;
  factorX: number; factorY: number; axisX: boolean; axisY: boolean; offset: boolean; localSpace: boolean;
}

interface Attachment {
  node: number; bind: number[]; frames: [first: number, count: number];
  /** Filled by the game at run time (a hat, say), so always empty here. */
  slot?: string;
  maskOnly?: boolean; maskedBy?: number; frameChannel?: number; tintChannel?: number;
}

interface RigHeader {
  base?: string; width: number; height: number; originX: number; originY: number;
  pages: string[]; eagerCorePages?: number; nodeCount: number;
  constraints: Constraint[]; attachments: Attachment[];
  clips: Array<{ name: string; workStart: number; workEnd: number; tracks: Slab }>;
  parents: Slab; rest: Slab; extraRest: Slab; frames: Slab; tracks: Slab; keyFrame: Slab; keyValue: Slab;
}

interface Rig extends Omit<RigHeader, 'parents' | 'rest' | 'extraRest' | 'frames' | 'tracks' | 'keyFrame' | 'keyValue'> {
  parents: Int16Array; rest: Float32Array; extraRest: Float32Array; frames: Uint16Array;
  tracks: Uint32Array; keyFrame: Uint16Array; keyValue: Float32Array;
}

/** What differs between the worker and the page. */
export interface RigTools {
  createCanvas(width: number, height: number): Canvas;
  loadSheet(url: string): Promise<Canvas | null>;
  encode(canvas: Canvas): Promise<string>;
}

const MAGIC = 0x4f52434d;
/** What the game's state machine starts a pet in: resting, with its weather effects off. */
const RESTING_CLIPS = ['Pet_Idle', 'Fire_Off', 'Thunder_Off'];
const ICON_SCALE = 0.6;
/** Numbers per node: x, y, rotation, scaleX, scaleY, alpha. */
const POSE = 6;
/** Numbers per frame: page, x, y, width, height, offsetX, offsetY. */
const FRAME = 7;

export function parseRig(file: ArrayBuffer): Rig {
  const view = new DataView(file);
  if (view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== 1) throw new Error('Not a pet rig this version can read.');
  const length = view.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 12, length))) as RigHeader;
  const start = (12 + length + 3) & ~3;
  const slab = <T>(type: { new (buffer: ArrayBuffer): T; BYTES_PER_ELEMENT: number }, [offset, count]: Slab): T =>
    new type(file.slice(start + offset, start + offset + count * type.BYTES_PER_ELEMENT));
  return {
    ...header,
    parents: slab(Int16Array, header.parents),
    rest: slab(Float32Array, header.rest),
    extraRest: slab(Float32Array, header.extraRest),
    frames: slab(Uint16Array, header.frames),
    tracks: slab(Uint32Array, header.tracks),
    keyFrame: slab(Uint16Array, header.keyFrame),
    keyValue: slab(Float32Array, header.keyValue),
  };
}

/**
 * Every channel's resting value, laid out as the game does: the base's nodes, the pet's nodes, the
 * base's constraint strengths, the pet's, then the pet's extra channels.
 */
function restingPose(base: Rig, rig: Rig): Float32Array {
  const pose = new Float32Array([
    ...base.rest, ...rig.rest, ...[...base.constraints, ...rig.constraints].map(constraint => constraint.strength), ...rig.extraRest,
  ]);
  for (const name of RESTING_CLIPS) {
    for (const source of [base, rig]) {
      const clip = source.clips.find(candidate => candidate.name === name);
      if (!clip) continue;
      const start = clip.workEnd > clip.workStart ? clip.workStart : 0;
      for (let track = clip.tracks[0]; track < clip.tracks[0] + clip.tracks[1]; track++) {
        const [channel, first, count] = source.tracks.subarray(track * 3, track * 3 + 3);
        if (!count) continue;
        // The base numbers its constraints straight after its own nodes; the pet's nodes go between.
        const shift = source === base && channel >= base.nodeCount * POSE ? rig.nodeCount * POSE : 0;
        let key = first;
        while (key + 1 < first + count && source.keyFrame[key + 1] <= start) key++;
        pose[channel + shift] = source.keyValue[key];
      }
    }
  }
  return pose;
}

/** Each node's place on the artboard as a 2D matrix, and its alpha, worked out from parent to child. */
function placeNodes(base: Rig, rig: Rig, pose: Float32Array): { world: number[][]; alpha: number[] } {
  const parents = [...base.parents, ...rig.parents];
  const constraints = [...base.constraints, ...rig.constraints];
  const world: number[][] = [];
  const alpha: number[] = [];
  parents.forEach((parent, node) => {
    const [x, y, rotation, scaleX, scaleY, own] = pose.subarray(node * POSE, node * POSE + POSE);
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    const local = [cos * scaleX, sin * scaleX, -sin * scaleY, cos * scaleY, x, y];
    world.push(parent < 0 ? local : multiply(world[parent], local));
    alpha.push(parent < 0 ? own : alpha[parent] * own);
    constraints.forEach((constraint, index) => {
      if (constraint.node === node) constrain(constraint, pose[parents.length * POSE + index], pose, world);
    });
  });
  return { world, alpha };
}

function multiply(a: number[], b: number[]): number[] {
  return [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

/** A matrix as rotation, scale and skew, which is what a constraint acts on. */
function decompose([a, b, c, d]: number[]): { rotation: number; scaleX: number; scaleY: number; skew: number } {
  const scaleX = Math.hypot(a, b);
  return {
    rotation: Math.atan2(b, a), scaleX,
    scaleY: scaleX ? (a * d - c * b) / scaleX : 0,
    skew: Math.atan2(a * c + b * d, scaleX * scaleX),
  };
}

/** Pulls a node toward another's position, scale or rotation, by `strength`. */
function constrain(constraint: Constraint, strength: number, pose: Float32Array, world: number[][]): void {
  const { node, target, kind, offset, factorX, factorY } = constraint;
  const own = world[node];
  const goal = world[target];
  const rest = pose.subarray(node * POSE, node * POSE + POSE);
  const pullX = constraint.axisX ? strength : 0;
  const pullY = constraint.axisY ? strength : 0;
  if (kind === 'T') {
    own[4] += (goal[4] * factorX + (offset ? rest[0] : 0) - own[4]) * pullX;
    own[5] += (goal[5] * factorY + (offset ? rest[1] : 0) - own[5]) * pullY;
    return;
  }
  let { rotation, scaleX, scaleY, skew } = decompose(own);
  const aim = decompose(goal);
  if (kind === 'S') {
    const [aimX, aimY] = constraint.localSpace ? pose.subarray(target * POSE + 3, target * POSE + 5) : [aim.scaleX, aim.scaleY];
    scaleX += (aimX * factorX * (offset ? rest[3] : 1) - scaleX) * pullX;
    scaleY += (aimY * factorY * (offset ? rest[4] : 1) - scaleY) * pullY;
  } else {
    const turn = aim.rotation * factorX + (offset ? rest[2] : 0) - rotation;
    // The short way round.
    rotation += Math.atan2(Math.sin(turn), Math.cos(turn)) * pullX;
  }
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const a = cos * scaleX;
  const b = sin * scaleX;
  world[node] = [a, b, -sin * scaleY + a * skew, cos * scaleY + b * skew, own[4], own[5]];
}

function context2d(canvas: Canvas): CanvasRenderingContext2D {
  return canvas.getContext('2d') as CanvasRenderingContext2D;
}

/** The resting pet on a canvas the shape of its artboard. `pages` are its sheets, in the rig's order. */
function drawRig(base: Rig, rig: Rig, pages: Canvas[], tools: RigTools): Canvas {
  const pose = restingPose(base, rig);
  const { world, alpha } = placeNodes(base, rig, pose);
  const width = Math.round(rig.width * ICON_SCALE);
  const height = Math.round(rig.height * ICON_SCALE);
  const root = [ICON_SCALE, 0, 0, ICON_SCALE, rig.originX * width, rig.originY * height];

  /** A part's picture and where it goes in this pose, or null while it has nothing to show. */
  const place = (part: Attachment) => {
    const step = part.frameChannel === undefined ? 0 : Math.min(part.frames[1] - 1, Math.floor(pose[part.frameChannel] + 1e-4));
    if (part.slot !== undefined || step < 0) return null;
    const at = (part.frames[0] + step) * FRAME;
    const [page, x, y, w, h, offsetX, offsetY] = rig.frames.subarray(at, at + FRAME);
    const tint = part.tintChannel === undefined ? null : [...pose.subarray(part.tintChannel, part.tintChannel + 4)].map(value => Math.max(0, Math.min(1, value)));
    const opacity = alpha[part.node] * (tint?.[3] ?? 1);
    if (!w || !h || !pages[page] || (!part.maskOnly && opacity <= 0.001)) return null;
    const [a, b, c, d, e, f] = multiply(root, multiply(world[part.node], part.bind));
    const paint = (context: CanvasRenderingContext2D, strength: number) => {
      context.setTransform(a, b, c, d, e, f);
      context.globalAlpha = strength;
      context.imageSmoothingQuality = 'high';
      context.drawImage(pages[page], x, y, w, h, offsetX, offsetY, w, h);
    };
    return { opacity, tint, paint };
  };

  const output = tools.createCanvas(width, height);
  const context = context2d(output);
  for (const part of rig.attachments) {
    const placed = part.maskOnly ? null : place(part);
    if (!placed) continue;
    const mask = part.maskedBy === undefined ? null : place(rig.attachments[part.maskedBy]);
    if (part.maskedBy !== undefined && !mask) continue;
    if (!mask && !placed.tint) { placed.paint(context, placed.opacity); continue; }
    // Coloured and cut to its mask on a canvas of its own first.
    const layer = tools.createCanvas(width, height);
    const layerContext = context2d(layer);
    placed.paint(layerContext, 1);
    if (placed.tint) {
      layerContext.resetTransform();
      layerContext.globalCompositeOperation = 'multiply';
      layerContext.fillStyle = `rgb(${placed.tint.slice(0, 3).map(value => Math.round(value * 255)).join(' ')})`;
      layerContext.fillRect(0, 0, width, height);
      layerContext.globalCompositeOperation = 'destination-in';
      placed.paint(layerContext, 1);
    }
    layerContext.globalCompositeOperation = 'destination-in';
    mask?.paint(layerContext, 1);
    context.resetTransform();
    context.globalAlpha = placed.opacity;
    context.drawImage(layer, 0, 0);
  }
  return output;
}

/** Crops a drawn pet to its opaque pixels, padded and centred on a square; null if it is blank. */
function trimToContent(source: Canvas, tools: RigTools): Canvas | null {
  const { width, height } = source;
  const pixels = context2d(source).getImageData(0, 0, width, height).data;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] < 8) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const padding = Math.max(4, Math.ceil(Math.max(w, h) * 0.06));
  const size = Math.max(w, h) + padding * 2;
  const output = tools.createCanvas(size, size);
  context2d(output).drawImage(source, minX, minY, w, h, (size - w) / 2, (size - h) / 2, w, h);
  return output;
}

async function loadRig(url: string | undefined): Promise<Rig> {
  if (!url) throw new Error('The game lists no such pet rig.');
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return parseRig(await response.arrayBuffer());
}

/**
 * Each species' icon as a data url. `files` is every pet file the game lists, by its alias. Pets are
 * drawn a few at a time: this runs while the game is still downloading its own assets. One that
 * fails is left out, and the first reason is returned with the rest.
 */
export async function drawPets(species: string[], files: Record<string, string>, tools: RigTools): Promise<{ pets: Array<[species: string, image: string]>; error: string | null }> {
  const pets: Array<[string, string]> = [];
  const queue = [...species];
  const bases = new Map<string, Promise<Rig>>();
  let error: string | null = null;
  const lane = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      try {
        const rig = await loadRig(files[`mcro/pets/${name}`]);
        const baseName = rig.base ?? '';
        if (!bases.has(baseName)) bases.set(baseName, loadRig(files[baseName]));
        const base = await bases.get(baseName)!;
        // Later pages hold only weather effects, which an icon leaves off.
        const pages = await Promise.all(rig.pages.slice(0, rig.eagerCorePages).map(page => tools.loadSheet(files[page])));
        if (pages.some(page => !page)) throw new Error('A pet sheet could not be downloaded or read.');
        const icon = trimToContent(drawRig(base, rig, pages as Canvas[], tools), tools);
        if (!icon) throw new Error('The pet drew blank.');
        pets.push([name, await tools.encode(icon)]);
      } catch (reason) {
        error ??= `${name}: ${reason instanceof Error ? reason.message : String(reason)}`;
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, lane));
  return { pets, error };
}
