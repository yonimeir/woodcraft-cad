import {
  CollisionPair,
  Part,
  PartGroup,
  RoomEnvironment,
} from '../types/woodcraft';
import { getStockById } from '../data/stockLibrary';
import {
  analyzeStructuralLoads,
  detectPartCollisions,
  getPartWorldBounds,
  resolvePartLengths,
  WorldBounds,
} from './geometryAndEngineering';

export interface AvailableBoardConstraint {
  stockId: string;
  lengthMm: number;
  widthMm?: number;
  quantity: number;
}

export interface PhysicsIssue {
  code:
    | 'FLOATING_PARTS'
    | 'ILLEGAL_COLLISION'
    | 'UNSTABLE_COM'
    | 'INVERTED_AFRAME'
    | 'STOCK_OVERFLOW'
    | 'SCRAP_DEFICIT'
    | 'ROOM_OVERFLOW'
    | 'CRITICAL_SAG';
  severity: 'error' | 'warning';
  messageHe: string;
  promptDiagnosticEn: string;
  partIds: string[];
}

export interface CarpentryPhysicsReport {
  passed: boolean;
  /** Rigidly grounded parts (shifted as one rigid assembly if globalMinY != 0) */
  groundedParts: Part[];
  issues: PhysicsIssue[];
  illegalCollisions: CollisionPair[];
  envelopeMm: { widthX: number; heightY: number; depthZ: number };
  centerOfMassXZ: [number, number];
}

function aabbGapDistance(a: WorldBounds, b: WorldBounds): number {
  const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0]);
  const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1]);
  const dz = Math.max(0, a.min[2] - b.max[2], b.min[2] - a.max[2]);
  return Math.hypot(dx, dy, dz);
}

/**
 * Deterministic <10ms Carpentry & Physics Graph Auditor:
 * 1. Rigidly grounds the entire assembly to `Y = 0` without distorting relative part positions.
 * 2. Runs a bi-directional support graph from `Y = 0` (handling both floor compression & top-hung chains/swings).
 * 3. Separates illegal volume penetrations from intentional joinery (Dado, Half-Lap, Miter, Flush-Trim) and hardware links.
 * 4. Verifies Center-of-Mass tipping stability & catches inverted V-legs on A-frames.
 * 5. Checks commercial stock limits, optional available scrap inventory, and optional room bounds.
 */
export function auditCarpentryPhysics(
  rawParts: Part[],
  _groups: PartGroup[],
  options: {
    room?: RoomEnvironment | null;
    useRoomBounds?: boolean;
    availableBoards?: AvailableBoardConstraint[];
  } = {}
): CarpentryPhysicsReport {
  const parts: Part[] = JSON.parse(JSON.stringify(rawParts)).filter(
    (p: Part) => p.visible !== false
  );
  const issues: PhysicsIssue[] = [];

  if (parts.length === 0) {
    return {
      passed: false,
      groundedParts: [],
      issues: [
        {
          code: 'FLOATING_PARTS',
          severity: 'error',
          messageHe: 'לא נוצרו חלקים בתוכנית.',
          promptDiagnosticEn: 'Model has 0 parts.',
          partIds: [],
        },
      ],
      illegalCollisions: [],
      envelopeMm: { widthX: 0, heightY: 0, depthZ: 0 },
      centerOfMassXZ: [0, 0],
    };
  }

  // 1. Rigid Floor Grounding (moves ALL parts together by exact same deltaY so relative geometry never breaks!)
  let globalMinY = Infinity;
  for (const p of parts) {
    const b = getPartWorldBounds(p);
    if (b.min[1] < globalMinY) globalMinY = b.min[1];
  }
  if (Number.isFinite(globalMinY) && Math.abs(globalMinY) > 0.5) {
    const shiftY = -globalMinY;
    for (const p of parts) {
      p.position[1] = Math.round((p.position[1] + shiftY) * 10) / 10;
    }
  }

  // Recompute all world bounds after grounding
  const boundsById = new Map<string, WorldBounds>();
  let envMinX = Infinity,
    envMaxX = -Infinity,
    envMaxY = -Infinity,
    envMinZ = Infinity,
    envMaxZ = -Infinity;

  for (const p of parts) {
    const b = getPartWorldBounds(p);
    boundsById.set(p.id, b);
    if (b.min[0] < envMinX) envMinX = b.min[0];
    if (b.max[0] > envMaxX) envMaxX = b.max[0];
    if (b.max[1] > envMaxY) envMaxY = b.max[1];
    if (b.min[2] < envMinZ) envMinZ = b.min[2];
    if (b.max[2] > envMaxZ) envMaxZ = b.max[2];
  }

  const envelopeMm = {
    widthX: Math.round(envMaxX - envMinX),
    heightY: Math.round(Math.max(0, envMaxY)),
    depthZ: Math.round(envMaxZ - envMinZ),
  };

  // 2. Bi-Directional Support Connectivity Graph (Floor Y=0 + Wall Mounts -> Compression & Tension)
  const CONTACT_TOLERANCE_MM = 12;
  const visited = new Set<string>();
  const queue: string[] = [];

  for (const p of parts) {
    const b = boundsById.get(p.id)!;
    const touchesFloor = b.min[1] <= 8;
    const touchesWall =
      Boolean(options.useRoomBounds && options.room?.enabled) &&
      (Math.abs(b.min[2] - -(options.room!.depth / 2)) <= 20 ||
        Math.abs(b.min[0] - -(options.room!.width / 2)) <= 20);

    if (touchesFloor || touchesWall) {
      visited.add(p.id);
      queue.push(p.id);
    }
  }

  while (queue.length > 0) {
    const currId = queue.shift()!;
    const currB = boundsById.get(currId)!;
    for (const other of parts) {
      if (visited.has(other.id)) continue;
      const otherB = boundsById.get(other.id)!;
      if (aabbGapDistance(currB, otherB) <= CONTACT_TOLERANCE_MM) {
        visited.add(other.id);
        queue.push(other.id);
      }
    }
  }

  const floatingParts = parts.filter((p) => !visited.has(p.id));
  if (floatingParts.length > 0) {
    const detailsEn = floatingParts
      .slice(0, 6)
      .map((fp) => {
        const fb = boundsById.get(fp.id)!;
        let nearestName = 'floor';
        let nearestGap = fb.min[1];
        for (const grounded of parts) {
          if (!visited.has(grounded.id)) continue;
          const d = aabbGapDistance(fb, boundsById.get(grounded.id)!);
          if (d < nearestGap) {
            nearestGap = d;
            nearestName = `[${grounded.id}] ${grounded.name}`;
          }
        }
        return `[${fp.id}] "${fp.name}" floats in mid-air (minY=${Math.round(
          fb.min[1]
        )}mm, gap=${Math.round(nearestGap)}mm from ${nearestName})`;
      })
      .join('; ');

    issues.push({
      code: 'FLOATING_PARTS',
      severity: 'error',
      messageHe: `נמצאו ${floatingParts.length} חלקים מרחפים באוויר שאינם מחוברים לשלד או לתלייה (${floatingParts
        .slice(0, 3)
        .map((p) => p.name)
        .join(', ')}).`,
      promptDiagnosticEn: `FLOATING_PARTS: ${detailsEn}. Ensure every elevated board rests directly on supports (\`cad.placeOnTop\`, \`cad.spanInside\`) or connects via suspension hardware (\`cad.hardware(..., 'hw-chain-steel', { from, to })\`).`,
      partIds: floatingParts.map((p) => p.id),
    });
  }

  // 3. Illegal Volume Intersections (ignoring hardware fasteners/chains & valid Dado/Miter/Trim joints)
  const rawCollisions = detectPartCollisions(parts);
  const illegalCollisions = rawCollisions.filter((c) => {
    if (c.hasDadoAlready) return false;
    const pA = parts.find((p) => p.id === c.partAId);
    const pB = parts.find((p) => p.id === c.partBId);
    if (!pA || !pB) return false;
    const sA = getStockById(pA.stockId);
    const sB = getStockById(pB.stockId);
    if (sA.category === 'hardware' || sB.category === 'hardware') return false;

    const minOverlapAxis = Math.min(
      c.overlapBox.size[0],
      c.overlapBox.size[1],
      c.overlapBox.size[2]
    );
    // Ignore tiny grazing tolerances <= 7mm (e.g. angled roof ridge / miter tips)
    return minOverlapAxis > 7;
  });

  if (illegalCollisions.length > 0) {
    const clashEn = illegalCollisions
      .slice(0, 6)
      .map(
        (c) =>
          `[${c.partAId}] "${c.partAName}" collides with [${c.partBId}] "${c.partBName}" (overlap box ${Math.round(
            c.overlapBox.size[0]
          )}×${Math.round(c.overlapBox.size[1])}×${Math.round(
            c.overlapBox.size[2]
          )}mm)`
      )
      .join('; ');

    issues.push({
      code: 'ILLEGAL_COLLISION',
      severity: 'error',
      messageHe: `זוהו ${illegalCollisions.length} חדירות נפח בין קורות עץ ללא מחבר מגרעת/גרונג מתאים.`,
      promptDiagnosticEn: `ILLEGAL_COLLISION: ${clashEn}. Fix by spanning between inner faces (\`cad.spanInside(name, stock, legA, legB)\`) instead of overlapping post centers, or join crossing beams with \`cad.join(a, b, 'half-lap' | 'dado' | 'miter')\`.`,
      partIds: Array.from(
        new Set(illegalCollisions.flatMap((c) => [c.partAId, c.partBId]))
      ),
    });
  }

  // 4. Center of Mass Stability & Inverted A-Frame Check
  let totalMass = 0;
  let weightedX = 0;
  let weightedZ = 0;
  let footMinX = Infinity,
    footMaxX = -Infinity,
    footMinZ = Infinity,
    footMaxZ = -Infinity;

  for (const p of parts) {
    const b = boundsById.get(p.id)!;
    const s = getStockById(p.stockId);
    const volM3 =
      (p.dimensions.length * p.dimensions.width * p.dimensions.thickness) / 1e9;
    const mass = Math.max(0.05, volM3 * s.densityKgM3);
    totalMass += mass;
    weightedX += b.center[0] * mass;
    weightedZ += b.center[2] * mass;

    if (b.min[1] <= 12) {
      if (b.min[0] < footMinX) footMinX = b.min[0];
      if (b.max[0] > footMaxX) footMaxX = b.max[0];
      if (b.min[2] < footMinZ) footMinZ = b.min[2];
      if (b.max[2] > footMaxZ) footMaxZ = b.max[2];
    }
  }

  const comX = totalMass > 0 ? Math.round(weightedX / totalMass) : 0;
  const comZ = totalMass > 0 ? Math.round(weightedZ / totalMass) : 0;

  if (Number.isFinite(footMinX) && footMaxX - footMinX > 60) {
    const outX = comX < footMinX + 15 || comX > footMaxX - 15;
    const outZ = comZ < footMinZ + 15 || comZ > footMaxZ - 15;
    if (outX || outZ) {
      issues.push({
        code: 'UNSTABLE_COM',
        severity: 'error',
        messageHe: 'מרכז הכובד חורג מבסיס העמידה על הרצפה — סכנת התהפכות.',
        promptDiagnosticEn: `UNSTABLE_COM: Center of mass (${comX}, ${comZ}) falls outside floor support footprint X:[${Math.round(
          footMinX
        )}..${Math.round(footMaxX)}], Z:[${Math.round(
          footMinZ
        )}..${Math.round(footMaxZ)}]. Widen the base legs or center heavy upper assemblies.`,
        partIds: [],
      });
    }
  }

  // Check for upside-down V legs (slanted floor legs whose top spread is wider than their floor spread)
  const slantedFloorLegs = parts.filter((p) => {
    const b = boundsById.get(p.id)!;
    if (b.min[1] > 20 || b.max[1] < 350) return false;
    // Tilted relative to vertical Y axis
    return Math.abs(b.axisX.y) > 0.45 && Math.abs(b.axisX.y) < 0.985;
  });

  for (let i = 0; i < slantedFloorLegs.length; i++) {
    for (let j = i + 1; j < slantedFloorLegs.length; j++) {
      const a = slantedFloorLegs[i];
      const b = slantedFloorLegs[j];
      const ba = boundsById.get(a.id)!;
      const bb = boundsById.get(b.id)!;
      if (Math.abs(ba.center[0] - bb.center[0]) > 80) continue; // Not same side frame

      const lenA = resolvePartLengths(a).outerLength;
      const lenB = resolvePartLengths(b).outerLength;
      const aEnd1Z = a.position[2] - (ba.axisX.z * lenA) / 2;
      const aEnd1Y = a.position[1] - (ba.axisX.y * lenA) / 2;
      const aEnd2Z = a.position[2] + (ba.axisX.z * lenA) / 2;
      const aEnd2Y = a.position[1] + (ba.axisX.y * lenA) / 2;
      const aBotZ = aEnd1Y < aEnd2Y ? aEnd1Z : aEnd2Z;
      const aTopZ = aEnd1Y < aEnd2Y ? aEnd2Z : aEnd1Z;

      const bEnd1Z = b.position[2] - (bb.axisX.z * lenB) / 2;
      const bEnd1Y = b.position[1] - (bb.axisX.y * lenB) / 2;
      const bEnd2Z = b.position[2] + (bb.axisX.z * lenB) / 2;
      const bEnd2Y = b.position[1] + (bb.axisX.y * lenB) / 2;
      const bBotZ = bEnd1Y < bEnd2Y ? bEnd1Z : bEnd2Z;
      const bTopZ = bEnd1Y < bEnd2Y ? bEnd2Z : bEnd1Z;

      const bottomSpread = Math.abs(aBotZ - bBotZ);
      const topSpread = Math.abs(aTopZ - bTopZ);
      if (topSpread > bottomSpread + 80) {
        issues.push({
          code: 'INVERTED_AFRAME',
          severity: 'error',
          messageHe: `רגלי ה-A-Frame (${a.name}, ${b.name}) הפוכות בצורת V במקום A רחב על הרצפה!`,
          promptDiagnosticEn: `INVERTED_AFRAME: Legs [${a.id}] and [${b.id}] form an upside-down 'V' (bottom spread=${Math.round(
            bottomSpread
          )}mm < top spread=${Math.round(
            topSpread
          )}mm)! Use \`cad.aFrame(...)\` or ensure floor feet are wide at Y=0 and converge at top Y.`,
          partIds: [a.id, b.id],
        });
      }
    }
  }

  // 5. Commercial Stock Length & Sheet Bounds Check
  for (const p of parts) {
    const s = getStockById(p.stockId);
    const { outerLength } = resolvePartLengths(p);
    if (s.category === 'lumber') {
      const maxCommercial = Math.max(...s.stockLengths, 4800);
      if (outerLength > maxCommercial + 5) {
        issues.push({
          code: 'STOCK_OVERFLOW',
          severity: 'error',
          messageHe: `הקורה "${p.name}" (${Math.round(
            outerLength
          )} מ"מ) ארוכה מהאורך המסחרי המקסימלי (${maxCommercial} מ"מ).`,
          promptDiagnosticEn: `STOCK_OVERFLOW: Part [${p.id}] "${p.name}" length ${Math.round(
            outerLength
          )}mm exceeds commercial max ${maxCommercial}mm for ${s.id}.`,
          partIds: [p.id],
        });
      }
    } else if (s.category === 'sheet') {
      const maxL = s.sheetSize?.length || 2440;
      const maxW = s.sheetSize?.width || 1220;
      if (
        Math.max(outerLength, p.dimensions.width) > maxL + 5 ||
        Math.min(outerLength, p.dimensions.width) > maxW + 5
      ) {
        issues.push({
          code: 'STOCK_OVERFLOW',
          severity: 'error',
          messageHe: `הפלטה "${p.name}" חורגת מגודל פלטת לביד תקנית (${maxL}×${maxW} מ"מ).`,
          promptDiagnosticEn: `STOCK_OVERFLOW: Sheet [${p.id}] "${p.name}" (${Math.round(
            outerLength
          )}×${Math.round(
            p.dimensions.width
          )}mm) exceeds standard ${maxL}×${maxW}mm sheet.`,
          partIds: [p.id],
        });
      }
    }
  }

  // 6. Optional Available Boards / Scrap Inventory Check
  if (options.availableBoards && options.availableBoards.length > 0) {
    const pool = options.availableBoards.flatMap((item) =>
      Array.from({ length: Math.max(1, item.quantity) }, () => ({
        stockId: item.stockId,
        remainingLen: item.lengthMm,
      }))
    );

    const woodParts = parts
      .filter((p) => getStockById(p.stockId).category !== 'hardware')
      .sort(
        (a, b) =>
          resolvePartLengths(b).outerLength - resolvePartLengths(a).outerLength
      );

    const missingParts: Part[] = [];
    for (const wp of woodParts) {
      const reqLen = resolvePartLengths(wp).outerLength;
      // Match exact stockId or same category/thickness
      const candidate = pool.find(
        (b) => b.stockId === wp.stockId && b.remainingLen >= reqLen
      );
      if (candidate) {
        candidate.remainingLen -= reqLen + 4; // 4mm kerf
      } else {
        missingParts.push(wp);
      }
    }

    if (missingParts.length > 0) {
      issues.push({
        code: 'SCRAP_DEFICIT',
        severity: 'warning',
        messageHe: `${missingParts.length} חלקים חורגים ממלאי הקרשים הזמין שהוגדר וידרשו השלמה.`,
        promptDiagnosticEn: `SCRAP_DEFICIT: ${missingParts.length} parts (e.g. ${missingParts
          .slice(0, 4)
          .map(
            (m) =>
              `[${m.id}] ${m.stockId} len=${Math.round(
                resolvePartLengths(m).outerLength
              )}mm`
          )
          .join(
            ', '
          )}) exceed the user's available boards inventory. Adjust dimensions or profiles to fit available boards if possible.`,
        partIds: missingParts.map((m) => m.id),
      });
    }
  }

  // 7. Optional Active Room Envelope Check
  if (options.useRoomBounds && options.room?.enabled) {
    const r = options.room;
    if (
      envelopeMm.widthX > r.width ||
      envelopeMm.depthZ > r.depth ||
      envelopeMm.heightY > r.height
    ) {
      issues.push({
        code: 'ROOM_OVERFLOW',
        severity: 'error',
        messageHe: `מידות המוצר (${envelopeMm.widthX}×${envelopeMm.depthZ}×${envelopeMm.heightY} מ"מ) חורגות מגודל החדר (${r.width}×${r.depth}×${r.height} מ"מ).`,
        promptDiagnosticEn: `ROOM_OVERFLOW: Product envelope (${envelopeMm.widthX}x${envelopeMm.depthZ}x${envelopeMm.heightY}mm) exceeds room bounds (${r.width}x${r.depth}x${r.height}mm).`,
        partIds: [],
      });
    }
  }

  // 8. Sagulator Structural Load Check
  const loads = analyzeStructuralLoads(parts);
  const criticalSag = loads.filter((l) => l.severity === 'critical');
  if (criticalSag.length > 0) {
    issues.push({
      code: 'CRITICAL_SAG',
      severity: 'warning',
      messageHe: `קורה במפתח גדול (${criticalSag[0].partName}) עלולה לשקוע תחת עומס — מומלץ להעמיד על הדופן או להוסיף תמיכה.`,
      promptDiagnosticEn: `CRITICAL_SAG: Beam [${criticalSag[0].partId}] "${criticalSag[0].partName}" has excessive span deflection (${criticalSag[0].deflectionMm}mm). Orient on edge (\`mode: 'edge'\`) or add middle support.`,
      partIds: criticalSag.map((c) => c.partId),
    });
  }

  const hasHardError = issues.some((i) => i.severity === 'error');

  return {
    passed: !hasHardError,
    groundedParts: parts,
    issues,
    illegalCollisions,
    envelopeMm,
    centerOfMassXZ: [comX, comZ],
  };
}
