import * as THREE from 'three';
import { CollisionPair, Part, PartGroup } from '../types/woodcraft';
import { getStockById } from '../data/stockLibrary';
import { getPartQuaternion, getPartWorldBounds } from './geometryAndEngineering';
import { buildPartGeometry } from './woodMeshBuilder';

export interface DiagnosticSheetResult {
  compositeDataUrl: string;
  base64Png: string;
  quadrantUrls: {
    iso: string;
    front: string;
    side: string;
    top: string;
  };
}

const DIAGNOSTIC_PALETTE = [
  '#d97706', // Warm Amber
  '#059669', // Emerald
  '#0284c7', // Sky Blue
  '#7c3aed', // Violet
  '#e11d48', // Rose
  '#0d9488', // Teal
  '#ea580c', // Deep Orange
  '#4f46e5', // Indigo
];

let sharedRenderer: THREE.WebGLRenderer | null = null;

function getOffscreenRenderer(width: number, height: number): THREE.WebGLRenderer {
  if (!sharedRenderer) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    sharedRenderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      preserveDrawingBuffer: true,
      alpha: false,
    });
  }
  sharedRenderer.setSize(width, height, false);
  return sharedRenderer;
}

/**
 * Renders a high-contrast, color-coded 2×2 multi-angle diagnostic sheet (Iso, Front, Right Side, Top)
 * using real CSG/miter geometry (`buildPartGeometry`), crisp outlines, floor plane `Y=0` reference,
 * red collision highlights, projected `[p#]` part ID badges, and a color-to-group legend bar.
 * Designed specifically so Gemini Vision can pinpoint exact broken part IDs and orientations!
 */
export function renderDiagnosticCompositeSheet(
  parts: Part[],
  groups: PartGroup[],
  illegalCollisions: CollisionPair[] = []
): DiagnosticSheetResult {
  const QUAD_W = 540;
  const QUAD_H = 380;
  const LEGEND_H = 64;
  const TOTAL_W = QUAD_W * 2;
  const TOTAL_H = QUAD_H * 2 + LEGEND_H;

  const visibleParts = parts.filter((p) => p.visible !== false);
  const groupColorMap = new Map<string, string>();
  groups.forEach((g, idx) => {
    groupColorMap.set(
      g.id,
      g.color || DIAGNOSTIC_PALETTE[idx % DIAGNOSTIC_PALETTE.length]
    );
  });

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#f8fafc');

  const amb = new THREE.AmbientLight('#ffffff', 0.82);
  scene.add(amb);
  const dir1 = new THREE.DirectionalLight('#ffffff', 0.68);
  dir1.position.set(1600, 2600, 1900);
  scene.add(dir1);
  const dir2 = new THREE.DirectionalLight('#e2e8f0', 0.32);
  dir2.position.set(-1400, 1200, -1600);
  scene.add(dir2);

  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;

  const disposableGeoms: THREE.BufferGeometry[] = [];
  const disposableMats: THREE.Material[] = [];

  visibleParts.forEach((p, idx) => {
    const b = getPartWorldBounds(p);
    if (b.min[0] < minX) minX = b.min[0];
    if (b.max[0] > maxX) maxX = b.max[0];
    if (b.min[1] < minY) minY = b.min[1];
    if (b.max[1] > maxY) maxY = b.max[1];
    if (b.min[2] < minZ) minZ = b.min[2];
    if (b.max[2] > maxZ) maxZ = b.max[2];

    const stock = getStockById(p.stockId);
    const baseHex =
      stock.category === 'hardware'
        ? '#475569'
        : (p.groupId && groupColorMap.get(p.groupId)) ||
          DIAGNOSTIC_PALETTE[idx % DIAGNOSTIC_PALETTE.length];

    const geom = buildPartGeometry(p, visibleParts);
    disposableGeoms.push(geom);

    const mat = new THREE.MeshStandardMaterial({
      color: baseHex,
      roughness: stock.category === 'hardware' ? 0.35 : 0.68,
      metalness: stock.category === 'hardware' ? 0.55 : 0.05,
    });
    disposableMats.push(mat);

    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.set(p.position[0], p.position[1], p.position[2]);
    mesh.quaternion.copy(getPartQuaternion(p.rotation));
    scene.add(mesh);

    const edgesGeom = new THREE.EdgesGeometry(geom, 18);
    disposableGeoms.push(edgesGeom);
    const lineMat = new THREE.LineBasicMaterial({ color: '#0f172a' });
    disposableMats.push(lineMat);
    mesh.add(new THREE.LineSegments(edgesGeom, lineMat));
  });

  if (!Number.isFinite(minX)) {
    minX = -500;
    maxX = 500;
    minY = 0;
    maxY = 800;
    minZ = -500;
    maxZ = 500;
  }

  // Highlight illegal volume collisions in bright red so Vision sees exact clash locations
  for (const clash of illegalCollisions) {
    const [sx, sy, sz] = clash.overlapBox.size;
    const cx = (clash.overlapBox.min[0] + clash.overlapBox.max[0]) / 2;
    const cy = (clash.overlapBox.min[1] + clash.overlapBox.max[1]) / 2;
    const cz = (clash.overlapBox.min[2] + clash.overlapBox.max[2]) / 2;
    const cGeom = new THREE.BoxGeometry(sx + 6, sy + 6, sz + 6);
    const cMat = new THREE.MeshBasicMaterial({
      color: '#ef4444',
      transparent: true,
      opacity: 0.45,
      depthTest: false,
    });
    disposableGeoms.push(cGeom);
    disposableMats.push(cMat);
    const cMesh = new THREE.Mesh(cGeom, cMat);
    cMesh.position.set(cx, cy, cz);
    scene.add(cMesh);
  }

  const center = new THREE.Vector3(
    (minX + maxX) / 2,
    Math.max(0, minY + maxY) / 2,
    (minZ + maxZ) / 2
  );
  const spanX = Math.max(300, maxX - minX);
  const spanY = Math.max(300, maxY - Math.min(0, minY));
  const spanZ = Math.max(300, maxZ - minZ);
  const maxSpan = Math.max(spanX, spanY, spanZ);

  // Subtle Y=0 floor grid line reference
  const gridHelper = new THREE.GridHelper(
    Math.ceil((maxSpan * 1.6) / 200) * 200,
    12,
    '#94a3b8',
    '#e2e8f0'
  );
  gridHelper.position.set(center.x, 0, center.z);
  scene.add(gridHelper);

  const renderer = getOffscreenRenderer(QUAD_W, QUAD_H);
  const aspect = QUAD_W / QUAD_H;

  const views: Array<{
    key: 'iso' | 'front' | 'side' | 'top';
    title: string;
    pos: THREE.Vector3;
    up: THREE.Vector3;
    halfH: number;
  }> = [
    {
      key: 'iso',
      title: '1. ISOMETRIC 3D (+X Right, +Y Up, +Z Front)',
      pos: center
        .clone()
        .add(new THREE.Vector3(maxSpan * 1.4, maxSpan * 1.05, maxSpan * 1.45)),
      up: new THREE.Vector3(0, 1, 0),
      halfH: maxSpan * 0.72,
    },
    {
      key: 'front',
      title: '2. FRONT VIEW (XY — Symmetry & Floor Y=0)',
      pos: center.clone().add(new THREE.Vector3(0, 0, maxSpan * 2.5)),
      up: new THREE.Vector3(0, 1, 0),
      halfH: Math.max(spanY * 0.66, (spanX / aspect) * 0.62),
    },
    {
      key: 'side',
      title: '3. RIGHT SIDE VIEW (ZY — Profile, A-Frame & Seat Tilt)',
      pos: center.clone().add(new THREE.Vector3(maxSpan * 2.5, 0, 0)),
      up: new THREE.Vector3(0, 1, 0),
      halfH: Math.max(spanY * 0.66, (spanZ / aspect) * 0.62),
    },
    {
      key: 'top',
      title: '4. TOP VIEW (XZ — Footprint & Overhangs)',
      pos: center.clone().add(new THREE.Vector3(0, maxSpan * 2.5, 0.01)),
      up: new THREE.Vector3(0, 0, -1),
      halfH: Math.max(spanZ * 0.66, (spanX / aspect) * 0.62),
    },
  ];

  const compositeCanvas = document.createElement('canvas');
  compositeCanvas.width = TOTAL_W;
  compositeCanvas.height = TOTAL_H;
  const ctx = compositeCanvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, TOTAL_W, TOTAL_H);

  const quadrantUrls: Record<'iso' | 'front' | 'side' | 'top', string> = {
    iso: '',
    front: '',
    side: '',
    top: '',
  };

  // Pick up to 12 representative parts (largest per group + first/last) for readable ID callout pills
  const labeledParts = visibleParts
    .slice()
    .sort(
      (a, b) =>
        b.dimensions.length * b.dimensions.width -
        a.dimensions.length * a.dimensions.width
    )
    .slice(0, 12);

  views.forEach((v, idx) => {
    const cam = new THREE.OrthographicCamera(
      -v.halfH * aspect,
      v.halfH * aspect,
      v.halfH,
      -v.halfH,
      1,
      maxSpan * 8
    );
    cam.up.copy(v.up);
    cam.position.copy(v.pos);
    cam.lookAt(center);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();

    renderer.render(scene, cam);

    // Build individual quadrant canvas with title bar + part ID tags
    const qCanvas = document.createElement('canvas');
    qCanvas.width = QUAD_W;
    qCanvas.height = QUAD_H;
    const qCtx = qCanvas.getContext('2d')!;
    qCtx.drawImage(renderer.domElement, 0, 0);

    // Draw Part ID callouts `[p#]` on Isometric and Side views
    if (v.key === 'iso' || v.key === 'side') {
      qCtx.font = 'bold 10px monospace';
      qCtx.textAlign = 'center';
      qCtx.textBaseline = 'middle';

      for (const lp of labeledParts) {
        const proj = new THREE.Vector3(...lp.position).project(cam);
        const px = ((proj.x + 1) / 2) * QUAD_W;
        const py = ((-proj.y + 1) / 2) * QUAD_H;
        if (px < 24 || px > QUAD_W - 24 || py < 34 || py > QUAD_H - 18) continue;

        const tag = lp.id;
        const tw = qCtx.measureText(tag).width + 8;
        qCtx.fillStyle = 'rgba(15, 23, 42, 0.82)';
        qCtx.fillRect(px - tw / 2, py - 8, tw, 16);
        qCtx.fillStyle = '#f8fafc';
        qCtx.fillText(tag, px, py);
      }
    }

    // Header strip on quadrant
    qCtx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    qCtx.fillRect(0, 0, QUAD_W, 24);
    qCtx.fillStyle = '#f8fafc';
    qCtx.font = 'bold 11px sans-serif';
    qCtx.textAlign = 'left';
    qCtx.textBaseline = 'middle';
    qCtx.fillText(v.title, 10, 12);

    // Border
    qCtx.strokeStyle = '#cbd5e1';
    qCtx.lineWidth = 1;
    qCtx.strokeRect(0.5, 0.5, QUAD_W - 1, QUAD_H - 1);

    quadrantUrls[v.key] = qCanvas.toDataURL('image/png');

    const col = idx % 2;
    const row = Math.floor(idx / 2);
    ctx.drawImage(qCanvas, col * QUAD_W, row * QUAD_H);
  });

  // Draw Bottom Legend Bar mapping colors to Group names & part counts
  const legendY = QUAD_H * 2;
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, legendY, TOTAL_W, LEGEND_H);

  ctx.font = 'bold 12px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  let cursorX = 16;
  groups.slice(0, 6).forEach((g, idx) => {
    const c = g.color || DIAGNOSTIC_PALETTE[idx % DIAGNOSTIC_PALETTE.length];
    const count = visibleParts.filter((p) => p.groupId === g.id).length;
    ctx.fillStyle = c;
    ctx.fillRect(cursorX, legendY + 14, 14, 14);
    ctx.fillStyle = '#f8fafc';
    const label = `${g.name} (${count})`;
    ctx.fillText(label, cursorX + 20, legendY + 21);
    cursorX += ctx.measureText(label).width + 44;
  });

  ctx.fillStyle = '#94a3b8';
  ctx.font = '11px monospace';
  ctx.fillText(
    `Envelope: W=${Math.round(spanX)}mm × D=${Math.round(
      spanZ
    )}mm × H=${Math.round(spanY)}mm | Parts: ${
      visibleParts.length
    } | Red Boxes = Collisions (${illegalCollisions.length})`,
    16,
    legendY + 46
  );

  // Dispose temporary GPU resources
  disposableGeoms.forEach((g) => g.dispose());
  disposableMats.forEach((m) => m.dispose());

  const compositeDataUrl = compositeCanvas.toDataURL('image/png');
  const base64Png = compositeDataUrl.replace(/^data:image\/png;base64,/, '');

  return {
    compositeDataUrl,
    base64Png,
    quadrantUrls,
  };
}
