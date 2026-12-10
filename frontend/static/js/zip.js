/* Minimal ZIP reader with no dependencies.
 * Uses the browser's native DecompressionStream('deflate-raw').
 * Supports the "stored" (0) and "deflate" (8) methods, plus ZIP64 for sizes and offsets.
 */
(function (root) {
  'use strict';

  const SIG_EOCD = 0x06054b50;
  const SIG_EOCD64_LOC = 0x07064b50;
  const SIG_CDIR = 0x02014b50;
  const SIG_LOCAL = 0x04034b50;

  function findEOCD(view) {
    const min = Math.max(0, view.byteLength - 65557);
    for (let i = view.byteLength - 22; i >= min; i--) {
      if (view.getUint32(i, true) === SIG_EOCD) return i;
    }
    throw new Error("Fichier ZIP invalide : fin d'archive introuvable");
  }

  function readZip64Extra(view, extraStart, extraLen, entry) {
    let p = extraStart;
    const end = extraStart + extraLen;
    while (p + 4 <= end) {
      const id = view.getUint16(p, true);
      const size = view.getUint16(p + 2, true);
      if (id === 0x0001) {
        let q = p + 4;
        const big = () => { const v = Number(view.getBigUint64(q, true)); q += 8; return v; };
        if (entry.size === 0xffffffff) entry.size = big();
        if (entry.compSize === 0xffffffff) entry.compSize = big();
        if (entry.offset === 0xffffffff) entry.offset = big();
        return;
      }
      p += 4 + size;
    }
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Ce navigateur ne supporte pas DecompressionStream (utilisez un Chrome, Edge, Firefox ou Safari récent)');
    }
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  /** Lit une archive et renvoie [{name, size, read(): Promise<Uint8Array>, text(): Promise<string>}] */
  function openZip(buffer) {
    const view = new DataView(buffer);
    const eocd = findEOCD(view);
    let count = view.getUint16(eocd + 10, true);
    let cdOffset = view.getUint32(eocd + 16, true);

    // ZIP64
    if ((count === 0xffff || cdOffset === 0xffffffff) && eocd >= 20 &&
        view.getUint32(eocd - 20, true) === SIG_EOCD64_LOC) {
      const eocd64 = Number(view.getBigUint64(eocd - 12, true));
      count = Number(view.getBigUint64(eocd64 + 32, true));
      cdOffset = Number(view.getBigUint64(eocd64 + 48, true));
    }

    const utf8 = new TextDecoder('utf-8');
    const latin = new TextDecoder('latin1');
    const entries = [];
    let p = cdOffset;
    for (let i = 0; i < count; i++) {
      if (view.getUint32(p, true) !== SIG_CDIR) throw new Error('Répertoire central ZIP corrompu');
      const flags = view.getUint16(p + 8, true);
      const method = view.getUint16(p + 10, true);
      const entry = {
        method,
        compSize: view.getUint32(p + 20, true),
        size: view.getUint32(p + 24, true),
        offset: view.getUint32(p + 42, true),
      };
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const commentLen = view.getUint16(p + 32, true);
      const nameBytes = new Uint8Array(buffer, p + 46, nameLen);
      entry.name = (flags & 0x800 ? utf8 : latin).decode(nameBytes);
      readZip64Extra(view, p + 46 + nameLen, extraLen, entry);
      p += 46 + nameLen + extraLen + commentLen;
      if (entry.name.endsWith('/')) continue; // dossier

      entry.read = async function () {
        const lp = this.offset;
        if (view.getUint32(lp, true) !== SIG_LOCAL) throw new Error('En-tête local invalide : ' + this.name);
        const ln = view.getUint16(lp + 26, true);
        const le = view.getUint16(lp + 28, true);
        const start = lp + 30 + ln + le;
        const data = new Uint8Array(buffer, start, this.compSize);
        if (this.method === 0) return data;
        if (this.method === 8) return inflateRaw(data);
        throw new Error('Méthode de compression non supportée (' + this.method + ') : ' + this.name);
      };
      entry.text = async function () {
        return utf8.decode(await this.read());
      };
      entries.push(entry);
    }
    return entries;
  }

  root.LBA = root.LBA || {};
  root.LBA.openZip = openZip;
})(typeof window !== 'undefined' ? window : globalThis);
