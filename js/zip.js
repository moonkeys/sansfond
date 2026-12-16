// ZIP minimal sans compression (les PNG sont déjà compressés).

const CRC = new Uint32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const LIMIT = 0xffffffff;

export class ZipBuilder {
  #parts = [];
  #central = [];
  #offset = 0;
  #centralSize = 0;
  #count = 0;

  #header(signature, crc, size, name) {
    const isCentral = signature === 0x02014b50;
    const head = new DataView(new ArrayBuffer(isCentral ? 46 : 30));
    let o = 0;
    const u16 = (v) => { head.setUint16(o, v, true); o += 2; };
    const u32 = (v) => { head.setUint32(o, v, true); o += 4; };
    u32(signature);
    if (isCentral) u16(20);
    u16(20); u16(0x0800); u16(0); // version, noms en UTF-8, sans compression
    u16(0); u16(0x21); // 1er janvier 1980
    u32(crc); u32(size); u32(size);
    u16(name.length); u16(0);
    if (isCentral) { u16(0); u16(0); u16(0); u32(0); u32(this.#offset); }
    return head.buffer;
  }

  /** @returns {Promise<boolean>} false si l'archive dépasserait les limites du format */
  async add(path, blob) {
    const name = new TextEncoder().encode(path);
    const added = 30 + name.length + blob.size;
    const central = 46 + name.length;
    if (this.#count >= 65534 || this.#offset + added + this.#centralSize + central + 22 > LIMIT) return false;
    const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
    this.#central.push(this.#header(0x02014b50, crc, blob.size, name), name);
    this.#parts.push(this.#header(0x04034b50, crc, blob.size, name), name, blob);
    this.#offset += added;
    this.#centralSize += central;
    this.#count++;
    return true;
  }

  finish() {
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, this.#count, true);
    end.setUint16(10, this.#count, true);
    end.setUint32(12, this.#centralSize, true);
    end.setUint32(16, this.#offset, true);
    return new Blob([...this.#parts, ...this.#central, end.buffer], { type: 'application/zip' });
  }
}
