// 只读解析 MP4：列出每个 track 的编码、采样数、时长，判断能否免转码直接抽音频
import fs from "node:fs";

const file = process.argv[2];
const buf = fs.readFileSync(file);

const CONTAINERS = new Set([
  "moov", "trak", "mdia", "minf", "stbl", "edts", "udta", "mvex"
]);

const tracks = [];
let current = null;

function readBoxes(start, end, depth, path) {
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    let head = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(off + 8));
      head = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < head || off + size > end) break;
    const bodyStart = off + head;
    const bodyEnd = off + size;

    if (type === "trak") {
      current = { path: [], codec: "", handler: "", samples: 0, duration: 0, timescale: 0, stsdInfo: "" };
      tracks.push(current);
    }
    if (current) current.path.push(type);

    if (type === "mdhd") {
      const version = buf[bodyStart];
      const tsOff = bodyStart + (version === 1 ? 20 : 12);
      current.timescale = buf.readUInt32BE(tsOff);
      const durOff = bodyStart + (version === 1 ? 24 : 16);
      current.duration = version === 1
        ? Number(buf.readBigUInt64BE(durOff))
        : buf.readUInt32BE(durOff);
    } else if (type === "hdlr") {
      current.handler = buf.toString("latin1", bodyStart + 8, bodyStart + 12);
    } else if (type === "stsd") {
      const entryStart = bodyStart + 8;
      const entrySize = buf.readUInt32BE(entryStart);
      const codec = buf.toString("latin1", entryStart + 4, entryStart + 8);
      current.codec = codec;
      current.stsdInfo = `entrySize=${entrySize}`;
      if (codec === "mp4a") {
        // AudioSampleEntry：8 字节保留 + 8 字节基础字段 + ...
        // 之后是 esds，里面有 AudioSpecificConfig
        let p = entryStart + 8 + 8 + 2 + 2 + 4 + 2 + 2 + 2 + 2 + 4;
        // 找 esds
        while (p + 8 < entryStart + entrySize) {
          const bsize = buf.readUInt32BE(p);
          const btype = buf.toString("latin1", p + 4, p + 8);
          if (btype === "esds") {
            // 粗略找 objectTypeIndication 与 ASC
            const seg = buf.subarray(p + 8, Math.min(p + bsize, entryStart + entrySize));
            const idx = seg.indexOf(0x05);
            if (idx >= 0 && idx + 3 < seg.length) {
              const ascLen = seg[idx + 1];
              const asc = seg.subarray(idx + 2, idx + 2 + ascLen);
              const objectType = asc[0] >> 3;
              current.audioObjectType = objectType;
              current.asc = Buffer.from(asc).toString("hex");
            }
            break;
          }
          if (bsize < 8) break;
          p += bsize;
        }
      }
    } else if (type === "stsz") {
      current.samples = buf.readUInt32BE(bodyStart + 8);
    }

    if (CONTAINERS.has(type)) readBoxes(bodyStart, bodyEnd, depth + 1, path + "/" + type);
    if (current) current.path.pop();
    off += size;
  }
}

readBoxes(0, buf.length, 0, "");

for (const t of tracks) {
  const sec = t.timescale ? (t.duration / t.timescale).toFixed(2) : "?";
  console.log(JSON.stringify({
    handler: t.handler,
    codec: t.codec,
    audioObjectType: t.audioObjectType,
    asc: t.asc,
    samples: t.samples,
    timescale: t.timescale,
    seconds: sec,
    stsd: t.stsdInfo
  }));
}
console.log("fileSize=" + buf.length);
