// 从 MP4 里把音轨原样抽成 .m4a（不转码）。
// 做法：保留原 moov 的 mvhd + 音频 trak，重写 stco/co64 的块偏移，
//       mdat 只放音频块，输出 ftyp + moov + mdat。
// 用法：node tools/extract-audio.mjs <输入.mp4> <输出.m4a>
import fs from "node:fs";

const [, , input, output] = process.argv;
if (!input || !output) {
  console.error("用法：node tools/extract-audio.mjs <输入.mp4> <输出.m4a>");
  process.exit(1);
}
const buf = fs.readFileSync(input);

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts"]);

function parse(start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    let head = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(off + 8)); head = 16; }
    else if (size === 0) { size = end - off; }
    if (size < head || off + size > end) break;
    out.push({ type, start: off, head, size, bodyStart: off + head, bodyEnd: off + size });
    off += size;
  }
  return out;
}

const top = parse(0, buf.length);
const ftyp = top.find((b) => b.type === "ftyp");
const moov = top.find((b) => b.type === "moov");
if (!moov) throw new Error("没有找到 moov");

const moovChildren = parse(moov.bodyStart, moov.bodyEnd);
const mvhd = moovChildren.find((b) => b.type === "mvhd");

// 找音频 trak
let audioTrak = null;
for (const trak of moovChildren.filter((b) => b.type === "trak")) {
  const mdia = parse(trak.bodyStart, trak.bodyEnd).find((b) => b.type === "mdia");
  if (!mdia) continue;
  const mdiaChildren = parse(mdia.bodyStart, mdia.bodyEnd);
  const hdlr = mdiaChildren.find((b) => b.type === "hdlr");
  if (!hdlr) continue;
  const handler = buf.toString("latin1", hdlr.bodyStart + 8, hdlr.bodyStart + 12);
  if (handler === "soun") { audioTrak = trak; break; }
}
if (!audioTrak) throw new Error("没有找到音轨");

// 收集 stbl 里的表
function findInTrak(trak, type) {
  const stack = [trak];
  while (stack.length) {
    const box = stack.pop();
    const kids = parse(box.bodyStart, box.bodyEnd);
    for (const k of kids) {
      if (k.type === type) return k;
      if (CONTAINERS.has(k.type)) stack.push(k);
    }
  }
  return null;
}

const stsz = findInTrak(audioTrak, "stsz");
const stsc = findInTrak(audioTrak, "stsc");
const stco = findInTrak(audioTrak, "stco") || findInTrak(audioTrak, "co64");
if (!stsz || !stsc || !stco) throw new Error("音轨缺少 stsz / stsc / stco");

const sampleSize = buf.readUInt32BE(stsz.bodyStart + 4);
const sampleCount = buf.readUInt32BE(stsz.bodyStart + 8);
const sizes = [];
if (sampleSize === 0) {
  for (let i = 0; i < sampleCount; i++) sizes.push(buf.readUInt32BE(stsz.bodyStart + 12 + i * 4));
} else {
  for (let i = 0; i < sampleCount; i++) sizes.push(sampleSize);
}

const stscCount = buf.readUInt32BE(stsc.bodyStart + 4);
const stscEntries = [];
for (let i = 0; i < stscCount; i++) {
  const at = stsc.bodyStart + 8 + i * 12;
  stscEntries.push({
    firstChunk: buf.readUInt32BE(at),
    samplesPerChunk: buf.readUInt32BE(at + 4)
  });
}

const isCo64 = stco.type === "co64";
const chunkCount = buf.readUInt32BE(stco.bodyStart + 4);
const chunkOffsets = [];
for (let i = 0; i < chunkCount; i++) {
  const at = stco.bodyStart + 8 + i * (isCo64 ? 8 : 4);
  chunkOffsets.push(isCo64 ? Number(buf.readBigUInt64BE(at)) : buf.readUInt32BE(at));
}

// 每个 chunk 含多少采样
function samplesInChunk(chunkIndex) {
  let per = stscEntries[0].samplesPerChunk;
  for (const e of stscEntries) {
    if (e.firstChunk <= chunkIndex) per = e.samplesPerChunk;
    else break;
  }
  return per;
}

// 逐 chunk 记录：原偏移、字节数、采样数
const chunks = [];
let sampleCursor = 0;
for (let c = 1; c <= chunkCount; c++) {
  const per = samplesInChunk(c);
  let bytes = 0;
  for (let s = 0; s < per && sampleCursor + s < sampleCount; s++) bytes += sizes[sampleCursor + s];
  chunks.push({ offset: chunkOffsets[c - 1], bytes, samples: per });
  sampleCursor += per;
}
if (sampleCursor < sampleCount) {
  console.warn(`警告：stsc 只覆盖 ${sampleCursor}/${sampleCount} 个采样`);
}

// 组装新文件：ftyp + moov(mvhd + 音频 trak) + mdat
const trakBytes = Buffer.from(buf.subarray(audioTrak.start, audioTrak.start + audioTrak.size));
const mvhdBytes = Buffer.from(buf.subarray(mvhd.start, mvhd.start + mvhd.size));
const ftypBytes = ftyp
  ? Buffer.from(buf.subarray(ftyp.start, ftyp.start + ftyp.size))
  : Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0]);

function box(type, payload) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(payload.length + 8, 0);
  head.write(type, 4, 4, "latin1");
  return Buffer.concat([head, payload]);
}

const moovPayloadLen = mvhdBytes.length + trakBytes.length;
const moovBoxLen = moovPayloadLen + 8;
const mdatHeadLen = 8;
const base = ftypBytes.length + moovBoxLen + mdatHeadLen;

// 重写 trak 里的块偏移
const stcoInTrak = stco.start - audioTrak.start;
let cursor = base;
for (let i = 0; i < chunks.length; i++) {
  const at = stcoInTrak + 8 + i * (isCo64 ? 8 : 4);
  if (isCo64) trakBytes.writeBigUInt64BE(BigInt(cursor), at);
  else trakBytes.writeUInt32BE(cursor, at);
  cursor += chunks[i].bytes;
}

const moovBox = box("moov", Buffer.concat([mvhdBytes, trakBytes]));
const mdatPayload = Buffer.concat(
  chunks.map((c) => buf.subarray(c.offset, c.offset + c.bytes))
);
const mdatBox = box("mdat", mdatPayload);

fs.writeFileSync(output, Buffer.concat([ftypBytes, moovBox, mdatBox]));

console.log(JSON.stringify({
  output,
  chunks: chunks.length,
  samples: sampleCount,
  bytes: mdatPayload.length,
  seconds: (sampleCount / 48000).toFixed(2) + "s（按 48kHz 估算）"
}));
