const textDecoder = new TextDecoder();

export async function parseRobloxMesh(input, decodeDraco) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const newline = bytes.indexOf(10);
  if (newline < 0) throw new Error('Mesh file is missing its version header.');

  const versionHeader = textDecoder.decode(bytes.subarray(0, newline)).trim();
  const versionMatch = versionHeader.match(/^version\s+(\d+(?:\.\d+)?)/i);
  if (!versionMatch) throw new Error('Mesh file has an invalid version header.');
  const version = Number.parseFloat(versionMatch[1]);
  const bodyOffset = newline + 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (version >= 1 && version < 2) {
    return parseTextMesh(bytes, bodyOffset, version);
  }
  if (version >= 2 && version < 3) {
    return parseBinaryMesh(view, bodyOffset, 2);
  }
  if (version >= 3 && version < 4) {
    return parseBinaryMesh(view, bodyOffset, 3);
  }
  if (version >= 4 && version < 7) {
    return parseBinaryMesh(view, bodyOffset, Math.floor(version));
  }
  if (version >= 7 && version < 8) {
    if (typeof decodeDraco !== 'function') throw new Error('Draco decoding is not available.');
    return parseDracoMesh(bytes, bodyOffset, view, decodeDraco);
  }
  throw new Error(`Mesh format version ${versionHeader.slice(8)} is not supported.`);
}

function parseTextMesh(bytes, bodyOffset, version) {
  const content = textDecoder.decode(bytes.subarray(bodyOffset));
  const faceCount = Number.parseInt(content, 10);
  if (!Number.isSafeInteger(faceCount) || faceCount < 1) throw new Error('Text mesh has an invalid face count.');

  const vectorStart = content.indexOf('[');
  if (vectorStart < 0) throw new Error('Text mesh contains no vertex data.');
  const vectors = [];
  const vectorPattern = /\[\s*([-+\d.eE]+)\s*,\s*([-+\d.eE]+)\s*,\s*([-+\d.eE]+)\s*\]/g;
  let match;
  while ((match = vectorPattern.exec(content.slice(vectorStart))) !== null) {
    vectors.push([Number(match[1]), Number(match[2]), Number(match[3])]);
  }
  if (vectors.length !== faceCount * 9) throw new Error('Text mesh vertex count does not match its header.');

  const vertexCount = faceCount * 3;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const indices = new Uint32Array(vertexCount);
  const positionScale = version < 1.05 ? 0.5 : 1;
  const invertV = version < 1.05;

  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const position = vectors[vertex * 3];
    const normal = vectors[vertex * 3 + 1];
    const uv = vectors[vertex * 3 + 2];
    positions.set(position.map(value => value * positionScale), vertex * 3);
    normals.set(normal, vertex * 3);
    uvs[vertex * 2] = uv[0];
    uvs[vertex * 2 + 1] = invertV ? 1 - uv[1] : uv[1];
    indices[vertex] = vertex;
  }
  return { positions, normals, uvs, indices };
}

function parseBinaryMesh(view, bodyOffset, version) {
  requireRange(view, bodyOffset, version >= 4 ? 16 : 12);
  const headerSize = view.getUint16(bodyOffset, true);
  let vertexStride;
  let faceStride;
  let vertexCount;
  let faceCount;
  let lodCount = 0;
  let boneCount = 0;

  if (version === 2 || version === 3) {
    vertexStride = view.getUint8(bodyOffset + 2);
    faceStride = view.getUint8(bodyOffset + 3);
    const countOffset = bodyOffset + (version === 3 ? 8 : 4);
    if (version === 3) lodCount = view.getUint16(bodyOffset + 6, true);
    requireRange(view, countOffset, 8);
    vertexCount = view.getUint32(countOffset, true);
    faceCount = view.getUint32(countOffset + 4, true);
  } else {
    vertexStride = 40;
    faceStride = 12;
    vertexCount = view.getUint32(bodyOffset + 4, true);
    faceCount = view.getUint32(bodyOffset + 8, true);
    lodCount = view.getUint16(bodyOffset + 12, true);
    boneCount = view.getUint16(bodyOffset + 14, true);
  }

  if (!headerSize || headerSize < (version === 2 ? 12 : version === 3 ? 16 : 16)) {
    throw new Error('Mesh file has an invalid header size.');
  }
  if (!vertexCount || !faceCount || vertexStride < 12 || faceStride < 12) {
    throw new Error('Mesh file has invalid vertex or face data.');
  }

  let vertexOffset = bodyOffset + headerSize;
  requireRange(view, vertexOffset, vertexCount * vertexStride);
  const positions = new Float32Array(vertexCount * 3);
  const hasNormals = vertexStride >= 24;
  const hasUvs = vertexStride >= 32;
  const normals = hasNormals ? new Float32Array(vertexCount * 3) : null;
  const uvs = hasUvs ? new Float32Array(vertexCount * 2) : null;

  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const offset = vertexOffset + vertex * vertexStride;
    for (let axis = 0; axis < 3; axis++) positions[vertex * 3 + axis] = view.getFloat32(offset + axis * 4, true);
    if (normals) {
      for (let axis = 0; axis < 3; axis++) normals[vertex * 3 + axis] = view.getFloat32(offset + 12 + axis * 4, true);
    }
    if (uvs) {
      uvs[vertex * 2] = view.getFloat32(offset + 24, true);
      uvs[vertex * 2 + 1] = 1 - view.getFloat32(offset + 28, true);
    }
  }

  vertexOffset += vertexCount * vertexStride;
  if (boneCount) vertexOffset += vertexCount * 8;
  const faceOffset = vertexOffset;
  requireRange(view, faceOffset, faceCount * faceStride);

  let selectedFaceCount = faceCount;
  if (lodCount > 1) {
    const lodOffset = faceOffset + faceCount * faceStride;
    requireRange(view, lodOffset, lodCount * 4);
    selectedFaceCount = Math.min(faceCount, view.getUint32(lodOffset + 4, true));
    if (!selectedFaceCount) throw new Error('Mesh file has an empty highest-detail LOD.');
  }

  const indices = new Uint32Array(selectedFaceCount * 3);
  for (let face = 0; face < selectedFaceCount; face++) {
    const offset = faceOffset + face * faceStride;
    for (let corner = 0; corner < 3; corner++) {
      const index = view.getUint32(offset + corner * 4, true);
      if (index >= vertexCount) throw new Error('Mesh file contains an out-of-range vertex index.');
      indices[face * 3 + corner] = index;
    }
  }
  return { positions, normals, uvs, indices };
}

async function parseDracoMesh(bytes, bodyOffset, view, decodeDraco) {
  const coreMesh = textDecoder.decode(bytes.subarray(bodyOffset, bodyOffset + 8));
  if (coreMesh !== 'COREMESH') throw new Error('Draco mesh is missing its COREMESH header.');
  requireRange(view, bodyOffset + 8, 12);
  const dracoLength = view.getUint32(bodyOffset + 16, true);
  const dracoOffset = bodyOffset + 20;
  requireRange(view, dracoOffset, dracoLength);
  const dracoData = bytes.slice(dracoOffset, dracoOffset + dracoLength);
  return { geometry: await decodeDraco(dracoData.buffer) };
}

function requireRange(view, offset, length) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
      offset < 0 || length < 0 || offset + length > view.byteLength) {
    throw new Error('Mesh file ended unexpectedly.');
  }
}
