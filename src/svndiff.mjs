export const maxFileSize = 4 * 1024 * 1024;

export function applyDelta(delta, base) {
  if (delta.length < 4 || delta[0] !== 83 || delta[1] !== 86 || delta[2] !== 78 || delta[3] !== 0) {
    throw new Error("Expected svndiff0");
  }
  let position = 4;
  function integer(end) {
    let value = 0;
    for (let count = 0; count < 6 && position < end; count++) {
      const byte = delta[position++];
      value = value * 128 + (byte & 127);
      if (byte < 128) return value;
    }
    throw new Error("Invalid svndiff integer");
  }

  const windows = [];
  let size = 0;
  while (position < delta.length) {
    const sourceOffset = integer(delta.length);
    const sourceLength = integer(delta.length);
    const targetLength = integer(delta.length);
    const instructionsLength = integer(delta.length);
    const dataLength = integer(delta.length);
    const instructionsEnd = position + instructionsLength;
    const windowEnd = instructionsEnd + dataLength;
    if (sourceOffset + sourceLength > base.length || windowEnd > delta.length ||
        size + targetLength > maxFileSize) throw new Error("Invalid svndiff window");

    const target = new Uint8Array(targetLength);
    let written = 0;
    let data = instructionsEnd;
    while (position < instructionsEnd) {
      const instruction = delta[position++];
      const action = instruction >> 6;
      const length = (instruction & 63) || integer(instructionsEnd);
      if (!length || written + length > targetLength) throw new Error("Invalid svndiff instruction");
      if (action === 0) {
        const offset = integer(instructionsEnd);
        if (offset + length > sourceLength) throw new Error("Invalid source copy");
        target.set(base.subarray(sourceOffset + offset, sourceOffset + offset + length), written);
      } else if (action === 1) {
        const offset = integer(instructionsEnd);
        if (offset >= written) throw new Error("Invalid target copy");
        for (let i = 0; i < length; i++) target[written + i] = target[offset + i];
      } else if (action === 2) {
        if (data + length > windowEnd) throw new Error("Invalid new data");
        target.set(delta.subarray(data, data + length), written);
        data += length;
      } else {
        throw new Error("Unknown svndiff instruction");
      }
      written += length;
    }
    if (written !== targetLength || data !== windowEnd) throw new Error("Incomplete svndiff window");
    position = windowEnd;
    windows.push(target);
    size += targetLength;
  }

  const result = new Uint8Array(size);
  let offset = 0;
  for (const window of windows) {
    result.set(window, offset);
    offset += window.length;
  }
  return result;
}

export function fulltextDelta(bytes) {
  function integer(value) {
    const encoded = [value & 127];
    while ((value = Math.floor(value / 128)) > 0) encoded.unshift((value & 127) | 128);
    return encoded;
  }
  const header = [83, 86, 78, 0];
  if (!bytes.length) return Uint8Array.from(header);
  const instruction = [128, ...integer(bytes.length)];
  const window = [0, 0, ...integer(bytes.length), ...integer(instruction.length), ...integer(bytes.length)];
  const prefix = Uint8Array.from([...header, ...window, ...instruction]);
  const result = new Uint8Array(prefix.length + bytes.length);
  result.set(prefix);
  result.set(bytes, prefix.length);
  return result;
}
