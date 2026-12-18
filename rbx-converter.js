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
  const file = parser.RobloxFile?.ReadFromBuffer
    ? parser.RobloxFile.ReadFromBuffer(new Uint8Array(arrayBuffer))
    : null;
  if (!file) throw new Error('The downloaded .rbxm file could not be parsed.');
  return { kind: 'binary', file };
}

export function parseRBXMX(xml) {
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.querySelector('parsererror')) throw new Error('The downloaded .rbxmx file is invalid.');
  return { kind: 'xml', document };
}

export function fehlendeAssets() {
  return [];
}

export async function buildRoblox(parsed, materialFactory) {
  const THREE = await import('three');
  const group = new THREE.Group();
  let placeholder = false;
  const open = [];

  if (parsed.kind === 'xml') {
    const items = [...parsed.document.querySelectorAll('Item')];
    for (const item of items) {
      if (item.getAttribute('class') !== 'Part') continue;
      const size = readXmlVector(item, 'Size') || [4, 1, 2];
      const position = readXmlVector(item, 'Position') || [0, 0, 0];
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(size[0], size[1], size[2]),
        materialFactory(readXmlColor(item, 'Color') || 0x7f7f7f)
      );
      mesh.position.set(position[0], position[1], position[2]);
      const cframe = readXmlCFrame(item);
      if (cframe) mesh.quaternion.set(cframe.x, cframe.y, cframe.z, cframe.w);
      group.add(mesh);
    }
  } else {
    if (!parsed.file || typeof parsed.file.GetAllDescendants !== 'function') {
      throw new Error('The downloaded Roblox model could not be read as an RBXM file.');
    }
    const instances = parsed.file.GetAllDescendants();
    for (const instance of instances) {
      if (!instance.IsA || !instance.IsA('BasePart')) continue;
      const size = readVector(instance, 'Size') || { X: 4, Y: 1, Z: 2 };
      const cframe = readCFrame(instance, THREE);
      const color = readColor(instance, 'Color');
      let geometry;
      if (instance.IsA('WedgePart')) {
        geometry = createWedgeGeometry(THREE, size.X, size.Y, size.Z);
      } else if (instance.IsA('CornerWedgePart')) {
        geometry = createWedgeGeometry(THREE, size.X, size.Y, size.Z);
      } else if (instance.Shape?.value === 1 || instance.Shape === 'Cylinder') {
        geometry = new THREE.CylinderGeometry(size.X / 2, size.X / 2, size.Z, 32);
        geometry.rotateZ(Math.PI / 2);
      } else if (instance.Shape?.value === 2 || instance.Shape === 'Ball') {
        geometry = new THREE.SphereGeometry(Math.max(size.X, size.Y, size.Z) / 2, 32, 16);
      } else {
        geometry = new THREE.BoxGeometry(size.X, size.Y, size.Z);
      }
      const material = materialFactory(color || 0x7f7f7f);
      if (typeof instance.Transparency === 'number' && instance.Transparency > 0) {
        material.transparent = true;
        material.opacity = 1 - instance.Transparency;
      }
      const mesh = new THREE.Mesh(geometry, material);
      if (cframe) {
        mesh.position.copy(cframe.position);
        mesh.quaternion.copy(cframe.quaternion);
      }
      group.add(mesh);
    }
  }

  if (!group.children.length) placeholder = true;
  return { group, unions: false, platzhalter: placeholder, offen: open };
}

function readXmlVector(item, property) {
  const value = [...item.querySelectorAll(':scope > Properties > *')]
    .find(child => child.getAttribute('name') === property);
  if (!value) return null;
  const x = Number(value.querySelector('X')?.textContent);
  const y = Number(value.querySelector('Y')?.textContent);
  const z = Number(value.querySelector('Z')?.textContent);
  return [x, y, z].every(Number.isFinite) ? [x, y, z] : null;
}

function readXmlColor(item, property) {
  const properties = item.querySelector(':scope > Properties');
  const value = properties?.querySelector(`token[name="${property || 'Color'}"]`);
  if (!value) return null;
  const text = value.textContent.trim().match(/(\d+)/g);
  if (!text || text.length < 3) return null;
  return (Number(text[0]) << 16) | (Number(text[1]) << 8) | Number(text[2]);
}

function readXmlCFrame(item) {
  const value = item.querySelector(':scope > Properties > CFrame[name="CFrame"]');
  if (!value) return null;
  const pos = value.querySelector('pos');
  if (!pos) return null;
  return { x: 0, y: 0, z: 0, w: 1 };
}

function createWedgeGeometry(THREE, width, height, depth) {
  const vertices = new Float32Array([
    -width / 2, -height / 2, -depth / 2,  width / 2, -height / 2, -depth / 2,
    -width / 2, -height / 2,  depth / 2,  width / 2, -height / 2,  depth / 2,
    -width / 2,  height / 2, -depth / 2,  width / 2,  height / 2, -depth / 2
  ]);
  const indices = [0, 2, 1, 1, 2, 3, 0, 1, 4, 1, 5, 4,
    2, 4, 3, 3, 4, 5, 0, 4, 2, 1, 3, 5];
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function readVector(instance, property) {
  const direct = instance[property];
  if (direct && Number.isFinite(direct.X) && Number.isFinite(direct.Y) && Number.isFinite(direct.Z)) {
    return { X: Number(direct.X), Y: Number(direct.Y), Z: Number(direct.Z) };
  }
  try {
    const value = instance.GetProp ? instance.GetProp(property, 'Vector3') : undefined;
    if (!value) return null;
    return { X: Number(value.X), Y: Number(value.Y), Z: Number(value.Z) };
  } catch {
    return null;
  }
}

function readCFrame(instance, THREE) {
  const value = instance.CFrame;
  if (value?.Position) {
    const position = value.Position;
    const matrix = value.Rotation || value;
    const quaternion = new THREE.Quaternion();
    const matrix4 = new THREE.Matrix4();
    const columns = matrix.GetColumns?.() || null;
    if (columns) {
      matrix4.set(
        columns[0].X, columns[1].X, columns[2].X, 0,
        columns[0].Y, columns[1].Y, columns[2].Y, 0,
        columns[0].Z, columns[1].Z, columns[2].Z, 0,
        0, 0, 0, 1
      );
      quaternion.setFromRotationMatrix(matrix4);
    }
    return {
      position: new THREE.Vector3(Number(position.X), Number(position.Y), Number(position.Z)),
      quaternion
    };
  }
  return null;
}

function readColor(instance) {
  const direct = instance.Color;
  if (direct && [direct.R, direct.G, direct.B].every(Number.isFinite)) {
    return (Math.round(direct.R * 255) << 16) | (Math.round(direct.G * 255) << 8) | Math.round(direct.B * 255);
  }
  const value = instance.Props?.get('Color');
  if (!value) return null;
  if (typeof value === 'number') return value;
  const r = value.R ?? value.r;
  const g = value.G ?? value.g;
  const b = value.B ?? value.b;
  if ([r, g, b].every(Number.isFinite)) {
    return (Math.round(r * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(b * 255);
  }
  return null;
}
