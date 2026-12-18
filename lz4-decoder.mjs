export default {
  decodeBlock(source, destination) {
    let sourceOffset = 0;
    let destinationOffset = 0;

    while (sourceOffset < source.length) {
      const token = source[sourceOffset++];
      let literalLength = token >>> 4;
      if (literalLength === 15) {
        let extension;
        do {
          if (sourceOffset >= source.length) throw new Error('Invalid LZ4 block.');
          extension = source[sourceOffset++];
          literalLength += extension;
        } while (extension === 255);
      }

      if (sourceOffset + literalLength > source.length ||
          destinationOffset + literalLength > destination.length) {
        throw new Error('Invalid LZ4 literal length.');
      }
      destination.set(source.subarray(sourceOffset, sourceOffset + literalLength), destinationOffset);
      sourceOffset += literalLength;
      destinationOffset += literalLength;

      if (sourceOffset === source.length) break;
      if (sourceOffset + 2 > source.length) throw new Error('Invalid LZ4 match offset.');

      const matchOffset = source[sourceOffset] | (source[sourceOffset + 1] << 8);
      sourceOffset += 2;
      if (matchOffset === 0 || matchOffset > destinationOffset) {
        throw new Error('Invalid LZ4 match offset.');
      }

      let matchLength = token & 15;
      if (matchLength === 15) {
        let extension;
        do {
          if (sourceOffset >= source.length) throw new Error('Invalid LZ4 block.');
          extension = source[sourceOffset++];
          matchLength += extension;
        } while (extension === 255);
      }
      matchLength += 4;
      if (destinationOffset + matchLength > destination.length) {
        throw new Error('Invalid LZ4 match length.');
      }

      for (let index = 0; index < matchLength; index++) {
        destination[destinationOffset + index] = destination[destinationOffset + index - matchOffset];
      }
      destinationOffset += matchLength;
    }

    if (destinationOffset !== destination.length) {
      throw new Error('LZ4 output length did not match the RBXM chunk header.');
    }
    return destinationOffset;
  }
};
