import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { Canvas, useThree } from '@react-three/fiber';
import { Edges, Grid, OrbitControls } from '@react-three/drei';
import { Part, PartGroup } from '../../types/woodcraft';
import { getStockById } from '../../data/stockLibrary';
import {
  buildPartGeometry,
  getPartTextureForStock,
} from '../../utils/woodMeshBuilder';
import {
  getPartQuaternion,
  getPartWorldBounds,
  resolvePartLengths,
} from '../../utils/geometryAndEngineering';

interface StudioPreview3DProps {
  parts: Part[];
  groups: PartGroup[];
  explodeFactor: number; // 0 .. 1
  activeStep: number | null; // null = show all; 1..N = IKEA step highlight
  colorByGroup: boolean;
  cameraResetKey: number;
  selectedPartId: string | null;
  onSelectPart: (partId: string | null) => void;
}

const THREE_COLOR_SLATE_DARK = new THREE.Color(0.06, 0.09, 0.16);
const THREE_COLOR_SELECTED_EDGE = new THREE.Color(0.01, 0.52, 0.78);
const THREE_COLOR_DEFAULT_EDGE = new THREE.Color(0.22, 0.27, 0.34);
const THREE_COLOR_FLOOR_TINT = new THREE.Color(0.95, 0.97, 0.99);
const THREE_COLOR_GRID_CELL = new THREE.Color(0.75, 0.87, 0.96);
const THREE_COLOR_GRID_SECTION = new THREE.Color(0.52, 0.78, 0.95);
const THREE_COLOR_WHITE = new THREE.Color(1, 1, 1);

const AutoFitCamera: React.FC<{
  parts: Part[];
  resetKey: number;
  orbitRef: React.RefObject<any>;
}> = ({ parts, resetKey, orbitRef }) => {
  const { camera } = useThree();

  useEffect(() => {
    if (parts.length === 0) return;
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity,
      minZ = Infinity,
      maxZ = -Infinity;

    for (const p of parts) {
      const b = getPartWorldBounds(p);
      if (b.min[0] < minX) minX = b.min[0];
      if (b.max[0] > maxX) maxX = b.max[0];
      if (b.min[1] < minY) minY = b.min[1];
      if (b.max[1] > maxY) maxY = b.max[1];
      if (b.min[2] < minZ) minZ = b.min[2];
      if (b.max[2] > maxZ) maxZ = b.max[2];
    }

    const cx = (minX + maxX) / 2;
    const cy = Math.max(200, (Math.max(0, minY) + maxY) / 2);
    const cz = (minZ + maxZ) / 2;
    const maxSpan = Math.max(600, maxX - minX, maxY - minY, maxZ - minZ);
    const dist = maxSpan * 1.45;

    camera.position.set(cx + dist * 0.92, cy + dist * 0.68, cz + dist * 0.98);
    camera.lookAt(cx, cy * 0.85, cz);
    camera.updateProjectionMatrix();

    if (orbitRef.current) {
      orbitRef.current.target.set(cx, cy * 0.85, cz);
      orbitRef.current.update();
    }
  }, [resetKey, camera, orbitRef]);

  return null;
};

const StudioPartItem: React.FC<{
  part: Part;
  allParts: Part[];
  groupColor?: string;
  explodeFactor: number;
  stepState: 'active' | 'previous' | 'hidden';
  colorByGroup: boolean;
  isSelected: boolean;
  onSelect: () => void;
}> = ({
  part,
  allParts,
  groupColor,
  explodeFactor,
  stepState,
  colorByGroup,
  isSelected,
  onSelect,
}) => {
  const stock = getStockById(part.stockId);
  const geometry = useMemo(
    () => buildPartGeometry(part, allParts),
    [
      part.dimensions.length,
      part.dimensions.width,
      part.dimensions.thickness,
      part.miterStart.enabled,
      part.miterStart.angle,
      part.miterStart.axis,
      part.miterEnd.enabled,
      part.miterEnd.angle,
      part.miterEnd.axis,
      part.dadoNotches,
      part.jigsawCuts,
      allParts,
    ]
  );

  const texture = useMemo(
    () => getPartTextureForStock(part.stockId),
    [part.stockId]
  );

  if (stepState === 'hidden') return null;

  const quat = getPartQuaternion(part.rotation);
  const exp = part.explodeOffset || [0, 0, 0];
  const pos: [number, number, number] = [
    part.position[0] + exp[0] * explodeFactor,
    part.position[1] + exp[1] * explodeFactor,
    part.position[2] + exp[2] * explodeFactor,
  ];

  const isGhost = stepState === 'previous';
  const isHardware = stock.category === 'hardware';
  const matColor = useMemo(() => {
    if (colorByGroup && groupColor) return new THREE.Color(groupColor);
    if (isHardware) return new THREE.Color(stock.color);
    return THREE_COLOR_WHITE;
  }, [colorByGroup, groupColor, isHardware, stock.color]);

  return (
    <group position={pos} quaternion={quat}>
      <mesh
        geometry={geometry}
        castShadow={!isGhost}
        receiveShadow
        onClick={(e) => {
          e.stopPropagation();
          onSelect();
        }}
      >
        <meshStandardMaterial
          map={colorByGroup || isHardware ? null : texture}
          color={matColor}
          roughness={isHardware ? 0.35 : 0.62}
          metalness={isHardware ? 0.55 : 0.04}
          transparent={isGhost}
          opacity={isGhost ? 0.34 : 1}
        />
        <Edges
          threshold={15}
          color={isSelected ? THREE_COLOR_SELECTED_EDGE : THREE_COLOR_DEFAULT_EDGE}
          scale={isSelected ? 1.004 : 1.001}
        />
      </mesh>
    </group>
  );
};

export const StudioPreview3D: React.FC<StudioPreview3DProps> = ({
  parts,
  groups,
  explodeFactor,
  activeStep,
  colorByGroup,
  cameraResetKey,
  selectedPartId,
  onSelectPart,
}) => {
  const orbitRef = useRef<any>(null);
  const [hoveredCursor, setHoveredCursor] = useState(false);

  const groupColorMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const g of groups) {
      m.set(g.id, g.color);
    }
    return m;
  }, [groups]);

  const selectedPart = useMemo(
    () => parts.find((p) => p.id === selectedPartId) || null,
    [parts, selectedPartId]
  );

  return (
    <div
      className={`relative w-full h-full overflow-hidden bg-[var(--bg-app)] ${
        hoveredCursor ? 'cursor-pointer' : 'cursor-grab active:cursor-grabbing'
      }`}
    >
      <Canvas
        shadows
        camera={{ position: [1900, 1450, 2000], fov: 40, near: 10, far: 25000 }}
        onPointerMissed={() => onSelectPart(null)}
      >
        <AutoFitCamera
          parts={parts}
          resetKey={cameraResetKey}
          orbitRef={orbitRef}
        />
        <OrbitControls
          ref={orbitRef}
          makeDefault
          enableDamping
          dampingFactor={0.09}
          minDistance={250}
          maxDistance={12000}
          maxPolarAngle={Math.PI * 0.495}
        />

        <ambientLight intensity={0.86} />
        <directionalLight
          position={[0, 4200, 0]}
          intensity={0.58}
          castShadow
          shadow-mapSize-width={2048}
          shadow-mapSize-height={2048}
          shadow-camera-left={-2200}
          shadow-camera-right={2200}
          shadow-camera-top={2200}
          shadow-camera-bottom={-2200}
          shadow-camera-near={100}
          shadow-camera-far={7500}
          shadow-bias={-0.00004}
        />
        <directionalLight position={[1600, 2400, 1500]} intensity={0.62} />
        <directionalLight position={[-1500, 1300, -1400]} intensity={0.38} />

        {/* Floor Surface + Subtle Shadow Receiver */}
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -1, 0]}>
          <planeGeometry args={[5000, 5000]} />
          <meshBasicMaterial color={THREE_COLOR_FLOOR_TINT} />
        </mesh>
        <mesh
          rotation={[-Math.PI / 2, 0, 0]}
          position={[0, 0.05, 0]}
          receiveShadow
        >
          <planeGeometry args={[5000, 5000]} />
          <shadowMaterial
            transparent
            opacity={0.14}
            color={THREE_COLOR_SLATE_DARK}
          />
        </mesh>

        <Grid
          position={[0, 0, 0]}
          args={[4000, 4000]}
          cellSize={100}
          cellThickness={0.6}
          cellColor={THREE_COLOR_GRID_CELL}
          sectionSize={500}
          sectionThickness={1.1}
          sectionColor={THREE_COLOR_GRID_SECTION}
          fadeDistance={4800}
          fadeStrength={0.45}
        />

        <group
          onPointerOver={() => setHoveredCursor(true)}
          onPointerOut={() => setHoveredCursor(false)}
        >
          {parts.map((p) => {
            const pStep = p.assemblyStep || 1;
            const stepState: 'active' | 'previous' | 'hidden' =
              activeStep === null
                ? 'active'
                : pStep === activeStep
                ? 'active'
                : pStep < activeStep
                ? 'previous'
                : 'hidden';

            return (
              <StudioPartItem
                key={p.id}
                part={p}
                allParts={parts}
                groupColor={
                  p.groupId ? groupColorMap.get(p.groupId) : undefined
                }
                explodeFactor={explodeFactor}
                stepState={stepState}
                colorByGroup={colorByGroup}
                isSelected={selectedPartId === p.id}
                onSelect={() => onSelectPart(p.id)}
              />
            );
          })}
        </group>
      </Canvas>

      {/* Selected Part Compact Inspector Pill */}
      {selectedPart && (
        <div className="absolute top-14 end-3 z-10 bg-white/92 backdrop-blur-md border border-black/8 rounded-xl px-3 py-2 shadow-sm text-xs flex items-center gap-3">
          <div>
            <div className="font-bold text-[var(--text-primary)]">
              {selectedPart.name}
            </div>
            <div className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
              {getStockById(selectedPart.stockId).name} ·{' '}
              {Math.round(resolvePartLengths(selectedPart).outerLength)}×
              {Math.round(selectedPart.dimensions.width)}×
              {Math.round(selectedPart.dimensions.thickness)} מ"מ
            </div>
          </div>
          <button
            type="button"
            onClick={() => onSelectPart(null)}
            className="text-slate-400 hover:text-slate-700 text-xs font-bold px-1 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
};
