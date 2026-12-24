/**
 * 生成应用图标 build/icon.png（256x256）——深色圆角方块 + π 字形
 * 纯手工绘制像素并用 zlib 写出 PNG，避免引入额外依赖。
 */
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SIZE = 256;

const BG = [30, 30, 32];
const ACCENT = [255, 196, 87]; // 暖黄色，和 WebUI 主题呼应

// 圆角半径
const R = 56;
const inRounded = (x, y) => {
  const cx = Math.min(Math.max(x, R), SIZE - 1 - R);
  const cy = Math.min(Math.max(y, R), SIZE - 1 - R);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= R * R;
};

// π 字形用若干矩形/水平笔画描述
const strokes = [
  // 顶部横梁
  { x0: 62, x1: 194, y0: 86, y1: 112 },
  // 左竖
  { x0: 86, x1: 110, y0: 86, y1: 182 },
  // 右竖（略长，接近 π 的字形）
  { x0: 146, x1: 170, y0: 86, y1: 194 },
];

const inPi = (x, y) =>
  strokes.some((s) => x >= s.x0 && x < s.x1 && y >= s.y0 && y < s.y1);

// 构造 RGBA 像素
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
let p = 0;
for (let y = 0; y < SIZE; y++) {
  raw[p++] = 0; // filter type none
  for (let x = 0; x < SIZE; x++) {
    let r = 0,
      g = 0,
      b = 0,
      a = 0;
    if (inRounded(x, y)) {
      const isPi = inPi(x, y);
      const c = isPi ? ACCENT : BG;
      r = c[0];
      g = c[1];
      b = c[2];
      a = 255;
    }
    raw[p++] = r;
    raw[p++] = g;
    raw[p++] = b;
    raw[p++] = a;
  }
}

/* ---------- PNG 编码 ---------- */
const crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);

mkdirSync(join(__dirname, "..", "build"), { recursive: true });
writeFileSync(join(__dirname, "..", "build", "icon.png"), png);
console.log(`已生成 build/icon.png (${SIZE}x${SIZE}, ${png.length} 字节)`);
