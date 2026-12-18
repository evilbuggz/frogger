import { parseRobloxMesh } from './rbxmesh.mjs';
import { restoreContentReferences } from './rbxm-content.mjs';

export async function parseRBXM(arrayBuffer) {
  const { Buffer } = await import('https://esm.sh/node/buffer.mjs');
  const buffer = globalThis.Buffer || Buffer;
  if (!globalThis.Buffer) globalThis.Buffer = buffer;
  if (typeof buffer.prototype.readBigUint64BE !== 'function') {
    if (typeof buffer.prototype.readBigUInt64BE !== 'function') {
      throw new Error('The browser Buffer implementation does not support 64-bit integers.');
    }
    buffer.prototype.readBigUint64BE = buffer.prototype.readBigUInt64BE;
  }
  const parser = await import('https://cdn.jsdelivr.net/npm/rbxm-parser@1.1.4/dist/index.mjs');
  const bytes = new Uint8Array(arrayBuffer);
  const file = parser.RobloxFile?.ReadFromBuffer
    ? parser.RobloxFile.ReadFromBuffer(bytes)
    : null;
  if (!file) throw new Error('The downloaded .rbxm file could not be parsed.');
  await restoreContentReferences(bytes, file);
  return { kind: 'binary', file };
}

export function parseRBXMX(xml) {
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.querySelector('parsererror')) throw new Error('The downloaded .rbxmx file is invalid.');
  return { kind: 'xml', document };
}

export async function buildRoblox(parsed, materialFactory) {
  const THREE = await import('three');
  const group = new THREE.Group();
  const instances = parsed.kind === 'xml'
    ? [...parsed.document.querySelectorAll('Item')]
    : parsed.file?.GetAllDescendants?.();
  if (!instances) throw new Error('The downloaded Roblox model could not be read.');

  const open = [];
  const unavailable = [];
  const geometryCache = new Map();
  const textureCache = new Map();
  let dracoLoader = null;
  let unions = false;

  async function decodeDraco(buffer) {
    if (!dracoLoader) {
      const { DRACOLoader } = await import('three/addons/loaders/DRACOLoader.js');
      dracoLoader = new DRACOLoader();
      dracoLoader.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
    }
    return dracoLoader.decodeDracoFile(
      buffer,
      geometry => geometry,
      null,
      null,
      THREE.LinearSRGBColorSpace,
      error => { throw error; }
    );
  }

  async function loadGeometry(assetId) {
    if (!geometryCache.has(assetId)) {
      geometryCache.set(assetId, (async () => {
        const response = await fetch(`/api/rawasset?id=${encodeURIComponent(assetId)}`);
        if (!response.ok) throw new Error(`Roblox returned HTTP ${response.status} for mesh ${assetId}.`);
        const meshData = await parseRobloxMesh(await response.arrayBuffer(), decodeDraco);
        if (meshData.geometry) return meshData.geometry;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(meshData.positions, 3));
        if (meshData.normals) geometry.setAttribute('normal', new THREE.BufferAttribute(meshData.normals, 3));
        if (meshData.uvs) geometry.setAttribute('uv', new THREE.BufferAttribute(meshData.uvs, 2));
        if (meshData.indices) geometry.setIndex(new THREE.BufferAttribute(meshData.indices, 1));
        if (!meshData.normals) geometry.computeVertexNormals();
        return geometry;
      })());
    }
    return geometryCache.get(assetId);
  }

  async function loadTexture(assetId) {
    if (!textureCache.has(assetId)) {
      textureCache.set(assetId, (async () => {
        const response = await fetch(`/api/rawasset?id=${encodeURIComponent(assetId)}`);
        if (!response.ok) throw new Error(`Roblox returned HTTP ${response.status} for texture ${assetId}.`);
        const bitmap = await createImageBitmap(await response.blob());
        const texture = new THREE.Texture(bitmap);
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.userData.robloxAssetId = assetId;
        texture.needsUpdate = true;
        return texture;
      })());
    }
    return textureCache.get(assetId);
  }

  try {
    for (const instance of instances) {
      if (!isInstanceOf(instance, 'BasePart')) continue;
      if (isInstanceOf(instance, 'PartOperation')) {
        unions = true;
        continue;
      }

      const size = readVector(instance, 'Size') || { X: 4, Y: 1, Z: 2 };
      const childItems = getChildren(instance);
      const specialMesh = childItems.find(child => isInstanceOf(child, 'SpecialMesh'));
      const isMeshPart = isInstanceOf(instance, 'MeshPart');
      let geometry;
      let scale = { X: 1, Y: 1, Z: 1 };
      let offset = { X: 0, Y: 0, Z: 0 };
      let textureId = null;

      try {
        if (isMeshPart || specialMesh) {
          const meshSource = isMeshPart ? instance : specialMesh;
          if (isMeshPart) {
            const meshId = readMeshAssetId(meshSource);
            if (!meshId) throw new Error('Mesh reference is missing or is not a numeric Roblox asset ID.');
            geometry = await loadGeometry(meshId);
            const initialSize = readVector(instance, 'InitialSize');
            if (initialSize && initialSize.X > 0 && initialSize.Y > 0 && initialSize.Z > 0) {
              scale = {
                X: size.X / initialSize.X,
                Y: size.Y / initialSize.Y,
                Z: size.Z / initialSize.Z
              };
            }
          } else {
            scale = readVector(specialMesh, 'Scale') ||
              readVector(specialMesh, 'MeshScale') || { X: 1, Y: 1, Z: 1 };
            offset = readVector(specialMesh, 'Offset') || { X: 0, Y: 0, Z: 0 };
            const meshId = readMeshAssetId(meshSource);
            geometry = meshId
              ? await loadGeometry(meshId)
              : createSpecialMeshGeometry(THREE, readProperty(specialMesh, 'MeshType'), size);
          }
          textureId = readTextureAssetId(instance, specialMesh, childItems);
        } else {
          geometry = createPartGeometry(THREE, instance, size);
        }
      } catch (error) {
        const meshSource = isMeshPart ? instance : specialMesh;
        const meshId = meshSource && readMeshAssetId(meshSource);
        const id = meshId || getInstanceName(instance) || 'unknown mesh';
        open.push(`${id} (${error.message || 'mesh could not be loaded'})`);
        unavailable.push({ id, grund: error.message || 'Mesh could not be loaded.' });
        continue;
      }

      const partGroup = new THREE.Group();
      applyCFrame(partGroup, readCFrame(instance, THREE));
      group.add(partGroup);

      const color = readColor(instance);
      const material = materialFactory(color ?? 0x7f7f7f);
      const transparency = readNumber(instance, 'Transparency');
      if (transparency > 0) {
        material.transparent = true;
        material.opacity = 1 - transparency;
      }

      if (textureId) {
        try {
          material.map = await loadTexture(textureId);
        } catch (error) {
          unavailable.push({ id: textureId, grund: error.message || 'Texture could not be loaded.' });
        }
      }

      const mesh = new THREE.Mesh(geometry, material);
      mesh.scale.set(scale.X, scale.Y, scale.Z);
      mesh.position.set(offset.X, offset.Y, offset.Z);
      partGroup.add(mesh);
    }
  } finally {
    dracoLoader?.dispose();
  }

  return {
    group,
    unions,
    platzhalter: group.children.length === 0,
    offen: open,
    unavailable
  };
}

function isInstanceOf(instance, className) {
  if (typeof instance.IsA === 'function') return instance.IsA(className);
  const type = instance.getAttribute('class');
  if (className === 'BasePart') {
    return ['Part', 'WedgePart', 'CornerWedgePart', 'MeshPart', 'UnionOperation', 'PartOperation'].includes(type);
  }
  if (className === 'PartOperation') return ['PartOperation', 'UnionOperation', 'NegateOperation', 'IntersectOperation'].includes(type);
  if (className === 'TriangleMeshPart') return ['MeshPart', 'PartOperation', 'UnionOperation', 'NegateOperation', 'IntersectOperation'].includes(type);
  return type === className;
}

function getChildren(instance) {
  if (instance.Children) return [...instance.Children];
  return [...instance.querySelectorAll(':scope > Item')];
}

function readProperty(instance, name) {
  if (instance.nodeType === 1) {
    const properties = instance.querySelector(':scope > Properties');
    const property = properties && [...properties.children].find(child => child.getAttribute('name') === name);
    if (!property) return null;
    const value = property.querySelector('url, string, Content, token, ProtectedString');
    return (value || property).textContent.trim();
  }
  return instance[name] ?? instance.GetProp?.(name, 1) ?? null;
}

function readVector(instance, property) {
  if (instance.nodeType === 1) {
    const node = readXmlPropertyNode(instance, property);
    if (!node) return null;
    const values = ['X', 'Y', 'Z'].map(axis => Number(node.querySelector(axis)?.textContent));
    return values.every(Number.isFinite) ? { X: values[0], Y: values[1], Z: values[2] } : null;
  }
  const value = readProperty(instance, property);
  if (value && Number.isFinite(value.X) && Number.isFinite(value.Y) && Number.isFinite(value.Z)) {
    return { X: Number(value.X), Y: Number(value.Y), Z: Number(value.Z) };
  }
  return null;
}

function readNumber(instance, property) {
  const value = readProperty(instance, property);
  const number = Number(typeof value === 'string' ? value : value?.Value ?? value);
  return Number.isFinite(number) ? number : 0;
}

function readColor(instance) {
  if (instance.nodeType === 1) {
    const node = readXmlPropertyNode(instance, 'Color');
    if (!node) return null;
    const values = ['R', 'G', 'B'].map(channel => Number(node.querySelector(channel)?.textContent));
    if (!values.every(Number.isFinite)) return null;
    const factor = values.some(value => value > 1) ? 1 : 255;
    return values.reduce((color, value) => (color << 8) | Math.max(0, Math.min(255, Math.round(value * factor))), 0);
  }
  const color = readProperty(instance, 'Color') || readProperty(instance, 'Color3uint8');
  if (!color) return null;
  const channels = [color.R ?? color.r, color.G ?? color.g, color.B ?? color.b];
  if (!channels.every(Number.isFinite)) return null;
  return channels.reduce((rgb, value) => (rgb << 8) | Math.round(value * 255), 0);
}

function readCFrame(instance, THREE) {
  if (instance.nodeType === 1) {
    const node = readXmlPropertyNode(instance, 'CFrame');
    if (!node) return null;
    const position = ['X', 'Y', 'Z'].map(axis => Number(node.querySelector(axis)?.textContent));
    const rotation = [
      'R00', 'R01', 'R02', 'R10', 'R11', 'R12', 'R20', 'R21', 'R22'
    ].map(axis => Number(node.querySelector(axis)?.textContent));
    return createFrame(THREE, position, rotation);
  }
  const value = readProperty(instance, 'CFrame');
  if (!value?.Position) return null;
  return createFrame(THREE, [value.Position.X, value.Position.Y, value.Position.Z], value.Orientation);
}

function createFrame(THREE, position, rotation) {
  if (!position.every(Number.isFinite)) return null;
  const quaternion = new THREE.Quaternion();
  if (rotation?.length === 9 && rotation.every(Number.isFinite)) {
    const matrix = new THREE.Matrix4();
    matrix.set(
      rotation[0], rotation[1], rotation[2], 0,
      rotation[3], rotation[4], rotation[5], 0,
      rotation[6], rotation[7], rotation[8], 0,
      0, 0, 0, 1
    );
    quaternion.setFromRotationMatrix(matrix);
  }
  return { position: new THREE.Vector3(position[0], position[1], position[2]), quaternion };
}

function applyCFrame(object, frame) {
  if (!frame) return;
  object.position.copy(frame.position);
  object.quaternion.copy(frame.quaternion);
}

function getAssetId(value) {
  const text = typeof value === 'string'
    ? value.trim()
    : String(value?.Uri || value?.uri || value?.Content || '').trim();
  if (/^\d{1,20}$/.test(text)) return text;
  const match = text.match(/rbxassetid:\/\/(\d{1,20})|[?&]id=(\d{1,20})|\/(?:asset|catalog)\/(\d{1,20})(?:\/|$)/i);
  return match?.[1] || match?.[2] || match?.[3] || null;
}

function getInstanceName(instance) {
  return instance.nodeType === 1 ? readProperty(instance, 'Name') : instance.Name;
}

function readMeshAssetId(instance) {
  for (const property of ['MeshId', 'MeshID', 'MeshContent']) {
    const id = getAssetId(readProperty(instance, property));
    if (id) return id;
  }
  return null;
}

function readTextureAssetId(instance, specialMesh, children) {
  const appearance = children.find(child => isInstanceOf(child, 'SurfaceAppearance'));
  const references = [
    appearance && readProperty(appearance, 'ColorMap'),
    appearance && readProperty(appearance, 'ColorMapContent'),
    specialMesh && readProperty(specialMesh, 'TextureId'),
    specialMesh && readProperty(specialMesh, 'TextureID'),
    readProperty(instance, 'TextureID'),
    readProperty(instance, 'TextureId'),
    readProperty(instance, 'TextureContent')
  ];
  for (const reference of references) {
    const id = getAssetId(reference);
    if (id) return id;
  }
  return null;
}

function createPartGeometry(THREE, instance, size) {
  if (isInstanceOf(instance, 'WedgePart')) return createWedgeGeometry(THREE, size.X, size.Y, size.Z);
  if (isInstanceOf(instance, 'CornerWedgePart')) return createWedgeGeometry(THREE, size.X, size.Y, size.Z);
  const shape = readProperty(instance, 'Shape');
  const shapeIndex = typeof shape === 'number'
    ? shape
    : typeof shape === 'string' && /^\d+$/.test(shape) ? Number(shape) : null;
  const name = shape?.Name || (shapeIndex === null
    ? shape
    : ['Ball', 'Block', 'Cylinder', 'Wedge', 'CornerWedge'][shapeIndex]);
  if (name === 'Ball' || name === 'Head') {
    const geometry = new THREE.SphereGeometry(1, 32, 16);
    geometry.scale(size.X / 2, size.Y / 2, size.Z / 2);
    return geometry;
  }
  if (name === 'Cylinder') {
    const radius = Math.min(size.Y, size.Z) / 2;
    const geometry = new THREE.CylinderGeometry(radius, radius, size.X, 32);
    geometry.rotateZ(Math.PI / 2);
    return geometry;
  }
  if (name === 'Wedge') return createWedgeGeometry(THREE, size.X, size.Y, size.Z);
  return new THREE.BoxGeometry(size.X, size.Y, size.Z);
}

function createSpecialMeshGeometry(THREE, meshType, size) {
  const typeIndex = typeof meshType === 'number'
    ? meshType
    : typeof meshType === 'string' && /^\d+$/.test(meshType) ? Number(meshType) : null;
  const name = meshType?.Name || (typeIndex === null
    ? meshType
    : ['Head', 'Torso', 'Wedge', 'Sphere', 'Cylinder', 'FileMesh', 'Brick', 'Prism', 'Pyramid', 'ParallelRamp', 'RightAngleRamp', 'CornerWedge'][typeIndex]);
  if (name === 'FileMesh') throw new Error('SpecialMesh file reference is missing or is not a numeric Roblox asset ID.');
  if (name === 'Sphere' || name === 'Head') {
    const geometry = new THREE.SphereGeometry(1, 32, 16);
    geometry.scale(size.X / 2, size.Y / 2, size.Z / 2);
    return geometry;
  }
  if (name === 'Cylinder') {
    const radius = Math.min(size.Y, size.Z) / 2;
    const geometry = new THREE.CylinderGeometry(radius, radius, size.X, 32);
    geometry.rotateZ(Math.PI / 2);
    return geometry;
  }
  if (name === 'Wedge' || name === 'CornerWedge') return createWedgeGeometry(THREE, size.X, size.Y, size.Z);
  return new THREE.BoxGeometry(size.X, size.Y, size.Z);
}

function createWedgeGeometry(THREE, width, height, depth) {
  const positions = new Float32Array([
    -width / 2, -height / 2, -depth / 2,
     width / 2, -height / 2, -depth / 2,
    -width / 2, -height / 2,  depth / 2,
     width / 2, -height / 2,  depth / 2,
    -width / 2,  height / 2, -depth / 2,
     width / 2,  height / 2, -depth / 2
  ]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex([
    0, 2, 1, 1, 2, 3, 0, 1, 4, 1, 5, 4,
    2, 4, 3, 3, 4, 5, 0, 4, 2, 1, 3, 5
  ]);
  geometry.computeVertexNormals();
  return geometry;
}

function readXmlPropertyNode(instance, name) {
  const properties = instance.querySelector(':scope > Properties');
  return properties && [...properties.children].find(child => child.getAttribute('name') === name);
}
