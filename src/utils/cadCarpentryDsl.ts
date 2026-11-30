import * as THREE from 'three';
import {
  AIAssemblyStep,
  AIParamSpec,
  JigsawCut,
  Part,
  PartGroup,
  StockProfile,
} from '../types/woodcraft';
import { getStockById, STOCK_LIBRARY } from '../data/stockLibrary';
import {
  computeBisectingMiterJoint,
  computeFloorFlushMiter,
  getPartQuaternion,
  getPartWorldBounds,
  radToDeg,
  WorldBounds,
} from './geometryAndEngineering';

export type Vec3Tuple = [number, number, number];

export interface PartHandle {
  id: string;
  name: string;
  part: Part;
  bounds: WorldBounds;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  centerX: number;
  centerY: number;
  centerZ: number;
  topY: number;
  bottomY: number;
  /** World-space point inside/on this part's AABB: nx, ny, nz in [-1..1] */
  point: (nx?: number, ny?: number, nz?: number) => Vec3Tuple;
  /** Internal vector metadata for exact geometric mirroring */
  _meta?: {
    kind: 'vector' | 'sheet' | 'post';
    from?: Vec3Tuple;
    to?: Vec3Tuple;
    mode?: 'flat' | 'edge';
    upHint?: Vec3Tuple;
    plane?: 'XZ' | 'XY' | 'YZ';
  };
}

export interface CompiledCadPlan {
  parts: Part[];
  groups: PartGroup[];
  paramSpecs: AIParamSpec[];
  resolvedParams: Record<string, number>;
  assemblySteps: AIAssemblyStep[];
}

const GROUP_PALETTE = [
  '#d97706',
  '#059669',
  '#0284c7',
  '#7c3aed',
  '#e11d48',
  '#0d9488',
  '#ea580c',
  '#4f46e5',
];

const MAX_PARTS_GUARD = 400;

function round1(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10) / 10;
}

function normEulerDeg(rad: number): number {
  let d = round1(radToDeg(rad));
  d = ((d % 360) + 360) % 360;
  for (const c of [0, 90, 180, 270, 360]) {
    if (Math.abs(d - c) < 0.15) return c === 360 ? 0 : c;
  }
  return d;
}

/**
 * Resolves exact or slightly fuzzy stock IDs written by LLMs to valid `STOCK_LIBRARY` entries.
 */
export function resolveSmartStock(rawId: string): StockProfile {
  const clean = String(rawId || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
  const exact = STOCK_LIBRARY.find((s) => s.id === clean);
  if (exact) return exact;

  if (clean.includes('chain') || clean.includes('שרשרת'))
    return getStockById('hw-chain-steel');
  if (clean.includes('rope') || clean.includes('חבל'))
    return getStockById('hw-rope-hemp');
  if (clean.includes('rod') || clean.includes('מוט') || clean.includes('pipe'))
    return getStockById('hw-rod-metal');
  if (clean.includes('caster') || clean.includes('גלגל'))
    return getStockById('hw-caster-75');
  if (clean.includes('hinge') || clean.includes('ציר'))
    return getStockById('hw-hinge-piano');
  if (clean.includes('bracket') || clean.includes('זווית'))
    return getStockById('hw-bracket-90');
  if (clean.includes('foot') || clean.includes('level'))
    return getStockById('hw-foot-leveler');

  if (clean.includes('birch-12') || clean.includes('12'))
    return getStockById('sheet-birch-12');
  if (clean.includes('birch-21') || clean.includes('21'))
    return getStockById('sheet-birch-21');
  if (clean.includes('birch')) return getStockById('sheet-birch-17');
  if (clean.includes('okoume') || clean.includes('plywood'))
    return getStockById('sheet-okoume-17');
  if (clean.includes('mdf')) return getStockById('sheet-mdf-17');
  if (clean.includes('28') || clean.includes('butcher'))
    return getStockById('sheet-pine-28');

  if (clean.includes('ipe')) return getStockById('ipe-2x14');
  if (clean.includes('oak') && clean.includes('2x10'))
    return getStockById('oak-2x10');
  if (clean.includes('oak')) return getStockById('oak-5x10');
  if (clean.includes('10x10')) return getStockById('pine-10x10');
  if (clean.includes('5x20')) return getStockById('pine-5x20');
  if (clean.includes('5x15')) return getStockById('pine-5x15');
  if (clean.includes('5x5')) return getStockById('pine-5x5');
  if (clean.includes('2.5x10') || clean.includes('2x10') || clean.includes('slat'))
    return getStockById('pine-2.5x10');

  return getStockById('pine-5x10');
}

function makeBasePart(
  partial: Partial<Part> & {
    id: string;
    name: string;
    stockId: string;
    dimensions: { length: number; width: number; thickness: number };
    position: Vec3Tuple;
  }
): Part {
  const stock = getStockById(partial.stockId);
  return {
    rotation: [0, 0, 0],
    pivot: { x: 0, y: 0, z: 0 },
    miterLengthMode: 'outer',
    allowRotationInCut: !stock.hasGrain,
    miterStart: { enabled: false, angle: 45, axis: 'z' },
    miterEnd: { enabled: false, angle: 45, axis: 'z' },
    pocketHoles: {
      enabled: false,
      ends: 'both',
      face: 'bottom',
      holesPerEdge: 2,
    },
    dadoNotches: [],
    jigsawCuts: [],
    groupId: null,
    visible: true,
    locked: false,
    ...partial,
  };
}

function computeBasisEuler(
  from: Vec3Tuple,
  to: Vec3Tuple,
  mode: 'flat' | 'edge',
  upHint?: Vec3Tuple
): {
  length: number;
  center: Vec3Tuple;
  rotation: Vec3Tuple;
  uX: THREE.Vector3;
  uY: THREE.Vector3;
  uZ: THREE.Vector3;
} {
  const p1 = new THREE.Vector3(...from);
  const p2 = new THREE.Vector3(...to);
  const delta = p2.clone().sub(p1);
  const rawLen = delta.length();
  const length = Math.max(30, round1(rawLen));
  const centerVec = p1.clone().add(p2).multiplyScalar(0.5);

  const uX =
    rawLen > 1e-3 ? delta.clone().normalize() : new THREE.Vector3(1, 0, 0);

  let refUp = upHint
    ? new THREE.Vector3(...upHint).normalize()
    : Math.abs(uX.y) > 0.94
    ? new THREE.Vector3(0, 0, 1)
    : new THREE.Vector3(0, 1, 0);

  if (Math.abs(uX.dot(refUp)) > 0.96) {
    refUp =
      Math.abs(uX.z) < 0.9
        ? new THREE.Vector3(0, 0, 1)
        : new THREE.Vector3(1, 0, 0);
  }

  let uY: THREE.Vector3;
  let uZ: THREE.Vector3;

  if (mode === 'edge') {
    // Wide face (local Z = width) stands in the plane spanned by (uX, refUp)
    uY = new THREE.Vector3().crossVectors(refUp, uX).normalize();
    uZ = new THREE.Vector3().crossVectors(uX, uY).normalize();
  } else {
    // Thin face (local Y = thickness) points toward refUp
    uZ = new THREE.Vector3().crossVectors(uX, refUp).normalize();
    uY = new THREE.Vector3().crossVectors(uZ, uX).normalize();
  }

  const mat = new THREE.Matrix4().makeBasis(uX, uY, uZ);
  const euler = new THREE.Euler().setFromRotationMatrix(mat, 'XYZ');

  return {
    length,
    center: [round1(centerVec.x), round1(centerVec.y), round1(centerVec.z)],
    rotation: [
      normEulerDeg(euler.x),
      normEulerDeg(euler.y),
      normEulerDeg(euler.z),
    ],
    uX,
    uY,
    uZ,
  };
}

function wrapHandle(
  part: Part,
  meta?: PartHandle['_meta']
): PartHandle {
  const refresh = (): WorldBounds => getPartWorldBounds(part);
  const b0 = refresh();

  const handle: PartHandle = {
    id: part.id,
    name: part.name,
    part,
    bounds: b0,
    minX: b0.min[0],
    maxX: b0.max[0],
    minY: b0.min[1],
    maxY: b0.max[1],
    minZ: b0.min[2],
    maxZ: b0.max[2],
    centerX: b0.center[0],
    centerY: b0.center[1],
    centerZ: b0.center[2],
    topY: b0.max[1],
    bottomY: b0.min[1],
    point: (nx = 0, ny = 0, nz = 0): Vec3Tuple => {
      const b = refresh();
      return [
        round1(b.center[0] + (nx * b.size[0]) / 2),
        round1(b.center[1] + (ny * b.size[1]) / 2),
        round1(b.center[2] + (nz * b.size[2]) / 2),
      ];
    },
    _meta: meta,
  };
  return handle;
}

function syncHandleBounds(h: PartHandle): void {
  const b = getPartWorldBounds(h.part);
  h.bounds = b;
  h.minX = b.min[0];
  h.maxX = b.max[0];
  h.minY = b.min[1];
  h.maxY = b.max[1];
  h.minZ = b.min[2];
  h.maxZ = b.max[2];
  h.centerX = b.center[0];
  h.centerY = b.center[1];
  h.centerZ = b.center[2];
  h.topY = b.max[1];
  h.bottomY = b.min[1];
}

function extractHandles(input: any): PartHandle[] {
  if (!input) return [];
  if (Array.isArray(input)) {
    const out: PartHandle[] = [];
    for (const item of input) {
      out.push(...extractHandles(item));
    }
    return out;
  }
  if (typeof input === 'object' && input.part && typeof input.id === 'string') {
    return [input as PartHandle];
  }
  if (typeof input === 'object' && Array.isArray(input.parts)) {
    return extractHandles(input.parts);
  }
  return [];
}

/**
 * Strips markdown code fences or `function build(cad)` wrappers if the LLM included them,
 * returning an executable function body that interacts with `cad`.
 */
function normalizeDslSource(rawCode: string): string {
  let code = String(rawCode || '').trim();
  code = code
    .replace(/^```(?:javascript|typescript|js|ts)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  // If the LLM defined `function build(cad, params) { ... }` without calling it, invoke it automatically
  if (/function\s+build\s*\(/.test(code) && !/build\s*\(\s*cad/.test(code.slice(-120))) {
    code += '\n;if (typeof build === "function") { build(cad, cad.params); }';
  }
  return code;
}

/**
 * Executes a `cad.*` procedural carpentry script in a deterministic, side-effect-free sandbox
 * and compiles it into `Part[]`, `PartGroup[]`, `AIParamSpec[]`, and `AIAssemblyStep[]`.
 */
export function compileCadScript(
  dslCode: string,
  overrideParams: Record<string, number> = {}
): CompiledCadPlan {
  const parts: Part[] = [];
  const handlesById = new Map<string, PartHandle>();
  const groups: PartGroup[] = [];
  const paramSpecs: AIParamSpec[] = [];
  const resolvedParams: Record<string, number> = { ...overrideParams };
  const explicitSteps: AIAssemblyStep[] = [];

  let partSeq = 1;
  let groupSeq = 1;
  let activeGroupId: string | null = null;

  const registerPart = (part: Part, meta?: PartHandle['_meta']): PartHandle => {
    if (parts.length >= MAX_PARTS_GUARD) {
      throw new Error(
        `חריגה ממגבלת חלקים מקסימלית (${MAX_PARTS_GUARD}). בדוק שאין לולאה אינסופית בסקריפט.`
      );
    }
    // Sanitize numeric fields against NaN / Infinity
    for (let i = 0; i < 3; i++) {
      if (!Number.isFinite(part.position[i])) part.position[i] = 0;
      if (!Number.isFinite(part.rotation[i])) part.rotation[i] = 0;
    }
    part.dimensions.length = Math.max(20, round1(part.dimensions.length || 100));
    part.dimensions.width = Math.max(10, round1(part.dimensions.width || 45));
    part.dimensions.thickness = Math.max(6, round1(part.dimensions.thickness || 18));

    if (!part.groupId && activeGroupId) {
      part.groupId = activeGroupId;
    }

    parts.push(part);
    const handle = wrapHandle(part, meta);
    handlesById.set(part.id, handle);
    return handle;
  };

  const ensureDefaultGroup = (): string => {
    if (activeGroupId) return activeGroupId;
    if (groups.length > 0) return groups[0].id;
    const gid = `grp-${groupSeq++}`;
    groups.push({
      id: gid,
      name: 'שלד ומסגרת ראשית',
      color: GROUP_PALETTE[0],
      visible: true,
      locked: false,
      collapsed: false,
    });
    activeGroupId = gid;
    return gid;
  };

  const cad = {
    params: resolvedParams,

    /**
     * Declares an interactive parametric slider and returns its active numeric value.
     */
    param(
      key: string,
      labelHe: string,
      defaultValue: number,
      min: number,
      max: number,
      step = 10,
      unit: 'mm' | 'cm' | 'deg' | 'qty' = 'mm'
    ): number {
      const safeMin = Math.min(min, max);
      const safeMax = Math.max(min, max);
      const existingIdx = paramSpecs.findIndex((p) => p.key === key);
      const spec: AIParamSpec = {
        key,
        labelHe: labelHe || key,
        unit,
        min: safeMin,
        max: safeMax,
        step: step > 0 ? step : 1,
        defaultValue: Math.max(safeMin, Math.min(safeMax, defaultValue)),
      };
      if (existingIdx === -1) {
        paramSpecs.push(spec);
      }
      const rawVal =
        overrideParams[key] !== undefined
          ? Number(overrideParams[key])
          : spec.defaultValue;
      const clamped = Math.max(
        safeMin,
        Math.min(safeMax, Number.isFinite(rawVal) ? rawVal : spec.defaultValue)
      );
      resolvedParams[key] = clamped;
      return clamped;
    },

    /**
     * Returns exact commercial dimensions (mm) for a stock profile so scripts never guess nominal vs actual thickness.
     */
    stock(stockId: string) {
      const s = resolveSmartStock(stockId);
      return {
        id: s.id,
        name: s.name,
        category: s.category,
        thickness: s.thickness,
        width: s.width,
        maxLength: Math.max(...s.stockLengths, 2440),
        sheetLength: s.sheetSize?.length ?? 2440,
        sheetWidth: s.sheetSize?.width ?? 1220,
      };
    },

    /**
     * Creates a named `PartGroup` (`תת-מכלול`). Can be used either with a callback `cad.group('בסיס', () => { ... })`
     * or imperatively `const g = cad.group('בסיס')`.
     */
    group(
      nameHe: string,
      colorOrFn?: string | (() => void),
      maybeFn?: () => void
    ) {
      const gid = `grp-${groupSeq}`;
      const color =
        typeof colorOrFn === 'string' && colorOrFn.startsWith('#')
          ? colorOrFn
          : GROUP_PALETTE[(groupSeq - 1) % GROUP_PALETTE.length];
      groupSeq++;

      const grpObj: PartGroup = {
        id: gid,
        name: nameHe || `מכלול ${groupSeq - 1}`,
        color,
        visible: true,
        locked: false,
        collapsed: false,
      };
      groups.push(grpObj);

      const fn = typeof colorOrFn === 'function' ? colorOrFn : maybeFn;
      const createdBefore = parts.length;
      if (fn) {
        const prevGroup = activeGroupId;
        activeGroupId = gid;
        try {
          fn();
        } finally {
          activeGroupId = prevGroup;
        }
      } else {
        activeGroupId = gid;
      }

      const groupHandles = parts
        .slice(createdBefore)
        .filter((p) => p.groupId === gid)
        .map((p) => handlesById.get(p.id)!)
        .filter(Boolean);

      return {
        id: gid,
        name: grpObj.name,
        parts: groupHandles,
      };
    },

    /**
     * Vertical column/leg standing from `y0` (default 0) up to `y0 + height`.
     * `insetX` / `insetZ`: if `-1`, aligns outer face at `x` (extending toward `+x`); if `+1`, aligns outer face at `x` (extending toward `-x`); `0` centers on `x`.
     */
    post(
      nameHe: string,
      stockId: string,
      opts: {
        x?: number;
        z?: number;
        y0?: number;
        height: number;
        rotate90?: boolean;
        insetX?: -1 | 0 | 1;
        insetZ?: -1 | 0 | 1;
        groupId?: string;
      }
    ): PartHandle {
      const s = resolveSmartStock(stockId);
      const gid = opts.groupId || ensureDefaultGroup();
      const y0 = opts.y0 ?? 0;
      const h = Math.max(40, round1(opts.height));
      // Default vertical post rotation [0, 0, 90]: local X -> +Y, local Y (thickness) -> -X, local Z (width) -> +Z
      // If rotate90: [0, 90, 90] -> local X -> +Y, local Z (width) -> +X, local Y (thickness) -> +Z
      const rot: Vec3Tuple = opts.rotate90 ? [90, 0, 90] : [0, 0, 90];
      // Wait: [90, 0, 90] puts local X along +Z! Let's use computeBasisEuler so vertical rotation is 100% exact!
      const upHint: Vec3Tuple = opts.rotate90 ? [1, 0, 0] : [0, 0, 1];
      const basis = computeBasisEuler([0, y0, 0], [0, y0 + h, 0], 'flat', upHint);
      void rot;

      // Measure actual X/Z footprint of the post cross-section
      const sizeX = opts.rotate90 ? s.width : s.thickness;
      const sizeZ = opts.rotate90 ? s.thickness : s.width;

      let cx = opts.x ?? 0;
      let cz = opts.z ?? 0;
      if (opts.insetX === -1) cx += sizeX / 2;
      else if (opts.insetX === 1) cx -= sizeX / 2;
      if (opts.insetZ === -1) cz += sizeZ / 2;
      else if (opts.insetZ === 1) cz -= sizeZ / 2;

      const id = `p${partSeq++}`;
      const part = makeBasePart({
        id,
        name: nameHe || `עמוד #${partSeq - 1}`,
        stockId: s.id,
        dimensions: {
          length: h,
          width: s.width,
          thickness: s.thickness,
        },
        position: [round1(cx), round1(y0 + h / 2), round1(cz)],
        rotation: basis.rotation,
        groupId: gid,
      });

      return registerPart(part, {
        kind: 'vector',
        from: [round1(cx), round1(y0), round1(cz)],
        to: [round1(cx), round1(y0 + h), round1(cz)],
        mode: 'flat',
        upHint,
      });
    },

    /**
     * Universal 3D Vector Beam from `from: [x1,y1,z1]` to `to: [x2,y2,z2]`.
     * Zero Euler angle guessing!
     */
    beamBetween(
      nameHe: string,
      stockId: string,
      from: Vec3Tuple,
      to: Vec3Tuple,
      opts: {
        mode?: 'edge' | 'flat';
        up?: Vec3Tuple;
        alignY?: 'center' | 'top' | 'bottom';
        floorMiter?: boolean;
        pocketHoles?: boolean;
        miterBothDeg?: number;
        miterAxis?: 'y' | 'z';
        customWidth?: number;
        groupId?: string;
      } = {}
    ): PartHandle {
      const s = resolveSmartStock(stockId);
      const gid = opts.groupId || ensureDefaultGroup();
      const mode: 'edge' | 'flat' = opts.mode || 'edge';
      const basis = computeBasisEuler(from, to, mode, opts.up);

      const width =
        s.category === 'sheet' && opts.customWidth
          ? Math.max(30, Math.min(1220, round1(opts.customWidth)))
          : s.width;
      const thickness = s.thickness;

      const id = `p${partSeq++}`;
      const part = makeBasePart({
        id,
        name: nameHe || `קורה #${partSeq - 1}`,
        stockId: s.id,
        dimensions: {
          length: basis.length,
          width,
          thickness,
        },
        position: [...basis.center],
        rotation: basis.rotation,
        groupId: gid,
        ...(opts.pocketHoles
          ? {
              pocketHoles: {
                enabled: true,
                ends: 'both',
                face: 'back',
                holesPerEdge: 2,
              },
            }
          : {}),
        ...(opts.miterBothDeg
          ? {
              miterStart: {
                enabled: true,
                angle: opts.miterBothDeg,
                axis: opts.miterAxis || (mode === 'edge' ? 'y' : 'z'),
              },
              miterEnd: {
                enabled: true,
                angle: opts.miterBothDeg,
                axis: opts.miterAxis || (mode === 'edge' ? 'y' : 'z'),
              },
            }
          : {}),
      });

      // Apply surface alignment offset:
      // For 'flat' boards (seat slats, inclined backrests, tabletops), offset along perpendicular normal `uY` by `thickness/2`
      // so both horizontal and angled boards rest with 0.0mm gap on their supports!
      if (opts.alignY === 'top' || opts.alignY === 'bottom') {
        if (mode === 'flat') {
          const nUp = basis.uY.clone();
          if (nUp.y < -0.05 || (Math.abs(nUp.y) <= 0.05 && nUp.z < 0)) {
            nUp.negate();
          }
          const sign = opts.alignY === 'bottom' ? 1 : -1;
          part.position[0] = round1(part.position[0] + nUp.x * (thickness / 2) * sign);
          part.position[1] = round1(part.position[1] + nUp.y * (thickness / 2) * sign);
          part.position[2] = round1(part.position[2] + nUp.z * (thickness / 2) * sign);
        } else {
          const b = getPartWorldBounds(part);
          const halfVertical = b.size[1] / 2;
          if (opts.alignY === 'top') {
            part.position[1] = round1(part.position[1] - halfVertical);
          } else {
            part.position[1] = round1(part.position[1] + halfVertical);
          }
        }
      }

      // Auto-apply floor-flush miter on any angled leg whose foot starts/ends at Y=0 (unless explicitly disabled)
      const isTiltedFloorLeg =
        opts.floorMiter !== false &&
        s.category !== 'hardware' &&
        Math.min(from[1], to[1]) <= 4 &&
        Math.max(from[1], to[1]) >= 180 &&
        Math.abs(basis.uX.y) > 0.25 &&
        Math.abs(basis.uX.y) < 0.992;

      if (opts.floorMiter || isTiltedFloorLeg) {
        const { partUpdates } = computeFloorFlushMiter(part);
        Object.assign(part, partUpdates);
      }

      return registerPart(part, {
        kind: 'vector',
        from: [...from],
        to: [...to],
        mode,
        upHint: opts.up,
      });
    },

    /**
     * Relational Solver Primitive: Spans a board cleanly BETWEEN the inner faces of `partA` and `partB`
     * with ZERO collision and ZERO manual thickness subtraction!
     */
    spanInside(
      nameHe: string,
      stockId: string,
      partA: PartHandle,
      partB: PartHandle,
      opts: {
        y?: number | 'top' | 'bottom' | 'center';
        alignY?: 'top' | 'bottom' | 'center';
        offsetX?: number;
        offsetZ?: number;
        mode?: 'edge' | 'flat';
        pocketHoles?: boolean;
        customWidth?: number;
        groupId?: string;
      } = {}
    ): PartHandle {
      syncHandleBounds(partA);
      syncHandleBounds(partB);
      const a = partA.bounds;
      const b = partB.bounds;

      const dx = Math.abs(a.center[0] - b.center[0]);
      const dz = Math.abs(a.center[2] - b.center[2]);
      const mode: 'edge' | 'flat' = opts.mode || 'edge';
      const s = resolveSmartStock(stockId);
      const beamVertSize = mode === 'edge' ? s.width : s.thickness;

      // Resolve Y coordinate
      let targetCenterY: number;
      const refTop = Math.min(a.max[1], b.max[1]);
      const refBot = Math.max(a.min[1], b.min[1]);
      if (opts.y === 'top' || (opts.y === undefined && opts.alignY === 'top')) {
        targetCenterY = refTop - beamVertSize / 2;
      } else if (opts.y === 'bottom') {
        targetCenterY = refBot + beamVertSize / 2;
      } else if (opts.y === 'center' || opts.y === undefined) {
        targetCenterY = (refTop + refBot) / 2;
      } else {
        if (opts.alignY === 'top') targetCenterY = opts.y - beamVertSize / 2;
        else if (opts.alignY === 'bottom')
          targetCenterY = opts.y + beamVertSize / 2;
        else targetCenterY = opts.y;
      }

      let fromPt: Vec3Tuple;
      let toPt: Vec3Tuple;

      if (dx >= dz) {
        // Spanning along X between inner faces
        const left = a.center[0] <= b.center[0] ? a : b;
        const right = a.center[0] <= b.center[0] ? b : a;
        const x1 = left.max[0];
        const x2 = right.min[0];
        const zAvg = (a.center[2] + b.center[2]) / 2 + (opts.offsetZ ?? 0);
        fromPt = [round1(x1), round1(targetCenterY), round1(zAvg)];
        toPt = [round1(x2), round1(targetCenterY), round1(zAvg)];
      } else {
        // Spanning along Z between inner faces
        const back = a.center[2] <= b.center[2] ? a : b;
        const front = a.center[2] <= b.center[2] ? b : a;
        const z1 = back.max[2];
        const z2 = front.min[2];
        const xAvg = (a.center[0] + b.center[0]) / 2 + (opts.offsetX ?? 0);
        fromPt = [round1(xAvg), round1(targetCenterY), round1(z1)];
        toPt = [round1(xAvg), round1(targetCenterY), round1(z2)];
      }

      return cad.beamBetween(nameHe, s.id, fromPt, toPt, {
        mode,
        pocketHoles: opts.pocketHoles ?? true,
        customWidth: opts.customWidth,
        groupId: opts.groupId,
      });
    },

    /**
     * Places a 2D sheet panel (`sheet-birch-17`, `sheet-okoume-17`, `sheet-mdf-17`, `sheet-pine-28`)
     * cleanly on `'XZ'` (horizontal shelf/top/floor), `'XY'` (front/back vertical wall), or `'YZ'` (left/right vertical side panel).
     */
    panel(
      nameHe: string,
      stockId: string,
      opts: {
        x?: number;
        y?: number;
        z?: number;
        length: number;
        width: number;
        plane?: 'XZ' | 'XY' | 'YZ';
        alignY?: 'bottom' | 'center' | 'top';
        pocketHoles?: boolean;
        groupId?: string;
      }
    ): PartHandle {
      let s = resolveSmartStock(stockId);
      if (s.category !== 'sheet') {
        s = getStockById('sheet-birch-17');
      }
      const gid = opts.groupId || ensureDefaultGroup();
      const plane = opts.plane || 'XZ';
      const len = Math.max(40, Math.min(2440, round1(opts.length)));
      const wid = Math.max(40, Math.min(1220, round1(opts.width)));
      const t = s.thickness;

      let rot: Vec3Tuple = [0, 0, 0];
      let vertSpan = t;
      if (plane === 'XY') {
        // Length along X, Width vertical along Y, Thickness along Z
        rot = [90, 0, 0];
        vertSpan = wid;
      } else if (plane === 'YZ') {
        // Length along Z, Width vertical along Y, Thickness along X
        rot = [90, 0, 90];
        vertSpan = wid;
      }

      let cy = opts.y ?? 0;
      const alignY = opts.alignY || (plane === 'XZ' ? 'bottom' : 'center');
      if (alignY === 'bottom') cy += vertSpan / 2;
      else if (alignY === 'top') cy -= vertSpan / 2;

      const id = `p${partSeq++}`;
      const part = makeBasePart({
        id,
        name: nameHe || `לוח #${partSeq - 1}`,
        stockId: s.id,
        dimensions: { length: len, width: wid, thickness: t },
        position: [round1(opts.x ?? 0), round1(cy), round1(opts.z ?? 0)],
        rotation: rot,
        groupId: gid,
        ...(opts.pocketHoles
          ? {
              pocketHoles: {
                enabled: true,
                ends: 'both',
                face: 'bottom',
                holesPerEdge: 2,
              },
            }
          : {}),
      });

      return registerPart(part, { kind: 'sheet', plane });
    },

    /**
     * Relational Top Placement: Places a sheet or board resting directly on top of `supports` (`Y = maxTopY`)
     * with optional symmetric or per-side `overhang`.
     */
    placeOnTop(
      nameHe: string,
      stockId: string,
      supports: PartHandle | PartHandle[] | { parts: PartHandle[] },
      opts: {
        overhang?:
          | number
          | { left?: number; right?: number; front?: number; back?: number };
        groupId?: string;
      } = {}
    ): PartHandle {
      const handles = extractHandles(supports);
      if (handles.length === 0) {
        return cad.panel(nameHe, stockId, {
          x: 0,
          y: 750,
          z: 0,
          length: 1200,
          width: 600,
          plane: 'XZ',
          alignY: 'bottom',
          groupId: opts.groupId,
        });
      }

      let minX = Infinity,
        maxX = -Infinity,
        maxY = -Infinity,
        minZ = Infinity,
        maxZ = -Infinity;
      for (const h of handles) {
        syncHandleBounds(h);
        if (h.minX < minX) minX = h.minX;
        if (h.maxX > maxX) maxX = h.maxX;
        if (h.maxY > maxY) maxY = h.maxY;
        if (h.minZ < minZ) minZ = h.minZ;
        if (h.maxZ > maxZ) maxZ = h.maxZ;
      }

      const ov =
        typeof opts.overhang === 'number'
          ? {
              left: opts.overhang,
              right: opts.overhang,
              front: opts.overhang,
              back: opts.overhang,
            }
          : {
              left: opts.overhang?.left ?? 0,
              right: opts.overhang?.right ?? 0,
              front: opts.overhang?.front ?? 0,
              back: opts.overhang?.back ?? 0,
            };

      const x1 = minX - ov.left;
      const x2 = maxX + ov.right;
      const z1 = minZ - ov.back;
      const z2 = maxZ + ov.front;

      const s = resolveSmartStock(stockId);
      if (s.category === 'sheet') {
        return cad.panel(nameHe, s.id, {
          x: (x1 + x2) / 2,
          y: maxY,
          z: (z1 + z2) / 2,
          length: x2 - x1,
          width: z2 - z1,
          plane: 'XZ',
          alignY: 'bottom',
          groupId: opts.groupId,
        });
      }

      return cad.beamBetween(
        nameHe,
        s.id,
        [(x1 + x2) / 2 - (x2 - x1) / 2, maxY, (z1 + z2) / 2],
        [(x1 + x2) / 2 + (x2 - x1) / 2, maxY, (z1 + z2) / 2],
        { mode: 'flat', alignY: 'bottom', groupId: opts.groupId }
      );
    },

    /**
     * Builds a 4-sided rectangular apron/perimeter frame (`widthX × depthZ`).
     * Supports `'butt'` (side rails automatically shortened by `2 * thickness` with Kreg pocket holes!)
     * or `'miter'` (45° mitered corners all around!).
     */
    frameRect(
      namePrefixHe: string,
      stockId: string,
      opts: {
        x?: number;
        z?: number;
        y: number;
        alignY?: 'top' | 'bottom' | 'center';
        widthX: number;
        depthZ: number;
        mode?: 'edge' | 'flat';
        corner?: 'butt' | 'miter';
        groupId?: string;
      }
    ): {
      front: PartHandle;
      back: PartHandle;
      left: PartHandle;
      right: PartHandle;
      parts: PartHandle[];
    } {
      const s = resolveSmartStock(stockId);
      const gid = opts.groupId || ensureDefaultGroup();
      const mode: 'edge' | 'flat' = opts.mode || 'edge';
      const corner = opts.corner || 'butt';
      const cx = opts.x ?? 0;
      const cz = opts.z ?? 0;
      const W = Math.max(120, opts.widthX);
      const D = Math.max(120, opts.depthZ);

      const wallThick = mode === 'edge' ? s.thickness : s.width;
      const vertSize = mode === 'edge' ? s.width : s.thickness;

      let centerY = opts.y;
      if ((opts.alignY || 'top') === 'top') centerY = opts.y - vertSize / 2;
      else if (opts.alignY === 'bottom') centerY = opts.y + vertSize / 2;

      const frontZ = cz + D / 2 - wallThick / 2;
      const backZ = cz - D / 2 + wallThick / 2;
      const leftX = cx - W / 2 + wallThick / 2;
      const rightX = cx + W / 2 - wallThick / 2;

      const miterDeg = corner === 'miter' ? 45 : undefined;
      const miterAxis: 'y' | 'z' = mode === 'edge' ? 'y' : 'z';

      const front = cad.beamBetween(
        `${namePrefixHe} - קדמי`,
        s.id,
        [cx - W / 2, centerY, frontZ],
        [cx + W / 2, centerY, frontZ],
        {
          mode,
          miterBothDeg: miterDeg,
          miterAxis,
          pocketHoles: corner === 'butt',
          groupId: gid,
        }
      );

      const back = cad.beamBetween(
        `${namePrefixHe} - אחורי`,
        s.id,
        [cx - W / 2, centerY, backZ],
        [cx + W / 2, centerY, backZ],
        {
          mode,
          miterBothDeg: miterDeg,
          miterAxis,
          pocketHoles: corner === 'butt',
          groupId: gid,
        }
      );

      const sideZHalf = corner === 'miter' ? D / 2 : D / 2 - wallThick;

      const left = cad.beamBetween(
        `${namePrefixHe} - שמאל`,
        s.id,
        [leftX, centerY, cz - sideZHalf],
        [leftX, centerY, cz + sideZHalf],
        {
          mode,
          miterBothDeg: miterDeg,
          miterAxis,
          pocketHoles: corner === 'butt',
          groupId: gid,
        }
      );

      const right = cad.beamBetween(
        `${namePrefixHe} - ימין`,
        s.id,
        [rightX, centerY, cz - sideZHalf],
        [rightX, centerY, cz + sideZHalf],
        {
          mode,
          miterBothDeg: miterDeg,
          miterAxis,
          pocketHoles: corner === 'butt',
          groupId: gid,
        }
      );

      return { front, back, left, right, parts: [front, back, left, right] };
    },

    /**
     * Evenly distributes `count` slats/planks between a first board (`fromStart -> toStart`)
     * and a last board (`fromEnd -> toEnd`).
     * Automatically computes the sweep-plane normal `(uSlat × uSweep)` so slats on angled backrests,
     * vertical fences, or pitched roofs ALWAYS lie flat along the surface plane (never perpendicular blades!).
     */
    slatFill(
      namePrefixHe: string,
      stockId: string,
      opts: {
        count?: number;
        gapMm?: number;
        fromStart: Vec3Tuple;
        toStart: Vec3Tuple;
        fromEnd: Vec3Tuple;
        toEnd: Vec3Tuple;
        mode?: 'flat' | 'edge';
        up?: Vec3Tuple;
        alignY?: 'center' | 'top' | 'bottom';
        onSupport?: PartHandle | PartHandle[] | { parts: PartHandle[] };
        groupId?: string;
      }
    ): PartHandle[] {
      const s = resolveSmartStock(stockId);
      const gid = opts.groupId || ensureDefaultGroup();
      const mode: 'flat' | 'edge' = opts.mode || 'flat';

      const fStart: Vec3Tuple = [...opts.fromStart];
      const tStart: Vec3Tuple = [...opts.toStart];
      const fEnd: Vec3Tuple = [...opts.fromEnd];
      const tEnd: Vec3Tuple = [...opts.toEnd];
      let resolvedAlignY = opts.alignY;

      // If `onSupport` is provided for horizontal slats, snap Y directly onto the support top surface with 0mm gap!
      const supportHandles = extractHandles(opts.onSupport);
      if (supportHandles.length > 0) {
        let maxSupY = -Infinity;
        for (const sh of supportHandles) {
          syncHandleBounds(sh);
          if (sh.topY > maxSupY) maxSupY = sh.topY;
        }
        if (Number.isFinite(maxSupY)) {
          fStart[1] = maxSupY;
          tStart[1] = maxSupY;
          fEnd[1] = maxSupY;
          tEnd[1] = maxSupY;
          resolvedAlignY = 'bottom';
        }
      }

      const vSlat = new THREE.Vector3(...tStart).sub(
        new THREE.Vector3(...fStart)
      );
      const vSweep = new THREE.Vector3(...fEnd).sub(
        new THREE.Vector3(...fStart)
      );
      const spanDist = vSweep.length();
      const boardAcross = mode === 'flat' ? s.width : s.thickness;

      // Compute exact surface normal of the `(vSlat, vSweep)` plane when `opts.up` is not explicitly given
      let resolvedUp: Vec3Tuple | undefined = opts.up;
      if (!resolvedUp && vSlat.lengthSq() > 1 && vSweep.lengthSq() > 1) {
        const cross = new THREE.Vector3().crossVectors(
          vSlat.clone().normalize(),
          vSweep.clone().normalize()
        );
        if (cross.lengthSq() > 0.02) {
          cross.normalize();
          if (cross.y < -0.05 || (Math.abs(cross.y) <= 0.05 && cross.z < 0)) {
            cross.negate();
          }
          resolvedUp = [cross.x, cross.y, cross.z];
        }
      }

      let count = opts.count ?? 0;
      if (!count || count < 1) {
        const gap = opts.gapMm ?? 18;
        count = Math.max(
          2,
          Math.min(40, Math.floor((spanDist + gap) / (boardAcross + gap)))
        );
      } else {
        count = Math.max(1, Math.min(50, Math.round(count)));
      }

      const out: PartHandle[] = [];
      for (let i = 0; i < count; i++) {
        const t = count === 1 ? 0.5 : i / (count - 1);
        const f: Vec3Tuple = [
          round1(fStart[0] + (fEnd[0] - fStart[0]) * t),
          round1(fStart[1] + (fEnd[1] - fStart[1]) * t),
          round1(fStart[2] + (fEnd[2] - fStart[2]) * t),
        ];
        const e: Vec3Tuple = [
          round1(tStart[0] + (tEnd[0] - tStart[0]) * t),
          round1(tStart[1] + (tEnd[1] - tStart[1]) * t),
          round1(tStart[2] + (tEnd[2] - tStart[2]) * t),
        ];
        out.push(
          cad.beamBetween(`${namePrefixHe} #${i + 1}`, s.id, f, e, {
            mode,
            up: resolvedUp,
            alignY: resolvedAlignY,
            groupId: gid,
          })
        );
      }
      return out;
    },

    /**
     * High-craft A-Frame builder: always wide at the floor (`Y=0`, `±spreadZ/2`) and converging
     * at the top apex (`[x, apexY, 0]`), with bisecting apex miter, flat horizontal floor-flush feet,
     * and an optional flush-mitered horizontal collar-tie brace at `braceY`.
     */
    aFrame(
      namePrefixHe: string,
      stockId: string,
      opts: {
        x: number;
        spreadZ: number;
        apexY: number;
        braceY?: number;
        braceOffsetX?: number;
        groupId?: string;
      }
    ): {
      frontLeg: PartHandle;
      backLeg: PartHandle;
      brace?: PartHandle;
      apexY: number;
      parts: PartHandle[];
    } {
      const s = resolveSmartStock(stockId);
      const gid = opts.groupId || ensureDefaultGroup();
      const halfZ = Math.max(200, Math.abs(opts.spreadZ) / 2);
      const apexY = Math.max(400, opts.apexY);

      const frontLeg = cad.beamBetween(
        `${namePrefixHe} - רגל קדמית`,
        s.id,
        [opts.x, 0, halfZ],
        [opts.x, apexY, 0],
        { mode: 'edge', floorMiter: false, groupId: gid }
      );

      const backLeg = cad.beamBetween(
        `${namePrefixHe} - רגל אחורית`,
        s.id,
        [opts.x, 0, -halfZ],
        [opts.x, apexY, 0],
        { mode: 'edge', floorMiter: false, groupId: gid }
      );

      // 1. Apex bisecting miter joint (at `end` of both legs)
      const apexJoint = computeBisectingMiterJoint(frontLeg.part, backLeg.part);
      Object.assign(frontLeg.part, apexJoint.partAUpdates);
      Object.assign(backLeg.part, apexJoint.partBUpdates);

      // 2. Flat horizontal floor-flush miter at bottom feet (`start` of both legs)
      const floorF = computeFloorFlushMiter(frontLeg.part);
      if (floorF.partUpdates.miterStart) {
        frontLeg.part.miterStart = floorF.partUpdates.miterStart;
      }
      if (floorF.partUpdates.position) {
        frontLeg.part.position = floorF.partUpdates.position;
      }
      const floorB = computeFloorFlushMiter(backLeg.part);
      if (floorB.partUpdates.miterStart) {
        backLeg.part.miterStart = floorB.partUpdates.miterStart;
      }
      if (floorB.partUpdates.position) {
        backLeg.part.position = floorB.partUpdates.position;
      }

      syncHandleBounds(frontLeg);
      syncHandleBounds(backLeg);

      const list: PartHandle[] = [frontLeg, backLeg];
      let brace: PartHandle | undefined;

      if (opts.braceY && opts.braceY > 80 && opts.braceY < apexY - 120) {
        const legAngleRad = Math.atan2(halfZ, apexY);
        const legAngleDeg = round1((legAngleRad * 180) / Math.PI);
        const braceBotY = opts.braceY - s.width / 2;
        const zOuterHalf = Math.max(
          120,
          halfZ * (1 - braceBotY / apexY) + (s.width * 0.48) / Math.cos(legAngleRad)
        );
        const bx =
          opts.x +
          (opts.braceOffsetX !== undefined
            ? opts.braceOffsetX
            : opts.x < 0
            ? -s.thickness
            : s.thickness);
        brace = cad.beamBetween(
          `${namePrefixHe} - קושרת רוחב`,
          s.id,
          [bx, opts.braceY, -zOuterHalf],
          [bx, opts.braceY, zOuterHalf],
          {
            mode: 'edge',
            miterBothDeg: legAngleDeg,
            miterAxis: 'z',
            pocketHoles: true,
            groupId: gid,
          }
        );
        list.push(brace);
      }

      return {
        frontLeg,
        backLeg,
        brace,
        apexY: Math.max(frontLeg.topY, backLeg.topY),
        parts: list,
      };
    },

    /**
     * Pitched Gable Roof macro (for doghouses, playhouses, gazebos, storage sheds).
     */
    pitchedRoof(
      namePrefixHe: string,
      sheetOrLumberId: string,
      opts: {
        x?: number;
        z?: number;
        eaveY: number;
        spanX: number;
        lengthZ: number;
        pitchDeg?: number;
        overhangX?: number;
        overhangZ?: number;
        groupId?: string;
      }
    ): { leftSlope: PartHandle; rightSlope: PartHandle; parts: PartHandle[] } {
      const s = resolveSmartStock(sheetOrLumberId);
      const gid = opts.groupId || ensureDefaultGroup();
      const cx = opts.x ?? 0;
      const cz = opts.z ?? 0;
      const pitch = Math.max(10, Math.min(60, opts.pitchDeg ?? 28));
      const rad = (pitch * Math.PI) / 180;
      const halfSpan = opts.spanX / 2 + (opts.overhangX ?? 60);
      const totalZ = opts.lengthZ + 2 * (opts.overhangZ ?? 60);
      const slopeWidth = round1(halfSpan / Math.cos(rad));
      const rise = halfSpan * Math.tan(rad);
      const midY = opts.eaveY + rise / 2;

      const idL = `p${partSeq++}`;
      const leftPart = makeBasePart({
        id: idL,
        name: `${namePrefixHe} - שיפוע שמאל`,
        stockId: s.id,
        dimensions: {
          length: round1(totalZ),
          width: slopeWidth,
          thickness: s.thickness,
        },
        position: [round1(cx - halfSpan / 2), round1(midY), round1(cz)],
        rotation: [0, 90, round1(pitch)],
        miterStart: { enabled: false, angle: 45, axis: 'z' },
        miterEnd: { enabled: false, angle: 45, axis: 'z' },
        groupId: gid,
      });

      const idR = `p${partSeq++}`;
      const rightPart = makeBasePart({
        id: idR,
        name: `${namePrefixHe} - שיפוע ימין`,
        stockId: s.id,
        dimensions: {
          length: round1(totalZ),
          width: slopeWidth,
          thickness: s.thickness,
        },
        position: [round1(cx + halfSpan / 2), round1(midY), round1(cz)],
        rotation: [0, 90, round1(-pitch)],
        groupId: gid,
      });

      const leftSlope = registerPart(leftPart);
      const rightSlope = registerPart(rightPart);
      return { leftSlope, rightSlope, parts: [leftSlope, rightSlope] };
    },

    /**
     * Dedicated Hardware Placement (chains, ropes, metal rods, casters, brackets, hinges).
     * Hardware renders in 3D and appears in the Shopping List, never in wood saw cuts!
     */
    hardware(
      nameHe: string,
      hwStockId: string,
      opts: {
        from?: Vec3Tuple;
        to?: Vec3Tuple;
        x?: number;
        y?: number;
        z?: number;
        groupId?: string;
      }
    ): PartHandle {
      let s = resolveSmartStock(hwStockId);
      if (s.category !== 'hardware') {
        s = getStockById('hw-chain-steel');
      }
      const gid = opts.groupId || ensureDefaultGroup();

      if (opts.from && opts.to) {
        return cad.beamBetween(nameHe, s.id, opts.from, opts.to, {
          mode: 'flat',
          groupId: gid,
        });
      }

      const id = `p${partSeq++}`;
      const cx = opts.x ?? 0;
      const cy = (opts.y ?? 0) + s.thickness / 2;
      const cz = opts.z ?? 0;
      const part = makeBasePart({
        id,
        name: nameHe || s.name,
        stockId: s.id,
        dimensions: {
          length: s.defaultLength,
          width: s.width,
          thickness: s.thickness,
        },
        position: [round1(cx), round1(cy), round1(cz)],
        rotation: [0, 0, 0],
        groupId: gid,
      });
      return registerPart(part);
    },

    /**
     * Mirrors any part, array of parts, or group across `X = 0` (Left <-> Right)
     * using exact 3D basis reflection (preserving dimensions, apex miters, floor miters & sibling dados!).
     */
    mirrorX(
      source: PartHandle | PartHandle[] | { parts: PartHandle[] },
      newGroupNameHe?: string
    ): PartHandle[] {
      const srcHandles = extractHandles(source);
      if (srcHandles.length === 0) return [];

      let targetGroupId: string | undefined;
      if (newGroupNameHe) {
        targetGroupId = cad.group(newGroupNameHe).id;
      }

      const idMap = new Map<string, string>();
      const pendingClones: Array<{ cloned: Part; meta?: PartHandle['_meta'] }> = [];

      for (const h of srcHandles) {
        const newId = `p${partSeq++}`;
        idMap.set(h.id, newId);

        const mirrorName = h.name
          .replace('שמאל', '__TMP_R__')
          .replace('ימין', 'שמאל')
          .replace('__TMP_R__', 'ימין');
        const finalName =
          mirrorName === h.name ? `${h.name} (משוקף)` : mirrorName;

        const q = getPartQuaternion(h.part.rotation);
        const uX = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
        const uY = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
        const uZ = new THREE.Vector3(0, 0, 1).applyQuaternion(q);

        // Reflect across X=0 (M = diag(-1, 1, 1)), negating local Y to preserve right-handed basis (det = +1)
        const rX = new THREE.Vector3(-uX.x, uX.y, uX.z).normalize();
        const rY = new THREE.Vector3(uY.x, -uY.y, -uY.z).normalize();
        const rZ = new THREE.Vector3(-uZ.x, uZ.y, uZ.z).normalize();
        const mat = new THREE.Matrix4().makeBasis(rX, rY, rZ);
        const euler = new THREE.Euler().setFromRotationMatrix(mat, 'XYZ');

        const cloned: Part = JSON.parse(JSON.stringify(h.part));
        cloned.id = newId;
        cloned.name = finalName;
        cloned.position = [
          round1(-h.part.position[0]),
          round1(h.part.position[1]),
          round1(h.part.position[2]),
        ];
        cloned.rotation = [
          normEulerDeg(euler.x),
          normEulerDeg(euler.y),
          normEulerDeg(euler.z),
        ];
        if (cloned.miterStart.enabled && cloned.miterStart.axis === 'y') {
          cloned.miterStart.angle = -cloned.miterStart.angle;
        }
        if (cloned.miterEnd.enabled && cloned.miterEnd.axis === 'y') {
          cloned.miterEnd.angle = -cloned.miterEnd.angle;
        }
        if (targetGroupId) cloned.groupId = targetGroupId;

        const nextMeta: PartHandle['_meta'] | undefined = h._meta
          ? {
              ...h._meta,
              from: h._meta.from
                ? [-h._meta.from[0], h._meta.from[1], h._meta.from[2]]
                : undefined,
              to: h._meta.to
                ? [-h._meta.to[0], h._meta.to[1], h._meta.to[2]]
                : undefined,
            }
          : undefined;

        pendingClones.push({ cloned, meta: nextMeta });
      }

      const mirrored: PartHandle[] = [];
      for (const item of pendingClones) {
        item.cloned.dadoNotches = (item.cloned.dadoNotches || []).map((d) => ({
          ...d,
          id: `dado-${item.cloned.id}-${idMap.get(d.cutterPartId) || d.cutterPartId}`,
          cutterPartId: idMap.get(d.cutterPartId) || d.cutterPartId,
        }));
        if (item.cloned.jigsawCuts) {
          item.cloned.jigsawCuts = item.cloned.jigsawCuts.map((jc) => ({
            ...jc,
            referencePartId: jc.referencePartId
              ? idMap.get(jc.referencePartId) || jc.referencePartId
              : undefined,
          }));
        }
        mirrored.push(registerPart(item.cloned, item.meta));
      }
      return mirrored;
    },

    /**
     * Mirrors any part, array of parts, or group across `Z = 0` (Back <-> Front)
     * using exact 3D basis reflection (preserving dimensions, miters & sibling dados!).
     */
    mirrorZ(
      source: PartHandle | PartHandle[] | { parts: PartHandle[] },
      newGroupNameHe?: string
    ): PartHandle[] {
      const srcHandles = extractHandles(source);
      if (srcHandles.length === 0) return [];

      let targetGroupId: string | undefined;
      if (newGroupNameHe) {
        targetGroupId = cad.group(newGroupNameHe).id;
      }

      const idMap = new Map<string, string>();
      const pendingClones: Array<{ cloned: Part; meta?: PartHandle['_meta'] }> = [];

      for (const h of srcHandles) {
        const newId = `p${partSeq++}`;
        idMap.set(h.id, newId);

        const mirrorName = h.name
          .replace('קדמי', '__TMP_B__')
          .replace('אחורי', 'קדמי')
          .replace('__TMP_B__', 'אחורי');
        const finalName =
          mirrorName === h.name ? `${h.name} (משוקף)` : mirrorName;

        const q = getPartQuaternion(h.part.rotation);
        const uX = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
        const uY = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
        const uZ = new THREE.Vector3(0, 0, 1).applyQuaternion(q);

        // Reflect across Z=0 (M = diag(1, 1, -1)), negating local Y to preserve right-handed basis (det = +1)
        const rX = new THREE.Vector3(uX.x, uX.y, -uX.z).normalize();
        const rY = new THREE.Vector3(-uY.x, -uY.y, uY.z).normalize();
        const rZ = new THREE.Vector3(uZ.x, uZ.y, -uZ.z).normalize();
        const mat = new THREE.Matrix4().makeBasis(rX, rY, rZ);
        const euler = new THREE.Euler().setFromRotationMatrix(mat, 'XYZ');

        const cloned: Part = JSON.parse(JSON.stringify(h.part));
        cloned.id = newId;
        cloned.name = finalName;
        cloned.position = [
          round1(h.part.position[0]),
          round1(h.part.position[1]),
          round1(-h.part.position[2]),
        ];
        cloned.rotation = [
          normEulerDeg(euler.x),
          normEulerDeg(euler.y),
          normEulerDeg(euler.z),
        ];
        if (cloned.miterStart.enabled && cloned.miterStart.axis === 'y') {
          cloned.miterStart.angle = -cloned.miterStart.angle;
        }
        if (cloned.miterEnd.enabled && cloned.miterEnd.axis === 'y') {
          cloned.miterEnd.angle = -cloned.miterEnd.angle;
        }
        if (targetGroupId) cloned.groupId = targetGroupId;

        const nextMeta: PartHandle['_meta'] | undefined = h._meta
          ? {
              ...h._meta,
              from: h._meta.from
                ? [h._meta.from[0], h._meta.from[1], -h._meta.from[2]]
                : undefined,
              to: h._meta.to
                ? [h._meta.to[0], h._meta.to[1], -h._meta.to[2]]
                : undefined,
            }
          : undefined;

        pendingClones.push({ cloned, meta: nextMeta });
      }

      const mirrored: PartHandle[] = [];
      for (const item of pendingClones) {
        item.cloned.dadoNotches = (item.cloned.dadoNotches || []).map((d) => ({
          ...d,
          id: `dado-${item.cloned.id}-${idMap.get(d.cutterPartId) || d.cutterPartId}`,
          cutterPartId: idMap.get(d.cutterPartId) || d.cutterPartId,
        }));
        if (item.cloned.jigsawCuts) {
          item.cloned.jigsawCuts = item.cloned.jigsawCuts.map((jc) => ({
            ...jc,
            referencePartId: jc.referencePartId
              ? idMap.get(jc.referencePartId) || jc.referencePartId
              : undefined,
          }));
        }
        mirrored.push(registerPart(item.cloned, item.meta));
      }
      return mirrored;
    },

    /**
     * Declarative Carpentry Joinery between two parts (or groups/arrays of parts):
     * - 'miter': bisecting miter joint at meeting ends
     * - 'half-lap': paired 50%/50% cross-lap dado notches
     * - 'dado': full housing dado carved into `partA` by `partB`
     * - 'pocket': concealed Kreg pocket holes on `partA`
     * - 'flush-trim': trims protruding tip of `partA` flush against `partB`
     */
    join(
      targetA: PartHandle | PartHandle[] | { parts: PartHandle[] },
      targetB: PartHandle | PartHandle[] | { parts: PartHandle[] },
      type: 'miter' | 'half-lap' | 'dado' | 'pocket' | 'flush-trim'
    ): void {
      const listA = extractHandles(targetA);
      const listB = extractHandles(targetB);
      if (listA.length === 0 || listB.length === 0) return;

      for (const partA of listA) {
        for (const partB of listB) {
          if (!partA?.part || !partB?.part || partA.id === partB.id) continue;

          if (type === 'miter') {
            const res = computeBisectingMiterJoint(partA.part, partB.part);
            Object.assign(partA.part, res.partAUpdates);
            Object.assign(partB.part, res.partBUpdates);
            syncHandleBounds(partA);
            syncHandleBounds(partB);
          } else if (type === 'half-lap') {
            partA.part.dadoNotches.push({
              id: `dado-${partA.id}-${partB.id}`,
              cutterPartId: partB.id,
              cutterPartName: partB.name,
              mode: 'half',
            });
            partB.part.dadoNotches.push({
              id: `dado-${partB.id}-${partA.id}`,
              cutterPartId: partA.id,
              cutterPartName: partA.name,
              mode: 'half',
            });
          } else if (type === 'dado') {
            partA.part.dadoNotches.push({
              id: `dado-${partA.id}-${partB.id}`,
              cutterPartId: partB.id,
              cutterPartName: partB.name,
              mode: 'full',
            });
          } else if (type === 'pocket') {
            partA.part.pocketHoles = {
              enabled: true,
              ends: 'both',
              face: 'back',
              holesPerEdge: 2,
            };
          } else if (type === 'flush-trim') {
            partA.part.jigsawCuts = partA.part.jigsawCuts || [];
            partA.part.jigsawCuts.push({
              id: `trim-${partA.id}-${partB.id}`,
              type: 'trim-plane',
              label: `חיתוך יישור מול ${partB.name}`,
              referencePartId: partB.id,
            });
          }
        }
      }
    },

    /**
     * Adds a decorative or functional Jigsaw profile cut (`arch`, `taper`, `corner-round`, `chamfer`, `l-notch`).
     */
    jigsaw(partHandle: PartHandle, cut: Omit<JigsawCut, 'id'>): void {
      if (!partHandle?.part) return;
      partHandle.part.jigsawCuts = partHandle.part.jigsawCuts || [];
      partHandle.part.jigsawCuts.push({
        ...cut,
        id: `jig-${partHandle.id}-${partHandle.part.jigsawCuts.length + 1}`,
      });
    },

    /**
     * Registers an IKEA-style numbered Assembly Step highlighting specific parts/groups.
     */
    step(
      titleHe: string,
      instructionHe: string,
      stepParts?: PartHandle | PartHandle[] | { parts: PartHandle[] }
    ): void {
      const handles = extractHandles(stepParts);
      const stepNum = explicitSteps.length + 1;
      for (const h of handles) {
        h.part.assemblyStep = stepNum;
      }
      explicitSteps.push({
        stepNumber: stepNum,
        titleHe,
        instructionHe,
        partIds: handles.map((h) => h.id),
      });
    },
  };

  const normalizedSource = normalizeDslSource(dslCode);
  try {
    const runner = new Function('cad', 'Math', `"use strict";\n${normalizedSource}`);
    runner(cad, Math);
  } catch (err: any) {
    throw new Error(`שגיאת הרצה בסקריפט הנגרות (cad.*): ${err?.message || String(err)}`);
  }

  if (parts.length === 0) {
    throw new Error('הסקריפט לא יצר אף רכיב בתלת-ממד (0 חלקים).');
  }

  // Synthesize IKEA-style Assembly Steps automatically from PartGroups if none (or partial) were registered
  const finalSteps: AIAssemblyStep[] =
    explicitSteps.length > 0 ? explicitSteps : [];

  if (finalSteps.length === 0) {
    const groupedOrder = groups
      .map((grp) => {
        const gParts = parts.filter((p) => p.groupId === grp.id);
        let avgMinY = 0;
        if (gParts.length > 0) {
          avgMinY =
            gParts.reduce((s, p) => s + getPartWorldBounds(p).min[1], 0) /
            gParts.length;
        }
        return { grp, gParts, avgMinY };
      })
      .filter((item) => item.gParts.length > 0)
      .sort((a, b) => a.avgMinY - b.avgMinY);

    groupedOrder.forEach((item, idx) => {
      const stepNumber = idx + 1;
      for (const p of item.gParts) {
        p.assemblyStep = stepNumber;
      }
      finalSteps.push({
        stepNumber,
        titleHe: item.grp.name,
        instructionHe: `הרכבת ${item.grp.name} (${item.gParts.length} חלקים) ובדיקת זוויות ויישור.`,
        partIds: item.gParts.map((p) => p.id),
      });
    });
  } else {
    // Ensure any unassigned parts belong to the closest logical step
    const assigned = new Set(finalSteps.flatMap((s) => s.partIds));
    const unassigned = parts.filter((p) => !assigned.has(p.id));
    if (unassigned.length > 0) {
      const lastStep = finalSteps[finalSteps.length - 1];
      for (const up of unassigned) {
        up.assemblyStep = lastStep.stepNumber;
        lastStep.partIds.push(up.id);
      }
    }
  }

  // Compute smart outward + upward `explodeOffset` vectors per part for interactive Exploded View!
  let cX = 0,
    cY = 0,
    cZ = 0;
  const boundsMap = new Map<string, WorldBounds>();
  for (const p of parts) {
    const b = getPartWorldBounds(p);
    boundsMap.set(p.id, b);
    cX += b.center[0];
    cY += b.center[1];
    cZ += b.center[2];
  }
  cX /= parts.length;
  cY /= parts.length;
  cZ /= parts.length;

  for (const p of parts) {
    const b = boundsMap.get(p.id)!;
    const dx = b.center[0] - cX;
    const dy = b.center[1] - cY;
    const dz = b.center[2] - cZ;
    const stepBoostY = ((p.assemblyStep || 1) - 1) * 85;
    p.explodeOffset = [
      round1(dx * 0.42),
      round1(Math.max(0, dy * 0.45) + stepBoostY),
      round1(dz * 0.42),
    ];
  }

  return {
    parts,
    groups,
    paramSpecs,
    resolvedParams,
    assemblySteps: finalSteps,
  };
}

/**
 * Concise, high-signal API documentation injected into Gemini's system prompt
 * so it writes clean, idiomatic `cad.*` scripts with zero hallucinated methods.
 */
export const CAD_DSL_PROMPT_REFERENCE = `
=== HANDYMENSCH CARPENTRY DSL (\`cad.*\`) API CONTRACT ===
Write pure JavaScript body code using ONLY \`cad\` and \`Math\` (no imports, no DOM/fetch).
Coordinate system (in millimeters):
- Floor plane is \`Y = 0\`, \`+Y\` points UP. Never place parts below \`Y = 0\`.
- Model center on floor is \`X = 0, Z = 0\`. \`X\` = Left(-) to Right(+). \`Z\` = Back(-) to Front(+).

1. PARAMETERS (creates live UI sliders — ALWAYS define 3-6 key parameters!):
   \`const W = cad.param('width', 'רוחב כולל', 1800, 1000, 3000, 50, 'mm');\`
   \`const D = cad.param('depth', 'עומק כולל', 800, 500, 1600, 50, 'mm');\`
   \`const H = cad.param('height', 'גובה כולל', 750, 450, 2400, 20, 'mm');\`

2. STOCK INTROSPECTION (NEVER hardcode nominal 50x100! Query exact planed mm):
   \`const sPost = cad.stock('pine-10x10'); // -> { id, thickness: 90, width: 90, maxLength }\`
   Available Stock IDs:
   - Lumber: \`'pine-5x10'\` (45×95), \`'pine-5x15'\` (45×145), \`'pine-5x20'\` (45×195), \`'pine-5x5'\` (45×45), \`'pine-2.5x10'\` (20×95), \`'pine-10x10'\` (90×90), \`'oak-2x10'\` (20×100), \`'oak-5x10'\` (45×95), \`'ipe-2x14'\` (20×140).
   - Sheets (2440×1220 max): \`'sheet-birch-17'\` (17mm), \`'sheet-birch-12'\` (12mm), \`'sheet-birch-21'\` (21mm), \`'sheet-okoume-17'\` (17mm), \`'sheet-mdf-17'\` (17mm), \`'sheet-pine-28'\` (28mm butcher).
   - Hardware (non-wood, omitted from saw cuts): \`'hw-chain-steel'\`, \`'hw-rope-hemp'\`, \`'hw-rod-metal'\`, \`'hw-caster-75'\`, \`'hw-bracket-90'\`, \`'hw-foot-leveler'\`, \`'hw-hinge-piano'\`.

3. SUB-ASSEMBLY GROUPS & SYMMETRY:
   \`const baseGrp = cad.group('בסיס ורגליים', () => { ... });\`
   \`const rightSide = cad.mirrorX(leftSideParts, 'מסגרת צד ימין');\` // exact mirror across X=0!
   \`cad.mirrorZ(frontParts);\` // exact mirror across Z=0!

4. RELATIONAL & VECTOR PRIMITIVES (returns \`PartHandle\` with \`.minX, .maxX, .minY, .maxY, .minZ, .maxZ, .topY, .bottomY, .centerX, .centerZ\`):
   - Vertical Post:
     \`const legFL = cad.post('רגל קדמית שמאל', 'pine-10x10', { x: -W/2, z: D/2, y0: 0, height: H - 28, insetX: -1, insetZ: 1 });\`
     (\`insetX: -1\` keeps the post inside \`-W/2\`; \`insetX: 1\` keeps it inside \`+W/2\`; \`0\` centers on \`x\`).
   - Span Cleanly Inside Two Parts (auto-subtracts thicknesses, zero collision, auto Kreg pocket holes!):
     \`const apronF = cad.spanInside('קושרת קדמית', 'pine-5x10', legFL, legFR, { y: 'top', mode: 'edge' });\`
   - 3D Point-to-Point Beam (for rafters, braces, armrests, slanted legs — zero Euler angles!):
     \`cad.beamBetween('קושרה', 'pine-5x10', [x1,y1,z1], [x2,y2,z2], { mode: 'edge' | 'flat', alignY: 'center' | 'top' | 'bottom', floorMiter: true });\`
   - 2D Sheet Panel:
     \`cad.panel('דופן שמאל', 'sheet-birch-17', { x: -W/2 + 8.5, y: 0, z: 0, length: D, width: H, plane: 'YZ', alignY: 'bottom' });\`
     (\`plane: 'XZ'\` = horizontal shelf/top; \`'XY'\` = front/back vertical panel; \`'YZ'\` = left/right side panel).
   - Place Top Surface Flush On Supports:
     \`cad.placeOnTop('פלטה עליונה', 'sheet-pine-28', [legFL, legFR, legBL, legBR], { overhang: 25 });\`
   - 4-Sided Rectangular Frame:
     \`cad.frameRect('מסגרת מושב', 'pine-5x10', { x: 0, z: 0, y: 420, alignY: 'top', widthX: 1300, depthZ: 450, mode: 'edge', corner: 'miter' | 'butt' });\`
   - Repeated Slats / Decking / Backrests / Shelves (auto-aligns flat along angled backrests & snaps to \`onSupport\` with 0mm gap!):
     \`cad.slatFill('שלב מושב', 'pine-2.5x10', { count: 5, fromStart: [-600, 0, -180], toStart: [600, 0, -180], fromEnd: [-600, 0, 180], toEnd: [600, 0, 180], mode: 'flat', onSupport: [seatFrameL, seatFrameR] });\`
     \`cad.slatFill('שלב משענת גב', 'pine-2.5x10', { count: 4, fromStart: [-600, seatTopY + 80, backZ0], toStart: [600, seatTopY + 80, backZ0], fromEnd: [-600, seatTopY + 420, backZ1], toEnd: [600, seatTopY + 420, backZ1], mode: 'flat', alignY: 'bottom' });\`
   - True A-Frame Stand (wide at floor Y=0 with flat horizontal floor-flush feet, converging at top apex Z=0!):
     \`const afL = cad.aFrame('חצובת שמאל', 'pine-5x10', { x: -W/2 + 120, spreadZ: D, apexY: H, braceY: H * 0.35 });\`
     To seat a top ridge beam deeply inside the A-Frame apex: place \`ridgeBeam\` at \`[x, afL.apexY, 0]\` with \`alignY: 'top'\` and call \`cad.join([afL.frontLeg, afL.backLeg], ridgeBeam, 'dado');\`!
   - Pitched Gable Roof:
     \`cad.pitchedRoof('גג משופע', 'sheet-birch-17', { x: 0, z: 0, eaveY: wallH, spanX: W, lengthZ: D, pitchDeg: 28, overhangX: 60, overhangZ: 60 });\`
   - Hardware (chains, ropes, rods, casters):
     \`cad.hardware('שרשרת תלייה שמאל', 'hw-chain-steel', { from: [-benchW/2, seatArmY, 0], to: [-benchW/2, ridgeBotY, 0] });\`

5. JOINERY & ASSEMBLY STEPS:
   - \`cad.join(beamA, beamB, 'miter' | 'half-lap' | 'dado' | 'pocket' | 'flush-trim');\`
   - \`cad.jigsaw(part, { type: 'arch' | 'taper' | 'chamfer' | 'corner-round', edge: 'bottom', depthMm: 40, lengthMm: 300 });\`
   - \`cad.step('שלב 1: בניית הבסיס', 'חברו את 4 הרגליים והקושרות בעזרת ברגי קרג.', [legFL, legFR, apronF]);\` (Always define 3-6 clear assembly steps in build order!).
`;
