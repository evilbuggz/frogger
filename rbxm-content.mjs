import lz4 from './lz4-decoder.mjs';

const decoder = new TextDecoder();
const contentReferences = new Map([
  ['MeshContent', 'MeshId'],
  ['MeshId', 'MeshId'],
  ['TextureContent', 'TextureId'],
  ['TextureId', 'TextureId'],
  ['TextureID', 'TextureId'],
  ['ColorMapContent', 'ColorMap'],
  ['ColorMap', 'ColorMap']
]);

export async function restoreContentReferences(input, file, zstdDecoder) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const instancesByReferent = new Map(
    [...file.ReferentMap].map(([instance, referent]) => [Number(referent), instance])
  );
  const classes = new Map();
  let zstd = zstdDecoder;
  let offset = 32;
  let restored = 0;

  while (offset + 16 <= bytes.length) {
    const type = decoder.decode(bytes.subarray(offset, offset + 4));
    const header = new DataView(bytes.buffer, bytes.byteOffset + offset, 16);
    const compressedLength = header.getUint32(4, true);
    const uncompressedLength = header.getUint32(8, true);
    const dataOffset = offset + 16;
    offset = dataOffset + (compressedLength || uncompressedLength);

    if (type === 'END\0') break;
    if (offset > bytes.length) throw new Error('The RBXM chunk ended unexpectedly.');
    if (type !== 'INST' && type !== 'PROP') continue;

    const source = bytes.subarray(dataOffset, offset);
    if (source[0] === 0x28 && source[1] === 0xb5 && source[2] === 0x2f &&
        source[3] === 0xfd && !zstd) {
      zstd = (await import('fzstd')).default;
    }
    const chunk = compressedLength
      ? await decompressChunk(source, uncompressedLength, zstd)
      : source;

    const reader = new ChunkReader(chunk);
    if (type === 'INST') {
      const classId = reader.uint32();
      reader.string();
      reader.uint8();
      const count = reader.uint32();
      const referents = reader.referentArray(count);
      classes.set(classId, referents.map(referent => instancesByReferent.get(referent) || null));
      continue;
    }

    const classId = reader.uint32();
    const property = reader.string();
    const propertyType = reader.uint8();
    const destinationProperty = contentReferences.get(property);
    const instances = classes.get(classId);
    if (propertyType !== 34 || !destinationProperty || !instances) continue;

    const kinds = reader.interleavedInt32Array(instances.length);
    const uriCount = reader.uint32();
    const uris = Array.from({ length: uriCount }, () => reader.string());
    const objectCount = reader.uint32();
    reader.skip(objectCount * 4);
    const externalCount = reader.uint32();
    reader.skip(externalCount * 4);

    let nextUri = 0;
    for (let index = 0; index < kinds.length; index++) {
      if (kinds[index] !== 1) continue;
      const uri = uris[nextUri++];
      const instance = instances[index];
      if (typeof uri === 'string' && instance?.SetProp) {
        instance.SetProp(destinationProperty, 1, uri);
        restored++;
      }
    }
  }

  return restored;
}

async function decompressChunk(source, length, zstdDecoder) {
  const output = new Uint8Array(length);
  if (source[0] === 0x28 && source[1] === 0xb5 && source[2] === 0x2f && source[3] === 0xfd) {
    const zstd = zstdDecoder || (await import('fzstd')).default;
    zstd.decompress(source, output);
  } else {
    lz4.decodeBlock(source, output);
  }
  return output;
}

class ChunkReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = 0;
  }

  uint8() {
    this.require(1);
    return this.view.getUint8(this.offset++);
  }

  uint32() {
    this.require(4);
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  string() {
    const length = this.uint32();
    this.require(length);
    const value = decoder.decode(this.bytes.subarray(this.offset, this.offset + length));
    this.offset += length;
    return value;
  }

  skip(length) {
    this.require(length);
    this.offset += length;
  }

  referentArray(length) {
    const values = this.interleavedInt32Array(length);
    for (let index = 1; index < values.length; index++) {
      values[index] += values[index - 1];
    }
    return values;
  }

  interleavedInt32Array(length) {
    const data = this.read(length * 4);
    return Array.from({ length }, (_, index) => {
      const value = (data[index] << 24) |
        (data[index + length] << 16) |
        (data[index + length * 2] << 8) |
        data[index + length * 3];
      return (value >> 1) ^ -(value & 1);
    });
  }

  read(length) {
    this.require(length);
    const data = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return data;
  }

  require(length) {
    if (!Number.isSafeInteger(length) || length < 0 || this.offset + length > this.bytes.length) {
      throw new Error('The RBXM property data ended unexpectedly.');
    }
  }
}
