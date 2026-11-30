import React, { useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { ThreeEvent, useThree } from '@react-three/fiber';
import { Edges, Html } from '@react-three/drei';
import { AlertTriangle } from 'lucide-react';
import { Part, StructuralLoadResult } from '../../types/woodcraft';
import { useProjectStore } from '../../store/useProjectStore';
import {
  buildPartGeometry,
  getPartTextureForStock,
} from '../../utils/woodMeshBuilder';
import {
  getPartQuaternion,
  getPartWorldBounds,
  resolvePartLengths,
} from '../../utils/geometryAndEngineering';

interface Props {
  part: Part;
  allParts: Part[];
  isSelected: boolean;
  hasCollision: boolean;
  cutLabel: string;
  loadWarning?: StructuralLoadResult;
  setOrbitEnabled: (enabled: boolean) => void;
}

export const WoodPartMesh: React.FC<Props> = ({
  part,
  allParts,
  isSelected,
  hasCollision,
  loadWarning,
  setOrbitEnabled,
}) => {
  const { camera, raycaster, pointer } = useThree();
  const selectedIds = useProjectStore((s) => s.selectedIds);
  const selectPart = useProjectStore((s) => s.selectPart);
  const alignKeyUnitId = useProjectStore((s) => s.alignKeyUnitId);
  const setAlignKeyUnitId = useProjectStore((s) => s.setAlignKeyUnitId);
  const activeToolPopover = useProjectStore((s) => s.activeToolPopover);
  const setPartEditMode = useProjectStore((s) => s.setPartEditMode);
  const activeNotePartId = useProjectStore((s) => s.activeNotePartId);
  const setActiveNotePartId = useProjectStore((s) => s.setActiveNotePartId);
  const movePartWithSnap = useProjectStore((s) => s.movePartWithSnap);
  const pushHistory = useProjectStore((s) => s.pushHistory);
  const setActiveSnapLines = useProjectStore((s) => s.setActiveSnapLines);

  const [hovered, setHovered] = useState(false);
  const dragPlaneRef = useRef<THREE.Plane | null>(null);
  const dragModeRef = useRef<'xz' | 'y'>('xz');
  const dragOffsetRef = useRef<THREE.Vector3>(new THREE.Vector3());
  const isDraggingRef = useRef<boolean>(false);
  const pointerDownPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const geometry = useMemo(
    () => buildPartGeometry(part, allParts),
    [
      part.dimensions.length,
      part.dimensions.width,
      part.dimensions.thickness,
      part.miterLengthMode,
      part.miterStart.enabled,
      part.miterStart.angle,
      part.miterStart.axis,
      part.miterEnd.enabled,
      part.miterEnd.angle,
      part.miterEnd.axis,
      part.dadoNotches,
      part.jigsawCuts,
      part.detachedFragmentIndex,
      part.excludedFragmentIndices,
      part.position,
      part.rotation,
      allParts,
    ]
  );

  const texture = useMemo(
    () => getPartTextureForStock(part.stockId),
    [part.stockId]
  );

  if (!part.visible) return null;

  const quat = getPartQuaternion(part.rotation);
  const { outerLength } = resolvePartLengths(part);
  const halfL = outerLength / 2;
  const halfT = part.dimensions.thickness / 2;
  const halfW = part.dimensions.width / 2;

  const hasSevereLoad =
    loadWarning &&
    (loadWarning.severity === 'critical' || loadWarning.severity === 'warning');

  const isAlignKeyUnit =
    isSelected &&
    alignKeyUnitId !== null &&
    (alignKeyUnitId === `part:${part.id}` ||
      (part.groupId !== null && alignKeyUnitId === `group:${part.groupId}`));

  const edgeColor = isAlignKeyUnit
    ? '#d97706'
    : isSelected
    ? '#0284c7'
    : hasSevereLoad
    ? '#ef4444'
    : hasCollision
    ? '#f97316'
    : hovered
    ? '#38bdf8'
    : '#475569';

  const hasGizmoInRay = (e: ThreeEvent<PointerEvent>): boolean => {
    for (const hit of e.intersections) {
      let cur: THREE.Object3D | null = hit.object;
      while (cur) {
        if (cur.userData?.isGizmoHandle) return true;
        cur = cur.parent;
      }
    }
    return false;
  };

  const handlePointerDown = (e: ThreeEvent<PointerEvent>) => {
    // 1. Never let a beam in front of or behind a gizmo handle steal the click
    if (hasGizmoInRay(e)) {
      return;
    }

    e.stopPropagation();
    const isMulti = e.ctrlKey || e.metaKey || e.shiftKey;
    const isIsolateSingle =
      e.altKey ||
      e.nativeEvent?.getModifierState?.('Alt') ||
      e.nativeEvent?.getModifierState?.('AltGraph');

    if (isMulti) {
      selectPart(part.id, true, isIsolateSingle);
      return;
    }

    // If the part belongs to a group and all group members are selected, clicking another member with Alt isolates that single beam!
    if (isIsolateSingle && part.groupId) {
      selectPart(part.id, false, true);
      return;
    }

    // Illustrator Key Object behavior: When the Align popover is open and multiple items are selected,
    // clicking an already-selected beam/group designates it as the Key Object ("קורת אם / יחידת אם")!
    if (
      activeToolPopover === 'align' &&
      selectedIds.length > 1 &&
      selectedIds.includes(part.id)
    ) {
      const groupedPeersSelected =
        part.groupId &&
        allParts.filter(
          (p) => p.groupId === part.groupId && selectedIds.includes(p.id)
        ).length > 1;
      const targetUnitId = groupedPeersSelected
        ? `group:${part.groupId}`
        : `part:${part.id}`;
      setAlignKeyUnitId(
        alignKeyUnitId === targetUnitId ? null : targetUnitId
      );
    }

    // 2. Deselect-First Rule: If another part is currently selected, clicking outside it
    // (even on this beam) FIRST deselects the current selection! A second click selects this beam.
    if (selectedIds.length > 0 && !selectedIds.includes(part.id)) {
      selectPart(null);
      setActiveNotePartId(null);
      return;
    }

    // 3. Single-click selects this part (or its entire group unless Alt is held) in 'move' mode
    if (!selectedIds.includes(part.id)) {
      selectPart(part.id, false, isIsolateSingle);
    }

    if (part.locked) return;

    pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
    (e.target as Element)?.setPointerCapture?.(e.pointerId);

    if (e.altKey) {
      dragModeRef.current = 'y';
      const camDir = new THREE.Vector3();
      camera.getWorldDirection(camDir);
      camDir.y = 0;
      if (camDir.lengthSq() < 0.01) camDir.set(0, 0, 1);
      camDir.normalize();
      const vPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(
        camDir,
        new THREE.Vector3(...part.position)
      );
      raycaster.setFromCamera(pointer, camera);
      const hitPoint = new THREE.Vector3();
      if (raycaster.ray.intersectPlane(vPlane, hitPoint)) {
        dragPlaneRef.current = vPlane;
        dragOffsetRef.current.set(...part.position).sub(hitPoint);
      }
    } else {
      dragModeRef.current = 'xz';
      const plane = new THREE.Plane(
        new THREE.Vector3(0, 1, 0),
        -part.position[1]
      );
      raycaster.setFromCamera(pointer, camera);
      const hitPoint = new THREE.Vector3();
      if (raycaster.ray.intersectPlane(plane, hitPoint)) {
        dragPlaneRef.current = plane;
        dragOffsetRef.current.set(...part.position).sub(hitPoint);
      }
    }
  };

  const handleDoubleClick = (e: ThreeEvent<MouseEvent>) => {
    if (hasGizmoInRay(e as unknown as ThreeEvent<PointerEvent>)) return;
    e.stopPropagation();
    if (!selectedIds.includes(part.id)) {
      selectPart(part.id, false);
    }
    setPartEditMode('dimensions');
  };

  const handlePointerMove = (e: ThreeEvent<PointerEvent>) => {
    if (!dragPlaneRef.current || part.locked) return;
    const distPx = Math.hypot(
      e.clientX - pointerDownPosRef.current.x,
      e.clientY - pointerDownPosRef.current.y
    );

    if (!isDraggingRef.current && distPx > 4) {
      isDraggingRef.current = true;
      setOrbitEnabled(false);
      pushHistory();
    }

    if (isDraggingRef.current) {
      e.stopPropagation();
      raycaster.setFromCamera(pointer, camera);
      const hitPoint = new THREE.Vector3();
      if (raycaster.ray.intersectPlane(dragPlaneRef.current, hitPoint)) {
        if (dragModeRef.current === 'y') {
          const candidatePos: [number, number, number] = [
            part.position[0],
            hitPoint.y + dragOffsetRef.current.y,
            part.position[2],
          ];
          movePartWithSnap(part.id, candidatePos, false);
        } else {
          const candidatePos: [number, number, number] = [
            hitPoint.x + dragOffsetRef.current.x,
            part.position[1],
            hitPoint.z + dragOffsetRef.current.z,
          ];
          movePartWithSnap(part.id, candidatePos, false);
        }
      }
    }
  };

  const handlePointerUp = (e: ThreeEvent<PointerEvent>) => {
    if (dragPlaneRef.current) {
      e.stopPropagation();
      try {
        (e.target as Element)?.releasePointerCapture?.(e.pointerId);
      } catch {
        // ignore
      }
      dragPlaneRef.current = null;
      if (isDraggingRef.current) {
        isDraggingRef.current = false;
        setActiveSnapLines([]);
        setOrbitEnabled(true);
      }
    }
  };

  // Compute Pocket Hole visual marker positions in local space
  const pocketHoleMarkers: Array<[number, number, number]> = [];
  if (part.pocketHoles.enabled) {
    const faceY =
      part.pocketHoles.face === 'top'
        ? halfT + 1.5
        : part.pocketHoles.face === 'bottom'
        ? -halfT - 1.5
        : 0;
    const count = Math.max(1, Math.min(6, part.pocketHoles.holesPerEdge));

    const addEndHoles = (xPos: number) => {
      for (let i = 0; i < count; i++) {
        const frac = count === 1 ? 0 : (i / (count - 1) - 0.5) * 0.65;
        pocketHoleMarkers.push([xPos, faceY, frac * part.dimensions.width]);
      }
    };

    if (part.pocketHoles.ends === 'start' || part.pocketHoles.ends === 'both') {
      addEndHoles(-halfL + 32);
    }
    if (part.pocketHoles.ends === 'end' || part.pocketHoles.ends === 'both') {
      addEndHoles(halfL - 32);
    }
    if (part.pocketHoles.ends === 'sides') {
      addEndHoles(-halfL + 32);
      addEndHoles(halfL - 32);
      pocketHoleMarkers.push([0, faceY, -halfW + 25]);
      pocketHoleMarkers.push([0, faceY, halfW - 25]);
    }
  }

  const worldBounds = getPartWorldBounds(part);
  const floorClearanceMm = worldBounds.min[1];

  return (
    <>
      {/* Subtle vertical footprint shadow on Y=0 floor when elevated so height is immediately felt */}
      {floorClearanceMm > 3 && (
        <mesh
          rotation={[-Math.PI / 2, 0, 0]}
          position={[worldBounds.center[0], 0.35, worldBounds.center[2]]}
          raycast={() => null}
        >
          <planeGeometry
            args={[
              Math.max(16, worldBounds.size[0] * 0.96),
              Math.max(16, worldBounds.size[2] * 0.96),
            ]}
          />
          <meshBasicMaterial
            color="#0f172a"
            transparent
            opacity={Math.max(0.04, 0.14 - floorClearanceMm / 16000)}
            depthWrite={false}
          />
        </mesh>
      )}
      <group position={part.position} quaternion={quat}>
      <mesh
        geometry={geometry}
        castShadow
        receiveShadow
        onPointerOver={(e) => {
          if (hasGizmoInRay(e)) {
            setHovered(false);
            return;
          }
          e.stopPropagation();
          setHovered(true);
        }}
        onPointerOut={() => setHovered(false)}
        onPointerDown={handlePointerDown}
        onDoubleClick={handleDoubleClick}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        <meshStandardMaterial
          map={texture}
          color={part.customColor || '#ffffff'}
          roughness={0.62}
          metalness={0.04}
          emissive={
            hasSevereLoad
              ? '#dc2626'
              : isSelected
              ? '#0284c7'
              : hasCollision
              ? '#ea580c'
              : '#000000'
          }
          emissiveIntensity={
            hasSevereLoad ? 0.18 : isSelected ? 0.08 : hasCollision ? 0.12 : 0
          }
        />
        <Edges
          threshold={15}
          color={edgeColor}
          scale={isSelected ? 1.003 : 1.001}
        />
      </mesh>

      {/* Visual Kreg Pocket Hole Markers */}
      {pocketHoleMarkers.map((pos, idx) => (
        <mesh
          key={idx}
          position={pos}
          rotation={[0, 0, pos[0] < 0 ? 0.35 : -0.35]}
        >
          <cylinderGeometry args={[4.8, 3.2, 18, 12]} />
          <meshStandardMaterial color="#0284c7" emissive="#0369a1" />
        </mesh>
      ))}

      {/* Clean Vector Engineering Alert Button (Only when there is a collision or load warning) */}
      {(hasSevereLoad || hasCollision) && (
        <Html position={[0, halfT + 26, 0]} center zIndexRange={[10, 0]}>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              selectPart(part.id);
              setActiveNotePartId(
                activeNotePartId === part.id ? null : part.id
              );
            }}
            className={`w-6 h-6 rounded-full flex items-center justify-center shadow-md border transition cursor-pointer ${
              hasSevereLoad
                ? 'bg-red-600 hover:bg-red-500 text-white border-white'
                : 'bg-amber-500 hover:bg-amber-400 text-white border-white'
            }`}
            title={
              hasSevereLoad
                ? 'התראת עומסים ושקיעה — לחץ לפתיחה'
                : 'מפגש קורות — לחץ ליצירת מגרעת (Half-Lap / Dado)'
            }
          >
            <AlertTriangle className="w-3.5 h-3.5" />
          </button>
        </Html>
      )}
      </group>
    </>
  );
};
