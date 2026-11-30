import { create } from 'zustand';
import * as THREE from 'three';
import {
  AIPlanSession,
  CutOptimizerSettings,
  JigsawCut,
  Part,
  PartGroup,
  PivotAnchor,
  RoomEnvironment,
  RoomObstacle,
  SnapLine,
  ToastNotice,
} from '../types/woodcraft';
import { getStockById } from '../data/stockLibrary';
import { STARTER_TEMPLATES } from '../data/starterTemplates';
import { countPartDisconnectedIslands } from '../utils/woodMeshBuilder';
import {
  buildSelectedAlignUnits,
  computeBisectingMiterJoint,
  computeFloorFlushMiter,
  computeSmartSnap,
  computeWorldAxisRotation,
  degToRad,
  detectPartCollisions,
  getPartQuaternion,
  getPartWorldBounds,
  getPivotWorldPosition,
  resolvePartLengths,
  rotateAssemblyAroundWorldPoint,
  rotatePartAroundPivot,
} from '../utils/geometryAndEngineering';

const STORAGE_KEY = 'woodcraft_cad_project_v2';

interface HistorySnapshot {
  parts: Part[];
  groups: PartGroup[];
}

export type CameraViewPreset =
  | 'iso'
  | 'top'
  | 'bottom'
  | 'front'
  | 'back'
  | 'left'
  | 'right'
  | 'front-right'
  | 'front-left'
  | 'back-right'
  | 'back-left'
  | 'top-front-right'
  | 'top-front-left'
  | 'top-back-right'
  | 'top-back-left'
  | 'zoom-in'
  | 'zoom-out'
  | 'fit';

export type GizmoMode = 'tinkercad' | 'move' | 'stretch' | 'rotate';
export type PartEditMode = 'move' | 'dimensions';
export type ToolPopoverType =
  | 'none'
  | 'align'
  | 'pivot'
  | 'miter'
  | 'pocket'
  | 'dado'
  | 'jigsaw'
  | 'spacer'
  | 'room';

interface ProjectState {
  projectName: string;
  parts: Part[];
  groups: PartGroup[];
  selectedIds: string[];
  alignKeyUnitId: string | null;
  partEditMode: PartEditMode;
  activeToolPopover: ToolPopoverType;
  activeNotePartId: string | null;
  activeView: '3d' | 'workshop';
  gizmoMode: GizmoMode;
  unitMode: 'mm' | 'cm';
  showLiveDimensions: boolean;
  snapEnabled: boolean;
  gridSnapStepMm: number;
  angleSnapDeg: number;
  activeSnapLines: SnapLine[];
  cameraPresetRequest: { view: CameraViewPreset; timestamp: number } | null;
  room: RoomEnvironment;
  optimizerSettings: CutOptimizerSettings;
  aiPlanSession: AIPlanSession | null;
  toasts: ToastNotice[];
  clipboardParts: Part[];
  pasteCount: number;
  past: HistorySnapshot[];
  future: HistorySnapshot[];

  // Actions
  setProjectName: (name: string) => void;
  setPartEditMode: (mode: PartEditMode) => void;
  setActiveToolPopover: (tool: ToolPopoverType) => void;
  setActiveNotePartId: (id: string | null) => void;
  setActiveView: (view: '3d' | 'workshop') => void;
  setGizmoMode: (mode: GizmoMode) => void;
  setUnitMode: (mode: 'mm' | 'cm') => void;
  setShowLiveDimensions: (show: boolean) => void;
  setSnapEnabled: (enabled: boolean) => void;
  setGridSnapStepMm: (step: number) => void;
  setAngleSnapDeg: (deg: number) => void;
  setActiveSnapLines: (lines: SnapLine[]) => void;
  requestCameraView: (view: CameraViewPreset) => void;

  addToast: (message: string, type?: ToastNotice['type']) => void;
  dismissToast: (id: string) => void;

  pushHistory: () => void;
  undo: () => void;
  redo: () => void;

  selectPart: (id: string | null, multi?: boolean, isolateSingle?: boolean) => void;
  setAlignKeyUnitId: (unitId: string | null) => void;
  selectAll: () => void;
  selectGroup: (groupId: string) => void;
  cycleSelectPart: (direction?: 1 | -1) => void;

  addPartFromStock: (stockId: string) => void;
  addCustomPart: (params: {
    length: number;
    width: number;
    thickness: number;
    stockId?: string;
    name?: string;
  }) => void;
  updatePart: (id: string, patch: Partial<Part>, recordHistory?: boolean) => void;
  setPartPivot: (id: string, pivot: PivotAnchor) => void;
  rotatePartWithPivot: (
    id: string,
    newRotation: [number, number, number],
    recordHistory?: boolean
  ) => void;
  rotatePartByWorldAxis: (
    id: string,
    axis: 'x' | 'y' | 'z',
    deltaDeg: number,
    recordHistory?: boolean
  ) => void;
  rotateSelectedByWorldAxis: (axis: 'x' | 'y' | 'z', deltaDeg: number) => void;
  stretchSelectedLengthDelta: (deltaMm: number) => void;
  stretchPartSide: (
    id: string,
    side: 'length-start' | 'length-end' | 'width-start' | 'width-end',
    newTotalDimMm: number,
    recordHistory?: boolean
  ) => void;
  movePartWithSnap: (
    id: string,
    candidatePos: [number, number, number],
    recordHistory?: boolean
  ) => void;
  moveSelectedDelta: (delta: [number, number, number], recordHistory?: boolean) => void;
  dropSelectedToFloor: () => void;
  copySelected: () => void;
  cutSelected: () => void;
  pasteClipboard: () => void;
  duplicateSelected: () => void;
  deleteSelected: () => void;

  // Grouping / Layers & Alignment
  createGroupFromSelected: (name?: string) => void;
  ungroupSelected: () => void;
  ungroup: (groupId: string) => void;
  alignSelectedParts: (
    axis: 'x' | 'y' | 'z',
    mode: 'min' | 'center' | 'max' | 'distribute' | 'butt-min' | 'butt-max'
  ) => void;
  renameGroup: (groupId: string, name: string) => void;
  toggleGroupVisibility: (groupId: string) => void;
  toggleGroupLock: (groupId: string) => void;
  toggleGroupCollapse: (groupId: string) => void;
  assignPartToGroup: (partId: string, groupId: string | null) => void;

  // Parametric Dado / Half-Lap, Bisecting Miter, Floor-Flush Miter, Flush-Trim & Jigsaw Cuts
  createParametricDado: (partAId: string, partBId: string, mode: 'half' | 'full') => void;
  createBisectingMiterJoint: (partAId: string, partBId: string) => void;
  applyFloorFlushMiter: (partId: string) => void;
  trimProtrudingTipAgainstPart: (partId: string, referencePartId: string) => void;
  addJigsawCut: (partId: string, cut: Omit<JigsawCut, 'id'>) => void;
  updateJigsawCut: (partId: string, cutId: string, patch: Partial<JigsawCut>) => void;
  removeJigsawCut: (partId: string, cutId: string) => void;
  removeDadoNotch: (partId: string, dadoId: string) => void;
  validateAndCleanDados: () => void;
  distributeAutoSpacer: (params: {
    partAId: string;
    partBId: string;
    templatePartId: string;
    count: number;
    axis: 'x' | 'y' | 'z';
  }) => void;

  // Room & Optimizer settings
  updateRoom: (patch: Partial<RoomEnvironment>) => void;
  addRoomObstacle: (obstacle: Omit<RoomObstacle, 'id'>) => void;
  updateRoomObstacle: (id: string, patch: Partial<RoomObstacle>) => void;
  removeRoomObstacle: (id: string) => void;
  updateOptimizerSettings: (patch: Partial<CutOptimizerSettings>) => void;

  // Templates & Persistence
  loadTemplate: (templateId: string) => void;
  applyGeneratedProduct: (
    name: string,
    parts: Part[],
    groups: PartGroup[],
    session?: AIPlanSession | null
  ) => void;
  updateAIPlanSession: (session: AIPlanSession | null) => void;
  clearWorkspace: () => void;
  exportProjectJson: () => string;
  importProjectJson: (jsonStr: string) => boolean;
}

const DEFAULT_ROOM: RoomEnvironment = {
  enabled: false,
  width: 3200,
  depth: 2400,
  height: 2500,
  showBackWall: true,
  showLeftWall: true,
  showRightWall: false,
  showBaseboard: true,
  baseboardHeight: 80,
  baseboardThickness: 15,
  obstacles: [
    {
      id: 'obs-window-1',
      type: 'window',
      name: 'חלון קיר אחורי',
      wall: 'back',
      offsetX: 1100,
      offsetY: 950,
      width: 1000,
      height: 1100,
      depth: 40,
    },
    {
      id: 'obs-outlet-1',
      type: 'outlet',
      name: 'שקע חשמל כפול',
      wall: 'back',
      offsetX: 600,
      offsetY: 400,
      width: 140,
      height: 85,
      depth: 15,
    },
  ],
};

const DEFAULT_OPTIMIZER: CutOptimizerSettings = {
  kerfMm: 3,
  edgeTrimMm: 15,
  defaultLumberStockLengthMm: 3600,
  allowNestedMiters: false,
  respectGrainDirection: true,
};

function syncDisconnectedOffcuts(
  inputParts: Part[],
  resetOrphanedExclusions = false
): {
  parts: Part[];
  newlySpawnedIds: string[];
} {
  const baseParts = inputParts.filter((p) => p.detachedFragmentIndex === undefined);
  const existingOffcutsById = new Map<string, Part>();
  for (const p of inputParts) {
    if (p.detachedFragmentIndex !== undefined && p.id.includes('__offcut_')) {
      existingOffcutsById.set(p.id, p);
    }
  }

  const newlySpawnedIds: string[] = [];
  const nextOffcuts: Part[] = [];

  const updatedBaseParts = baseParts.map((p) => {
    const hasCuts =
      p.dadoNotches.length > 0 || (p.jigsawCuts && p.jigsawCuts.length > 0);
    if (!hasCuts) {
      if (p.excludedFragmentIndices && p.excludedFragmentIndices.length > 0) {
        return { ...p, excludedFragmentIndices: undefined };
      }
      return p;
    }

    const islandCount = countPartDisconnectedIslands(p, baseParts);
    if (islandCount <= 1) {
      if (p.excludedFragmentIndices && p.excludedFragmentIndices.length > 0) {
        return { ...p, excludedFragmentIndices: undefined };
      }
      return p;
    }

    const prevExcluded = new Set(
      resetOrphanedExclusions ? [] : p.excludedFragmentIndices || []
    );
    const nextExcluded = new Set<number>();

    for (let fragIdx = 1; fragIdx < islandCount; fragIdx++) {
      nextExcluded.add(fragIdx);
      const deterministicOffcutId = `${p.id}__offcut_${fragIdx}`;
      const existingOffcut = existingOffcutsById.get(deterministicOffcutId);

      if (existingOffcut) {
        nextOffcuts.push({
          ...JSON.parse(JSON.stringify(p)),
          id: deterministicOffcutId,
          name: existingOffcut.name,
          detachedFragmentIndex: fragIdx,
          excludedFragmentIndices: undefined,
          groupId: null,
          locked: false,
          visible: existingOffcut.visible,
        });
      } else if (!prevExcluded.has(fragIdx)) {
        const spawned: Part = {
          ...JSON.parse(JSON.stringify(p)),
          id: deterministicOffcutId,
          name: `${p.name} (שארית מנותקת)`,
          detachedFragmentIndex: fragIdx,
          excludedFragmentIndices: undefined,
          groupId: null,
          locked: false,
          visible: true,
        };
        nextOffcuts.push(spawned);
        newlySpawnedIds.push(deterministicOffcutId);
      }
    }

    return {
      ...p,
      excludedFragmentIndices: Array.from(nextExcluded),
    };
  });

  return {
    parts: [...updatedBaseParts, ...nextOffcuts],
    newlySpawnedIds,
  };
}

function loadInitialState(): {
  projectName: string;
  parts: Part[];
  groups: PartGroup[];
  room: RoomEnvironment;
  optimizerSettings: CutOptimizerSettings;
  aiPlanSession: AIPlanSession | null;
} {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.parts)) {
        const hasNewFormatOffcuts = parsed.parts.some(
          (p: Part) => p.detachedFragmentIndex !== undefined && p.id.includes('__offcut_')
        );
        const synced = syncDisconnectedOffcuts(
          parsed.parts,
          !hasNewFormatOffcuts
        );
        return {
          projectName: parsed.projectName || 'פרויקט נגרות חדש',
          parts: synced.parts,
          groups: parsed.groups || [],
          room: { ...DEFAULT_ROOM, ...(parsed.room || {}) },
          optimizerSettings: {
            ...DEFAULT_OPTIMIZER,
            ...(parsed.optimizerSettings || {}),
          },
          aiPlanSession: parsed.aiPlanSession || null,
        };
      }
    }
  } catch {
    // ignore storage parse errors
  }

  // Open on a clean, empty workspace by default!
  return {
    projectName: 'פרויקט נגרות חדש',
    parts: [],
    groups: [],
    room: { ...DEFAULT_ROOM },
    optimizerSettings: { ...DEFAULT_OPTIMIZER },
    aiPlanSession: null,
  };
}

function saveToLocalStorage(state: {
  projectName: string;
  parts: Part[];
  groups: PartGroup[];
  room: RoomEnvironment;
  optimizerSettings: CutOptimizerSettings;
  aiPlanSession?: AIPlanSession | null;
}) {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        projectName: state.projectName,
        parts: state.parts,
        groups: state.groups,
        room: state.room,
        optimizerSettings: state.optimizerSettings,
        aiPlanSession: state.aiPlanSession ?? null,
      })
    );
  } catch {
    // ignore quota errors
  }
}

const initial = loadInitialState();

export const useProjectStore = create<ProjectState>((set, get) => ({
  projectName: initial.projectName,
  parts: initial.parts,
  groups: initial.groups,
  selectedIds: [],
  alignKeyUnitId: null,
  partEditMode: 'move',
  activeToolPopover: 'none',
  activeNotePartId: null,
  activeView: '3d',
  gizmoMode: 'tinkercad',
  unitMode: 'mm',
  showLiveDimensions: false,
  snapEnabled: true,
  gridSnapStepMm: 5,
  angleSnapDeg: 1,
  activeSnapLines: [],
  cameraPresetRequest: null,
  room: initial.room,
  optimizerSettings: initial.optimizerSettings,
  aiPlanSession: initial.aiPlanSession,
  toasts: [],
  clipboardParts: [],
  pasteCount: 0,
  past: [],
  future: [],

  setProjectName: (projectName) => {
    set({ projectName });
    saveToLocalStorage({ ...get(), projectName });
  },

  setPartEditMode: (partEditMode) => set({ partEditMode }),
  setActiveToolPopover: (activeToolPopover) => set({ activeToolPopover }),
  setActiveNotePartId: (activeNotePartId) => set({ activeNotePartId }),
  setActiveView: (activeView) => set({ activeView }),
  setGizmoMode: (gizmoMode) => set({ gizmoMode }),
  setUnitMode: (unitMode) => set({ unitMode }),
  setShowLiveDimensions: (showLiveDimensions) => set({ showLiveDimensions }),
  setSnapEnabled: (snapEnabled) => set({ snapEnabled, activeSnapLines: [] }),
  setGridSnapStepMm: (gridSnapStepMm) => set({ gridSnapStepMm }),
  setAngleSnapDeg: (angleSnapDeg) => set({ angleSnapDeg }),
  setActiveSnapLines: (activeSnapLines) => set({ activeSnapLines }),

  requestCameraView: (view) =>
    set({ cameraPresetRequest: { view, timestamp: Date.now() } }),

  addToast: (message, type = 'info') => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    set((s) => ({ toasts: [...s.toasts, { id, message, type }] }));
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 5000);
  },

  dismissToast: (id) =>
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  pushHistory: () => {
    const { parts, groups, past } = get();
    const snapshot: HistorySnapshot = {
      parts: JSON.parse(JSON.stringify(parts)),
      groups: JSON.parse(JSON.stringify(groups)),
    };
    set({
      past: [...past.slice(-29), snapshot],
      future: [],
    });
  },

  undo: () => {
    const { past, future, parts, groups } = get();
    if (past.length === 0) return;
    const prev = past[past.length - 1];
    const currentSnap: HistorySnapshot = {
      parts: JSON.parse(JSON.stringify(parts)),
      groups: JSON.parse(JSON.stringify(groups)),
    };
    set({
      parts: prev.parts,
      groups: prev.groups,
      past: past.slice(0, -1),
      future: [currentSnap, ...future],
    });
    saveToLocalStorage({ ...get(), parts: prev.parts, groups: prev.groups });
  },

  redo: () => {
    const { past, future, parts, groups } = get();
    if (future.length === 0) return;
    const next = future[0];
    const currentSnap: HistorySnapshot = {
      parts: JSON.parse(JSON.stringify(parts)),
      groups: JSON.parse(JSON.stringify(groups)),
    };
    set({
      parts: next.parts,
      groups: next.groups,
      past: [...past, currentSnap],
      future: future.slice(1),
    });
    saveToLocalStorage({ ...get(), parts: next.parts, groups: next.groups });
  },

  selectPart: (id, multi = false, isolateSingle = false) => {
    if (!id) {
      set({
        selectedIds: [],
        alignKeyUnitId: null,
        partEditMode: 'move',
        activeToolPopover: 'none',
      });
      return;
    }
    const { parts, selectedIds } = get();
    const clickedPart = parts.find((p) => p.id === id);

    // If part belongs to a group and Alt (`isolateSingle`) is NOT held, select/toggle the entire group as 1 unit!
    const targetIds: string[] =
      !isolateSingle && clickedPart?.groupId
        ? [
            id,
            ...parts
              .filter(
                (p) =>
                  p.groupId === clickedPart.groupId && p.visible && p.id !== id
              )
              .map((p) => p.id),
          ]
        : [id];

    if (multi) {
      const alreadySelected = selectedIds.includes(id);
      if (alreadySelected) {
        const removeSet = new Set(targetIds);
        set({
          selectedIds: selectedIds.filter((i) => !removeSet.has(i)),
          partEditMode: 'move',
        });
      } else {
        const merged = [
          ...selectedIds,
          ...targetIds.filter((t) => !selectedIds.includes(t)),
        ];
        set({ selectedIds: merged, partEditMode: 'move' });
      }
    } else {
      set({
        selectedIds: targetIds,
        alignKeyUnitId: null,
        partEditMode: 'move',
      });
    }
  },

  setAlignKeyUnitId: (alignKeyUnitId) => set({ alignKeyUnitId }),

  selectAll: () => {
    const visibleUnlocked = get()
      .parts.filter((p) => p.visible && !p.locked)
      .map((p) => p.id);
    set({ selectedIds: visibleUnlocked });
  },

  selectGroup: (groupId) => {
    const groupParts = get()
      .parts.filter((p) => p.groupId === groupId && p.visible)
      .map((p) => p.id);
    set({ selectedIds: groupParts });
  },

  cycleSelectPart: (direction = 1) => {
    const visibleUnlocked = get().parts.filter((p) => p.visible && !p.locked);
    if (visibleUnlocked.length === 0) return;
    const { selectedIds } = get();
    const curIdx =
      selectedIds.length > 0
        ? visibleUnlocked.findIndex((p) => p.id === selectedIds[0])
        : -1;
    const nextIdx =
      (curIdx + direction + visibleUnlocked.length) % visibleUnlocked.length;
    set({
      selectedIds: [visibleUnlocked[nextIdx].id],
      partEditMode: 'move',
    });
  },

  addPartFromStock: (stockId) => {
    const stock = getStockById(stockId);
    get().pushHistory();
    const count = get().parts.length + 1;
    const newId = `part-${Date.now().toString(36)}-${count}`;
    const offset = ((count % 5) - 2) * 80;
    const newPart: Part = {
      id: newId,
      name: `${stock.name.split(' ')[0]} ${stock.name.split(' ')[1] || ''} #${count}`,
      stockId: stock.id,
      dimensions: {
        length: stock.defaultLength,
        width: stock.width,
        thickness: stock.thickness,
      },
      miterLengthMode: 'outer',
      position: [offset, stock.thickness / 2, offset],
      rotation: [0, 0, 0],
      pivot: { x: 0, y: 0, z: 0 },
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
      groupId: null,
      visible: true,
      locked: false,
    };

    const nextParts = [...get().parts, newPart];
    set({ parts: nextParts, selectedIds: [newId] });
    saveToLocalStorage({ ...get(), parts: nextParts });
    get().addToast(`נוסף רכיב: ${newPart.name}`, 'success');
  },

  addCustomPart: ({ length, width, thickness, stockId = 'pine-5x10', name }) => {
    const stock = getStockById(stockId);
    const cleanLen = Math.max(40, Math.min(4800, Math.round(Number(length) || 800)));
    const cleanW = Math.max(15, Math.min(1220, Math.round(Number(width) || 95)));
    const cleanT = Math.max(6, Math.min(300, Math.round(Number(thickness) || 45)));

    get().pushHistory();
    const count = get().parts.length + 1;
    const newId = `custom-${Date.now().toString(36)}-${count}`;
    const offset = ((count % 5) - 2) * 80;
    const newPart: Part = {
      id: newId,
      name: name?.trim() || `קרש ${cleanT}×${cleanW} #${count}`,
      stockId: stock.id,
      dimensions: {
        length: cleanLen,
        width: cleanW,
        thickness: cleanT,
      },
      miterLengthMode: 'outer',
      position: [offset, cleanT / 2, offset],
      rotation: [0, 0, 0],
      pivot: { x: 0, y: 0, z: 0 },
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
      groupId: null,
      visible: true,
      locked: false,
    };

    const nextParts = [...get().parts, newPart];
    set({ parts: nextParts, selectedIds: [newId] });
    saveToLocalStorage({ ...get(), parts: nextParts });
    get().addToast(
      `נוסף קרש מותאם: ${cleanLen}×${cleanW}×${cleanT} מ"מ`,
      'success'
    );
  },

  updatePart: (id, patch, recordHistory = true) => {
    const existing = get().parts.find((p) => p.id === id);
    if (!existing || (existing.locked && patch.locked === undefined)) return;
    if (recordHistory) get().pushHistory();

    const nextParts = get().parts.map((p) => (p.id === id ? { ...p, ...patch } : p));
    set({ parts: nextParts });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
  },

  setPartPivot: (id, pivot) => {
    const nextParts = get().parts.map((p) => (p.id === id ? { ...p, pivot } : p));
    set({ parts: nextParts });
    saveToLocalStorage({ ...get(), parts: nextParts });
  },

  rotatePartWithPivot: (id, newRotation, recordHistory = true) => {
    const { parts, selectedIds } = get();
    const part = parts.find((p) => p.id === id);
    if (!part || part.locked) return;
    if (recordHistory) get().pushHistory();

    const movingIds = selectedIds.includes(id) ? selectedIds : [id];
    const movingParts = parts.filter((p) => movingIds.includes(p.id) && !p.locked);

    if (movingParts.length > 1) {
      // Rotate the entire selected group/assembly as one rigid 3D unit around `part`'s pivot!
      const qInit = getPartQuaternion(part.rotation);
      const qTarget = getPartQuaternion(newRotation);
      const qDelta = qTarget.clone().multiply(qInit.clone().invert()).normalize();
      const pivotWorld = getPivotWorldPosition(part);
      const updatesMap = rotateAssemblyAroundWorldPoint(
        movingParts,
        pivotWorld,
        qDelta
      );
      const nextParts = parts.map((p) =>
        updatesMap.has(p.id) ? { ...p, ...updatesMap.get(p.id)! } : p
      );
      set({ parts: nextParts });
      get().validateAndCleanDados();
      saveToLocalStorage({ ...get(), parts: get().parts });
      return;
    }

    const { position, rotation } = rotatePartAroundPivot(part, newRotation);
    const nextParts = parts.map((p) =>
      p.id === id ? { ...p, position, rotation } : p
    );
    set({ parts: nextParts });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
  },

  rotatePartByWorldAxis: (id, axis, deltaDeg, recordHistory = true) => {
    const { parts, selectedIds } = get();
    const part = parts.find((p) => p.id === id);
    if (!part || part.locked) return;
    if (recordHistory) get().pushHistory();

    const movingIds = selectedIds.includes(id) ? selectedIds : [id];
    const movingParts = parts.filter((p) => movingIds.includes(p.id) && !p.locked);

    if (movingParts.length > 1) {
      const axisVec =
        axis === 'x'
          ? new THREE.Vector3(1, 0, 0)
          : axis === 'y'
          ? new THREE.Vector3(0, 1, 0)
          : new THREE.Vector3(0, 0, 1);
      const qDelta = new THREE.Quaternion().setFromAxisAngle(
        axisVec,
        degToRad(deltaDeg)
      );
      const pivotWorld = getPivotWorldPosition(part);
      const updatesMap = rotateAssemblyAroundWorldPoint(
        movingParts,
        pivotWorld,
        qDelta
      );
      const nextParts = parts.map((p) =>
        updatesMap.has(p.id) ? { ...p, ...updatesMap.get(p.id)! } : p
      );
      set({ parts: nextParts });
      get().validateAndCleanDados();
      saveToLocalStorage({ ...get(), parts: get().parts });
      return;
    }

    const nextRot = computeWorldAxisRotation(part.rotation, axis, deltaDeg);
    const { position, rotation } = rotatePartAroundPivot(part, nextRot);
    const nextParts = parts.map((p) =>
      p.id === id ? { ...p, position, rotation } : p
    );
    set({ parts: nextParts });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
  },

  rotateSelectedByWorldAxis: (axis, deltaDeg) => {
    const { parts, selectedIds } = get();
    if (selectedIds.length === 0) return;
    const primary = parts.find((p) => p.id === selectedIds[0]);
    if (!primary) return;
    get().rotatePartByWorldAxis(primary.id, axis, deltaDeg, true);
  },

  stretchSelectedLengthDelta: (deltaMm) => {
    const { selectedIds, parts } = get();
    if (selectedIds.length === 0) return;
    const primary = parts.find((p) => p.id === selectedIds[0]);
    if (!primary || primary.locked) return;
    get().stretchPartSide(
      primary.id,
      'length-end',
      primary.dimensions.length + deltaMm,
      true
    );
  },

  stretchPartSide: (id, side, newTotalDimMm, recordHistory = false) => {
    const part = get().parts.find((p) => p.id === id);
    if (!part || part.locked) return;
    const stock = getStockById(part.stockId);
    if (stock.category === 'hardware') return;
    if ((side === 'width-start' || side === 'width-end') && stock.category !== 'sheet') {
      return;
    }

    if (recordHistory) get().pushHistory();

    const clamped = Math.max(50, Math.min(4800, Math.round(newTotalDimMm)));
    const quat = getPartQuaternion(part.rotation);

    if (side === 'length-start' || side === 'length-end') {
      const oldLen = part.dimensions.length;
      const delta = clamped - oldLen;
      if (Math.abs(delta) < 0.5) return;

      // Move center along local X so the opposite end stays anchored!
      const dirSign = side === 'length-end' ? 1 : -1;
      const localShift = getPartWorldBounds(part).axisX
        .clone()
        .multiplyScalar((delta / 2) * dirSign);

      const newPos: [number, number, number] = [
        Math.round((part.position[0] + localShift.x) * 10) / 10,
        Math.round((part.position[1] + localShift.y) * 10) / 10,
        Math.round((part.position[2] + localShift.z) * 10) / 10,
      ];

      const nextParts = get().parts.map((p) =>
        p.id === id
          ? {
              ...p,
              dimensions: { ...p.dimensions, length: clamped },
              position: newPos,
            }
          : p
      );
      set({ parts: nextParts });
    } else {
      // width-start or width-end for sheets (local Z axis)
      const oldW = part.dimensions.width;
      const clampedW = Math.max(50, Math.min(1220, clamped));
      const delta = clampedW - oldW;
      if (Math.abs(delta) < 0.5) return;

      const dirSign = side === 'width-end' ? 1 : -1;
      const localShift = getPartWorldBounds(part).axisZ
        .clone()
        .multiplyScalar((delta / 2) * dirSign);

      void quat;
      const newPos: [number, number, number] = [
        Math.round((part.position[0] + localShift.x) * 10) / 10,
        Math.round((part.position[1] + localShift.y) * 10) / 10,
        Math.round((part.position[2] + localShift.z) * 10) / 10,
      ];

      const nextParts = get().parts.map((p) =>
        p.id === id
          ? {
              ...p,
              dimensions: { ...p.dimensions, width: clampedW },
              position: newPos,
            }
          : p
      );
      set({ parts: nextParts });
    }

    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
  },

  movePartWithSnap: (id, candidatePos, recordHistory = false) => {
    const { parts, room, snapEnabled, gridSnapStepMm, selectedIds } = get();
    const part = parts.find((p) => p.id === id);
    if (!part || part.locked) return;
    if (recordHistory) get().pushHistory();

    const step = Math.max(1, gridSnapStepMm || 1);
    const gridPos: [number, number, number] = [
      Math.round(candidatePos[0] / step) * step,
      Math.round(candidatePos[1] / step) * step,
      Math.round(candidatePos[2] / step) * step,
    ];

    let finalPos = gridPos;
    let snapLines: SnapLine[] = [];

    const movingIds = selectedIds.includes(id) ? selectedIds : [id];
    const otherParts = parts.filter((p) => !movingIds.includes(p.id));

    if (snapEnabled) {
      const res = computeSmartSnap(part, gridPos, otherParts, room, 18);
      finalPos = res.snappedPosition;
      snapLines = res.snapLines;
    } else {
      // Still keep above floor Y=0
      const b = getPartWorldBounds({ ...part, position: gridPos });
      if (b.min[1] < 0) {
        finalPos = [
          gridPos[0],
          gridPos[1] - b.min[1],
          gridPos[2],
        ];
      }
    }

    const delta: [number, number, number] = [
      finalPos[0] - part.position[0],
      finalPos[1] - part.position[1],
      finalPos[2] - part.position[2],
    ];

    // Clamp floor Y=0 across the entire moving assembly as a rigid unit so elevated group members never collapse
    const movingParts = parts.filter((p) => movingIds.includes(p.id) && !p.locked);
    let minAssemblyY = Infinity;
    for (const mp of movingParts) {
      const b = getPartWorldBounds({
        ...mp,
        position: [
          mp.position[0] + delta[0],
          mp.position[1] + delta[1],
          mp.position[2] + delta[2],
        ],
      });
      if (b.min[1] < minAssemblyY) minAssemblyY = b.min[1];
    }
    if (minAssemblyY < 0) {
      delta[1] -= minAssemblyY;
    }

    const nextParts = parts.map((p) => {
      if (movingIds.includes(p.id) && !p.locked) {
        return {
          ...p,
          position: [
            Math.round((p.position[0] + delta[0]) * 10) / 10,
            Math.round((p.position[1] + delta[1]) * 10) / 10,
            Math.round((p.position[2] + delta[2]) * 10) / 10,
          ] as [number, number, number],
        };
      }
      return p;
    });

    set({ parts: nextParts, activeSnapLines: snapLines });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
  },

  moveSelectedDelta: (delta, recordHistory = true) => {
    const { parts, selectedIds } = get();
    if (selectedIds.length === 0) return;
    const movingParts = parts.filter(
      (p) => selectedIds.includes(p.id) && !p.locked && p.visible
    );
    if (movingParts.length === 0) return;
    if (recordHistory) get().pushHistory();

    // Clamp floor Y=0 across the entire selected assembly as a rigid body!
    const effDelta: [number, number, number] = [...delta];
    let minAssemblyY = Infinity;
    for (const mp of movingParts) {
      const b = getPartWorldBounds({
        ...mp,
        position: [
          mp.position[0] + effDelta[0],
          mp.position[1] + effDelta[1],
          mp.position[2] + effDelta[2],
        ],
      });
      if (b.min[1] < minAssemblyY) minAssemblyY = b.min[1];
    }
    if (minAssemblyY < 0) {
      effDelta[1] -= minAssemblyY;
    }

    const nextParts = parts.map((p) => {
      if (!selectedIds.includes(p.id) || p.locked) return p;
      return {
        ...p,
        position: [
          Math.round((p.position[0] + effDelta[0]) * 10) / 10,
          Math.round((p.position[1] + effDelta[1]) * 10) / 10,
          Math.round((p.position[2] + effDelta[2]) * 10) / 10,
        ] as [number, number, number],
      };
    });

    set({ parts: nextParts });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
  },

  dropSelectedToFloor: () => {
    const { parts, selectedIds } = get();
    const movingParts = parts.filter(
      (p) => selectedIds.includes(p.id) && !p.locked && p.visible
    );
    if (movingParts.length === 0) return;
    get().pushHistory();

    // Find the lowest point across the entire selected group/assembly so it drops as 1 rigid unit!
    let minAssemblyY = Infinity;
    for (const mp of movingParts) {
      const b = getPartWorldBounds(mp);
      if (b.min[1] < minAssemblyY) minAssemblyY = b.min[1];
    }
    if (!Number.isFinite(minAssemblyY)) return;

    const nextParts = parts.map((p) => {
      if (!selectedIds.includes(p.id) || p.locked) return p;
      const nextY = Math.round((p.position[1] - minAssemblyY) * 10) / 10;
      return {
        ...p,
        position: [p.position[0], nextY, p.position[2]] as [number, number, number],
      };
    });

    set({ parts: nextParts });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
    get().addToast('הבחירה הונחה צמוד לרצפה (Y=0) כיחידה אחת', 'info');
  },

  copySelected: () => {
    const { parts, selectedIds } = get();
    if (selectedIds.length === 0) return;
    const selectedParts = parts
      .filter((p) => selectedIds.includes(p.id))
      .map((p) => JSON.parse(JSON.stringify(p)) as Part);
    if (selectedParts.length === 0) return;

    set({ clipboardParts: selectedParts, pasteCount: 0 });
    get().addToast(
      `הועתקו ללוח ${selectedParts.length} חלקים (לחץ Ctrl+V להדבקה)`,
      'info'
    );
  },

  cutSelected: () => {
    const { parts, selectedIds } = get();
    if (selectedIds.length === 0) return;
    const selectedParts = parts
      .filter((p) => selectedIds.includes(p.id) && !p.locked)
      .map((p) => JSON.parse(JSON.stringify(p)) as Part);
    if (selectedParts.length === 0) return;

    get().pushHistory();
    const nextParts = parts.filter((p) => !selectedIds.includes(p.id) || p.locked);
    set({
      parts: nextParts,
      selectedIds: [],
      clipboardParts: selectedParts,
      pasteCount: 0,
    });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
    get().addToast(
      `נגזרו ללוח ${selectedParts.length} חלקים (לחץ Ctrl+V להדבקה)`,
      'info'
    );
  },

  pasteClipboard: () => {
    const { parts, clipboardParts, pasteCount } = get();
    if (clipboardParts.length === 0) return;
    get().pushHistory();

    const nextPasteCount = pasteCount + 1;
    const offset = 60 * nextPasteCount;
    const newClones: Part[] = [];
    const newIds: string[] = [];

    for (const orig of clipboardParts) {
      const cloneId = `part-${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 6)}`;
      newIds.push(cloneId);
      const cleanName = orig.name.replace(/\s*\(עותק\)$/, '');
      newClones.push({
        ...JSON.parse(JSON.stringify(orig)),
        id: cloneId,
        name: `${cleanName} (עותק)`,
        position: [
          orig.position[0] + offset,
          orig.position[1],
          orig.position[2] + offset,
        ],
        dadoNotches: [],
        locked: false,
      });
    }

    const nextParts = [...parts, ...newClones];
    set({
      parts: nextParts,
      selectedIds: newIds,
      pasteCount: nextPasteCount,
    });
    saveToLocalStorage({ ...get(), parts: nextParts });
    get().addToast(`הודבקו ${newClones.length} חלקים`, 'success');
  },

  duplicateSelected: () => {
    const { parts, selectedIds } = get();
    if (selectedIds.length === 0) return;
    get().pushHistory();

    const newClones: Part[] = [];
    const newIds: string[] = [];

    for (const id of selectedIds) {
      const orig = parts.find((p) => p.id === id);
      if (!orig) continue;
      const cloneId = `part-${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 6)}`;
      newIds.push(cloneId);
      newClones.push({
        ...JSON.parse(JSON.stringify(orig)),
        id: cloneId,
        name: `${orig.name} (עותק)`,
        position: [orig.position[0] + 80, orig.position[1], orig.position[2] + 80],
        dadoNotches: [],
        locked: false,
      });
    }

    const nextParts = [...parts, ...newClones];
    set({ parts: nextParts, selectedIds: newIds });
    saveToLocalStorage({ ...get(), parts: nextParts });
    get().addToast(`שוכפלו ${newClones.length} חלקים`, 'success');
  },

  deleteSelected: () => {
    const { parts, selectedIds } = get();
    if (selectedIds.length === 0) return;
    get().pushHistory();

    const nextParts = parts.filter((p) => !selectedIds.includes(p.id) || p.locked);
    set({ parts: nextParts, selectedIds: [] });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
    get().addToast('החלקים הנבחרים נמחקו', 'info');
  },

  createGroupFromSelected: (name) => {
    const { parts, groups, selectedIds } = get();
    if (selectedIds.length === 0) return;
    get().pushHistory();

    const colors = ['#f59e0b', '#10b981', '#38bdf8', '#a855f7', '#ec4899', '#eab308'];
    const newGroupId = `grp-${Date.now().toString(36)}`;
    const groupName = name?.trim() || `קבוצה ${groups.length + 1}`;
    const newGroup: PartGroup = {
      id: newGroupId,
      name: groupName,
      color: colors[groups.length % colors.length],
      visible: true,
      locked: false,
      collapsed: false,
    };

    const nextParts = parts.map((p) =>
      selectedIds.includes(p.id) ? { ...p, groupId: newGroupId } : p
    );
    const nextGroups = [...groups, newGroup];
    set({ parts: nextParts, groups: nextGroups });
    saveToLocalStorage({ ...get(), parts: nextParts, groups: nextGroups });
    get().addToast(`נוצרה קבוצה חדשה: "${groupName}"`, 'success');
  },

  ungroup: (groupId) => {
    const { parts, groups } = get();
    get().pushHistory();
    const nextParts = parts.map((p) =>
      p.groupId === groupId ? { ...p, groupId: null } : p
    );
    const nextGroups = groups.filter((g) => g.id !== groupId);
    set({ parts: nextParts, groups: nextGroups });
    saveToLocalStorage({ ...get(), parts: nextParts, groups: nextGroups });
    get().addToast('הקבוצה פורקה ליחידות בודדות', 'info');
  },

  ungroupSelected: () => {
    const { parts, groups, selectedIds } = get();
    if (selectedIds.length === 0) return;
    const groupIdsToDissolve = new Set<string>();
    for (const p of parts) {
      if (selectedIds.includes(p.id) && p.groupId) {
        groupIdsToDissolve.add(p.groupId);
      }
    }
    if (groupIdsToDissolve.size === 0) return;
    get().pushHistory();
    const nextParts = parts.map((p) =>
      p.groupId && groupIdsToDissolve.has(p.groupId)
        ? { ...p, groupId: null }
        : p
    );
    const nextGroups = groups.filter((g) => !groupIdsToDissolve.has(g.id));
    set({ parts: nextParts, groups: nextGroups });
    saveToLocalStorage({ ...get(), parts: nextParts, groups: nextGroups });
    get().addToast('הקבוצה פורקה ליחידות בודדות', 'info');
  },

  alignSelectedParts: (axis, mode) => {
    const { parts, groups, selectedIds, alignKeyUnitId } = get();
    const units = buildSelectedAlignUnits(parts, groups, selectedIds);
    if (units.length === 0) return;

    get().pushHistory();
    const axisIdx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;

    if (units.length === 1) {
      // Single unit (single beam OR single entire group): align as 1 rigid unit to Workplane center (0) or floor (Y=0)
      const u = units[0];
      let delta = 0;
      if (axis === 'y' && mode === 'min') {
        delta = -u.bounds.min[1];
      } else if (mode === 'center') {
        delta = -u.bounds.center[axisIdx];
      }
      const memberSet = new Set(u.memberIds);
      const nextParts = parts.map((item) => {
        if (!memberSet.has(item.id)) return item;
        const np: [number, number, number] = [...item.position];
        np[axisIdx] = Math.round((np[axisIdx] + delta) * 10) / 10;
        return { ...item, position: np };
      });
      set({ parts: nextParts });
      get().validateAndCleanDados();
      saveToLocalStorage({ ...get(), parts: nextParts });
      get().addToast('היחידה יושרה למרכז משטח העבודה', 'success');
      return;
    }

    if (mode === 'distribute') {
      if (units.length < 3) {
        get().addToast('בחר לפחות 3 יחידות (קורות או קבוצות) לפיזור במרווחים שווים', 'info');
        return;
      }
      const sorted = [...units].sort(
        (a, b) => a.bounds.center[axisIdx] - b.bounds.center[axisIdx]
      );
      const firstB = sorted[0].bounds;
      const lastB = sorted[sorted.length - 1].bounds;
      const totalSpan = lastB.min[axisIdx] - firstB.max[axisIdx];
      const innerThicknessSum = sorted
        .slice(1, -1)
        .reduce((acc, u) => acc + u.bounds.size[axisIdx], 0);
      const gap = (totalSpan - innerThicknessSum) / (sorted.length - 1);

      let cursor = firstB.max[axisIdx] + gap;
      const deltaByPartId = new Map<string, number>();
      for (let i = 1; i < sorted.length - 1; i++) {
        const u = sorted[i];
        const targetCenter = cursor + u.bounds.size[axisIdx] / 2;
        const delta = targetCenter - u.bounds.center[axisIdx];
        for (const pid of u.memberIds) {
          deltaByPartId.set(pid, delta);
        }
        cursor += u.bounds.size[axisIdx] + gap;
      }

      const nextParts = parts.map((p) => {
        if (!deltaByPartId.has(p.id)) return p;
        const np: [number, number, number] = [...p.position];
        np[axisIdx] = Math.round((np[axisIdx] + deltaByPartId.get(p.id)!) * 10) / 10;
        return { ...p, position: np };
      });
      set({ parts: nextParts });
      get().validateAndCleanDados();
      saveToLocalStorage({ ...get(), parts: nextParts });
      get().addToast(
        `היחידות פוזרו במרווח שווה בציר ${axis.toUpperCase()}`,
        'success'
      );
      return;
    }

    // Illustrator-style Key Object ("קורת אם / יחידת אם") vs Selection Bounding Box
    const keyUnit = alignKeyUnitId
      ? units.find((u) => u.unitId === alignKeyUnitId)
      : undefined;

    let minCoord = Infinity;
    let maxCoord = -Infinity;
    for (const u of units) {
      if (u.bounds.min[axisIdx] < minCoord) minCoord = u.bounds.min[axisIdx];
      if (u.bounds.max[axisIdx] > maxCoord) maxCoord = u.bounds.max[axisIdx];
    }
    const midCoord = (minCoord + maxCoord) / 2;

    const deltaByPartId = new Map<string, number>();

    for (const u of units) {
      if (keyUnit && u.unitId === keyUnit.unitId) {
        // Key Object stays 100% stationary!
        for (const pid of u.memberIds) deltaByPartId.set(pid, 0);
        continue;
      }

      let delta = 0;
      if (keyUnit) {
        // Align / butt directly to Key Object ("קורת אם")
        if (mode === 'min') delta = keyUnit.bounds.min[axisIdx] - u.bounds.min[axisIdx];
        else if (mode === 'max') delta = keyUnit.bounds.max[axisIdx] - u.bounds.max[axisIdx];
        else if (mode === 'center') delta = keyUnit.bounds.center[axisIdx] - u.bounds.center[axisIdx];
        else if (mode === 'butt-min') delta = keyUnit.bounds.min[axisIdx] - u.bounds.max[axisIdx];
        else if (mode === 'butt-max') delta = keyUnit.bounds.max[axisIdx] - u.bounds.min[axisIdx];
      } else {
        // Align to overall selection bounds
        if (mode === 'min' || mode === 'butt-min') delta = minCoord - u.bounds.min[axisIdx];
        else if (mode === 'max' || mode === 'butt-max') delta = maxCoord - u.bounds.max[axisIdx];
        else if (mode === 'center') delta = midCoord - u.bounds.center[axisIdx];
      }

      for (const pid of u.memberIds) {
        deltaByPartId.set(pid, delta);
      }
    }

    const nextParts = parts.map((p) => {
      if (!deltaByPartId.has(p.id)) return p;
      const d = deltaByPartId.get(p.id)!;
      const np: [number, number, number] = [...p.position];
      np[axisIdx] = Math.round((np[axisIdx] + d) * 10) / 10;
      return { ...p, position: np };
    });

    set({ parts: nextParts });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: nextParts });
    get().addToast(
      keyUnit
        ? `יושר לפי "${keyUnit.label}" בציר ${axis.toUpperCase()}`
        : `יושרו ${units.length} יחידות בציר ${axis.toUpperCase()}`,
      'success'
    );
  },

  renameGroup: (groupId, name) => {
    const nextGroups = get().groups.map((g) =>
      g.id === groupId ? { ...g, name } : g
    );
    set({ groups: nextGroups });
    saveToLocalStorage({ ...get(), groups: nextGroups });
  },

  toggleGroupVisibility: (groupId) => {
    const { groups, parts } = get();
    const grp = groups.find((g) => g.id === groupId);
    if (!grp) return;
    const nextVisible = !grp.visible;
    const nextGroups = groups.map((g) =>
      g.id === groupId ? { ...g, visible: nextVisible } : g
    );
    const nextParts = parts.map((p) =>
      p.groupId === groupId ? { ...p, visible: nextVisible } : p
    );
    set({ groups: nextGroups, parts: nextParts });
    saveToLocalStorage({ ...get(), groups: nextGroups, parts: nextParts });
  },

  toggleGroupLock: (groupId) => {
    const { groups, parts } = get();
    const grp = groups.find((g) => g.id === groupId);
    if (!grp) return;
    const nextLocked = !grp.locked;
    const nextGroups = groups.map((g) =>
      g.id === groupId ? { ...g, locked: nextLocked } : g
    );
    const nextParts = parts.map((p) =>
      p.groupId === groupId ? { ...p, locked: nextLocked } : p
    );
    set({ groups: nextGroups, parts: nextParts });
    saveToLocalStorage({ ...get(), groups: nextGroups, parts: nextParts });
  },

  toggleGroupCollapse: (groupId) => {
    const nextGroups = get().groups.map((g) =>
      g.id === groupId ? { ...g, collapsed: !g.collapsed } : g
    );
    set({ groups: nextGroups });
  },

  assignPartToGroup: (partId, groupId) => {
    const nextParts = get().parts.map((p) =>
      p.id === partId ? { ...p, groupId } : p
    );
    set({ parts: nextParts });
    saveToLocalStorage({ ...get(), parts: nextParts });
  },

  createParametricDado: (partAId, partBId, mode) => {
    const { parts } = get();
    const partA = parts.find((p) => p.id === partAId);
    const partB = parts.find((p) => p.id === partBId);
    if (!partA || !partB) return;
    get().pushHistory();

    // Determine which beam is the continuous spanning beam vs the angled/meeting beam(s)
    // When creating a Full Dado (`mode === 'full'`) at an A-frame / pergola joint where a ridge/crossbeam
    // intersects multiple legs at the same joint, automatically apply the housing notch on all legs intersecting
    // the cutter beam (or on the selected beam against all crossing beams at that joint) so all ⚠️ badges clear immediately!
    const collisions = detectPartCollisions(parts);
    const lenA = partA.dimensions.length;
    const lenB = partB.dimensions.length;

    // If user clicked "Dado" between A and B, check if B (or A) is a crossbeam intersecting other legs at the same joint
    const cutterPart =
      mode === 'full' && partA.dadoNotches.length === 0 && lenB >= lenA * 1.15
        ? partB
        : partB;
    const notchedIds = new Set<string>([partAId]);

    if (mode === 'full') {
      // Also notch any sibling beams that intersect `partB` and also touch `partA` (like the pair of A-frame legs at the apex!)
      const siblingsTouchingA = new Set(
        collisions
          .filter((c) => c.partAId === partAId || c.partBId === partAId)
          .map((c) => (c.partAId === partAId ? c.partBId : c.partAId))
      );
      for (const col of collisions) {
        const other =
          col.partAId === cutterPart.id
            ? col.partBId
            : col.partBId === cutterPart.id
            ? col.partAId
            : null;
        if (other && siblingsTouchingA.has(other)) {
          notchedIds.add(other);
        }
      }
    }

    const nextParts: Part[] = parts.map((p) => {
      if (notchedIds.has(p.id) && p.id !== cutterPart.id) {
        const filtered = p.dadoNotches.filter(
          (d) => d.cutterPartId !== cutterPart.id
        );
        return {
          ...p,
          dadoNotches: [
            ...filtered,
            {
              id: `dado-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
              cutterPartId: cutterPart.id,
              cutterPartName: cutterPart.name,
              mode,
            },
          ],
        };
      }
      // When mode === 'half' (Half-Lap joint), also carve the complementary 50% on partB so they interlock flush!
      if (mode === 'half' && p.id === partBId) {
        const filtered = p.dadoNotches.filter((d) => d.cutterPartId !== partAId);
        return {
          ...p,
          dadoNotches: [
            ...filtered,
            {
              id: `dado-${Date.now()}-${Math.random().toString(36).slice(2, 5)}-b`,
              cutterPartId: partAId,
              cutterPartName: partA.name,
              mode: 'half' as const,
            },
          ],
        };
      }
      return p;
    });

    const { parts: allResultParts, newlySpawnedIds } =
      syncDisconnectedOffcuts(nextParts);
    set({
      parts: allResultParts,
      ...(newlySpawnedIds.length > 0
        ? { selectedIds: newlySpawnedIds }
        : {}),
    });
    saveToLocalStorage({ ...get(), parts: allResultParts });
    get().addToast(
      newlySpawnedIds.length > 0
        ? `נוצרה מגרעת — שארית מנותקת הופרדה לחלק עצמאי (לחץ Delete למחיקה)`
        : `נוצרה מגרעת ${mode === 'half' ? 'חצי-חצי' : 'מלאה (Dado)'}`,
      'success'
    );
  },

  createBisectingMiterJoint: (partAId, partBId) => {
    const { parts } = get();
    const partA = parts.find((p) => p.id === partAId);
    const partB = parts.find((p) => p.id === partBId);
    if (!partA || !partB) return;
    get().pushHistory();

    const { partAUpdates, partBUpdates, halfAngleDeg } =
      computeBisectingMiterJoint(partA, partB);

    const nextParts = parts.map((p) => {
      if (p.id === partAId) return { ...p, ...partAUpdates };
      if (p.id === partBId) return { ...p, ...partBUpdates };
      return p;
    });

    set({ parts: nextParts });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
    get().addToast(
      `נוצר חיבור גרונג חצי-חצי מדויק (${halfAngleDeg}°) במפגש "${partA.name}" ו-"${partB.name}"`,
      'success'
    );
  },

  applyFloorFlushMiter: (partId) => {
    const { parts, selectedIds } = get();
    const targetIds = selectedIds.includes(partId) ? selectedIds : [partId];
    const targetParts = parts.filter((p) => targetIds.includes(p.id) && !p.locked);
    if (targetParts.length === 0) return;
    get().pushHistory();

    let lastAngle = 0;
    const updatesMap = new Map<string, Partial<Part>>();
    for (const tp of targetParts) {
      const { partUpdates, angleDeg } = computeFloorFlushMiter(tp);
      updatesMap.set(tp.id, partUpdates);
      lastAngle = angleDeg;
    }

    const nextParts = parts.map((p) =>
      updatesMap.has(p.id) ? { ...p, ...updatesMap.get(p.id)! } : p
    );

    set({ parts: nextParts });
    get().validateAndCleanDados();
    saveToLocalStorage({ ...get(), parts: get().parts });
    get().addToast(
      `בוצע חיתוך גרונג ליישור מלא עם קו הרצפה (${lastAngle}°, Y=0)`,
      'success'
    );
  },

  trimProtrudingTipAgainstPart: (partId, referencePartId) => {
    const { parts } = get();
    const part = parts.find((p) => p.id === partId);
    const refPart = parts.find((p) => p.id === referencePartId);
    if (!part || !refPart) return;
    get().pushHistory();

    const nextParts = parts.map((p) => {
      if (p.id !== partId) return p;
      const existing = (p.jigsawCuts || []).filter(
        (c) => !(c.type === 'trim-plane' && c.referencePartId === referencePartId)
      );
      return {
        ...p,
        jigsawCuts: [
          ...existing,
          {
            id: `trim-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            type: 'trim-plane' as const,
            label: `קטימת קצה (${refPart.name})`,
            referencePartId,
            offsetMm: 0,
            angleDeg: 0,
            edge: 'top' as const,
          },
        ],
      };
    });

    set({ parts: nextParts });
    saveToLocalStorage({ ...get(), parts: nextParts });
    get().addToast(`נחתך קצה מבצבץ לפי "${refPart.name}"`, 'success');
  },

  addJigsawCut: (partId, cut) => {
    const { parts } = get();
    const part = parts.find((p) => p.id === partId);
    if (!part || part.locked) return;
    get().pushHistory();

    const newCut: JigsawCut = {
      ...cut,
      id: `jigsaw-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    };

    const nextParts = parts.map((p) =>
      p.id === partId
        ? { ...p, jigsawCuts: [...(p.jigsawCuts || []), newCut] }
        : p
    );
    const synced = syncDisconnectedOffcuts(nextParts);
    set({ parts: synced.parts });
    saveToLocalStorage({ ...get(), parts: synced.parts });
    get().addToast(`נוסף חיתוך ג'יגסו: ${cut.label}`, 'success');
  },

  updateJigsawCut: (partId, cutId, patch) => {
    const { parts } = get();
    const nextParts = parts.map((p) => {
      if (p.id !== partId) return p;
      return {
        ...p,
        jigsawCuts: (p.jigsawCuts || []).map((c) =>
          c.id === cutId ? { ...c, ...patch } : c
        ),
      };
    });
    const synced = syncDisconnectedOffcuts(nextParts);
    set({ parts: synced.parts });
    saveToLocalStorage({ ...get(), parts: synced.parts });
  },

  removeJigsawCut: (partId, cutId) => {
    get().pushHistory();
    const nextParts = get().parts.map((p) =>
      p.id === partId
        ? {
            ...p,
            jigsawCuts: (p.jigsawCuts || []).filter((c) => c.id !== cutId),
          }
        : p
    );
    const synced = syncDisconnectedOffcuts(nextParts, true);
    set({ parts: synced.parts });
    saveToLocalStorage({ ...get(), parts: synced.parts });
    get().addToast('חיתוך הג\'יגסו הוסר', 'info');
  },

  removeDadoNotch: (partId, dadoId) => {
    get().pushHistory();
    const nextParts = get().parts.map((p) =>
      p.id === partId
        ? { ...p, dadoNotches: p.dadoNotches.filter((d) => d.id !== dadoId) }
        : p
    );
    const synced = syncDisconnectedOffcuts(nextParts, true);
    set({ parts: synced.parts });
    saveToLocalStorage({ ...get(), parts: synced.parts });
    get().addToast('המגרעת הוסרה', 'info');
  },

  validateAndCleanDados: () => {
    const { parts } = get();
    const collisions = detectPartCollisions(parts);
    const activePairs = new Set<string>();
    for (const c of collisions) {
      activePairs.add(`${c.partAId}__${c.partBId}`);
      activePairs.add(`${c.partBId}__${c.partAId}`);
    }

    let removedMessages: string[] = [];
    let changed = false;

    const cleanedParts = parts.map((p) => {
      if (p.dadoNotches.length === 0) return p;
      const validDados = p.dadoNotches.filter((d) => {
        const cutterExists = parts.some((other) => other.id === d.cutterPartId && other.visible);
        const stillIntersecting = activePairs.has(`${p.id}__${d.cutterPartId}`);
        if (!cutterExists || !stillIntersecting) {
          changed = true;
          removedMessages.push(
            `המגרעת בחלק "${p.name}" (מול "${d.cutterPartName}") נמחקה אוטומטית כי הקורות כבר אינן חוצות זו את זו.`
          );
          return false;
        }
        return true;
      });
      return validDados.length === p.dadoNotches.length
        ? p
        : { ...p, dadoNotches: validDados };
    });

    const synced = syncDisconnectedOffcuts(cleanedParts);
    set({ parts: synced.parts });
    if (changed) {
      for (const msg of removedMessages) {
        get().addToast(msg, 'warning');
      }
    }
  },

  distributeAutoSpacer: ({ partAId, partBId, templatePartId, count, axis }) => {
    const { parts } = get();
    const partA = parts.find((p) => p.id === partAId);
    const partB = parts.find((p) => p.id === partBId);
    const template = parts.find((p) => p.id === templatePartId);
    if (!partA || !partB || !template || count < 1 || count > 30) return;

    get().pushHistory();

    const bA = getPartWorldBounds(partA);
    const bB = getPartWorldBounds(partB);
    const bT = getPartWorldBounds(template);

    const axisIdx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
    const firstIsA = bA.center[axisIdx] <= bB.center[axisIdx];
    const startBoundary = firstIsA ? bA.max[axisIdx] : bB.max[axisIdx];
    const endBoundary = firstIsA ? bB.min[axisIdx] : bA.min[axisIdx];

    const totalClearSpan = endBoundary - startBoundary;
    const itemThicknessOnAxis = bT.size[axisIdx];
    const totalItemsWidth = count * itemThicknessOnAxis;
    const gapSize = (totalClearSpan - totalItemsWidth) / (count + 1);

    const newParts: Part[] = [];
    const newIds: string[] = [];

    for (let i = 0; i < count; i++) {
      const centerCoord =
        startBoundary +
        gapSize * (i + 1) +
        itemThicknessOnAxis * i +
        itemThicknessOnAxis / 2;

      const pos: [number, number, number] = [...template.position];
      pos[axisIdx] = Math.round(centerCoord * 10) / 10;

      const cloneId = `spacer-${Date.now().toString(36)}-${i}`;
      newIds.push(cloneId);
      newParts.push({
        ...JSON.parse(JSON.stringify(template)),
        id: cloneId,
        name: `${template.name} (${i + 1}/${count})`,
        position: pos,
        dadoNotches: [],
        locked: false,
      });
    }

    const nextParts = [...parts, ...newParts];
    set({ parts: nextParts, selectedIds: newIds });
    saveToLocalStorage({ ...get(), parts: nextParts });
    get().addToast(
      `פוזרו ${count} יחידות במרווח שווה של ${Math.round(gapSize)} מ"מ`,
      'success'
    );
  },

  updateRoom: (patch) => {
    const nextRoom = { ...get().room, ...patch };
    set({ room: nextRoom });
    saveToLocalStorage({ ...get(), room: nextRoom });
  },

  addRoomObstacle: (obstacle) => {
    const nextRoom: RoomEnvironment = {
      ...get().room,
      obstacles: [
        ...get().room.obstacles,
        { ...obstacle, id: `obs-${Date.now().toString(36)}` },
      ],
    };
    set({ room: nextRoom });
    saveToLocalStorage({ ...get(), room: nextRoom });
  },

  updateRoomObstacle: (id, patch) => {
    const nextRoom: RoomEnvironment = {
      ...get().room,
      obstacles: get().room.obstacles.map((o) =>
        o.id === id ? { ...o, ...patch } : o
      ),
    };
    set({ room: nextRoom });
    saveToLocalStorage({ ...get(), room: nextRoom });
  },

  removeRoomObstacle: (id) => {
    const nextRoom: RoomEnvironment = {
      ...get().room,
      obstacles: get().room.obstacles.filter((o) => o.id !== id),
    };
    set({ room: nextRoom });
    saveToLocalStorage({ ...get(), room: nextRoom });
  },

  updateOptimizerSettings: (patch) => {
    const nextSettings = { ...get().optimizerSettings, ...patch };
    set({ optimizerSettings: nextSettings });
    saveToLocalStorage({ ...get(), optimizerSettings: nextSettings });
  },

  loadTemplate: (templateId) => {
    const tmpl = STARTER_TEMPLATES.find((t) => t.id === templateId);
    if (!tmpl) return;
    get().pushHistory();
    const parts: Part[] = JSON.parse(JSON.stringify(tmpl.parts));
    const groups: PartGroup[] = JSON.parse(JSON.stringify(tmpl.groups));
    const room: RoomEnvironment = tmpl.room
      ? { ...get().room, ...tmpl.room }
      : { ...get().room, enabled: false };

    set({
      projectName: tmpl.name,
      parts,
      groups,
      room,
      aiPlanSession: null,
      selectedIds: parts[0] ? [parts[0].id] : [],
      activeNotePartId: null,
      activeSnapLines: [],
    });
    saveToLocalStorage({
      ...get(),
      projectName: tmpl.name,
      parts,
      groups,
      room,
      aiPlanSession: null,
    });
    get().addToast(`נטענה תבנית: ${tmpl.name}`, 'success');
  },

  applyGeneratedProduct: (name, parts, groups, session = null) => {
    get().pushHistory();
    const clonedParts: Part[] = JSON.parse(JSON.stringify(parts));
    const clonedGroups: PartGroup[] = JSON.parse(JSON.stringify(groups));
    const clonedSession: AIPlanSession | null = session
      ? JSON.parse(JSON.stringify(session))
      : get().aiPlanSession;
    set({
      projectName: name,
      parts: clonedParts,
      groups: clonedGroups,
      aiPlanSession: clonedSession,
      selectedIds: clonedParts[0] ? [clonedParts[0].id] : [],
      activeNotePartId: null,
      activeSnapLines: [],
    });
    saveToLocalStorage({
      ...get(),
      projectName: name,
      parts: clonedParts,
      groups: clonedGroups,
      aiPlanSession: clonedSession,
    });
    get().addToast(
      `התוכנית "${name}" נטענה למשטח העבודה (${clonedParts.length} חלקים)`,
      'success'
    );
  },

  updateAIPlanSession: (session) => {
    set({ aiPlanSession: session });
    saveToLocalStorage({ ...get(), aiPlanSession: session });
  },

  clearWorkspace: () => {
    get().pushHistory();
    const cleanRoom = { ...DEFAULT_ROOM, enabled: false };
    set({
      projectName: 'פרויקט נגרות חדש',
      parts: [],
      groups: [],
      room: cleanRoom,
      aiPlanSession: null,
      selectedIds: [],
      activeNotePartId: null,
      activeSnapLines: [],
    });
    saveToLocalStorage({
      ...get(),
      projectName: 'פרויקט נגרות חדש',
      parts: [],
      groups: [],
      room: cleanRoom,
      aiPlanSession: null,
    });
    get().addToast('משטח העבודה נוקה לחלוטין', 'info');
  },

  exportProjectJson: () => {
    const { projectName, parts, groups, room, optimizerSettings, aiPlanSession } =
      get();
    void resolvePartLengths;
    return JSON.stringify(
      {
        version: '2.0',
        projectName,
        exportedAt: new Date().toISOString(),
        parts,
        groups,
        room,
        optimizerSettings,
        aiPlanSession,
      },
      null,
      2
    );
  },

  importProjectJson: (jsonStr) => {
    try {
      const parsed = JSON.parse(jsonStr);
      if (!parsed || !Array.isArray(parsed.parts)) return false;
      get().pushHistory();
      const nextState = {
        projectName: parsed.projectName || 'פרויקט מיובא',
        parts: parsed.parts,
        groups: parsed.groups || [],
        room: { ...DEFAULT_ROOM, ...(parsed.room || {}) },
        optimizerSettings: {
          ...DEFAULT_OPTIMIZER,
          ...(parsed.optimizerSettings || {}),
        },
        aiPlanSession: parsed.aiPlanSession || null,
      };
      set({
        ...nextState,
        selectedIds: nextState.parts[0] ? [nextState.parts[0].id] : [],
      });
      saveToLocalStorage(nextState);
      get().addToast(`הפרויקט "${nextState.projectName}" נטען בהצלחה`, 'success');
      return true;
    } catch {
      get().addToast('שגיאה בקריאת קובץ הפרויקט', 'warning');
      return false;
    }
  },
}));
