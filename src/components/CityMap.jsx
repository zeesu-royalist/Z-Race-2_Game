import { Fragment, useEffect, useMemo, useRef } from 'react';
import { useGLTF } from '@react-three/drei';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
import { useGameStore } from '../store/gameStore';
import { WATER_SURFACE_Y, WATER_BED_Y, WATER_ZONE } from '../utils/waterSystem';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

export const cityColliders = [];

const CITY_MODEL_URLS = ['/city-models/terrain_retextured.glb', '/city-models/sports_car_racing_paris.glb'];

// Placed cleanly East of current city (City max X = 273.3 -> Paris min X = 332.9)
const PARIS_POS = [815, -0.024, -118.0];
const PARIS_SCALE = 28;

// Bridge connecting Current City East Hwy (X=270.5..273.3, Z=-49.35) -> Paris West Blvd (X=349.7..354.5, Z=-49.35)
const BRIDGE_CENTER_X = 312.5;
const BRIDGE_LENGTH = 84;
const BRIDGE_Z = -49.35;
const BRIDGE_WIDTH = 8.8;

const PARIS_NON_COLLIDABLE = ['zhibei', 'hulang', 'tong', 'guanggao', 'cao', 'shui', 'zhishi', 'jiantou', 'molde'];
const CUTOUT_MAT_KEYWORDS = ['alpha', 'cutout', 'zhibei', 'tiezhalan', 'cao'];

const WATERFRONT_DOCKS = [
  { id: 'west-marina', rampPos: [378, -2.519, -61.875], rampRotX: -0.2381, rampLen: 18.57, pierPos: [389, -4.68, -74.5], pierWidth: 30.0, cleatZ: -3.25, cleatXs: [-10, 0, 10], beaconZ: -51.6, apronY: 0.008 },
  { id: 'south-bay', rampPos: [755, -2.512, 128.55], rampRotX: 0.209, rampLen: 21.16, pierPos: [762, -4.68, 142.5], pierWidth: 26.0, cleatZ: 3.25, cleatXs: [-9, 0, 9], beaconZ: 116.8, apronY: 0.024 },
  { id: 'east-harbor', rampPos: [1145, -2.502, 52.55], rampRotX: 0.2099, rampLen: 21.16, pierPos: [1153, -4.68, 66.5], pierWidth: 26.0, cleatZ: 3.25, cleatXs: [-9, 0, 9], beaconZ: 40.8, apronY: 0.044 }
];

const WATER_COLORS = {
  day: ['#0b6d87', '#053545'],
  sunset: ['#176c8a', '#123e52'],
  night: ['#062133', '#031524']
};

const _tempBox = new THREE.Box3();
const _instMat = new THREE.Matrix4();

function hasKeyword(str, keywords) {
  for (let i = 0; i < keywords.length; i++) {
    if (str.includes(keywords[i])) return true;
  }
  return false;
}

function setTranslationMatrix(x, y, z, out = _instMat) {
  const me = out.elements;
  me[0] = 1; me[1] = 0; me[2] = 0; me[3] = 0;
  me[4] = 0; me[5] = 1; me[6] = 0; me[7] = 0;
  me[8] = 0; me[9] = 0; me[10] = 1; me[11] = 0;
  me[12] = x; me[13] = y; me[14] = z; me[15] = 1;
  return out;
}

function setXRotTranslatedMatrix(px, py, pz, rx, lx, ly, lz, out = _instMat) {
  const c = Math.cos(rx), s = Math.sin(rx);
  const me = out.elements;
  me[0] = 1; me[1] = 0; me[2] = 0; me[3] = 0;
  me[4] = 0; me[5] = c; me[6] = s; me[7] = 0;
  me[8] = 0; me[9] = -s; me[10] = c; me[11] = 0;
  me[12] = px + lx;
  me[13] = py + ly * c - lz * s;
  me[14] = pz + ly * s + lz * c;
  me[15] = 1;
  return out;
}

/**
 * Generates shared procedural harbor/bridge PBR materials using direct ImageData grain synthesis
 * (zero CSS string parsing) and shares texture sources across asphalt variants.
 */
function createHarborMaterials() {
  if (typeof document === 'undefined') {
    const m = new THREE.MeshStandardMaterial({ color: '#333840', roughness: 0.85 });
    return { asphalt: m, bridgeAsphalt: m, pierDeck: m, stone: m, concrete: m, guardrail: m, iron: m, rubber: m, westFloor: m, riverbed: m };
  }

  let seed = 1337;
  const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

  const configureTex = (tex, repX, repY, rotate, isColor) => {
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repX, repY);
    if (rotate) { tex.center.set(0.5, 0.5); tex.rotation = Math.PI / 2; }
    tex.anisotropy = 4;
    if (isColor) tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  };

  const makePbr = (repeat, drawFn, bumpScale = 0.04) => {
    const sz = 256;
    const c = document.createElement('canvas');
    const b = document.createElement('canvas');
    c.width = c.height = b.width = b.height = sz;
    const ctx = c.getContext('2d');
    const bctx = b.getContext('2d');
    drawFn(ctx, bctx, sz);

    const cImg = ctx.getImageData(0, 0, sz, sz);
    const bImg = bctx.getImageData(0, 0, sz, sz);
    const cd = cImg.data, bd = bImg.data;

    // Direct typed-array speckle replaces 28,000 fillRect & rgb() string calls
    for (let i = 0; i < 3500; i++) {
      const px = (rand() * sz) | 0;
      const py = (rand() * sz) | 0;
      const s = 0.7 + rand() * 1.2;
      const sh = rand();
      const bv = Math.round(90 + sh * 100);
      const isLight = sh > 0.55;
      const alpha = isLight ? 0.12 : 0.18;
      const invA = 1 - alpha;
      const sr = isLight ? 220 * alpha : 15 * alpha;
      const sg = isLight ? 225 * alpha : 18 * alpha;
      const sb = isLight ? 235 * alpha : 22 * alpha;
      const maxD = s > 1.35 ? 2 : 1;

      for (let dy = 0; dy < maxD && py + dy < sz; dy++) {
        for (let dx = 0; dx < maxD && px + dx < sz; dx++) {
          const idx = ((py + dy) * sz + (px + dx)) * 4;
          cd[idx] = cd[idx] * invA + sr;
          cd[idx + 1] = cd[idx + 1] * invA + sg;
          cd[idx + 2] = cd[idx + 2] * invA + sb;
          bd[idx] = bd[idx + 1] = bd[idx + 2] = bv;
        }
      }
    }
    ctx.putImageData(cImg, 0, 0);
    bctx.putImageData(bImg, 0, 0);

    const map = configureTex(new THREE.CanvasTexture(c), repeat[0], repeat[1], false, true);
    const bumpMap = configureTex(new THREE.CanvasTexture(b), repeat[0], repeat[1], false, false);
    return new THREE.MeshStandardMaterial({ map, bumpMap, bumpScale, roughness: 0.88, metalness: 0.05 });
  };

  const makeTiles = (repeat, rows, cols, shift, baseRGB, bgHex, bumpScale) => makePbr(repeat, (ctx, bctx, sz) => {
    ctx.fillStyle = bgHex; ctx.fillRect(0, 0, sz, sz);
    bctx.fillStyle = '#585858'; bctx.fillRect(0, 0, sz, sz);
    const rw = sz / rows, cw = sz / cols;
    for (let r = 0; r < rows; r++) {
      for (let col = -1; col <= cols; col++) {
        const x = col * cw + (r % 2) * shift * cw;
        const y = r * rw;
        const d = Math.round((rand() - 0.5) * 20);
        ctx.fillStyle = `rgb(${baseRGB[0] + d},${baseRGB[1] + d},${baseRGB[2] + d})`;
        ctx.fillRect(x + 1.5, y + 1.5, cw - 3, rw - 3);
        bctx.fillStyle = '#c4c4c4';
        bctx.fillRect(x + 1.5, y + 1.5, cw - 3, rw - 3);
      }
    }
  }, bumpScale);

  const asphalt = makePbr([1, 3], (ctx, bctx, sz) => {
    ctx.fillStyle = '#2d323a'; ctx.fillRect(0, 0, sz, sz);
    bctx.fillStyle = '#808080'; bctx.fillRect(0, 0, sz, sz);
    const g = ctx.createLinearGradient(0, 0, sz, 0);
    g.addColorStop(0.28, 'rgba(15,18,22,0.24)'); g.addColorStop(0.5, 'rgba(18,21,26,0)'); g.addColorStop(0.72, 'rgba(15,18,22,0.24)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, sz, sz);
    ctx.fillStyle = 'rgba(226,232,240,0.8)';
    ctx.fillRect(sz * 0.055, 0, 5, sz); ctx.fillRect(sz * 0.945 - 5, 0, 5, sz);
    ctx.fillStyle = 'rgba(235,185,70,0.85)';
    for (let y = 8; y < sz; y += 64) ctx.fillRect(sz * 0.5 - 2.5, y, 5, 34);
  });

  // Share the generated asphalt canvas Source with the bridge roadway
  const bridgeMap = configureTex(asphalt.map.clone(), 1, 8, true, true);
  const bridgeBump = configureTex(asphalt.bumpMap.clone(), 1, 8, true, false);
  const bridgeAsphalt = new THREE.MeshStandardMaterial({ map: bridgeMap, bumpMap: bridgeBump, bumpScale: 0.04, roughness: 0.88, metalness: 0.05 });

  // Natural multi-octave earth, grass & gravel ground material for West City open terrain
  const makeNaturalGround = (repeat, baseGrass, baseEarth, bumpScale) => {
    const sz = 256;
    const c = document.createElement('canvas');
    const b = document.createElement('canvas');
    c.width = c.height = b.width = b.height = sz;
    const ctx = c.getContext('2d');
    const bctx = b.getContext('2d');
    const cImg = ctx.createImageData(sz, sz);
    const bImg = bctx.createImageData(sz, sz);
    const cd = cImg.data;
    const bd = bImg.data;
    const TAU = Math.PI * 2;
    const sin2 = new Float32Array(sz), cos2 = new Float32Array(sz);
    const sin3 = new Float32Array(sz), cos3 = new Float32Array(sz);
    const sin4 = new Float32Array(sz), cos4 = new Float32Array(sz);
    const sin5 = new Float32Array(sz), cos5 = new Float32Array(sz);
    const sin6 = new Float32Array(sz), cos6 = new Float32Array(sz);
    const sin9 = new Float32Array(sz), cos9 = new Float32Array(sz);
    const sin11 = new Float32Array(sz), cos11 = new Float32Array(sz);
    const sin13 = new Float32Array(sz), cos13 = new Float32Array(sz);
    for (let k = 0; k < sz; k++) {
      const a = (k / sz) * TAU;
      sin2[k] = Math.sin(a * 2); cos2[k] = Math.cos(a * 2);
      sin3[k] = Math.sin(a * 3); cos3[k] = Math.cos(a * 3);
      sin4[k] = Math.sin(a * 4); cos4[k] = Math.cos(a * 4);
      sin5[k] = Math.sin(a * 5); cos5[k] = Math.cos(a * 5);
      sin6[k] = Math.sin(a * 6); cos6[k] = Math.cos(a * 6);
      sin9[k] = Math.sin(a * 9); cos9[k] = Math.cos(a * 9);
      sin11[k] = Math.sin(a * 11); cos11[k] = Math.cos(a * 11);
      sin13[k] = Math.sin(a * 13); cos13[k] = Math.cos(a * 13);
    }

    for (let y = 0; y < sz; y++) {
      const s2y = sin2[y], c2y = cos2[y];
      const s3y = sin3[y], c3y = cos3[y];
      const s6y = sin6[y], c6y = cos6[y];
      const s9y = sin9[y], c9y = cos9[y];
      const s11y = sin11[y], c11y = cos11[y];
      for (let x = 0; x < sz; x++) {
        // Periodic seamless multi-octave terrain waves via LUTs (0 trig calls inside inner loop)
        const n1 = (sin2[x] * c2y + cos2[x] * s2y) * 0.5 + (cos3[x] * s3y - sin2[x] * c3y) * 0.5;
        const n2 = (sin5[x] * c3y + cos5[x] * s3y) * 0.35 + (cos4[x] * c6y + sin4[x] * s6y) * 0.35;
        const n3 = (sin11[x] * c9y - cos11[x] * s9y) * 0.2 + (cos13[x] * c11y - sin13[x] * s11y) * 0.2;
        const grain = (rand() - 0.5) * 22;

        const blend = Math.max(0, Math.min(1, 0.52 + n1 * 0.28 + n2 * 0.16 + n3 * 0.10));
        const inv = 1 - blend;
        const idx = (y * sz + x) * 4;

        cd[idx]     = Math.max(0, Math.min(255, baseGrass[0] * blend + baseEarth[0] * inv + grain));
        cd[idx + 1] = Math.max(0, Math.min(255, baseGrass[1] * blend + baseEarth[1] * inv + grain));
        cd[idx + 2] = Math.max(0, Math.min(255, baseGrass[2] * blend + baseEarth[2] * inv + grain * 0.8));
        cd[idx + 3] = 255;

        const bv = Math.max(0, Math.min(255, 128 + n2 * 45 + n3 * 30 + grain * 1.6));
        bd[idx] = bd[idx + 1] = bd[idx + 2] = bv;
        bd[idx + 3] = 255;
      }
    }
    ctx.putImageData(cImg, 0, 0);
    bctx.putImageData(bImg, 0, 0);

    const map = configureTex(new THREE.CanvasTexture(c), repeat[0], repeat[1], false, true);
    const bumpMap = configureTex(new THREE.CanvasTexture(b), repeat[0], repeat[1], false, false);
    return new THREE.MeshStandardMaterial({ map, bumpMap, bumpScale, roughness: 0.94, metalness: 0.02 });
  };

  const westFloor = makeNaturalGround([14, 14], [92, 114, 72], [122, 110, 88], 0.08);
  const riverbed = makeNaturalGround([72, 54], [48, 78, 76], [76, 92, 78], 0.05);
  const beachSand = makeNaturalGround([2, 3], [218, 194, 146], [202, 174, 124], 0.07);
  beachSand.vertexColors = true;
  beachSand.roughness = 0.90;

  return {
    asphalt,
    bridgeAsphalt,
    pierDeck: makeTiles([5, 1.4], 8, 8, 0, [80, 84, 90], '#474e57', 0.04),
    stone: makeTiles([3, 1.5], 8, 4, 0.5, [112, 108, 98], '#6c685e', 0.05),
    concrete: new THREE.MeshStandardMaterial({ color: '#7d838c', roughness: 0.9, metalness: 0.05 }),
    guardrail: new THREE.MeshStandardMaterial({ color: '#9ca4ae', roughness: 0.42, metalness: 0.68 }),
    iron: new THREE.MeshStandardMaterial({ color: '#242930', roughness: 0.52, metalness: 0.65 }),
    rubber: new THREE.MeshStandardMaterial({ color: '#171a1f', roughness: 0.94, metalness: 0.04 }),
    westFloor,
    riverbed,
    beachSand
  };
}

/** Creates deduplicated harbor/bridge BufferGeometries and tracks all disposables. */
function createHarborGeometries() {
  const cache = new Map();
  const list = [];
  const get = (key, factory) => {
    let g = cache.get(key);
    if (!g) {
      g = factory();
      cache.set(key, g);
      list.push(g);
    }
    return g;
  };
  return {
    box: (w, h, d) => get(`b:${w}:${h}:${d}`, () => new THREE.BoxGeometry(w, h, d)),
    plane: (w, d) => get(`p:${w}:${d}`, () => new THREE.PlaneGeometry(w, d)),
    piling: get('c:piling', () => new THREE.CylinderGeometry(0.42, 0.5, 4.1, 10)),
    cleatStem: get('c:stem', () => new THREE.CylinderGeometry(0.17, 0.21, 0.44, 10)),
    cleatCap: get('c:cap', () => new THREE.CylinderGeometry(0.25, 0.22, 0.1, 10)),
    bumper: get('b:bumper', () => new THREE.BoxGeometry(2.6, 0.36, 0.26)),
    guardPost: get('b:post', () => new THREE.BoxGeometry(0.11, 0.68, 0.11)),
    viaductPillar: get('b:pillar', () => new THREE.BoxGeometry(2.4, 8.6, 1.5)),
    westFloor: get('p:west', () => new THREE.PlaneGeometry(824, 860)),
    riverbed: get('p:bed', () => new THREE.PlaneGeometry(WATER_ZONE.width, WATER_ZONE.depth)),
    dispose: () => {
      for (let i = 0; i < list.length; i++) list[i].dispose();
    }
  };
}

function populateDockAndBridgeInstances(refs) {
  const { pilings, cleatStems, cleatCaps, bumpers, guardPosts, viaductPillars } = refs;
  let pilingIdx = 0, cleatIdx = 0, postIdx = 0;

  for (let d = 0; d < WATERFRONT_DOCKS.length; d++) {
    const dock = WATERFRONT_DOCKS[d];
    const [px0, py0, pz0] = dock.pierPos;
    const bumperZ = dock.cleatZ > 0 ? 3.56 : -3.56;

    if (pilings) {
      const fxs = [-0.42, -0.14, 0.14, 0.42];
      const pzs = [-2.8, 2.8];
      for (let ix = 0; ix < fxs.length; ix++) {
        for (let iz = 0; iz < pzs.length; iz++) {
          pilings.setMatrixAt(pilingIdx++, setTranslationMatrix(px0 + dock.pierWidth * fxs[ix], py0 - 2.05, pz0 + pzs[iz]));
        }
      }
    }

    for (let cx = 0; cx < dock.cleatXs.length; cx++) {
      const lx = dock.cleatXs[cx];
      if (cleatStems) cleatStems.setMatrixAt(cleatIdx, setTranslationMatrix(px0 + lx, py0 + 0.52, pz0 + dock.cleatZ));
      if (cleatCaps) cleatCaps.setMatrixAt(cleatIdx, setTranslationMatrix(px0 + lx, py0 + 0.76, pz0 + dock.cleatZ));
      if (bumpers) bumpers.setMatrixAt(cleatIdx, setTranslationMatrix(px0 + lx, py0 + 0.16, pz0 + bumperZ));
      cleatIdx++;
    }

    if (guardPosts) {
      const railLen = dock.rampLen - 3.6;
      const railZShift = dock.rampRotX > 0 ? -1.4 : 1.4;
      const n = Math.max(2, Math.floor(railLen / 3.8));
      const [rx0, ry0, rz0] = dock.rampPos;
      for (let side = -1; side <= 1; side += 2) {
        for (let i = 0; i < n; i++) {
          const lz = railZShift - railLen / 2 + 0.8 + (i * (railLen - 1.6)) / (n - 1);
          guardPosts.setMatrixAt(postIdx++, setXRotTranslatedMatrix(rx0, ry0, rz0, dock.rampRotX, side * 4.42, 0.54, lz));
        }
      }
    }
  }

  if (viaductPillars) {
    let vIdx = 0;
    const zOff = BRIDGE_WIDTH / 2 - 1.1;
    const xs = [294, 331];
    for (let i = 0; i < xs.length; i++) {
      viaductPillars.setMatrixAt(vIdx++, setTranslationMatrix(xs[i], -4.5, BRIDGE_Z - zOff));
      viaductPillars.setMatrixAt(vIdx++, setTranslationMatrix(xs[i], -4.5, BRIDGE_Z + zOff));
    }
  }

  for (const m of [pilings, cleatStems, cleatCaps, bumpers, guardPosts, viaductPillars]) {
    if (!m) continue;
    m.instanceMatrix.needsUpdate = true;
    m.computeBoundingBox();
    m.computeBoundingSphere();
  }
}

function WaterfrontDock({ dock, mats, geos }) {
  const railLen = dock.rampLen - 3.6;
  const railZShift = dock.rampRotX > 0 ? -1.4 : 1.4;
  const landCurbZ = dock.cleatZ > 0 ? -3.4 : 3.4;
  const rampLocalX = dock.rampPos[0] - dock.pierPos[0];
  const eastCurbWidth = Math.max(2, dock.pierWidth / 2 - (rampLocalX + 4.8));
  const halfW = dock.pierWidth / 2;

  return (
    <group>
      <group position={[dock.rampPos[0], dock.apronY, dock.beaconZ]}>
        <mesh userData={{ isCollider: true }} position={[0, -0.255, 0]} geometry={geos.box(9.0, 0.5, 4.6)} material={mats.concrete} receiveShadow />
        <mesh position={[0, 0.004, 0]} rotation={[-Math.PI / 2, 0, 0]} geometry={geos.plane(8.3, 4.6)} material={mats.asphalt} receiveShadow />
      </group>

      <group position={dock.rampPos} rotation={[dock.rampRotX, 0, 0]}>
        <mesh userData={{ isCollider: true }} geometry={geos.box(9.0, 0.6, dock.rampLen)} material={mats.concrete} receiveShadow />
        <mesh position={[0, -3.1, 0]} geometry={geos.box(8.2, 5.6, dock.rampLen - 0.6)} material={mats.stone} />
        <mesh position={[0, 0.305, 0]} rotation={[-Math.PI / 2, 0, 0]} geometry={geos.plane(8.3, dock.rampLen)} material={mats.asphalt} receiveShadow />
        {[-1, 1].map((side) => (
          <Fragment key={side}>
            <mesh position={[side * 4.32, 0.38, 0]} geometry={geos.box(0.36, 0.2, dock.rampLen - 0.6)} material={mats.concrete} />
            <mesh position={[side * 4.42, 0.74, railZShift]} geometry={geos.box(0.1, 0.24, railLen)} material={mats.guardrail} />
          </Fragment>
        ))}
      </group>

      <group position={dock.pierPos}>
        <mesh userData={{ isCollider: true }} geometry={geos.box(dock.pierWidth, 0.6, 7.2)} material={mats.concrete} receiveShadow />
        <mesh position={[0, 0.306, 0]} rotation={[-Math.PI / 2, 0, 0]} geometry={geos.plane(dock.pierWidth - 0.35, 6.85)} material={mats.pierDeck} receiveShadow />
        <mesh position={[(rampLocalX + 4.8 + halfW) / 2, 0.38, landCurbZ]} geometry={geos.box(eastCurbWidth, 0.22, 0.38)} material={mats.concrete} />
        <group position={[rampLocalX - 0.5, 0.3, dock.cleatZ > 0 ? 3.42 : -3.42]}>
          <mesh userData={{ isCollider: true }} position={[0, 0.62, 0]} geometry={geos.box(11.2, 1.25, 0.48)} material={mats.concrete} />
          <mesh position={[0, 1.32, 0]} geometry={geos.box(11.4, 0.22, 0.16)} material={mats.guardrail} />
        </group>
        {[-1, 1].map((s) => (
          <mesh key={s} userData={{ isCollider: true }} position={[s * (halfW - 0.2), 0.92, 0]} geometry={geos.box(0.44, 1.25, 7.2)} material={mats.concrete} />
        ))}
      </group>
    </group>
  );
}

function createWaterRippleTexture() {
  if (typeof document === 'undefined') return null;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#80a8b8';
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < 160; i++) {
    const x = (i * 73) % size;
    const y = (i * 137) % size;
    const rx = 18 + (i % 5) * 8;
    const ry = 6 + (i % 3) * 4;
    const grad = ctx.createRadialGradient(x, y, 1, x, y, rx);
    grad.addColorStop(0, 'rgba(210, 245, 255, 0.28)');
    grad.addColorStop(0.5, 'rgba(130, 195, 220, 0.12)');
    grad.addColorStop(1, 'rgba(40, 100, 130, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0.25, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(115, 82);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function colorForBeachHeight(y, out) {
  if (y >= -0.25) {
    out[0] = 0.46; out[1] = 0.55; out[2] = 0.36; // coastal turf
  } else if (y >= -1.0) {
    const t = (y - (-0.25)) / -0.75;
    out[0] = 0.46 + (0.96 - 0.46) * t;
    out[1] = 0.55 + (0.89 - 0.55) * t;
    out[2] = 0.36 + (0.68 - 0.36) * t;
  } else if (y >= -4.2) {
    const t = (y - (-1.0)) / -3.2;
    out[0] = 0.96 + (0.92 - 0.96) * t;
    out[1] = 0.89 + (0.83 - 0.89) * t;
    out[2] = 0.68 + (0.62 - 0.68) * t; // sunlit golden beach sand
  } else if (y >= -5.2) {
    const t = (y - (-4.2)) / -1.0;
    out[0] = 0.92 + (0.62 - 0.92) * t;
    out[1] = 0.83 + (0.54 - 0.83) * t;
    out[2] = 0.62 + (0.40 - 0.62) * t; // wet shoreline tide sand
  } else {
    const t = Math.min(1, (y - (-5.2)) / -2.45);
    out[0] = 0.62 + (0.34 - 0.62) * t;
    out[1] = 0.54 + (0.52 - 0.54) * t;
    out[2] = 0.40 + (0.49 - 0.40) * t; // shallow submerged sandy seabed
  }
}

/**
 * Generates realistic sloping 3D sandy island beaches + shoreline surf foam ribbon
 * around West City, Paris's ocean-facing coastline, and scenic ocean sandbars.
 */
function buildCoastalBeaches() {
  const ringT = [0.0, 0.16, 0.36, 0.58, 0.74, 1.0];
  const baseOffs = [-4, 10, 26, 44, 58, 84];
  const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), cr = new THREE.Vector3();
  const colTmp = [0, 0, 0];

  const pos = [];
  const uvs = [];
  const cols = [];
  const idx = [];
  const surfPos = [];
  const surfUv = [];
  const surfIdx = [];

  const pushTriUp = (arr, verts, a, b, c) => {
    vA.set(verts[a * 3], verts[a * 3 + 1], verts[a * 3 + 2]);
    vB.set(verts[b * 3], verts[b * 3 + 1], verts[b * 3 + 2]);
    vC.set(verts[c * 3], verts[c * 3 + 1], verts[c * 3 + 2]);
    e1.subVectors(vB, vA);
    e2.subVectors(vC, vA);
    cr.crossVectors(e1, e2);
    if (cr.y >= 0) arr.push(a, b, c);
    else arr.push(a, c, b);
  };

  const pushStrip = (samples, closed) => {
    const n = samples.length;
    const rings = ringT.length;
    const baseV = pos.length / 3;
    const surfBaseV = surfPos.length / 3;

    let cumDist = 0;
    for (let i = 0; i < n; i++) {
      const s = samples[i];
      if (i > 0) cumDist += Math.hypot(s.x - samples[i - 1].x, s.z - samples[i - 1].z);

      const u = cumDist / 26;
      const wScale = s.wScale ?? 1.0;
      const topY = s.topY ?? -0.06;
      const endFade = s.endFade ?? 1.0;
      const startY = topY * endFade + WATER_BED_Y * (1 - endFade);
      const drop = startY - (WATER_BED_Y - 0.05);

      let waterOff = baseOffs[4] * wScale;
      for (let j = 0; j < rings; j++) {
        const d = baseOffs[j] * wScale;
        const y = startY - drop * ringT[j];
        pos.push(s.x + s.nx * d, y, s.z + s.nz * d);
        uvs.push(u, j / (rings - 1));
        colorForBeachHeight(y, colTmp);
        cols.push(colTmp[0], colTmp[1], colTmp[2]);

        // Interpolate exact waterline distance for the surf foam ribbon
        if (j > 0) {
          const prevY = startY - drop * ringT[j - 1];
          if (prevY >= WATER_SURFACE_Y && y <= WATER_SURFACE_Y && prevY !== y) {
            const f = (prevY - WATER_SURFACE_Y) / (prevY - y);
            const prevD = baseOffs[j - 1] * wScale;
            waterOff = prevD + (d - prevD) * f;
          }
        }
      }

      const surfIn = Math.max(0, waterOff - 4 * wScale);
      const surfOut = waterOff + 11 * wScale;
      const sy = WATER_SURFACE_Y + 0.14;
      surfPos.push(s.x + s.nx * surfIn, sy, s.z + s.nz * surfIn);
      surfPos.push(s.x + s.nx * surfOut, sy - 0.04, s.z + s.nz * surfOut);
      surfUv.push(cumDist / 20, 0, cumDist / 20, 1);
    }

    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const iNext = (i + 1) % n;
      for (let j = 0; j < rings - 1; j++) {
        const a = baseV + i * rings + j;
        const b = baseV + i * rings + j + 1;
        const c = baseV + iNext * rings + j;
        const d = baseV + iNext * rings + j + 1;
        pushTriUp(idx, pos, a, b, c);
        pushTriUp(idx, pos, b, d, c);
      }

      const sa = surfBaseV + i * 2;
      const sb = surfBaseV + i * 2 + 1;
      const sc = surfBaseV + iNext * 2;
      const sd = surfBaseV + iNext * 2 + 1;
      pushTriUp(surfIdx, surfPos, sa, sb, sc);
      pushTriUp(surfIdx, surfPos, sb, sd, sc);
    }
  };

  // Helper to sample a smooth open Catmull-Rom coastline with exact edge topY and outward normals
  const sampleCoastArc = (ctrlWithY, segCount, interiorX, interiorZ, maxScale = 0.92) => {
    const pts = ctrlWithY.map(([x, z, y]) => new THREE.Vector3(x, y, z));
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
    const samples = [];
    for (let i = 0; i <= segCount; i++) {
      const t = i / segCount;
      const p = curve.getPointAt(t);
      const tg = curve.getTangentAt(t);
      let nx = tg.z;
      let nz = -tg.x;
      const len = Math.hypot(nx, nz) || 1;
      nx /= len;
      nz /= len;
      if (nx * (p.x - interiorX) + nz * (p.z - interiorZ) < 0) {
        nx = -nx;
        nz = -nz;
      }
      const edgeFade = Math.min(1, i / 4, (segCount - i) / 4);
      const wScale = maxScale * (0.88 + 0.14 * Math.sin(t * Math.PI * 8)) * (0.45 + 0.55 * edgeFade);
      samples.push({ x: p.x, z: p.z, nx, nz, topY: p.y, wScale, endFade: 0.3 + 0.7 * edgeFade });
    }
    return samples;
  };

  // 1. West City Island closed rounded coastline (X: [-551..273], Z: [-666..194])
  {
    const x0 = -551, x1 = 273, z0 = -666, z1 = 194, rad = 36;
    const cx0 = x0 + rad, cx1 = x1 - rad, cz0 = z0 + rad, cz1 = z1 - rad;
    const anchors = [
      [cx0, z0], [cx1, z0], [x1, cz0], [x1, cz1],
      [cx1, z1], [cx0, z1], [x0, cz1], [x0, cz0]
    ];
    const pts = [];
    const addLine = (ax, az, bx, bz, steps) => {
      for (let k = 0; k < steps; k++) {
        const t = k / steps;
        pts.push([ax + (bx - ax) * t, az + (bz - az) * t]);
      }
    };
    const addArc = (cx, cz, a0, a1, steps) => {
      for (let k = 0; k < steps; k++) {
        const a = a0 + ((a1 - a0) * k) / steps;
        pts.push([cx + Math.cos(a) * rad, cz + Math.sin(a) * rad]);
      }
    };
    addLine(anchors[0][0], anchors[0][1], anchors[1][0], anchors[1][1], 36);
    addArc(cx1, cz0, -Math.PI / 2, 0, 8);
    addLine(anchors[2][0], anchors[2][1], anchors[3][0], anchors[3][1], 38);
    addArc(cx1, cz1, 0, Math.PI / 2, 8);
    addLine(anchors[4][0], anchors[4][1], anchors[5][0], anchors[5][1], 36);
    addArc(cx0, cz1, Math.PI / 2, Math.PI, 8);
    addLine(anchors[6][0], anchors[6][1], anchors[7][0], anchors[7][1], 38);
    addArc(cx0, cz0, Math.PI, Math.PI * 1.5, 8);

    const n = pts.length;
    const samples = pts.map(([x, z], i) => {
      const prev = pts[(i - 1 + n) % n];
      const next = pts[(i + 1) % n];
      const tx = next[0] - prev[0];
      const tz = next[1] - prev[1];
      const len = Math.hypot(tx, tz) || 1;
      let nx = tz / len;
      let nz = -tx / len;
      if (nx * (x - (-139)) + nz * (z - (-236)) < 0) {
        nx = -nx;
        nz = -nz;
      }
      const ang = (i / n) * Math.PI * 2;
      let wScale = 1.0 + 0.18 * Math.sin(ang * 7) + 0.10 * Math.cos(ang * 13);
      // Keep East shoreline narrow near the river channel & bridge (X > 240, Z > -130) so Paris & bridge stay clear
      if (x > 240 && z > -135) {
        wScale = Math.min(wScale, 0.44);
        if (z > -92 && z < -8) {
          const dBridge = Math.abs(z - BRIDGE_Z) / 42;
          wScale *= Math.max(0.28, dBridge * dBridge);
        }
      }
      return { x, z, nx, nz, topY: -0.06, wScale };
    });
    pushStrip(samples, true);
  }

  // 2. Paris North-West, North & East verified coastline (eliminates all gaps and matches exact edgeY)
  pushStrip(
    sampleCoastArc(
      [
        [352, -132, -0.02],
        [356, -220, -0.02],
        [360, -305, -0.02],
        [346, -345, -0.02],
        [368, -405, -0.02],
        [375, -475, -0.02],
        [378, -514, -0.05],
        [462, -512, -0.28],
        [578, -490, -0.62],
        [692, -450, -1.10],
        [792, -410, -1.56],
        [882, -370, -2.02],
        [975, -330, -2.32],
        [1075, -290, -2.35],
        [1175, -250, -2.35],
        [1275, -210, -2.35],
        [1290, -188, -2.24],
        [1265, -150, -1.84],
        [1240, -110, -1.44],
        [1215, -70, -1.04],
        [1190, -30, -0.64],
        [1168, 12, -0.22]
      ],
      110,
      815,
      -200,
      0.85
    ),
    false
  );

  // 3. Paris South-West bayfront beach (stops cleanly clear of west-marina bridge & south-bay dock)
  pushStrip(
    sampleCoastArc(
      [
        [344, -22, -0.02],
        [342, 18, -0.02],
        [350, 48, -0.02],
        [470, 70, -0.02],
        [590, 90, -0.02],
        [710, 110, -0.02]
      ],
      40,
      740,
      -40,
      0.46
    ),
    false
  );

  // 4. Paris South-East bayfront beach (smoothly meets shallow slope East of south-bay dock)
  pushStrip(
    sampleCoastArc(
      [
        [832, 130, -0.14],
        [940, 150, -1.18],
        [1045, 170, -2.20],
        [1082, 150, -1.62],
        [1110, 110, -0.34]
      ],
      32,
      850,
      -40,
      0.58
    ),
    false
  );

  // 5. Scenic open-ocean sandy islets (far from shipping lanes & docks)
  const islets = [
    { cx: -860, cz: 330, rx: 52, rz: 42 },
    { cx: 1580, cz: 290, rx: 60, rz: 48 }
  ];
  for (const isl of islets) {
    const segs = 32;
    const samples = [];
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const wobble = 1.0 + 0.16 * Math.sin(a * 3) + 0.08 * Math.cos(a * 5);
      const x = isl.cx + Math.cos(a) * isl.rx * wobble;
      const z = isl.cz + Math.sin(a) * isl.rz * wobble;
      samples.push({ x, z, nx: Math.cos(a), nz: Math.sin(a), topY: -0.06, wScale: 0.72 });
    }
    pushStrip(samples, true);

    const crownBase = pos.length / 3;
    pos.push(isl.cx, 1.35, isl.cz);
    uvs.push(0.5, 0.5);
    cols.push(0.45, 0.56, 0.35);
    for (let i = 0; i < segs; i++) {
      const s = samples[i];
      const d = baseOffs[0] * s.wScale;
      pos.push(s.x + s.nx * d, -0.06, s.z + s.nz * d);
      uvs.push(0.5 + Math.cos((i / segs) * Math.PI * 2) * 0.5, 0.5 + Math.sin((i / segs) * Math.PI * 2) * 0.5);
      cols.push(0.46, 0.55, 0.36);
    }
    for (let i = 0; i < segs; i++) {
      const next = (i + 1) % segs;
      idx.push(crownBase, crownBase + 1 + next, crownBase + 1 + i);
    }
  }

  const beachGeo = new THREE.BufferGeometry();
  beachGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  beachGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  beachGeo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  beachGeo.setIndex(idx);
  beachGeo.computeVertexNormals();
  beachGeo.computeBoundingBox();
  beachGeo.computeBoundingSphere();

  const surfGeo = new THREE.BufferGeometry();
  surfGeo.setAttribute('position', new THREE.Float32BufferAttribute(surfPos, 3));
  surfGeo.setAttribute('uv', new THREE.Float32BufferAttribute(surfUv, 2));
  surfGeo.setIndex(surfIdx);
  surfGeo.computeBoundingSphere();

  return { beachGeo, surfGeo };
}

function createSurfMaterial() {
  if (typeof document === 'undefined') {
    return { mat: new THREE.MeshBasicMaterial({ color: '#e6f7ff', transparent: true, opacity: 0.4 }), tex: null };
  }
  const w = 128, h = 64;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0.0, 'rgba(235, 250, 255, 0.0)');
  g.addColorStop(0.25, 'rgba(245, 252, 255, 0.72)');
  g.addColorStop(0.55, 'rgba(180, 238, 245, 0.35)');
  g.addColorStop(1.0, 'rgba(120, 210, 225, 0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);

  // Subtle frothy wave streaks along shoreline
  ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
  for (let i = 0; i < 18; i++) {
    const x = (i * 29) % w;
    const y = 14 + (i % 4) * 5;
    ctx.beginPath();
    ctx.ellipse(x, y, 10 + (i % 3) * 4, 2.2, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;

  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    opacity: 0.48
  });
  return { mat, tex };
}

/**
 * GPU vertex-shader animated Seine River matching waterSystem.getWaterHeight/getWaterNormal
 * mathematically with zero per-frame JS vertex loops, normal recomputation, or buffer uploads.
 */
function AnimatedRiverWater() {
  const timeOfDay = useGameStore((s) => s.timeOfDay);
  const meshRef = useRef();

  const water = useMemo(() => {
    const texture = createWaterRippleTexture();
    const geometry = new THREE.PlaneGeometry(WATER_ZONE.width, WATER_ZONE.depth, 120, 90);
    const uniforms = {
      uWaterTime: { value: 0 },
      uCenterX: { value: WATER_ZONE.centerX },
      uCenterZ: { value: WATER_ZONE.centerZ }
    };
    const [initCol, initEmissive] = WATER_COLORS[useGameStore.getState().timeOfDay] || WATER_COLORS.day;
    const material = new THREE.MeshStandardMaterial({
      color: initCol,
      emissive: initEmissive,
      emissiveIntensity: 0.35,
      map: texture,
      bumpMap: texture,
      bumpScale: 0.18,
      roughness: 0.09,
      metalness: 0.52,
      transparent: true,
      opacity: 0.82,
      envMapIntensity: 1.75
    });
    material.customProgramCacheKey = () => 'zrace-river-water-v1';
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uWaterTime = uniforms.uWaterTime;
      shader.uniforms.uCenterX = uniforms.uCenterX;
      shader.uniforms.uCenterZ = uniforms.uCenterZ;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform float uWaterTime;\nuniform float uCenterX;\nuniform float uCenterZ;'
        )
        .replace(
          '#include <beginnormal_vertex>',
          `#include <beginnormal_vertex>
          float zWx = uCenterX + position.x;
          float zWz = uCenterZ - position.y;
          float zP1 = zWx * 0.075 + uWaterTime * 1.9;
          float zP2 = zWz * 0.09 + uWaterTime * 1.45;
          float zP3 = (zWx + zWz) * 0.048 - uWaterTime * 1.15;
          float zDHx = cos(zP1) * 0.0105 + cos(zP3) * 0.00336;
          float zDHz = -sin(zP2) * 0.0099 + cos(zP3) * 0.00336;
          objectNormal = normalize(vec3(-zDHx, zDHz, 1.0));`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          transformed.z = sin(zP1) * 0.14 + cos(zP2) * 0.11 + sin(zP3) * 0.07;`
        );
    };
    return { texture, geometry, material, uniforms };
  }, []);

  useEffect(() => {
    const [col, em] = WATER_COLORS[timeOfDay] || WATER_COLORS.day;
    water.material.color.set(col);
    water.material.emissive.set(em);
  }, [timeOfDay, water]);

  useEffect(() => {
    if (meshRef.current) {
      meshRef.current.updateMatrix();
      meshRef.current.matrixAutoUpdate = false;
    }
    return () => {
      water.texture?.dispose();
      water.geometry.dispose();
      water.material.dispose();
    };
  }, [water]);

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    water.uniforms.uWaterTime.value = t;
    if (water.texture) {
      water.texture.offset.x = (t * 0.025) % 1;
      water.texture.offset.y = (t * 0.016) % 1;
    }
  });

  return (
    <mesh
      ref={meshRef}
      position={[WATER_ZONE.centerX, WATER_SURFACE_Y, WATER_ZONE.centerZ]}
      rotation={[-Math.PI / 2, 0, 0]}
      geometry={water.geometry}
      material={water.material}
      renderOrder={1}
      receiveShadow
    />
  );
}

function attachCollider(mesh) {
  const geo = mesh?.geometry;
  if (!geo) return;
  try {
    const triCount = (geo.index ? geo.index.count : geo.attributes.position?.count || 0) / 3;
    if (triCount > 16 && !geo.boundsTree) {
      geo.computeBoundsTree({ maxLeafTris: 15 });
    }
    if (!geo.boundingBox) geo.computeBoundingBox();
    if (!geo.boundingSphere) geo.computeBoundingSphere();
    mesh.userData._wBox = (mesh.userData._wBox || new THREE.Box3()).setFromObject(mesh);
    cityColliders.push(mesh);
  } catch {}
}

function processMapScene(root, isParis, seenMats) {
  if (!root) return;
  root.updateMatrixWorld(true);

  root.traverse((child) => {
    if (!child.isMesh) return;
    const nm = (child.name || '').toLowerCase();

    if (isParis && nm.includes('55_13_d_shui')) {
      child.visible = false;
      return;
    }

    if (isParis && nm.includes('luzhang')) {
      _tempBox.setFromObject(child);
      if (_tempBox.max.x < 680) {
        child.visible = false;
        return;
      }
    }

    child.castShadow = false;
    child.receiveShadow = true;
    child.matrixAutoUpdate = false;
    child.updateMatrix();

    if (child.material) {
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      for (let i = 0; i < mats.length; i++) {
        const mat = mats[i];
        if (!mat || seenMats.has(mat)) continue;
        seenMats.add(mat);

        if (mat.map) {
          mat.map.colorSpace = THREE.SRGBColorSpace;
          mat.map.anisotropy = 2;
        }
        if (mat.normalMap) mat.normalMap.anisotropy = 2;

        const matName = (mat.name || '').toLowerCase();
        if (hasKeyword(matName, CUTOUT_MAT_KEYWORDS)) {
          mat.alphaTest = 0.38;
          mat.transparent = false;
          mat.depthWrite = true;
        } else if (matName.includes('jiantou')) {
          mat.transparent = true;
          mat.depthWrite = false;
        }
      }
    }

    if (isParis && hasKeyword(nm, PARIS_NON_COLLIDABLE)) return;
    attachCollider(child);
  });

  root.updateMatrixWorld(true);
}

export function CityMap() {
  const [{ scene }, { scene: parisScene }] = useGLTF(CITY_MODEL_URLS);
  const harborMats = useMemo(() => createHarborMaterials(), []);
  const geos = useMemo(() => createHarborGeometries(), []);
  const coastal = useMemo(() => buildCoastalBeaches(), []);
  const surf = useMemo(() => createSurfMaterial(), []);

  const guardPostCount = useMemo(
    () => WATERFRONT_DOCKS.reduce((sum, d) => sum + 2 * Math.max(2, Math.floor((d.rampLen - 3.6) / 3.8)), 0),
    []
  );

  const cityGroupRef = useRef();
  const parisGroupRef = useRef();
  const bridgeGroupRef = useRef();
  const westFloorRef = useRef();
  const riverbedRef = useRef();
  const coastalBeachRef = useRef();
  const coastalSurfRef = useRef();
  const bridgeDeckRef = useRef();
  const bridgeRailLeftRef = useRef();
  const bridgeRailRightRef = useRef();
  const pilingsRef = useRef();
  const cleatStemsRef = useRef();
  const cleatCapsRef = useRef();
  const bumpersRef = useRef();
  const guardPostsRef = useRef();
  const viaductPillarsRef = useRef();

  useEffect(() => {
    cityColliders.length = 0;
    const seenMats = new WeakSet();

    processMapScene(cityGroupRef.current, false, seenMats);
    processMapScene(parisGroupRef.current, true, seenMats);

    populateDockAndBridgeInstances({
      pilings: pilingsRef.current,
      cleatStems: cleatStemsRef.current,
      cleatCaps: cleatCapsRef.current,
      bumpers: bumpersRef.current,
      guardPosts: guardPostsRef.current,
      viaductPillars: viaductPillarsRef.current
    });

    const extraColliders = [
      bridgeDeckRef.current,
      bridgeRailLeftRef.current,
      bridgeRailRightRef.current,
      westFloorRef.current,
      coastalBeachRef.current,
      riverbedRef.current
    ];

    if (bridgeGroupRef.current) {
      bridgeGroupRef.current.updateMatrixWorld(true);
      bridgeGroupRef.current.traverse((child) => {
        if (child.isMesh && child.userData?.isCollider) {
          extraColliders.push(child);
        }
        child.matrixAutoUpdate = false;
      });
    }

    for (let i = 0; i < extraColliders.length; i++) {
      const mesh = extraColliders[i];
      if (!mesh) continue;
      mesh.updateMatrixWorld(true);
      mesh.matrixAutoUpdate = false;
      attachCollider(mesh);
    }

    return () => {
      cityColliders.length = 0;
    };
  }, [scene, parisScene]);

  useEffect(() => {
    return () => {
      const disposedTex = new Set();
      Object.values(harborMats).forEach((m) => {
        if (!m) return;
        for (const t of [m.map, m.bumpMap]) {
          if (t && !disposedTex.has(t)) {
            disposedTex.add(t);
            t.dispose();
          }
        }
        m.dispose();
      });
      geos.dispose();
      coastal.beachGeo.dispose();
      coastal.surfGeo.dispose();
      surf.tex?.dispose();
      surf.mat.dispose();
    };
  }, [harborMats, geos, coastal, surf]);

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    if (surf.mat) surf.mat.opacity = 0.36 + 0.16 * Math.sin(t * 1.6);
    if (surf.tex) surf.tex.offset.x = (t * 0.03) % 1;
    if (coastalSurfRef.current) {
      coastalSurfRef.current.position.y = Math.sin(t * 1.45) * 0.06;
    }
  });

  return (
    <group>
      <group ref={cityGroupRef}>
        <primitive object={scene} />
      </group>

      <group ref={parisGroupRef} position={PARIS_POS} scale={PARIS_SCALE}>
        <primitive object={parisScene} />
      </group>

      <group ref={bridgeGroupRef}>
        <mesh ref={bridgeDeckRef} position={[BRIDGE_CENTER_X, -0.295, BRIDGE_Z]} geometry={geos.box(BRIDGE_LENGTH, 0.6, BRIDGE_WIDTH)} material={harborMats.concrete} receiveShadow />
        <mesh position={[BRIDGE_CENTER_X, 0.01, BRIDGE_Z]} rotation={[-Math.PI / 2, 0, 0]} geometry={geos.plane(BRIDGE_LENGTH, BRIDGE_WIDTH - 0.8)} material={harborMats.bridgeAsphalt} receiveShadow />
        <mesh ref={bridgeRailLeftRef} position={[BRIDGE_CENTER_X, 0.45, BRIDGE_Z - BRIDGE_WIDTH / 2 + 0.2]} geometry={geos.box(BRIDGE_LENGTH, 0.9, 0.42)} material={harborMats.concrete} />
        <mesh ref={bridgeRailRightRef} position={[BRIDGE_CENTER_X, 0.45, BRIDGE_Z + BRIDGE_WIDTH / 2 - 0.2]} geometry={geos.box(BRIDGE_LENGTH, 0.9, 0.42)} material={harborMats.concrete} />
        <mesh position={[BRIDGE_CENTER_X, 0.96, BRIDGE_Z - BRIDGE_WIDTH / 2 + 0.2]} geometry={geos.box(BRIDGE_LENGTH, 0.16, 0.16)} material={harborMats.guardrail} />
        <mesh position={[BRIDGE_CENTER_X, 0.96, BRIDGE_Z + BRIDGE_WIDTH / 2 - 0.2]} geometry={geos.box(BRIDGE_LENGTH, 0.16, 0.16)} material={harborMats.guardrail} />

        {WATERFRONT_DOCKS.map((dock) => (
          <WaterfrontDock key={dock.id} dock={dock} mats={harborMats} geos={geos} />
        ))}

        {/* Instanced static dock/viaduct details (75 meshes batched into 6 draw calls) */}
        <instancedMesh ref={viaductPillarsRef} args={[geos.viaductPillar, harborMats.stone, 4]} />
        <instancedMesh ref={pilingsRef} args={[geos.piling, harborMats.stone, 24]} />
        <instancedMesh ref={cleatStemsRef} args={[geos.cleatStem, harborMats.iron, 9]} />
        <instancedMesh ref={cleatCapsRef} args={[geos.cleatCap, harborMats.iron, 9]} />
        <instancedMesh ref={bumpersRef} args={[geos.bumper, harborMats.rubber, 9]} />
        <instancedMesh ref={guardPostsRef} args={[geos.guardPost, harborMats.iron, guardPostCount]} />
      </group>

      <AnimatedRiverWater />

      <mesh ref={coastalBeachRef} geometry={coastal.beachGeo} material={harborMats.beachSand} receiveShadow />
      <mesh ref={coastalSurfRef} geometry={coastal.surfGeo} material={surf.mat} renderOrder={2} />

      <mesh ref={westFloorRef} position={[-139, -0.06, -236]} rotation={[-Math.PI / 2, 0, 0]} geometry={geos.westFloor} material={harborMats.westFloor} receiveShadow />
      <mesh ref={riverbedRef} position={[WATER_ZONE.centerX, WATER_BED_Y, WATER_ZONE.centerZ]} rotation={[-Math.PI / 2, 0, 0]} geometry={geos.riverbed} material={harborMats.riverbed} receiveShadow />
    </group>
  );
}
