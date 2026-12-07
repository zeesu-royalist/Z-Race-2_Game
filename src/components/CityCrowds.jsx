import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useGLTF } from '@react-three/drei';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { cityColliders } from './CityMap';
import { useGameStore } from '../store/gameStore';

const NPC_MODEL_URL = '/npc/just_people.glb';

// Uniform scale converting raw Populate export (~3.4–3.75m) into realistic human heights (~1.62–1.79m)
const HUMAN_NORM_SCALE = 0.478;
const VAT_FRAMES = 32;
const WALK_ACTIVE_RADIUS_SQ = 175 * 175;
const GPU_CULL_RADIUS_SQ = 185 * 185;
const SHADOW_CULL_RADIUS_SQ = 150 * 150;
const CAR_AVOID_RADIUS = 5.5;
const CAR_AVOID_RADIUS_SQ = CAR_AVOID_RADIUS * CAR_AVOID_RADIUS;

// Full-city Paris pedestrian plazas, promenades, boulevards, and parks
const PARIS_CROWD_ZONES = [
  { x0: 388, x1: 535, z0: -34, z1: 36, count: 78 },      // West Entry Plaza & Waterfront Promenade
  { x0: 535, x1: 845, z0: -40, z1: 78, count: 140 },     // Eiffel Champ-de-Mars Plaza & Gardens
  { x0: 410, x1: 1020, z0: -175, z1: -58, count: 96 },   // Central Boulevards & Louvre Courtyards
  { x0: 420, x1: 1060, z0: -380, z1: -175, count: 74 },  // Northern Historic Quarter & Track Sidewalks
  { x0: 845, x1: 1160, z0: -155, z1: 55, count: 60 },    // East Paris Plazas & Bayfront
  { x0: 640, x1: 980, z0: 76, z1: 108, count: 32 }       // South Frigate Bay Esplanade
];

const EXCLUDE_SPOTS_SQ = [
  [395, -35, 81],     // Initial Paris Plaza Spawn Berth (9^2)
  [386, -49.35, 256], // West Bridge Entry Avenue (16^2)
  [430, -20, 196],    // West Helipad (14^2)
  [670, 20, 256],     // Central Seahawk Helipad (16^2)
  [435, 44, 324],     // Runway 01 (Axis Fighter) (18^2)
  [560, 74, 324],     // Runway 02 (Stylized Warplane) (18^2)
  [378, -51.6, 100],  // West Marina Ramp Top (10^2)
  [755, 116.8, 100],  // South Frigate Ramp Top (10^2)
  [1145, 40.8, 100]   // East Tugboat Ramp Top (10^2)
];

const _crowdMat = new THREE.Matrix4();

function writePedestrianMatrix(px, py, pz, sinY, cosY, scale, mesh, index) {
  const me = _crowdMat.elements;
  const c = cosY * scale;
  const s = sinY * scale;
  me[0] = c;   me[1] = 0;     me[2] = -s;  me[3] = 0;
  me[4] = 0;   me[5] = scale; me[6] = 0;   me[7] = 0;
  me[8] = s;   me[9] = 0;     me[10] = c;  me[11] = 0;
  me[12] = px; me[13] = py;   me[14] = pz; me[15] = 1;
  mesh.setMatrixAt(index, _crowdMat);
}

function writeShadowMatrix(px, py, pz, scale, mesh, index) {
  const me = _crowdMat.elements;
  me[0] = scale; me[1] = 0;  me[2] = 0;     me[3] = 0;
  me[4] = 0;     me[5] = 1;  me[6] = 0;     me[7] = 0;
  me[8] = 0;     me[9] = 0;  me[10] = scale; me[11] = 0;
  me[12] = px;   me[13] = py; me[14] = pz;  me[15] = 1;
  mesh.setMatrixAt(index, _crowdMat);
}

function createContactShadowAssets() {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const half = size / 2;
  const grad = ctx.createRadialGradient(half, half, 2, half, half, half);
  grad.addColorStop(0, 'rgba(8, 10, 14, 0.52)');
  grad.addColorStop(0.5, 'rgba(8, 10, 14, 0.24)');
  grad.addColorStop(1, 'rgba(8, 10, 14, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;

  const geo = new THREE.PlaneGeometry(0.95, 0.95);
  geo.rotateX(-Math.PI / 2);

  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    opacity: 0.72
  });

  // GPU distance culling for shadow quads beyond 150m
  mat.customProgramCacheKey = () => 'npc-shadow-cull-v1';
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace(
      '#include <project_vertex>',
      `#include <project_vertex>
#ifdef USE_INSTANCING
  vec3 shDelta = (modelMatrix * instanceMatrix[3]).xyz - cameraPosition;
  if (dot(shDelta, shDelta) > ${SHADOW_CULL_RADIUS_SQ.toFixed(1)}) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  }
#endif`
    );
  };

  return { geo, mat, tex };
}

function createVatMaterial(origMat, posTex, normTex, sharedTimeUniform) {
  const origMap = Array.isArray(origMat) ? origMat[0]?.map : origMat?.map;
  if (origMap) {
    origMap.colorSpace = THREE.SRGBColorSpace;
    origMap.anisotropy = 4;
    origMap.needsUpdate = true;
  }

  const mat = new THREE.MeshStandardMaterial({
    map: origMap || null,
    color: 0xffffff,
    roughness: 0.78,
    metalness: 0.02,
    envMapIntensity: 0.5,
    side: THREE.DoubleSide
  });

  mat.customProgramCacheKey = () => 'vat-npc-walk-v2';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uPosTex = { value: posTex };
    shader.uniforms.uNormTex = { value: normTex };
    shader.uniforms.uTime = sharedTimeUniform;
    shader.uniforms.uNumFrames = { value: VAT_FRAMES };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float aVertexIndex;
attribute vec2 aAnim;
uniform sampler2D uPosTex;
uniform sampler2D uNormTex;
uniform float uTime;
uniform float uNumFrames;`
      )
      .replace(
        '#include <beginnormal_vertex>',
        `#ifdef USE_INSTANCING
  vec3 vatInstDelta = (modelMatrix * instanceMatrix[3]).xyz - cameraPosition;
  bool vatCulled = dot(vatInstDelta, vatInstDelta) > ${GPU_CULL_RADIUS_SQ.toFixed(1)};
#else
  bool vatCulled = false;
#endif
int vatV = int(aVertexIndex + 0.5);
int vatF0 = 0;
int vatF1 = 0;
float vatAlpha = 0.0;
vec3 objectNormal = vec3(0.0, 1.0, 0.0);
if (!vatCulled) {
  float vatCycle = fract(uTime * aAnim.y + aAnim.x) * uNumFrames;
  int vatMaxF = int(uNumFrames) - 1;
  vatF0 = clamp(int(floor(vatCycle)), 0, vatMaxF);
  vatF1 = vatF0 == vatMaxF ? 0 : vatF0 + 1;
  vatAlpha = fract(vatCycle);
  vec3 vatN0 = texelFetch(uNormTex, ivec2(vatV, vatF0), 0).xyz;
  vec3 vatN1 = texelFetch(uNormTex, ivec2(vatV, vatF1), 0).xyz;
  objectNormal = normalize(mix(vatN0, vatN1, vatAlpha));
}
#ifdef USE_TANGENT
  vec3 objectTangent = vec3(tangent.xyz);
#endif`
      )
      .replace(
        '#include <begin_vertex>',
        `vec3 transformed = vec3(0.0);
if (!vatCulled) {
  vec3 vatP0 = texelFetch(uPosTex, ivec2(vatV, vatF0), 0).xyz;
  vec3 vatP1 = texelFetch(uPosTex, ivec2(vatV, vatF1), 0).xyz;
  transformed = mix(vatP0, vatP1, vatAlpha);
}`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
if (vatCulled) {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`
      );
  };

  return mat;
}

/**
 * Samples a 30Hz flat COM1 position array at arbitrary continuous time t within [segStart, segEnd].
 */
function sampleCom1XZ(samplePosBuf, segStart, segEnd, dt, t, out) {
  const fIdx = Math.max(segStart, Math.min(segEnd, t / dt));
  const i0 = Math.floor(fIdx);
  const i1 = Math.min(segEnd, i0 + 1);
  const a = fIdx - i0;
  const o0 = i0 * 3;
  const o1 = i1 * 3;
  out[0] = samplePosBuf[o0] + (samplePosBuf[o1] - samplePosBuf[o0]) * a;
  out[1] = samplePosBuf[o0 + 2] + (samplePosBuf[o1 + 2] - samplePosBuf[o0 + 2]) * a;
}

/**
 * Extracts all 20 distinct rigged people from `just_people.glb`, detects each person's
 * cleanest continuous stride cycle, removes global path translation/yaw, and bakes 32
 * loop-closed skeletal animation frames into HalfFloat GPU Vertex Animation Textures (VAT).
 */
function buildWalkingArchetypes(gltf, sharedTimeUniform) {
  const scene = gltf?.scene;
  const clip = gltf?.animations?.[0];
  if (!scene || !clip) return [];

  scene.updateMatrixWorld(true);

  const skinnedMeshes = [];
  scene.traverse((child) => {
    if (child.isSkinnedMesh && child.geometry?.attributes?.position?.count >= 100 && child.skeleton) {
      skinnedMeshes.push(child);
    }
  });
  if (skinnedMeshes.length === 0) return [];

  let maxVertCount = 0;
  let maxKeyBones = 0;
  const chars = [];

  for (let mIdx = 0; mIdx < skinnedMeshes.length; mIdx++) {
    const mesh = skinnedMeshes[mIdx];
    const geo = mesh.geometry;
    const vertCount = geo.attributes.position.count;
    if (vertCount > maxVertCount) maxVertCount = vertCount;

    const skinIdxAttr = geo.attributes.skinIndex;
    const skinWtAttr = geo.attributes.skinWeight;
    const bones = mesh.skeleton.bones;
    const boneInverses = mesh.skeleton.boneInverses;

    const usedBoneSet = new Set();
    let seedBoneIdx = 0;
    let bestSeedW = -1;
    for (let i = 0; i < skinIdxAttr.count; i++) {
      for (let k = 0; k < 4; k++) {
        const w = skinWtAttr.getComponent(i, k);
        if (w > 0) {
          const bi = skinIdxAttr.getComponent(i, k);
          usedBoneSet.add(bi);
          if (i === 0 && w > bestSeedW) {
            bestSeedW = w;
            seedBoneIdx = bi;
          }
        }
      }
    }

    let com1Bone = bones[seedBoneIdx];
    while (com1Bone?.parent && com1Bone.parent.isBone && !com1Bone.parent.name.includes('_rootJoint')) {
      com1Bone = com1Bone.parent;
    }
    if (!com1Bone) continue;

    const subtreeNames = new Set();
    const keyBones = [];
    const stack = [com1Bone];
    while (stack.length) {
      const node = stack.pop();
      subtreeNames.add(node.name);
      if (
        node.name.includes('Thigh') ||
        node.name.includes('Calf') ||
        node.name.includes('UpperArm') ||
        node.name.includes('Becken') ||
        node.name.includes('COM2')
      ) {
        keyBones.push(node);
      }
      for (let c = 0; c < node.children.length; c++) {
        stack.push(node.children[c]);
      }
    }
    if (keyBones.length > maxKeyBones) maxKeyBones = keyBones.length;

    const charTracks = clip.tracks.filter((tr) => {
      const parsed = THREE.PropertyBinding.parseTrackName(tr.name);
      const targetName = parsed?.nodeName || tr.name.slice(0, tr.name.lastIndexOf('.'));
      return subtreeNames.has(targetName);
    });

    chars.push({
      mesh,
      geo,
      com1Bone,
      keyBones,
      charClip: new THREE.AnimationClip(`walk_${mIdx}`, clip.duration, charTracks),
      usedBoneIndices: Array.from(usedBoneSet),
      bones,
      boneInverses,
      boneMats: new Float32Array(bones.length * 16)
    });
  }

  if (chars.length === 0) return [];

  const dt = 1 / 30;
  const numSamples = Math.max(30, Math.floor(clip.duration / dt));
  const minFrames = Math.ceil(0.80 / dt);
  const maxFrames = Math.floor(1.75 / dt);

  // Reusable scratch buffers across all 20 characters (eliminates ~70k object allocations)
  const sampleTimes = new Float32Array(numSamples);
  for (let s = 0; s < numSamples; s++) {
    sampleTimes[s] = Math.min(clip.duration - 1e-4, s * dt);
  }
  const samplePosBuf = new Float32Array(numSamples * 3);
  const sampleQuatBuf = new Float32Array(numSamples * maxKeyBones * 4);
  const framePosBuf = new Float32Array((VAT_FRAMES + 1) * maxVertCount * 3);
  const frameNormBuf = new Float32Array((VAT_FRAMES + 1) * maxVertCount * 3);

  const tmpMat = new THREE.Matrix4();
  const vTmp = new THREE.Vector3();
  const comA = [0, 0];
  const comB = [0, 0];
  const toHalf = THREE.DataUtils.toHalfFloat;

  const archetypes = [];

  for (let cIdx = 0; cIdx < chars.length; cIdx++) {
    const ch = chars[cIdx];
    const keyCount = ch.keyBones.length;
    const mixer = new THREE.AnimationMixer(ch.com1Bone);
    const action = mixer.clipAction(ch.charClip);
    action.play();

    // 1. Sample COM1 positions + key limb quaternions into flat typed arrays
    for (let s = 0; s < numSamples; s++) {
      mixer.setTime(sampleTimes[s]);
      ch.com1Bone.updateWorldMatrix(false, true);
      const ce = ch.com1Bone.matrixWorld.elements;
      const pOff = s * 3;
      samplePosBuf[pOff]     = ce[12];
      samplePosBuf[pOff + 1] = ce[13];
      samplePosBuf[pOff + 2] = ce[14];

      const qBase = s * keyCount * 4;
      for (let k = 0; k < keyCount; k++) {
        const q = ch.keyBones[k].quaternion;
        const qo = qBase + k * 4;
        sampleQuatBuf[qo]     = q.x;
        sampleQuatBuf[qo + 1] = q.y;
        sampleQuatBuf[qo + 2] = q.z;
        sampleQuatBuf[qo + 3] = q.w;
      }
    }

    // Find longest continuous segment without flow-field teleport jumps (> 0.5m between 30Hz frames)
    let segStart = 0;
    let segEnd = numSamples - 1;
    let curStart = 0;
    let bestSegLen = 0;
    for (let s = 1; s < numSamples; s++) {
      const o0 = (s - 1) * 3;
      const o1 = s * 3;
      const dx = samplePosBuf[o1] - samplePosBuf[o0];
      const dy = samplePosBuf[o1 + 1] - samplePosBuf[o0 + 1];
      const dz = samplePosBuf[o1 + 2] - samplePosBuf[o0 + 2];
      if (dx * dx + dy * dy + dz * dz > 0.25) {
        if (s - 1 - curStart > bestSegLen) {
          bestSegLen = s - 1 - curStart;
          segStart = curStart;
          segEnd = s - 1;
        }
        curStart = s;
      }
    }
    if (numSamples - 1 - curStart > bestSegLen) {
      segStart = curStart;
      segEnd = numSamples - 1;
    }

    let bestErr = 1e9;
    let bestI = segStart;
    let bestJ = Math.min(segEnd, segStart + minFrames);

    for (let i = segStart; i <= segEnd - minFrames; i++) {
      const jLimit = Math.min(segEnd, i + maxFrames);
      const pi = i * 3;
      const qiBase = i * keyCount * 4;
      for (let j = i + minFrames; j <= jLimit; j++) {
        const dur = sampleTimes[j] - sampleTimes[i];
        const pj = j * 3;
        const dx = samplePosBuf[pj] - samplePosBuf[pi];
        const dz = samplePosBuf[pj + 2] - samplePosBuf[pi + 2];
        const distXZ = Math.hypot(dx, dz);
        if (distXZ / dur < 0.9) continue;

        let err = Math.abs(samplePosBuf[pj + 1] - samplePosBuf[pi + 1]) * 5.0;
        const qjBase = j * keyCount * 4;
        for (let k = 0; k < keyCount; k++) {
          const ao = qiBase + k * 4;
          const bo = qjBase + k * 4;
          const dot = Math.abs(
            sampleQuatBuf[ao]     * sampleQuatBuf[bo] +
            sampleQuatBuf[ao + 1] * sampleQuatBuf[bo + 1] +
            sampleQuatBuf[ao + 2] * sampleQuatBuf[bo + 2] +
            sampleQuatBuf[ao + 3] * sampleQuatBuf[bo + 3]
          );
          err += (1.0 - Math.min(1.0, dot)) * 10.0;
        }
        if (err < bestErr) {
          bestErr = err;
          bestI = i;
          bestJ = j;
        }
      }
    }

    const tA = sampleTimes[bestI];
    const tB = sampleTimes[bestJ];
    const loopDur = Math.max(0.5, tB - tA);
    const segMinT = sampleTimes[segStart];
    const segMaxT = sampleTimes[segEnd];

    const loopDist = Math.hypot(
      samplePosBuf[bestJ * 3] - samplePosBuf[bestI * 3],
      samplePosBuf[bestJ * 3 + 2] - samplePosBuf[bestI * 3 + 2]
    );
    const walkSpeed = Math.max(0.75, Math.min(3.3, (loopDist / loopDur) * HUMAN_NORM_SCALE));

    // 2. Skin vertices & normals across VAT_FRAMES + 1 (last frame closes loop seamlessly)
    const posAttr = ch.geo.attributes.position;
    const normAttr = ch.geo.attributes.normal;
    const skinIdxAttr = ch.geo.attributes.skinIndex;
    const skinWtAttr = ch.geo.attributes.skinWeight;
    const vertCount = posAttr.count;
    const frameStride = vertCount * 3;

    // Pre-decode position/normal/skin buffers once so quantized or interleaved GLBs (Meshopt/Draco) skin identically
    const posArr = new Float32Array(vertCount * 3);
    const normArr = normAttr ? new Float32Array(vertCount * 3) : null;
    const idxArr = new Uint16Array(vertCount * 4);
    const wtArr = new Float32Array(vertCount * 4);
    for (let v = 0; v < vertCount; v++) {
      const v3 = v * 3;
      posArr[v3]     = posAttr.getX(v);
      posArr[v3 + 1] = posAttr.getY(v);
      posArr[v3 + 2] = posAttr.getZ(v);
      if (normArr) {
        normArr[v3]     = normAttr.getX(v);
        normArr[v3 + 1] = normAttr.getY(v);
        normArr[v3 + 2] = normAttr.getZ(v);
      }
      const v4 = v * 4;
      for (let k = 0; k < 4; k++) {
        idxArr[v4 + k] = skinIdxAttr.getComponent(v, k);
        wtArr[v4 + k]  = skinWtAttr.getComponent(v, k);
      }
    }

    const bindMat = ch.mesh.bindMatrix;
    const bindIdentity =
      bindMat.elements[0] === 1 && bindMat.elements[5] === 1 && bindMat.elements[10] === 1 &&
      bindMat.elements[12] === 0 && bindMat.elements[13] === 0 && bindMat.elements[14] === 0;

    for (let f = 0; f <= VAT_FRAMES; f++) {
      const t = tA + (f / VAT_FRAMES) * loopDur;

      // Tangent velocity from already-sampled 30Hz COM1 buffer (avoids 2 extra mixer passes/frame)
      sampleCom1XZ(samplePosBuf, segStart, segEnd, dt, Math.max(segMinT, t - 0.06), comA);
      sampleCom1XZ(samplePosBuf, segStart, segEnd, dt, Math.min(segMaxT, t + 0.06), comB);
      let fx = comB[0] - comA[0];
      let fz = comB[1] - comA[1];
      const fLen = Math.hypot(fx, fz);
      if (fLen < 1e-4) {
        fx = 0;
        fz = 1;
      } else {
        fx /= fLen;
        fz /= fLen;
      }

      const yaw = Math.atan2(fx, fz);
      const cosY = Math.cos(-yaw);
      const sinY = Math.sin(-yaw);

      mixer.setTime(t);
      ch.com1Bone.updateWorldMatrix(false, true);
      const ce = ch.com1Bone.matrixWorld.elements;
      const rootX = ce[12];
      const rootZ = ce[14];

      for (let u = 0; u < ch.usedBoneIndices.length; u++) {
        const bi = ch.usedBoneIndices[u];
        tmpMat.multiplyMatrices(ch.bones[bi].matrixWorld, ch.boneInverses[bi]);
        if (!bindIdentity) tmpMat.multiply(bindMat);
        ch.boneMats.set(tmpMat.elements, bi * 16);
      }

      const bm = ch.boneMats;
      const fBase = f * frameStride;

      for (let v = 0; v < vertCount; v++) {
        const v3 = v * 3;
        const v4 = v * 4;
        let vx = posArr[v3];
        let vy = posArr[v3 + 1];
        let vz = posArr[v3 + 2];
        if (!bindIdentity) {
          vTmp.set(vx, vy, vz).applyMatrix4(bindMat);
          vx = vTmp.x;
          vy = vTmp.y;
          vz = vTmp.z;
        }
        const nx = normArr ? normArr[v3] : 0;
        const ny = normArr ? normArr[v3 + 1] : 1;
        const nz = normArr ? normArr[v3 + 2] : 0;

        let sx = 0, sy = 0, sz = 0;
        let snx = 0, sny = 0, snz = 0;

        for (let k = 0; k < 4; k++) {
          const w = wtArr[v4 + k];
          if (w === 0) continue;
          const bo = idxArr[v4 + k] * 16;
          sx  += (bm[bo]     * vx + bm[bo + 4] * vy + bm[bo + 8]  * vz + bm[bo + 12]) * w;
          sy  += (bm[bo + 1] * vx + bm[bo + 5] * vy + bm[bo + 9]  * vz + bm[bo + 13]) * w;
          sz  += (bm[bo + 2] * vx + bm[bo + 6] * vy + bm[bo + 10] * vz + bm[bo + 14]) * w;

          snx += (bm[bo]     * nx + bm[bo + 4] * ny + bm[bo + 8]  * nz) * w;
          sny += (bm[bo + 1] * nx + bm[bo + 5] * ny + bm[bo + 9]  * nz) * w;
          snz += (bm[bo + 2] * nx + bm[bo + 6] * ny + bm[bo + 10] * nz) * w;
        }

        const outO = fBase + v3;
        const dx = sx - rootX;
        const dz = sz - rootZ;
        framePosBuf[outO]     = dx * cosY + dz * sinY;
        framePosBuf[outO + 1] = sy;
        framePosBuf[outO + 2] = -dx * sinY + dz * cosY;

        const rnx = snx * cosY + snz * sinY;
        const rnz = -snx * sinY + snz * cosY;
        const nLen = Math.hypot(rnx, sny, rnz) || 1;
        frameNormBuf[outO]     = rnx / nLen;
        frameNormBuf[outO + 1] = sny / nLen;
        frameNormBuf[outO + 2] = rnz / nLen;
      }
    }

    mixer.stopAllAction();
    mixer.uncacheRoot(ch.com1Bone);

    // 3. Distribute loop-closure residual linearly so frame VAT_FRAMES-1 wraps smoothly to frame 0
    const endBase = VAT_FRAMES * frameStride;
    let minY = 1e9;

    for (let f = 0; f < VAT_FRAMES; f++) {
      const alpha = f / VAT_FRAMES;
      const fBase = f * frameStride;
      for (let v3 = 0; v3 < frameStride; v3 += 3) {
        const o = fBase + v3;
        const e = endBase + v3;
        framePosBuf[o]     += (framePosBuf[v3]     - framePosBuf[e])     * alpha;
        framePosBuf[o + 1] += (framePosBuf[v3 + 1] - framePosBuf[e + 1]) * alpha;
        framePosBuf[o + 2] += (framePosBuf[v3 + 2] - framePosBuf[e + 2]) * alpha;
        if (framePosBuf[o + 1] < minY) minY = framePosBuf[o + 1];

        const nx = frameNormBuf[o]     + (frameNormBuf[v3]     - frameNormBuf[e])     * alpha;
        const ny = frameNormBuf[o + 1] + (frameNormBuf[v3 + 1] - frameNormBuf[e + 1]) * alpha;
        const nz = frameNormBuf[o + 2] + (frameNormBuf[v3 + 2] - frameNormBuf[e + 2]) * alpha;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        frameNormBuf[o]     = nx / nLen;
        frameNormBuf[o + 1] = ny / nLen;
        frameNormBuf[o + 2] = nz / nLen;
      }
    }

    // 4. Pack normalized positions & normals into HalfFloat RGBA DataTextures (50% less VRAM & bandwidth)
    const posTexData = new Uint16Array(vertCount * VAT_FRAMES * 4);
    const normTexData = new Uint16Array(vertCount * VAT_FRAMES * 4);
    const oneHalf = toHalf(1.0);
    const zeroHalf = toHalf(0.0);

    for (let f = 0; f < VAT_FRAMES; f++) {
      const fBase = f * frameStride;
      const rowOff = f * vertCount * 4;
      for (let v = 0; v < vertCount; v++) {
        const v3 = fBase + v * 3;
        const o = rowOff + v * 4;
        posTexData[o]     = toHalf(framePosBuf[v3] * HUMAN_NORM_SCALE);
        posTexData[o + 1] = toHalf((framePosBuf[v3 + 1] - minY) * HUMAN_NORM_SCALE);
        posTexData[o + 2] = toHalf(framePosBuf[v3 + 2] * HUMAN_NORM_SCALE);
        posTexData[o + 3] = oneHalf;

        normTexData[o]     = toHalf(frameNormBuf[v3]);
        normTexData[o + 1] = toHalf(frameNormBuf[v3 + 1]);
        normTexData[o + 2] = toHalf(frameNormBuf[v3 + 2]);
        normTexData[o + 3] = zeroHalf;
      }
    }

    const posTex = new THREE.DataTexture(posTexData, vertCount, VAT_FRAMES, THREE.RGBAFormat, THREE.HalfFloatType);
    posTex.minFilter = THREE.NearestFilter;
    posTex.magFilter = THREE.NearestFilter;
    posTex.generateMipmaps = false;
    posTex.needsUpdate = true;

    const normTex = new THREE.DataTexture(normTexData, vertCount, VAT_FRAMES, THREE.RGBAFormat, THREE.HalfFloatType);
    normTex.minFilter = THREE.NearestFilter;
    normTex.magFilter = THREE.NearestFilter;
    normTex.generateMipmaps = false;
    normTex.needsUpdate = true;

    const geo = ch.geo.clone();
    geo.deleteAttribute('skinIndex');
    geo.deleteAttribute('skinWeight');

    const vertIdxAttr = new Float32Array(vertCount);
    for (let v = 0; v < vertCount; v++) vertIdxAttr[v] = v;
    geo.setAttribute('aVertexIndex', new THREE.BufferAttribute(vertIdxAttr, 1));
    geo.boundingBox = new THREE.Box3(
      new THREE.Vector3(-0.48, 0, -0.48),
      new THREE.Vector3(0.48, 1.88, 0.48)
    );
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0.9, 0), 1.15);

    const material = createVatMaterial(ch.mesh.material, posTex, normTex, sharedTimeUniform);

    archetypes.push({
      geo,
      material,
      posTex,
      normTex,
      loopDur,
      walkSpeed
    });
  }

  return archetypes;
}

/**
 * Realistic walking city crowds powered by HalfFloat skeletal Vertex Animation Textures (VAT)
 * from `just_people.glb`. Renders 20 distinct photo-textured people walking along multi-waypoint
 * plaza & sidewalk circuits with GPU distance culling, synchronized ground contact shadows,
 * and smooth ground-level car-avoidance sidestepping.
 */
export function CityCrowds() {
  const gltf = useGLTF(NPC_MODEL_URL);
  const sharedTimeUniform = useMemo(() => ({ value: 0 }), []);
  const archetypes = useMemo(
    () => buildWalkingArchetypes(gltf, sharedTimeUniform),
    [gltf, sharedTimeUniform]
  );
  const shadowAssets = useMemo(() => createContactShadowAssets(), []);

  const [crowdData, setCrowdData] = useState(null);
  const groupRef = useRef();
  const meshRefs = useRef([]);
  const shadowMeshRef = useRef();
  const timeOfDay = useGameStore((s) => s.timeOfDay);

  useEffect(() => {
    if (shadowAssets?.mat) {
      shadowAssets.mat.opacity = timeOfDay === 'night' ? 0.35 : 0.72;
    }
  }, [shadowAssets, timeOfDay]);

  useEffect(() => {
    return () => {
      archetypes.forEach((a) => {
        a.geo.dispose();
        a.material.dispose();
        a.posTex.dispose();
        a.normTex.dispose();
      });
      shadowAssets.geo.dispose();
      shadowAssets.mat.dispose();
      shadowAssets.tex.dispose();
      meshRefs.current.length = 0;
    };
  }, [archetypes, shadowAssets]);

  useEffect(() => {
    if (archetypes.length === 0) return undefined;
    let cancelled = false;

    const placeCrowds = () => {
      if (cancelled || cityColliders.length === 0) return false;

      const parisColliders = [];
      for (let i = 0; i < cityColliders.length; i++) {
        const c = cityColliders[i];
        const b = c.userData._wBox || (c.userData._wBox = new THREE.Box3().setFromObject(c));
        if (b.max.x >= 380 && b.min.x <= 1170 && b.max.z >= -390 && b.min.z <= 115 && b.max.y >= -0.35) {
          parisColliders.push(c);
        }
      }
      if (parisColliders.length === 0) return false;

      let seed = 4209;
      const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
      const rc = new THREE.Raycaster();
      const down = new THREE.Vector3(0, -1, 0);
      const origin = new THREE.Vector3();
      const tmpNorm = new THREE.Vector3();
      const hitTargets = [];
      const hitsBuf = [];

      const probeGround = (x, z) => {
        for (let i = 0; i < EXCLUDE_SPOTS_SQ.length; i++) {
          const [ex, ez, radSq] = EXCLUDE_SPOTS_SQ[i];
          const dx = x - ex;
          const dz = z - ez;
          if (dx * dx + dz * dz < radSq) return null;
        }
        hitTargets.length = 0;
        for (let i = 0; i < parisColliders.length; i++) {
          const c = parisColliders[i];
          const b = c.userData._wBox;
          if (x >= b.min.x && x <= b.max.x && z >= b.min.z && z <= b.max.z) hitTargets.push(c);
        }
        if (hitTargets.length === 0) return null;

        origin.set(x, 45, z);
        rc.set(origin, down);
        rc.far = 50;
        hitsBuf.length = 0;
        rc.intersectObjects(hitTargets, false, hitsBuf);
        if (!hitsBuf.length) return null;
        const h = hitsBuf[0];
        if (h.point.y < -0.25 || h.point.y > 0.45) return null;
        const rawN = h.normal || h.face?.normal;
        if (!rawN) return null;
        tmpNorm.copy(rawN).transformDirection(h.object.matrixWorld);
        if (Math.abs(tmpNorm.y) < 0.82) return null;
        const objName = (h.object.name || '').toLowerCase();
        const matName = (h.object.material?.name || '').toLowerCase();
        if (objName.includes('qiang') || objName.includes('tiezhalan') || matName.includes('qiang') || matName.includes('tiezhalan')) {
          return null;
        }
        if (objName.includes('shaidao') && !matName.includes('lujian') && !matName.includes('cao') && !matName.includes('dibiao_13')) {
          return null;
        }
        return h.point.y;
      };

      // Probe 25%, 50%, 75%, and 100% along each segment to avoid crossing fences, walls, or curbs
      const canWalkSegment = (x0, y0, z0, x1, z1) => {
        let prevY = y0;
        for (let step = 1; step <= 4; step++) {
          const frac = step * 0.25;
          const sy = probeGround(x0 + (x1 - x0) * frac, z0 + (z1 - z0) * frac);
          if (sy === null || Math.abs(sy - prevY) > 0.22) return null;
          prevY = sy;
        }
        return prevY;
      };

      const grouped = Array.from({ length: archetypes.length }, () => []);
      const occupiedCells = new Set();
      let totalCount = 0;

      for (const zone of PARIS_CROWD_ZONES) {
        let placed = 0;
        for (let attempt = 0; attempt < zone.count * 16 && placed < zone.count; attempt++) {
          const ax = zone.x0 + rand() * (zone.x1 - zone.x0);
          const az = zone.z0 + rand() * (zone.z1 - zone.z0);
          const cellKey = (Math.floor(ax / 1.4) + 2048) * 4096 + (Math.floor(az / 1.4) + 2048);
          if (occupiedCells.has(cellKey)) continue;
          const ay = probeGround(ax, az);
          if (ay === null) continue;

          const waypoints = [{ x: ax, y: ay, z: az }];
          let curX = ax, curY = ay, curZ = az;
          let heading = rand() * Math.PI * 2;
          const maxSteps = 2 + Math.floor(rand() * 3);

          for (let s = 0; s < maxSteps; s++) {
            let foundNext = false;
            for (let tries = 0; tries < 4; tries++) {
              const tryAng = heading + (tries === 0 ? 0 : (rand() - 0.5) * 1.9);
              const dist = 6.5 + rand() * 8.5;
              const nx = curX + Math.sin(tryAng) * dist;
              const nz = curZ + Math.cos(tryAng) * dist;
              const ny = canWalkSegment(curX, curY, curZ, nx, nz);
              if (ny !== null) {
                waypoints.push({ x: nx, y: ny, z: nz });
                curX = nx; curY = ny; curZ = nz;
                heading = tryAng + (rand() - 0.5) * 0.9;
                foundNext = true;
                break;
              }
            }
            if (!foundNext) break;
          }

          if (waypoints.length < 2) continue;

          const canCloseLoop =
            waypoints.length >= 3 &&
            canWalkSegment(curX, curY, curZ, ax, az) !== null;

          const archIdx = Math.floor(rand() * archetypes.length);
          const arch = archetypes[archIdx];
          const heightScale = 0.93 + rand() * 0.14;
          const speedJitter = 0.88 + rand() * 0.24;
          const startWp = Math.floor(rand() * waypoints.length);
          const nextWp = (startWp + 1) % waypoints.length;
          const startFrac = rand() * 0.85;
          const wpA = waypoints[startWp];
          const wpB = waypoints[nextWp];

          const dx = wpB.x - wpA.x;
          const dz = wpB.z - wpA.z;
          const dLen = Math.hypot(dx, dz) || 1;

          grouped[archIdx].push({
            x: wpA.x + dx * startFrac,
            y: wpA.y + (wpB.y - wpA.y) * startFrac,
            z: wpA.z + dz * startFrac,
            dirX: dx / dLen,
            dirZ: dz / dLen,
            scale: heightScale,
            walkSpeed: arch.walkSpeed * heightScale * speedJitter,
            animPhase: rand(),
            animFreq: speedJitter / arch.loopDur,
            waypoints,
            wpIdx: nextWp,
            wpDir: 1,
            closed: canCloseLoop,
            shadowIdx: totalCount++
          });
          occupiedCells.add(cellKey);
          placed++;
        }
      }

      if (!cancelled) setCrowdData({ grouped, totalCount });
      return true;
    };

    if (placeCrowds()) return () => { cancelled = true; };
    const timer = setInterval(() => {
      if (placeCrowds()) clearInterval(timer);
    }, 300);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [archetypes]);

  useLayoutEffect(() => {
    if (!crowdData) return;
    const { grouped } = crowdData;
    const shadowMesh = shadowMeshRef.current;

    grouped.forEach((list, idx) => {
      const mesh = meshRefs.current[idx];
      if (!mesh || !list.length) return;

      const animArr = new Float32Array(list.length * 2);
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        animArr[i * 2] = p.animPhase;
        animArr[i * 2 + 1] = p.animFreq;
        writePedestrianMatrix(p.x, p.y, p.z, p.dirX, p.dirZ, p.scale, mesh, i);
        if (shadowMesh) {
          writeShadowMatrix(p.x, p.y + 0.025, p.z, p.scale, shadowMesh, p.shadowIdx);
        }
      }
      mesh.geometry.setAttribute('aAnim', new THREE.InstancedBufferAttribute(animArr, 2));
      mesh.instanceMatrix.needsUpdate = true;
    });

    if (shadowMesh) {
      shadowMesh.instanceMatrix.needsUpdate = true;
    }
  }, [crowdData]);

  useFrame(({ camera }, delta) => {
    const grp = groupRef.current;
    if (!grp || !crowdData) return;

    const camX = camera.position.x;
    const camZ = camera.position.z;
    const inParisView = camX >= 220;
    if (grp.visible !== inParisView) grp.visible = inParisView;
    if (!inParisView) return;

    const dt = Math.min(delta, 0.05);
    sharedTimeUniform.value += dt;

    const carPos = useGameStore.getState().carPosition;
    const carX = carPos ? carPos[0] : 1e6;
    const carY = carPos ? carPos[1] : 1e6;
    const carZ = carPos ? carPos[2] : 1e6;

    const { grouped } = crowdData;
    const shadowMesh = shadowMeshRef.current;
    let shadowsMoved = false;
    const maxTurnRate = 4.6 * dt;
    const ySmooth = Math.min(1, dt * 6.0);

    for (let idx = 0; idx < grouped.length; idx++) {
      const list = grouped[idx];
      const mesh = meshRefs.current[idx];
      if (!mesh || !list.length) continue;

      let moved = false;
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        const cdx = p.x - camX;
        const cdz = p.z - camZ;
        if (cdx * cdx + cdz * cdz > WALK_ACTIVE_RADIUS_SQ) continue;

        moved = true;
        const wps = p.waypoints;
        let target = wps[p.wpIdx];
        let tx = target.x - p.x;
        let tz = target.z - p.z;
        let distSq = tx * tx + tz * tz;

        if (distSq < 0.85) {
          if (p.closed) {
            p.wpIdx = (p.wpIdx + 1) % wps.length;
          } else {
            let nextIdx = p.wpIdx + p.wpDir;
            if (nextIdx >= wps.length || nextIdx < 0) {
              p.wpDir = -p.wpDir;
              nextIdx = p.wpIdx + p.wpDir;
            }
            p.wpIdx = nextIdx;
          }
          target = wps[p.wpIdx];
          tx = target.x - p.x;
          tz = target.z - p.z;
          distSq = tx * tx + tz * tz;
        }

        const dist = Math.sqrt(distSq) || 1;
        let wantX = tx / dist;
        let wantZ = tz / dist;
        let speedMul = 1.0;

        // Ground-level car-avoidance sidestepping (ignores high-flying aircraft)
        if (Math.abs(carY - p.y) < 3.5) {
          const vx = p.x - carX;
          const vz = p.z - carZ;
          const carDistSq = vx * vx + vz * vz;
          if (carDistSq < CAR_AVOID_RADIUS_SQ && carDistSq > 0.01) {
            const carDist = Math.sqrt(carDistSq);
            const avoidW = (CAR_AVOID_RADIUS - carDist) / CAR_AVOID_RADIUS;
            wantX = wantX * (1 - avoidW * 0.85) + (vx / carDist) * (avoidW * 1.35);
            wantZ = wantZ * (1 - avoidW * 0.85) + (vz / carDist) * (avoidW * 1.35);
            const wLen = Math.hypot(wantX, wantZ) || 1;
            wantX /= wLen;
            wantZ /= wLen;
            speedMul = 1.0 + avoidW * 0.5;
          }
        }

        // Smooth angular steering toward desired heading
        const dot = Math.max(-1, Math.min(1, p.dirX * wantX + p.dirZ * wantZ));
        const cross = p.dirX * wantZ - p.dirZ * wantX;
        const angDiff = Math.atan2(cross, dot);
        const turnStep = Math.max(-maxTurnRate, Math.min(maxTurnRate, angDiff));
        const cosT = Math.cos(turnStep);
        const sinT = Math.sin(turnStep);
        const ndx = p.dirX * cosT - p.dirZ * sinT;
        const ndz = p.dirX * sinT + p.dirZ * cosT;
        const ndLen = Math.hypot(ndx, ndz) || 1;
        p.dirX = ndx / ndLen;
        p.dirZ = ndz / ndLen;

        const step = p.walkSpeed * speedMul * dt;
        p.x += p.dirX * step;
        p.z += p.dirZ * step;
        p.y += (target.y - p.y) * ySmooth;

        writePedestrianMatrix(p.x, p.y, p.z, p.dirX, p.dirZ, p.scale, mesh, i);

        // Keep shadow matrix synchronized with every moving NPC; GPU culls beyond 150m
        if (shadowMesh) {
          writeShadowMatrix(p.x, p.y + 0.025, p.z, p.scale, shadowMesh, p.shadowIdx);
          shadowsMoved = true;
        }
      }

      if (moved) mesh.instanceMatrix.needsUpdate = true;
    }

    if (shadowsMoved && shadowMesh) {
      shadowMesh.instanceMatrix.needsUpdate = true;
    }
  });

  if (archetypes.length === 0 || !crowdData) return null;

  return (
    <group ref={groupRef}>
      {archetypes.map((arch, idx) => {
        const count = crowdData.grouped[idx]?.length || 0;
        if (count === 0) return null;
        return (
          <instancedMesh
            key={idx}
            ref={(el) => { meshRefs.current[idx] = el; }}
            args={[arch.geo, arch.material, count]}
            frustumCulled={false}
          />
        );
      })}
      {crowdData.totalCount > 0 && (
        <instancedMesh
          ref={shadowMeshRef}
          args={[shadowAssets.geo, shadowAssets.mat, crowdData.totalCount]}
          frustumCulled={false}
        />
      )}
    </group>
  );
}
