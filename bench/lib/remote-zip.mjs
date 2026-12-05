// Read single entries of a large zip archive over HTTP range requests, so that fetching the BIRD
// PostgreSQL dump does not mean downloading the 800 MB archive with its SQLite copies. The archive is
// data: nothing in it is executed. Supports stored and deflated entries and ZIP64 sizes.
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { crc32, createInflateRaw } from "node:zlib";

async function range(url, start, end) {
  const res = await fetch(url, { headers: { range: `bytes=${start}-${end}` } });
  if (res.status !== 206) throw new Error(`${url}: the server did not answer a range request (HTTP ${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

async function size(url) {
  const res = await fetch(url, { method: "HEAD" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Number(res.headers.get("content-length"));
}

/** The archive's entries: name, method, CRC-32, compressed and uncompressed size, and the offset of the local header. */
export async function listZip(url) {
  const total = await size(url);
  const tailLen = Math.min(total, 65536 + 22);
  const tail = await range(url, total - tailLen, total - 1);
  const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error(`${url}: no end of central directory`);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    const loc = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]));
    if (loc < 0) throw new Error(`${url}: ZIP64 locator missing`);
    const z64 = Number(tail.readBigUInt64LE(loc + 8));
    const rec = await range(url, z64, z64 + 55);
    cdSize = Number(rec.readBigUInt64LE(40));
    cdOffset = Number(rec.readBigUInt64LE(48));
  }
  const cd = await range(url, cdOffset, cdOffset + cdSize - 1);
  const entries = [];
  for (let p = 0; p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50; ) {
    const method = cd.readUInt16LE(p + 10);
    const crc = cd.readUInt32LE(p + 16);
    let compressed = cd.readUInt32LE(p + 20);
    let uncompressed = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let offset = cd.readUInt32LE(p + 42);
    const name = cd.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    // ZIP64 extra field: the 64-bit values follow, in order, for each 32-bit field that is all ones.
    let e = p + 46 + nameLen;
    const end = e + extraLen;
    while (e + 4 <= end) {
      const id = cd.readUInt16LE(e);
      const len = cd.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (uncompressed === 0xffffffff) { uncompressed = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (compressed === 0xffffffff) { compressed = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (offset === 0xffffffff) { offset = Number(cd.readBigUInt64LE(q)); q += 8; }
      }
      e += 4 + len;
    }
    entries.push({ name, method, crc, compressed, uncompressed, offset });
    p = end + commentLen;
  }
  return entries;
}

/** Stream one entry to a file, and check its CRC-32 against the central directory's. */
export async function extractEntry(url, entry, dest) {
  if (entry.method !== 0 && entry.method !== 8) throw new Error(`${entry.name}: compression method ${entry.method} is not supported`);
  const head = await range(url, entry.offset, entry.offset + 29);
  if (head.readUInt32LE(0) !== 0x04034b50) throw new Error(`${entry.name}: bad local header`);
  const dataStart = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  if (entry.compressed === 0) {
    await pipeline(Readable.from([]), createWriteStream(dest));
    return;
  }
  const res = await fetch(url, { headers: { range: `bytes=${dataStart}-${dataStart + entry.compressed - 1}` } });
  if (res.status !== 206 || !res.body) throw new Error(`${entry.name}: range request failed (HTTP ${res.status})`);
  const body = Readable.fromWeb(res.body);
  let crc = 0;
  const check = async function* (chunks) {
    for await (const chunk of chunks) {
      crc = crc32(chunk, crc);
      yield chunk;
    }
  };
  if (entry.method === 0) await pipeline(body, check, createWriteStream(dest));
  else await pipeline(body, createInflateRaw(), check, createWriteStream(dest));
  if (crc !== entry.crc) throw new Error(`${entry.name}: its CRC-32 is ${crc.toString(16)}, and the archive's central directory gives ${entry.crc.toString(16)}`);
}
