const { app, BrowserWindow, ipcMain, dialog, session, nativeImage, net } = require('electron');
const { autoUpdater } = require('electron-updater');

// Windows 콘솔은 기본 코드페이지가 CP949(한국어)라 Node가 내보내는 UTF-8 바이트를 그대로 읽어
// 한글 로그가 깨진다(실측: "오버뷰가 없어" → "?ㅻ쾭酉곌?"). 콘솔 코드페이지를 한 번 확인해
// 65001(UTF-8)이 아니면 그 코드페이지로 인코딩해서 쓴다. 콘솔이 없는 실행(탐색기에서 더블클릭)
// 이면 chcp가 실패하므로 그냥 기본 동작으로 둔다.
if (process.platform === 'win32') {
    try {
        const out = require('child_process').execFileSync('chcp.com', { encoding: 'latin1', windowsHide: true });
        const cp = Number((out.match(/(\d{3,5})/) || [])[1]);
        const iconv = require('iconv-lite');
        const enc = 'cp' + cp;
        if (cp && cp !== 65001 && iconv.encodingExists(enc)) {
            const util = require('util');
            const writer = (stream) => (...a) => {
                try { stream.write(iconv.encode(util.format(...a) + String.fromCharCode(10), enc)); }
                catch (e) { /* 콘솔이 닫힘 */ }
            };
            console.log = console.info = writer(process.stdout);
            console.warn = console.error = writer(process.stderr);
        }
    } catch (e) { /* 콘솔 없음 — 기본 동작 */ }
}
const http = require('http');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite'); // Electron 37(Node 22) 내장. 네이티브 모듈 불필요
const geotiff = require('geotiff');                 // GeoPackage 표고 커버리지(TIFF float) 타일 디코딩
const jschardet = require('jschardet');
const iconv = require('iconv-lite');

let mainWindow;
let splash;

// 실행 인자(argv)에서 **열 수 있는 대상**을 모두 추출한다.
// 드래그앤드롭으로 받던 것과 같은 것을 명령줄로도 받는다 — 파일(layer.meta·tileset.json·tif·shp·
// gpkg/sdb·geojson…), **폴더**(타일 피라미드), http(s) URL. 다른 변환기가 산출물 경로를 그대로
// 넘겨 뷰어를 띄우는 용도다(terra-gen `--dst` 폴더 등).
//   XDViewer.exe "D:\tiles\out"  ·  XDViewer.exe out\layer.meta  ·  XDViewer.exe https://…/layer.meta
// 전자서명·Electron 자체 플래그(-- 로 시작)와 앱 경로('.')는 건너뛴다.
function getOpenTargetsFromArgv(argv) {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (typeof arg !== 'string' || !arg) continue;
        if (i === 0) continue;                       // 실행 파일 자신
        if (arg.startsWith('-')) continue;           // --inspect, --user-data-dir=… 등
        if (arg === '.' || arg === './') continue;   // 개발 실행(`electron .`)
        if (/^https?:\/\//i.test(arg)) { out.push(arg); continue; }
        try { if (fs.existsSync(arg)) out.push(path.resolve(arg)); } catch (e) { /* 이상한 인자 */ }
    }
    return out;
}

// 렌더러로 파일 경로 전달 (드래그앤드롭과 동일 경로로 로딩됨)
function sendFileToRenderer(filePath) {
    if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('file-path', filePath);
    }
}

// 로컬 파일 HTTP 서버 (3DS 등 엔진이 HTTP URL을 요구하는 파일용)
let localFileServer = null;
let localFileServerPort = 0;

// ============ 최소 PNG 인코더 (외부 의존성 없이) ============
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const PNG_CRC_TABLE = (() => {
    const t = new Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();

function pngCrc32(buf) {
    let c = 0xFFFFFFFF;
    for (const b of buf) c = PNG_CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
}

/** colorType: 2 = RGB(3채널), 6 = RGBA(4채널). pixels는 채널 인터리브 버퍼 */
function encodePng(width, height, colorType, pixels) {
    const ch = colorType === 6 ? 4 : 3;
    const stride = width * ch;
    const raw = Buffer.alloc(height * (1 + stride));
    for (let y = 0; y < height; y++) {
        const o = y * (1 + stride);
        raw[o] = 0; // 필터 타입 None
        pixels.copy(raw, o + 1, y * stride, (y + 1) * stride);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;          // bit depth
    ihdr[9] = colorType;  // 10~12: compression/filter/interlace = 0
    return Buffer.concat([
        PNG_SIG,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
}


/**
 * 세슘 피라미드에서 (z, y, x) 타일의 실제 파일 경로. 인자 y는 XYZ(상단 원점) 기준.
 *
 *  - 'xyz'    : 디스크 y도 XYZ(상단 원점) -> 그대로 사용 (웹 표준/세슘)
 *  - 'tms'    : 디스크 y가 TMS(하단 원점)  -> 뒤집어야 함
 *  - 'vworld' : z/y/x (축 순서만 다름)
 */
function resolveTilePath(entry, z, y, x) {
    const { rootDir, scheme, ext } = entry;
    let a, b;
    if (scheme === 'vworld') {
        a = y; b = x;
    } else if (scheme === 'tms') {
        a = x; b = Math.pow(2, z) - 1 - y;     // z/x/y (반전)
    } else {
        a = x; b = y;                          // xyz: z/x/y (그대로)
    }
    return path.join(rootDir, String(z), String(a), `${b}.${ext}`);
}

// ============ 세슘(EPSG:3857) 피라미드 -> XDWorld(EPSG:4326) 영상 레이어 리타일 ============
//
// XDWorld 영상 레이어 격자 (vworld_png 실측으로 검증):
//   IDX = floor((lon+180)/360 * 10 * 2^L)
//   IDY = floor((lat+90)/180 *  5 * 2^L)
//   경로 = {L}/{IDY:08d}/{IDY:08d}_{IDX:08d}.png   (256x256 RGB, 검정=투명 색상키)
// 타일 폭은 36/2^L 도(degree)로 정사각.
//
// Web Mercator z와는 z = L + log2(10) = L + 3.322 관계라 정수 배수가 아니므로
// 파일명 재작성으로는 불가능하고 픽셀 재샘플링이 필요하다.

const EARTH_R = 6378137;
const MERC_MAX = Math.PI * EARTH_R; // 20037508.342789244

const xdIdx = (lon, L) => Math.floor((lon + 180) / 360 * (10 * Math.pow(2, L)));
const xdIdy = (lat, L) => Math.floor((lat + 90) / 180 * (5 * Math.pow(2, L)));
const pad8 = (n) => String(n).padStart(8, '0');

/** 소스 타일 디코딩 캐시 (BGRA). png/jpg만 지원(nativeImage). */
function makeTileCache(srcDir, scheme, ext, limit = 256) {
    const cache = new Map();
    return (z, y, x) => {
        const key = `${z}/${x}/${y}`;
        if (cache.has(key)) return cache.get(key);
        const file = resolveTilePath({ rootDir: srcDir, scheme, ext }, z, y, x);
        let bmp = null;
        if (fs.existsSync(file)) {
            const img = nativeImage.createFromPath(file);
            const size = img.getSize();
            if (size.width === 256 && size.height === 256) bmp = img.toBitmap(); // BGRA
        }
        if (cache.size >= limit) cache.delete(cache.keys().next().value);
        cache.set(key, bmp);
        return bmp;
    };
}

// JPEG 소스는 알파가 없어 nodata가 검정으로 들어온다. 밝기합(r+g+b)이 이 값 이하면 nodata로 본다.
// cesium_png의 알파를 정답지로 실측: nodata 최대 45, 실제 영상 최소 68(하위 0.01%).
// 24로 두면 nodata 99.996% 제거, 실데이터 손실 230만 픽셀 중 1개.
const JPEG_NODATA_MAX_SUM = 24;

/**
 * 하나의 XDWorld 타일(256x256 RGBA)을 소스 피라미드에서 재샘플링.
 * 소스에 데이터가 없는 픽셀은 alpha=0(투명)으로 둔다. 전부 투명이면 null.
 * blackIsNodata: JPEG처럼 알파가 없는 소스일 때 검정을 투명으로 처리
 */
function renderXdTile(getSrc, L, idx, idy, srcZ, blackIsNodata) {
    const span = 36 / Math.pow(2, L);       // 타일 한 변(도)
    const west = -180 + idx * span;
    const north = -90 + (idy + 1) * span;   // 이미지 0행 = 북쪽
    const srcTiles = 256 * Math.pow(2, srcZ);

    const out = Buffer.alloc(256 * 256 * 4); // 기본값 0 = 완전 투명
    let any = false;

    // 열별 소스 좌표는 행마다 동일하므로 미리 계산
    const colTx = new Int32Array(256);
    const colIx = new Int32Array(256);
    for (let px = 0; px < 256; px++) {
        const lon = west + (px + 0.5) * span / 256;
        const mx = EARTH_R * (lon * Math.PI / 180);
        const gx = (mx + MERC_MAX) / (2 * MERC_MAX) * srcTiles;
        colTx[px] = Math.floor(gx / 256);
        colIx[px] = Math.min(255, Math.max(0, Math.floor(gx) % 256));
    }

    for (let py = 0; py < 256; py++) {
        const lat = north - (py + 0.5) * span / 256;
        if (lat <= -85.05113 || lat >= 85.05113) continue;
        const latRad = lat * Math.PI / 180;
        const my = EARTH_R * Math.log(Math.tan(Math.PI / 4 + latRad / 2));
        const gy = (MERC_MAX - my) / (2 * MERC_MAX) * srcTiles; // XYZ(상단 원점) 전역 픽셀
        const ty = Math.floor(gy / 256);
        const iy = Math.min(255, Math.max(0, Math.floor(gy) % 256));

        let lastTx = -1, bmp = null;
        for (let px = 0; px < 256; px++) {
            const tx = colTx[px];
            if (tx !== lastTx) { bmp = getSrc(srcZ, ty, tx); lastTx = tx; }
            if (!bmp) continue;

            const s = (iy * 256 + colIx[px]) * 4; // BGRA
            if (bmp[s + 3] === 0) continue;       // 소스가 투명(nodata)이면 건너뜀

            const b = bmp[s], g = bmp[s + 1], r = bmp[s + 2];
            if (blackIsNodata && r + g + b <= JPEG_NODATA_MAX_SUM) continue;

            const d = (py * 256 + px) * 4;        // RGBA
            out[d] = r;
            out[d + 1] = g;
            out[d + 2] = b;
            out[d + 3] = 255;
            any = true;
        }
    }
    return any ? out : null;
}

// ============ 요청 단위(on-demand) 영상 타일 생성 ============
//
// 엔진은 layerPath 뒤에 "/{L}/{IDY}/{IDY}_{IDX}.png" 를 붙여 HTTP로 요청한다(실측).
// layerPath를 로컬 서버 URL로 주면, 요청이 오는 타일만 그때그때 만들면 된다.

const imageSources = new Map(); // id -> { kind, srcDir, scheme, ext, srcMaxLv, cache, getSrc }
let imageSourceSeq = 0;

/** 소스 z에서 XDWorld 레벨 범위 (z = L + log2(10) ≈ L + 3.322) */
function xdLevelsForSource(srcMaxLv) {
    const maxL = Math.max(0, Math.round(srcMaxLv - Math.log2(10)));
    return { minL: Math.max(0, maxL - 4), maxL };
}

/** XDWorld 배치의 jpg 타일 한 장을 png 버퍼로 변환 (검정 = nodata) */
function transcodeJpgTile(file) {
    if (!fs.existsSync(file)) return null;
    return transcodeJpgBuffer(fs.readFileSync(file));
}

/** jpg 바이트 -> png 버퍼 (검정 = nodata). 256x256이 아니면 null */
function transcodeJpgBuffer(buf) {
    const img = nativeImage.createFromBuffer(buf);
    const size = img.getSize();
    if (size.width !== 256 || size.height !== 256) return null;

    const bmp = img.toBitmap(); // BGRA
    const rgba = Buffer.alloc(256 * 256 * 4);
    let any = false;
    for (let i = 0; i < 256 * 256; i++) {
        const b = bmp[i * 4], g = bmp[i * 4 + 1], r = bmp[i * 4 + 2];
        if (r + g + b <= JPEG_NODATA_MAX_SUM) continue;
        rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = 255;
        any = true;
    }
    return any ? encodePng(256, 256, 6, rgba) : null;
}

// ============ DDS 타일 -> png ============
//
// 엔진 영상 타일은 png만 요청한다(`{layerPath}/{L}/{IDY}/{IDY}_{IDX}.png`). wasm 안의 `.dds`는
// 3DS 모델 텍스처 경로 쪽이고 타일에는 쓰이지 않는다(문자열 위치로 확인). 그래서 jpg와 같은 방식으로
// **요청이 올 때마다 png로 바꿔** 돌려준다.
//
// 지원 포맷: DXT1(BC1) · DXT3(BC2) · DXT5(BC3) 압축과 무압축 32/24비트(BGRA·RGBA·BGR·RGB).
// 밉맵이 들어 있어도 첫 번째(가장 큰) 레벨만 읽는다. DDS는 기본이 **아래에서 위로** 저장되는
// 포맷이 아니라 위에서 아래(좌상단 원점)이므로 뒤집지 않는다.
const DDS_MAGIC = 0x20534444;   // 'DDS '

/** 565 색을 8비트 3채널로 */
function rgb565(c) {
    return [((c >> 11) & 31) * 255 / 31 | 0, ((c >> 5) & 63) * 255 / 63 | 0, (c & 31) * 255 / 31 | 0];
}

/** BC1/2/3 블록 한 개(4x4)를 rgba 버퍼에 쓴다 */
function decodeBlock(src, o, out, ox, oy, w, h, mode) {
    let a = null, alphaBits = null;
    if (mode === 2) {            // BC2: 4비트 알파 16개
        a = [];
        for (let i = 0; i < 16; i++) {
            const v = (src[o + (i >> 1)] >> ((i & 1) * 4)) & 15;
            a.push(v * 17);
        }
        o += 8;
    } else if (mode === 3) {     // BC3: 알파도 보간 팔레트
        const a0 = src[o], a1 = src[o + 1];
        const pal = [a0, a1];
        if (a0 > a1) { for (let i = 1; i <= 6; i++) pal.push(((7 - i) * a0 + i * a1) / 7 | 0); }
        else { for (let i = 1; i <= 4; i++) pal.push(((5 - i) * a0 + i * a1) / 5 | 0); pal.push(0, 255); }
        alphaBits = 0n;
        for (let i = 0; i < 6; i++) alphaBits |= BigInt(src[o + 2 + i]) << BigInt(8 * i);
        a = [];
        for (let i = 0; i < 16; i++) a.push(pal[Number((alphaBits >> BigInt(3 * i)) & 7n)]);
        o += 8;
    }
    const c0 = src.readUInt16LE(o), c1 = src.readUInt16LE(o + 2);
    const p0 = rgb565(c0), p1 = rgb565(c1);
    const pal = [p0, p1];
    if (c0 > c1 || mode !== 1) {
        pal.push([(2 * p0[0] + p1[0]) / 3 | 0, (2 * p0[1] + p1[1]) / 3 | 0, (2 * p0[2] + p1[2]) / 3 | 0]);
        pal.push([(p0[0] + 2 * p1[0]) / 3 | 0, (p0[1] + 2 * p1[1]) / 3 | 0, (p0[2] + 2 * p1[2]) / 3 | 0]);
    } else {
        // BC1에서 c0 <= c1이면 세 번째는 중간색, 네 번째는 **투명**(1비트 알파)
        pal.push([(p0[0] + p1[0]) >> 1, (p0[1] + p1[1]) >> 1, (p0[2] + p1[2]) >> 1]);
        pal.push(null);
    }
    const bits = src.readUInt32LE(o + 4);
    for (let i = 0; i < 16; i++) {
        const x = ox + (i & 3), y = oy + (i >> 2);
        if (x >= w || y >= h) continue;
        const c = pal[(bits >> (2 * i)) & 3];
        const d = (y * w + x) * 4;
        if (c === null) { out[d] = out[d + 1] = out[d + 2] = out[d + 3] = 0; continue; }
        out[d] = c[0]; out[d + 1] = c[1]; out[d + 2] = c[2];
        out[d + 3] = a ? a[i] : 255;
    }
}

/** DDS 바이트 -> { width, height, rgba }. 못 읽으면 null */
function decodeDds(buf) {
    if (!buf || buf.length < 128 || buf.readUInt32LE(0) !== DDS_MAGIC) return null;
    const h = buf.readUInt32LE(12), w = buf.readUInt32LE(16);
    const pfFlags = buf.readUInt32LE(80);
    const fourCC = buf.toString('latin1', 84, 88);
    const rgbBits = buf.readUInt32LE(88);
    const rMask = buf.readUInt32LE(92), gMask = buf.readUInt32LE(96), bMask = buf.readUInt32LE(100), aMask = buf.readUInt32LE(104);
    let off = 128;
    if (fourCC === 'DX10') off += 20;          // DXGI 헤더는 건너뛴다(아래에서 포맷을 못 읽으면 포기)
    if (!w || !h || w > 8192 || h > 8192) return null;
    const rgba = Buffer.alloc(w * h * 4);

    if ((pfFlags & 0x4) && (fourCC === 'DXT1' || fourCC === 'DXT3' || fourCC === 'DXT5')) {
        const mode = fourCC === 'DXT1' ? 1 : fourCC === 'DXT3' ? 2 : 3;
        const blockBytes = mode === 1 ? 8 : 16;
        const bw = Math.ceil(w / 4), bh = Math.ceil(h / 4);
        if (buf.length < off + bw * bh * blockBytes) return null;
        for (let by = 0; by < bh; by++) {
            for (let bx = 0; bx < bw; bx++) {
                decodeBlock(buf, off + (by * bw + bx) * blockBytes, rgba, bx * 4, by * 4, w, h, mode);
            }
        }
        return { width: w, height: h, rgba };
    }
    if ((pfFlags & 0x40) && (rgbBits === 32 || rgbBits === 24)) {
        const bpp = rgbBits / 8;
        if (buf.length < off + w * h * bpp) return null;
        const shift = (m) => { let n = 0; while (m && !(m & 1)) { m >>>= 1; n++; } return n; };
        const rs = shift(rMask), gs = shift(gMask), bs = shift(bMask), as = aMask ? shift(aMask) : 0;
        for (let i = 0; i < w * h; i++) {
            const o = off + i * bpp;
            const v = bpp === 4 ? buf.readUInt32LE(o) : (buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16));
            rgba[i * 4] = (v & rMask) >>> rs;
            rgba[i * 4 + 1] = (v & gMask) >>> gs;
            rgba[i * 4 + 2] = (v & bMask) >>> bs;
            rgba[i * 4 + 3] = aMask ? ((v & aMask) >>> as) : 255;
        }
        return { width: w, height: h, rgba };
    }
    return null;   // 압축 포맷(BC4~7·DX10)은 아직 못 읽는다
}

/** dds 바이트 -> png 버퍼. 못 읽으면 null */
function transcodeDdsBuffer(buf) {
    const d = decodeDds(buf);
    if (!d) return null;
    return encodePng(d.width, d.height, 6, d.rgba);
}

function transcodeDdsTile(file) {
    if (!fs.existsSync(file)) return null;
    return transcodeDdsBuffer(fs.readFileSync(file));
}

/**
 * XDWorld 배치 폴더에서 타일 파일을 찾는다. **파일명 자릿수가 레벨마다 다르다**(terra-gen 실측):
 * 번호가 10000 미만이면 4자리, 이상이면 8자리이고 한 이름 안에서 섞이기도 한다
 * (`10/3600/3600_8740.dds` · `11/7192/7192_00017487.dds` · `12/00014384/00014384_00034975.dds`).
 * 폴더 DEM의 openDemDir와 같은 방식으로 조합을 시도하고, 맞은 조합을 기억해 다음 요청은 한 번에 찾는다.
 */
const XD_PADS = [(n) => String(n).padStart(8, '0'), (n) => String(n).padStart(4, '0'), (n) => String(n)];
function findXdTileFile(src, L, idx, idy, ext) {
    const order = [];
    if (src._pad) order.push(src._pad);
    for (let yi = 0; yi < XD_PADS.length; yi++) {
        for (let xi = 0; xi < XD_PADS.length; xi++) {
            if (!src._pad || src._pad[0] !== yi || src._pad[1] !== xi) order.push([yi, xi]);
        }
    }
    for (const [yi, xi] of order) {
        const y = XD_PADS[yi](idy), x = XD_PADS[xi](idx);
        const f = path.join(src.srcDir, String(L), y, `${y}_${x}.${ext}`);
        if (fs.existsSync(f)) { src._pad = [yi, xi]; return f; }
    }
    return null;
}

// ============ KTX2(Basis ETC1S) 타일 -> png ============
//
// terra-gen 프로파일 7이 내는 브이월드 영상이 이 형식이다(`layer.meta`의 `type: ETLT_KTX2_IMAGE`).
// 엔진 영상 타일은 png로만 요청하므로(`XDEMapCreateLayerEX`로 확장자를 넘겨도 png를 부른다 — 실측)
// jpg·dds와 같이 **요청이 올 때마다 png로 바꿔** 준다.
//
// 트랜스코더는 Basis Universal 공식 wasm(three.js 배포본에서 가져와 `vendor/basis/`에 둠, Apache-2.0).
// 엔진 워커에도 ktx2 디코더가 있지만 그건 워커 안에서만 쓰이고 메인에서는 부를 수 없다.
let basisModule = null;      // 초기화는 처음 요청 때 한 번
let basisInit = null;
function ensureBasis() {
    if (basisModule) return Promise.resolve(basisModule);
    if (basisInit) return basisInit;
    const dir = path.join(__dirname, 'vendor', 'basis');
    basisInit = require(path.join(dir, 'basis_transcoder.js'))({
        locateFile: (f) => path.join(dir, f)
    }).then((M) => {
        M.initializeBasis();
        basisModule = M;
        console.log('[ktx2] Basis 트랜스코더 준비됨');
        return M;
    }).catch((e) => {
        console.warn('[ktx2] 트랜스코더 초기화 실패:', e.message);
        basisInit = null;
        throw e;
    });
    return basisInit;
}

/** ktx2 바이트 -> png 버퍼(Promise). 못 읽으면 null */
async function transcodeKtx2Buffer(buf) {
    let M;
    try { M = await ensureBasis(); } catch (e) { return null; }
    const BASIS_RGBA32 = 13;          // cTFRGBA32
    let f = null;
    try {
        f = new M.KTX2File(new Uint8Array(buf));
        if (!f.isValid() || !f.startTranscoding()) return null;
        const w = f.getWidth(), h = f.getHeight();
        if (!w || !h) return null;
        const size = f.getImageTranscodedSizeInBytes(0, 0, 0, BASIS_RGBA32);
        const dst = new Uint8Array(size);
        if (!f.transcodeImage(dst, 0, 0, 0, BASIS_RGBA32, 0, -1, -1)) return null;
        // 알파가 없는 텍스처는 0으로 와서 전부 투명해진다 — 그때는 불투명으로 채운다
        if (!f.getHasAlpha()) { for (let i = 3; i < dst.length; i += 4) dst[i] = 255; }
        return encodePng(w, h, 6, Buffer.from(dst.buffer, dst.byteOffset, dst.byteLength));
    } catch (e) {
        return null;
    } finally {
        try { if (f) { f.close(); f.delete(); } } catch (e) { /* 무시 */ }
    }
}

async function transcodeKtx2Tile(file) {
    if (!file || !fs.existsSync(file)) return null;
    return transcodeKtx2Buffer(fs.readFileSync(file));
}

/** 요청된 XDWorld 타일(L, idx, idy) 하나를 png 버퍼로 만든다. 데이터 없으면 null. 커버리지는 Promise 반환 */
function produceXdTile(src, L, idx, idy) {
    if (src.kind === 'demcolor') return renderDemColorTile(src, L, idx, idy);   // DEM → 연속 그라데이션(+힐셰이드) png
    if (src.kind === 'cog') return renderCogTile(src, L, idx, idy);             // GeoTIFF 한 장에서 잘라 만든 png
    if (src.kind === 'sqlite' || src.kind === 'pmtiles') {
        if (src.db.info.kind === 'coverage') return renderCoverageTile(src, L, idx, idy);   // Promise<png|null>
        // gpkg/sdb/pmtiles: XDWorld 격자 그대로라 재투영 없음. png는 그대로, jpg는 png로 변환
        const blob = src.db.getTile(L, idx, idy);
        if (!blob) return null;
        const fmt = blobFormat(blob);
        if (fmt === 'jpg') return transcodeJpgBuffer(blob);
        if (fmt === 'dds') return transcodeDdsBuffer(blob);
        if (fmt === 'ktx2') return transcodeKtx2Buffer(blob);
        return blob;
    }
    if (src.kind === 'xdjpg' || src.kind === 'xddds' || src.kind === 'xdktx2' || src.kind === 'xdraw') {
        const ext = src.kind === 'xddds' ? 'dds' : src.kind === 'xdktx2' ? 'ktx2'
            : src.kind === 'xdraw' ? (src.ext || 'png') : (src.ext || 'jpg');
        const file = findXdTileFile(src, L, idx, idy, ext);
        if (!file) return null;
        // 'xdraw' = 변환 없이 그대로 전달. **앱이 http 출처라 엔진에 로컬 경로를 줄 수 없어서**
        // (file:// 시절에는 됐다) png 타일도 이 서버를 거쳐 보낸다.
        if (src.kind === 'xdraw') { try { return fs.readFileSync(file); } catch (e) { return null; } }
        if (src.kind === 'xdktx2') return transcodeKtx2Tile(file);     // Promise
        return src.kind === 'xddds' ? transcodeDdsTile(file) : transcodeJpgTile(file);
    }
    // cesium: EPSG:3857 피라미드에서 재샘플링
    const srcZ = Math.min(src.srcMaxLv, L + 3);
    const rgba = renderXdTile(src.getSrc, L, idx, idy, srcZ, /^jpe?g$/i.test(src.ext));
    return rgba ? encodePng(256, 256, 6, rgba) : null;
}

// ============ SQLite 타일 패키지 (GeoPackage / XDWorld sdb) ============
//
// terra-gen 등이 폴더 피라미드를 SQLite 하나로 묶은 형태. 두 스키마를 지원한다.
//   GeoPackage : gpkg_contents + tiles(zoom_level, tile_column, tile_row, tile_data)
//                tile_row는 위쪽 원점 -> IDY = 5*2^L - 1 - tile_row
//   sdb        : tiles(level, idx, idy, data)  (XDWorld IDY 그대로, 아래쪽 원점)
// 둘 다 격자가 XDWorld(vworld, EPSG:4326, 레벨0 10x5)일 때만 받는다. 3857 gpkg는 미지원.
// 자체 metadata(name,value) 테이블이 있으면 bounds/minzoom/maxzoom 보조 정보로 쓴다.
// blob 포맷으로 종류를 정한다: png/jpg = 영상(imagery), gzip = XDWorld bil 지형(terrain).
// 지형 blob은 폴더판 {L}/{IDY}/{IDY}_{IDX}.bil 파일과 바이트 단위로 같아(실측) 그대로 응답한다.
// GeoPackage 지형(2d-gridded-coverage, TIFF float blob)은 엔진 지형(bil)으로는 못 넣고,
// QGIS 단일밴드 회색조처럼 표고를 명암으로 그린 영상 레이어(kind 'coverage')로 보여준다.

function blobFormat(buf) {
    if (!buf || buf.length < 12) return 'unknown';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'png';
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpg';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return 'webp';
    if ((buf[0] === 0x49 && buf[1] === 0x49) || (buf[0] === 0x4D && buf[1] === 0x4D)) return 'tiff';
    if (buf[0] === 0x1F && buf[1] === 0x8B) return 'gzip';
    if (buf[0] === 0x44 && buf[1] === 0x44 && buf[2] === 0x53 && buf[3] === 0x20) return 'dds';
    if (buf[0] === 0xAB && buf[1] === 0x4B && buf[2] === 0x54 && buf[3] === 0x58) return 'ktx2';
    return 'unknown';
}

/** png IHDR에서 폭/높이 */
function pngSize(buf) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * 타일 DB를 열고 스키마를 판정한다. 영상(png/jpg)도 지형(gzip bil)도 아니면 Error를 던진다.
 * 반환: { getTile(L, idx, idy) -> Buffer|null, close(),
 *         info: { kind: 'imagery'|'terrain', schema, format, bounds, minL, maxL, tileSize } }
 */
/**
 * 타일 DB 열기. terra-gen sdb/gpkg는 WAL 모드로 저장되는데, WAL DB는 읽기만 해도 SQLite가 옆에 -shm/-wal
 * 파일을 만들어야 해서 읽기 전용 폴더(네트워크 공유 등)에서는 쿼리 시점에 "unable to open database file"이 난다.
 * 그래서 `file:…?immutable=1` URI로 열어 잠금·shm 없이 읽는다(타일 패키지는 열람 중 바뀌지 않는다고 본다).
 * 단, -wal 사이드카가 실제로 있으면 아직 체크포인트 안 된 내용이 있을 수 있어 일반 모드로 연다.
 */
function openTileDbFile(file) {
    const immutable = () => new DatabaseSync('file:' + file.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/') + '?immutable=1', { readOnly: true });
    // -wal에 내용이 있을 때만 일반 모드를 시도한다(0바이트 -wal은 누가 열어만 둔 흔적). 일반 모드는 읽기 전용 폴더에서
    // 첫 쿼리 때 실패하므로 여기서 한 번 찔러 보고, 안 되면 immutable로 돌아간다.
    let walSize = 0;
    try { walSize = fs.statSync(file + '-wal').size; } catch (_) { /* 없음 */ }
    if (walSize > 0) {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
            db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
            return db;
        } catch (e) {
            try { db.close(); } catch (_) { /* 무시 */ }
            console.warn(`[openTileDb] 일반 모드 실패(${e.message}) -> immutable: ${file}`);
        }
    }
    return immutable();
}

/** 타일 조회 래퍼: 네트워크 공유의 일시적 I/O 오류 등 예외가 나면 한 번 재시도, 그래도 실패면 null(빠진 타일로 취급) + 로그 */
function safeGetTile(fn) {
    return (L, idx, idy) => {
        for (let attempt = 0; attempt < 2; attempt++) {
            try { return fn(L, idx, idy); }
            catch (e) { if (attempt === 1) console.warn(`[tile] getTile(${L},${idx},${idy}) 실패: ${e.message}`); }
        }
        return null;
    };
}

function openTileDb(file) {
    const db = openTileDbFile(file);
    const num = (v) => (typeof v === 'bigint' ? Number(v) : v);
    try {
        const tables = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name));

        const meta = {};
        if (tables.has('metadata')) {
            for (const r of db.prepare('SELECT name, value FROM metadata').all()) meta[r.name] = r.value;
        }

        let schema, tileTable = 'tiles', bounds = null, getTile, zoomCol, dataCol, coverageStats = null;

        if (tables.has('gpkg_contents')) {
            schema = 'gpkg';
            const c = db.prepare(`SELECT table_name, data_type, min_x, min_y, max_x, max_y, srs_id
                                  FROM gpkg_contents WHERE data_type IN ('tiles', '2d-gridded-coverage') LIMIT 1`).get();
            if (!c) throw new Error('GeoPackage에 타일 테이블이 없습니다 (gpkg_contents)');
            tileTable = c.table_name;
            if (c.data_type === '2d-gridded-coverage') {
                // 표고 커버리지: 회색조 스트레치용 전역 min/max와 nodata를 확장 테이블에서 읽는다
                const cov = tables.has('gpkg_2d_gridded_coverage_ancillary')
                    ? db.prepare(`SELECT datatype, scale, offset, data_null FROM gpkg_2d_gridded_coverage_ancillary WHERE tile_matrix_set_name = ?`).get(tileTable)
                    : null;
                const st = tables.has('gpkg_2d_gridded_tile_ancillary')
                    ? db.prepare(`SELECT MIN(min) mn, MAX(max) mx FROM gpkg_2d_gridded_tile_ancillary WHERE tpudt_name = ?`).get(tileTable)
                    : null;
                if (!st || st.mn == null) throw new Error('표고 범위(gpkg_2d_gridded_tile_ancillary)가 없어 회색조 스트레치를 정할 수 없습니다');
                coverageStats = {
                    min: num(st.mn), max: num(st.mx),
                    nodata: cov && cov.data_null != null ? num(cov.data_null) : null,
                    scale: cov ? num(cov.scale) : 1, offset: cov ? num(cov.offset) : 0
                };
            }
            bounds = [c.min_x, c.min_y, c.max_x, c.max_y].map(num);

            // XDWorld 격자인지 검증: EPSG:4326, 전구 범위, 레벨 z에서 10*2^z x 5*2^z
            const tms = db.prepare(`SELECT srs_id, min_x, min_y, max_x, max_y FROM gpkg_tile_matrix_set WHERE table_name = ?`).get(tileTable);
            const tm = db.prepare(`SELECT zoom_level, matrix_width, matrix_height FROM gpkg_tile_matrix WHERE table_name = ? ORDER BY zoom_level LIMIT 1`).get(tileTable);
            const isXdGrid = tms && num(tms.srs_id) === 4326
                && num(tms.min_x) === -180 && num(tms.min_y) === -90 && num(tms.max_x) === 180 && num(tms.max_y) === 90
                && tm && num(tm.matrix_width) === 10 * 2 ** num(tm.zoom_level) && num(tm.matrix_height) === 5 * 2 ** num(tm.zoom_level);
            if (!isXdGrid) {
                throw new Error(`XDWorld(vworld) 격자가 아닙니다 (srs ${tms && tms.srs_id}, level ${tm && tm.zoom_level}: ${tm && tm.matrix_width}x${tm && tm.matrix_height}).\n` +
                                'EPSG:4326 전구 범위 / 레벨0 10x5 격자만 지원합니다.');
            }

            zoomCol = 'zoom_level'; dataCol = 'tile_data';
            const stmt = db.prepare(`SELECT tile_data FROM "${tileTable}" WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?`);
            getTile = safeGetTile((L, idx, idy) => {
                const r = stmt.get(L, idx, 5 * 2 ** L - 1 - idy);   // gpkg tile_row는 위쪽 원점
                return r ? Buffer.from(r.tile_data) : null;
            });
        } else if (tables.has('tiles')) {
            const cols = db.prepare('PRAGMA table_info(tiles)').all().map(c => c.name);
            if (!['level', 'idx', 'idy', 'data'].every(c => cols.includes(c))) {
                throw new Error(`알 수 없는 tiles 스키마: (${cols.join(', ')})\n지원: tiles(level, idx, idy, data)`);
            }
            schema = 'sdb';
            if (meta.grid && meta.grid !== 'vworld') throw new Error(`XDWorld(vworld) 격자가 아닙니다 (metadata.grid = ${meta.grid})`);
            if (meta.srs && !/4326$/.test(meta.srs)) throw new Error(`EPSG:4326이 아닙니다 (metadata.srs = ${meta.srs})`);
            if (meta.bounds) {
                const b = meta.bounds.split(',').map(Number);
                if (b.length === 4 && b.every(Number.isFinite)) bounds = b;
            }
            zoomCol = 'level'; dataCol = 'data';
            const stmt = db.prepare('SELECT data FROM tiles WHERE level = ? AND idx = ? AND idy = ?');
            getTile = safeGetTile((L, idx, idy) => {
                const r = stmt.get(L, idx, idy);
                return r && r.data ? Buffer.from(r.data) : null;
            });
        } else {
            throw new Error(`타일 테이블을 찾지 못했습니다. 테이블: ${[...tables].join(', ')}`);
        }

        if (!bounds) throw new Error('타일 범위(bounds)를 알 수 없습니다 (gpkg_contents 또는 metadata.bounds 필요)');

        // 실제 들어있는 레벨 범위 (tile_matrix 선언과 다를 수 있어 데이터 기준).
        // MIN과 MAX를 한 문장에 쓰면 SQLite가 인덱스 전체를 스캔한다(집계가 하나일 때만 끝점 조회로 최적화).
        // 320GB 전구 sdb를 네트워크로 열 때 252초가 걸려 앱이 "응답 없음"이 났으므로 반드시 두 문장으로 나눈다.
        const lvMin = db.prepare(`SELECT MIN(${zoomCol}) v FROM "${tileTable}"`).get();
        const lvMax = db.prepare(`SELECT MAX(${zoomCol}) v FROM "${tileTable}"`).get();
        if (lvMin.v == null) throw new Error('타일이 비어 있습니다');
        const minL = num(lvMin.v), maxL = num(lvMax.v);

        // blob 하나를 떠서 포맷 판정. png/jpg = 영상(엔진은 png만 읽으므로 jpg는 요청 시 변환), gzip = bil 지형
        const sample = db.prepare(`SELECT ${dataCol} d FROM "${tileTable}" WHERE ${zoomCol} = ? LIMIT 1`).get(maxL);
        const sampleBuf = Buffer.from(sample.d);
        const blobFmt = blobFormat(sampleBuf);
        let kind, format = blobFmt, tileSize = null;
        if (blobFmt === 'png' || blobFmt === 'jpg') {
            kind = 'imagery';
            tileSize = blobFmt === 'png' ? pngSize(sampleBuf).width : nativeImage.createFromBuffer(sampleBuf).getSize().width;
        } else if (blobFmt === 'gzip') {
            kind = 'terrain'; format = 'bil';
        } else if (blobFmt === 'tiff' && coverageStats) {
            kind = 'coverage'; tileSize = 256;   // 요청 시 256x256 회색조 png로 렌더
        } else if (blobFmt === 'tiff') {
            throw new Error('TIFF 타일인데 GeoPackage 커버리지 확장 정보가 없습니다 (gpkg_2d_gridded_coverage_ancillary)');
        } else if (coverageStats) {
            throw new Error(`png/jpg 커버리지(정수형 16비트)는 아직 지원하지 않습니다 (blob=${blobFmt})`);
        } else {
            throw new Error(`지원하지 않는 타일 포맷입니다 (blob=${blobFmt}, metadata.format=${meta.format || '?'}).\n영상 png/jpg, 지형 gzip bil만 지원합니다.`);
        }

        return {
            getTile,
            close: () => { try { db.close(); } catch (_) { /* 이미 닫힘 */ } },
            info: { kind, schema, format, bounds, minL, maxL, tileSize, meta, stats: coverageStats }
        };
    } catch (e) {
        try { db.close(); } catch (_) { /* 무시 */ }
        throw e;
    }
}

// ============ PMTiles (terra-gen) ============
//
// terra-gen 이 XDWorld 레이어 폴더를 파일 하나로 묶은 것. 규격은 PMTiles v3,
// 대응은 `줌 z = 레벨 L + zoom_offset(4)`, `x = IDX`, `y = IDY`(VWorld 그대로, 뒤집지 않는다).
// 타일 바이트는 폴더 파일과 같다. 다만 bil 은 **BIL2 로 양자화해** 담기므로 풀어서 되돌린다.
// 인계 문서: d:/project/2026/terra-gen/docs/pmtiles-engine-handoff.md
//
// 엔진이 Range 로 직접 읽게 할 수도 있지만(문서의 본래 안), 여기서는 **로컬 서버가 이미 하던 일**
// — 요청 단위로 타일 하나를 꺼내 주는 것 — 에 소스 종류 하나를 더하는 쪽이 짧다. sdb/gpkg 와 같은
// `{ getTile, info }` 를 내므로 영상 레이어·demBox·배율·메시 합성 경로가 그대로 붙는다.

/** 부호 없는 varint(LEB128) 하나. `[값, 다음 위치]` */
function readVarint(buf, pos) {
    let v = 0, shift = 0, b;
    do {
        b = buf[pos++];
        v += (b & 0x7f) * Math.pow(2, shift);   // 32비트를 넘는 오프셋이 있어 시프트 대신 곱셈
        shift += 7;
    } while (b & 0x80);
    return [v, pos];
}

/** 디렉터리(gunzip 한 것) → 항목 배열. varint 가 열 단위로 놓여 있다 */
function parsePmDir(buf) {
    let p = 0, n;
    [n, p] = readVarint(buf, 0);
    const es = new Array(n);
    let last = 0;
    for (let i = 0; i < n; i++) { let d; [d, p] = readVarint(buf, p); last += d; es[i] = { id: last, run: 0, length: 0, offset: 0 }; }
    for (let i = 0; i < n; i++) { let v; [v, p] = readVarint(buf, p); es[i].run = v; }
    for (let i = 0; i < n; i++) { let v; [v, p] = readVarint(buf, p); es[i].length = v; }
    for (let i = 0; i < n; i++) {
        let v; [v, p] = readVarint(buf, p);
        es[i].offset = v === 0 ? (es[i - 1].offset + es[i - 1].length) : (v - 1);   // 0 = 앞 항목에 이어 붙음
    }
    return es;
}

/** PMTiles v3 힐베르트 타일 번호 */
function pmTileId(z, x, y) {
    let acc = (Math.pow(4, z) - 1) / 3;          // 그 앞 줌들의 타일 수
    for (let a = z - 1; a >= 0; a--) {
        const s = 1 << a;
        const rx = (x & s) ? 1 : 0, ry = (y & s) ? 1 : 0;
        acc += ((3 * rx) ^ ry) * Math.pow(4, a);
        if (ry === 0) {                           // rotate
            if (rx !== 0) { x = s - 1 - x; y = s - 1 - y; }
            const t = x; x = y; y = t;
        }
    }
    return acc;
}

/** id 이하에서 가장 큰 항목. 잎(run 0)이면 그대로 돌려주고 호출한 쪽이 잎을 읽는다 */
function findPmEntry(es, id) {
    let lo = 0, hi = es.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (es[m].id <= id) lo = m + 1; else hi = m; }
    if (lo === 0) return null;
    const e = es[lo - 1];
    if (e.run === 0) return e;
    return id < e.id + e.run ? e : null;
}

/** BIL2(8,458B) → bil(65×65 float32, 16,900B). 지그재그 차분을 누적해 min~max 로 편다 */
function bil2ToBil(body) {
    const min = body.readFloatLE(0), max = body.readFloatLE(4), span = max - min;
    const out = Buffer.allocUnsafe(65 * 65 * 4);
    let q = 0;
    for (let i = 0; i < 65 * 65; i++) {
        const z = body.readUInt16LE(8 + i * 2);
        q += (z >>> 1) ^ -(z & 1);
        out.writeFloatLE(min + q / 32767 * span, i * 4);
    }
    return out;
}

/**
 * PMTiles 파일 하나를 연다. 반환은 openTileDb 와 같은 모양
 * ({ getTile(L, idx, idy) -> Buffer|null, close(), info }).
 * 지형(bil)은 폴더판과 같은 **gzip bil** 로 돌려준다(BIL2 는 풀어서 다시 gzip).
 */
function openPmTiles(file) {
    const fd = fs.openSync(file, 'r');
    const read = (off, len) => {
        const b = Buffer.allocUnsafe(len);
        const n = fs.readSync(fd, b, 0, len, off);
        return n === len ? b : b.subarray(0, n);
    };
    try {
        const h = read(0, 127);
        if (h.length < 127 || h.toString('latin1', 0, 7) !== 'PMTiles') throw new Error('PMTiles 파일이 아닙니다 (매직 불일치)');
        if (h[7] !== 3) throw new Error(`PMTiles v${h[7]} 는 지원하지 않습니다 (v3만)`);
        if (h[97] !== 2) throw new Error(`internal_compression=${h[97]} 는 지원하지 않습니다 (gzip=2만)`);
        if (h[98] !== 1) throw new Error(`tile_compression=${h[98]} 는 지원하지 않습니다 (none=1만)`);
        const n64 = (o) => Number(h.readBigUInt64LE(o));
        const rootOff = n64(8), rootLen = n64(16), metaOff = n64(24), metaLen = n64(32);
        const leafOff = n64(40), tileOff = n64(56);
        const minZoom = h[100], maxZoom = h[101];

        let meta = {};
        try { meta = JSON.parse(zlib.gunzipSync(read(metaOff, metaLen)).toString('utf8')); }
        catch (e) { throw new Error(`메타데이터를 읽지 못했습니다: ${e.message}`); }

        const zoomOffset = Number.isFinite(Number(meta.zoom_offset)) ? Number(meta.zoom_offset) : 4;
        const root = parsePmDir(zlib.gunzipSync(read(rootOff, rootLen)));
        const leaves = new Map();   // 잎 오프셋 → 항목 배열

        const getTile = safeGetTile((L, idx, idy) => {
            const z = L + zoomOffset;
            if (z < minZoom || z > maxZoom) return null;
            const id = pmTileId(z, idx, idy);
            let dir = root;
            for (let depth = 0; depth < 2; depth++) {   // 잎은 한 단계뿐이다(terra-gen)
                const e = findPmEntry(dir, id);
                if (!e) return null;
                if (e.run !== 0) {
                    const blob = read(tileOff + e.offset, e.length);
                    if (blob.length !== e.length) return null;
                    if (meta.file !== 'bil') return blob;
                    // 지형: BIL2(풀면 8,458B)면 bil 로 되돌린다. 16,900B 면 폴더판과 같아 그대로 쓴다.
                    const raw = zlib.gunzipSync(blob);
                    if (raw.length === 65 * 65 * 4) return blob;
                    if (raw.length === 8458) return zlib.gzipSync(bil2ToBil(raw));
                    console.warn(`[pmtiles] 알 수 없는 지형 타일 크기 ${raw.length}B (${L}/${idx}/${idy})`);
                    return null;
                }
                let leaf = leaves.get(e.offset);
                if (!leaf) { leaf = parsePmDir(zlib.gunzipSync(read(leafOff + e.offset, e.length))); leaves.set(e.offset, leaf); }
                dir = leaf;
            }
            return null;
        });

        const fmt = String(meta.file || '').toLowerCase();
        const kind = fmt === 'bil' ? 'terrain' : 'imagery';
        if (kind === 'imagery' && !['png', 'jpg', 'jpeg', 'ktx2'].includes(fmt)) {
            throw new Error(`지원하지 않는 타일 형식입니다 (metadata.file=${meta.file || '?'}). bil·png·jpg·ktx2 만 지원합니다.`);
        }
        const a = meta.area || {};
        const bounds = (a.min && a.max)
            ? [Number(a.min.lon), Number(a.min.lat), Number(a.max.lon), Number(a.max.lat)]
            : [-180, -90, 180, 90];
        const lv = meta.level || {};
        const minL = Number.isFinite(Number(lv.min)) ? Number(lv.min) : minZoom - zoomOffset;
        const maxL = Number.isFinite(Number(lv.max)) ? Number(lv.max) : maxZoom - zoomOffset;

        return {
            getTile,
            close: () => { try { fs.closeSync(fd); } catch (_) { /* 이미 닫힘 */ } },
            info: { kind, schema: 'pmtiles', format: fmt, bounds, minL, maxL, tileSize: kind === 'terrain' ? null : 256, meta }
        };
    } catch (e) {
        try { fs.closeSync(fd); } catch (_) { /* 무시 */ }
        throw e;
    }
}

/** TIFF 커버리지 blob -> { w, h, data } (첫 밴드) */
async function decodeTiffGrid(buf) {
    const tiff = await geotiff.fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    const img = await tiff.getImage();
    const rasters = await img.readRasters();
    return { w: img.getWidth(), h: img.getHeight(), data: rasters[0] };
}

/**
 * 표고 격자 타일을 QGIS 단일밴드 회색조처럼 그린 256x256 png (전 타일 공통 min/max 스트레치).
 * nodata(data_null / -32767 / 비유한값)는 투명. 표고는 이중선형 보간, nodata 경계는 최근접 셀로 판정.
 * 전부 nodata면 null.
 */
async function renderCoverageTile(src, L, idx, idy) {
    const blob = src.db.getTile(L, idx, idy);
    if (!blob) return null;
    const { w, h, data } = await decodeTiffGrid(blob);
    const { min, max, nodata, scale, offset } = src.db.info.stats;
    const range = (max - min) || 1;
    const isNodata = (v) => !Number.isFinite(v) || v === nodata || v === -32767;

    const rgba = Buffer.alloc(256 * 256 * 4);
    let any = false;
    for (let py = 0; py < 256; py++) {
        const fy = (py + 0.5) / 256 * h - 0.5;
        const y0 = Math.max(0, Math.min(h - 1, Math.floor(fy))), y1 = Math.min(h - 1, y0 + 1), ty = Math.max(0, fy - y0);
        for (let px = 0; px < 256; px++) {
            const fx = (px + 0.5) / 256 * w - 0.5;
            const x0 = Math.max(0, Math.min(w - 1, Math.floor(fx))), x1 = Math.min(w - 1, x0 + 1), tx = Math.max(0, fx - x0);

            const near = data[(ty < 0.5 ? y0 : y1) * w + (tx < 0.5 ? x0 : x1)];
            if (isNodata(near)) continue;

            let sum = 0, wsum = 0;
            const acc = (v, wgt) => { if (wgt > 0 && !isNodata(v)) { sum += v * wgt; wsum += wgt; } };
            acc(data[y0 * w + x0], (1 - tx) * (1 - ty)); acc(data[y0 * w + x1], tx * (1 - ty));
            acc(data[y1 * w + x0], (1 - tx) * ty);       acc(data[y1 * w + x1], tx * ty);
            const v = (wsum > 0 ? sum / wsum : near) * scale + offset;

            const g = Math.max(0, Math.min(255, Math.round((v - min) / range * 255)));
            const o = (py * 256 + px) * 4;
            rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = 255;
            any = true;
        }
    }
    return any ? encodePng(256, 256, 6, rgba) : null;
}

// ============ COG(Cloud Optimized GeoTIFF) 영상 ============
//
// 한 장짜리 GeoTIFF를 **요청 단위로 잘라** XDWorld 영상 타일(png)로 만들어 준다. 미리 타일로
// 굽지 않고 그대로 서비스하는 길이다. 핵심은 두 가지다.
//   1) **오버뷰(IFD)** — 줌아웃 타일을 원본 해상도에서 만들면 한 장에 수 초가 걸린다(실측:
//      오버뷰 없는 8523x8359 tif에서 256px 한 장 3,652ms). 오버뷰가 있으면 1~27ms.
//      그래서 요청 레벨에 가장 가까운 오버뷰를 골라 읽는다.
//   2) **재투영** — 소스가 EPSG:5186 같은 투영좌표계면 XDWorld 격자(EPSG:4326)로 옮겨야 한다.
//      proj4로 lon/lat → 소스 좌표를 계산하되, 픽셀마다 부르면 느려서(한 타일 65,536번)
//      17x17 제어격자만 변환하고 그 사이는 이중선형으로 메운다(GDAL의 근사 변환과 같은 방식).
//
// 내부 타일(256x256)이 없는 평범한 tif도 열리기는 하지만 줌아웃이 느리다 — 등록할 때 경고한다.
const proj4 = require('proj4');

// proj4에 기본으로 없는 좌표계는 여기서 정의한다(국내에서 자주 쓰는 것 위주).
// 없는 EPSG가 나오면 등록 단계에서 그 번호를 알려 주고 실패시킨다.
const CRS_DEFS = {
    5173: '+proj=tmerc +lat_0=38 +lon_0=125.0028902777778 +k=1 +x_0=200000 +y_0=500000 +ellps=bessel +units=m +no_defs',
    5174: '+proj=tmerc +lat_0=38 +lon_0=127.0028902777778 +k=1 +x_0=200000 +y_0=500000 +ellps=bessel +units=m +no_defs',
    5176: '+proj=tmerc +lat_0=38 +lon_0=129.0028902777778 +k=1 +x_0=200000 +y_0=500000 +ellps=bessel +units=m +no_defs',
    5179: '+proj=tmerc +lat_0=38 +lon_0=127.5 +k=0.9996 +x_0=1000000 +y_0=2000000 +ellps=GRS80 +units=m +no_defs',
    5181: '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=500000 +ellps=GRS80 +units=m +no_defs',
    5185: '+proj=tmerc +lat_0=38 +lon_0=125 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs',
    5186: '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs',
    5187: '+proj=tmerc +lat_0=38 +lon_0=129 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs',
    5188: '+proj=tmerc +lat_0=38 +lon_0=131 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs',
    32651: '+proj=utm +zone=51 +datum=WGS84 +units=m +no_defs',
    32652: '+proj=utm +zone=52 +datum=WGS84 +units=m +no_defs'
};
function crsDef(epsg) {
    if (epsg === 4326) return 'EPSG:4326';
    if (epsg === 3857 || epsg === 900913) return 'EPSG:3857';
    return CRS_DEFS[epsg] || null;
}

/** COG(또는 일반 GeoTIFF) 열기. 실패하면 Error를 던진다. */
async function openCog(file) {
    const { fromFile } = require('geotiff');
    const tiff = await fromFile(file);
    const count = await tiff.getImageCount();
    const base = await tiff.getImage(0);
    const width = base.getWidth(), height = base.getHeight();
    const bbox = base.getBoundingBox();                 // [minX, minY, maxX, maxY] (소스 좌표계)
    const geo = base.getGeoKeys() || {};
    const epsg = Number(geo.ProjectedCSTypeGeoKey || geo.GeographicTypeGeoKey || 0);
    const def = crsDef(epsg);
    if (!def) throw new Error(`좌표계 EPSG:${epsg || '알 수 없음'}를 지원하지 않습니다. index.js의 CRS_DEFS에 정의를 추가하세요.`);
    const toLonLat = proj4(def, 'EPSG:4326');

    // 범위를 경위도로 — 모서리만 보면 투영 왜곡으로 좁게 잡히므로 가장자리를 훑는다
    let west = 180, south = 90, east = -180, north = -90;
    const N = 16;
    for (let i = 0; i <= N; i++) {
        for (const [x, y] of [
            [bbox[0] + (bbox[2] - bbox[0]) * i / N, bbox[1]],
            [bbox[0] + (bbox[2] - bbox[0]) * i / N, bbox[3]],
            [bbox[0], bbox[1] + (bbox[3] - bbox[1]) * i / N],
            [bbox[2], bbox[1] + (bbox[3] - bbox[1]) * i / N]
        ]) {
            const [lon, lat] = toLonLat.forward([x, y]);
            if (lon < west) west = lon;
            if (lon > east) east = lon;
            if (lat < south) south = lat;
            if (lat > north) north = lat;
        }
    }

    // 레벨 범위: 출력 픽셀 하나가 소스 픽셀 하나와 비슷해지는 레벨을 최대로 본다
    const resDeg = Math.max((east - west) / width, (north - south) / height);
    const maxL = Math.max(0, Math.min(19, Math.ceil(Math.log2(36 / (256 * resDeg)))));
    const span = Math.max(east - west, north - south);
    const minL = Math.max(0, Math.min(maxL, Math.floor(Math.log2(36 / span))));

    // 오버뷰 목록(해상도 큰 것부터).
    // **IFD에는 마스크도 섞여 있다** — GDAL이 `-mask`로 만든 COG는 RGB IFD와 1밴드 마스크 IFD가
    // 번갈아 들어간다(실측: img_deflate_cog.tif는 IFD 14개 = 영상 7 + 마스크 7).
    // 밴드 수로 갈라서 영상만 레벨로 쓰고, 같은 크기의 마스크를 짝지어 알파로 읽는다.
    // (갈라 두지 않으면 줌아웃에서 마스크 IFD를 골라 전부 투명 = 빈 타일이 된다)
    const bands = base.getSamplesPerPixel();
    const levels = [], masks = new Map();
    for (let i = 0; i < count; i++) {
        const img = i === 0 ? base : await tiff.getImage(i);
        const entry = { index: i, width: img.getWidth(), height: img.getHeight(), image: img };
        if (img.getSamplesPerPixel() === bands) levels.push(entry);
        else if (img.getSamplesPerPixel() === 1 && bands >= 3) masks.set(entry.width, entry);
    }
    levels.sort((a, b) => b.width - a.width);
    for (const lv of levels) lv.mask = masks.get(lv.width) || null;

    // **DEM 판정**: 1밴드 + 8비트가 아닌 표본(Int16·Float32 등)이면 높이값으로 본다.
    // (8비트 1밴드는 흑백 영상일 수 있어 영상으로 둔다. 실측한 DEM들은 Int16/Float32 + nodata였다)
    const fmt = base.getSampleFormat ? base.getSampleFormat() : 1;
    let bits = 8;
    try { bits = (await base.getFileDirectory()).BitsPerSample; bits = Array.isArray(bits) ? bits[0] : (bits || 8); } catch (e) { bits = 8; }
    const typed = (await base.readRasters({ window: [0, 0, 1, 1] }))[0];
    const isDem = bands === 1 && !(typed instanceof Uint8Array);
    let nodata = null;
    try { const nd = (await base.getFileDirectory()).GDAL_NODATA; if (nd != null) nodata = parseFloat(nd); } catch (e) { /* 없음 */ }

    // **알파 밴드는 따로 읽어야 한다.** 타일을 만들 때 쓰는 `readRGB` 는 이름 그대로 RGB 3밴드로
    // 접어서 돌려주므로 **4번째 알파 밴드가 통째로 버려진다**(실측: RGBA tif 를 올리면 투명 영역이
    // 불투명하게 찍혔다). GDAL 은 알파를 마지막 밴드에 두고 ExtraSamples 로 표시한다.
    let alphaBand = null;
    try {
        const fd = await base.getFileDirectory();
        const ex = fd.ExtraSamples;
        const hasExtra = ex != null && (Array.isArray(ex) || ex.length !== undefined ? ex.length > 0 : true);
        if (bands >= 4 && hasExtra) alphaBand = bands - 1;
    } catch (e) { /* 태그 없음 */ }

    return {
        tiff, levels, bbox, epsg, toLonLat,
        samples: bands,
        hasMask: masks.size > 0,
        alphaBand,
        isDem, nodata,
        tiled: base.getTileWidth() < width,     // 내부 타일이 있으면 폭보다 작다
        info: {
            kind: 'imagery', schema: 'cog', format: 'tif',
            bounds: [west, south, east, north], minL, maxL,
            kind: isDem ? 'terrain' : 'imagery',
            epsg, overviews: levels.length - 1, width, height, bands, mask: masks.size > 0,
            alphaBand,
            isDem, nodata, format: isDem ? 'bil' : 'png',
            tiled: base.getTileWidth() < width
        }
    };
}

/** COG에서 XDWorld 타일 한 장(256px png)을 만든다. 범위 밖이면 null */
async function renderCogTile(src, L, idx, idy) {
    const cog = src.cog;
    const span = 36 / Math.pow(2, L);                       // 타일 한 변(도)
    const tWest = -180 + idx * span, tSouth = -90 + idy * span;
    const tEast = tWest + span, tNorth = tSouth + span;
    const [bw, bs, be, bn] = cog.info.bounds;
    if (tEast <= bw || tWest >= be || tNorth <= bs || tSouth >= bn) return null;   // 안 겹침

    // 1) 제어격자(17x17)만 역투영해 소스 좌표를 구하고 사이는 보간한다
    const G = 16;                                            // 격자 간격 = 256/16
    const gx = new Float64Array((G + 1) * (G + 1)), gy = new Float64Array((G + 1) * (G + 1));
    for (let j = 0; j <= G; j++) {
        const lat = tNorth - (tNorth - tSouth) * (j / G);    // 출력은 위가 북쪽
        for (let i = 0; i <= G; i++) {
            const lon = tWest + (tEast - tWest) * (i / G);
            let p;
            try { p = cog.toLonLat.inverse([lon, lat]); } catch (e) { p = [NaN, NaN]; }
            gx[j * (G + 1) + i] = p[0];
            gy[j * (G + 1) + i] = p[1];
        }
    }
    let sMinX = Infinity, sMinY = Infinity, sMaxX = -Infinity, sMaxY = -Infinity;
    for (let k = 0; k < gx.length; k++) {
        if (!Number.isFinite(gx[k]) || !Number.isFinite(gy[k])) continue;
        if (gx[k] < sMinX) sMinX = gx[k];
        if (gx[k] > sMaxX) sMaxX = gx[k];
        if (gy[k] < sMinY) sMinY = gy[k];
        if (gy[k] > sMaxY) sMaxY = gy[k];
    }
    if (!Number.isFinite(sMinX)) return null;

    // 2) 요청 해상도에 가장 가까운 오버뷰를 고른다(출력 한 픽셀 ≈ 소스 한 픽셀)
    const need = (sMaxX - sMinX) / 256;                      // 출력 픽셀당 소스 거리
    const [bx0, by0, bx1, by1] = cog.bbox;
    // levels는 해상도 높은 순. 요청보다 촘촘한 것 중 **가장 거친** 것을 고른다
    // (처음 만났다고 바로 멈추면 원본 해상도만 골라 줌아웃 한 장에 수 초가 걸린다 — 실측 4.8s).
    let pick = cog.levels[0];
    for (const lv of cog.levels) {
        if ((bx1 - bx0) / lv.width <= need) pick = lv;
        else break;
    }
    const resX = (bx1 - bx0) / pick.width, resY = (by1 - by0) / pick.height;

    // 3) 필요한 창만 읽는다(가장자리 1px 여유)
    const px0 = Math.max(0, Math.floor((sMinX - bx0) / resX) - 1);
    const px1 = Math.min(pick.width, Math.ceil((sMaxX - bx0) / resX) + 1);
    const py0 = Math.max(0, Math.floor((by1 - sMaxY) / resY) - 1);
    const py1 = Math.min(pick.height, Math.ceil((by1 - sMinY) / resY) + 1);
    if (px1 <= px0 || py1 <= py0) return null;
    // **readRasters 가 아니라 readRGB 로 읽는다.** COG의 JPEG는 YCbCr로 저장돼 있고
    // readRasters 는 그 원값을 그대로 준다(실측: GDAL 64,64,162 ↔ readRasters 75,177,120 = YCbCr).
    // readRGB 는 광도 해석(YCbCr·팔레트)을 풀어 밴드별 배열 [R,G,B]로 돌려준다.
    let raster, maskBand = null;
    try { raster = await pick.image.readRGB({ window: [px0, py0, px1, py1] }); }
    catch (e) {
        try { raster = await pick.image.readRasters({ window: [px0, py0, px1, py1] }); }
        catch (e2) { return null; }
    }
    if (pick.mask) {
        try { maskBand = (await pick.mask.image.readRasters({ window: [px0, py0, px1, py1] }))[0]; }
        catch (e) { maskBand = null; }
    }
    // 알파 밴드(위 openCog 주석 참고) — readRGB 가 버리므로 그 밴드만 따로 읽는다.
    let alphaArr = null;
    if (src.alphaBand != null) {
        try {
            alphaArr = (await pick.image.readRasters({
                window: [px0, py0, px1, py1], samples: [src.alphaBand]
            }))[0];
        } catch (e) { alphaArr = null; }
    }
    const rw = px1 - px0, rh = py1 - py0;
    const nb = raster.length;
    const sixteen = raster[0] instanceof Uint16Array || raster[0] instanceof Int16Array;
    const shift = sixteen ? 8 : 0;

    // 4) 출력 픽셀마다 제어격자를 보간해 소스 좌표를 얻고 최근접 샘플
    const rgba = Buffer.alloc(256 * 256 * 4);
    let any = false;
    for (let py = 0; py < 256; py++) {
        const fj = py / 256 * G, j0 = Math.min(G - 1, Math.floor(fj)), tj = fj - j0;
        for (let px = 0; px < 256; px++) {
            const fi = px / 256 * G, i0 = Math.min(G - 1, Math.floor(fi)), ti = fi - i0;
            const a = j0 * (G + 1) + i0, b = a + 1, c = a + (G + 1), d = c + 1;
            const sx = (gx[a] * (1 - ti) + gx[b] * ti) * (1 - tj) + (gx[c] * (1 - ti) + gx[d] * ti) * tj;
            const sy = (gy[a] * (1 - ti) + gy[b] * ti) * (1 - tj) + (gy[c] * (1 - ti) + gy[d] * ti) * tj;
            if (!Number.isFinite(sx) || !Number.isFinite(sy)) continue;
            const ix = Math.round((sx - bx0) / resX - 0.5) - px0;
            const iy = Math.round((by1 - sy) / resY - 0.5) - py0;
            if (ix < 0 || iy < 0 || ix >= rw || iy >= rh) continue;
            const si = iy * rw + ix;
            let r, g, bl, al = 255;
            if (nb >= 3) {
                r = raster[0][si] >> shift; g = raster[1][si] >> shift; bl = raster[2][si] >> shift;
                if (nb >= 4) al = raster[3][si] >> shift;
            } else {
                r = g = bl = raster[0][si] >> shift;
            }
            // 알파 밴드가 있으면 그 값이 곧 알파다(8비트 0~255 그대로 — 반투명도 살린다).
            if (alphaArr) al = alphaArr[si] >> shift;
            // GDAL 내부 마스크가 곧 알파다. **1비트로 저장돼 0/1로 읽히므로** 0/255로 펴 준다
            // (그대로 쓰면 알파 1 = 거의 투명한 타일이 된다, 실측).
            if (maskBand) al = maskBand[si] ? 255 : 0;
            if (al === 0) continue;
            // 알파도 마스크도 없으면 완전한 검정을 nodata로 본다(jpg 타일과 같은 규칙)
            if (nb < 4 && !alphaArr && !maskBand && r + g + bl <= JPEG_NODATA_MAX_SUM) continue;
            const o = (py * 256 + px) * 4;
            rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = bl; rgba[o + 3] = al;
            any = true;
        }
    }
    return any ? encodePng(256, 256, 6, rgba) : null;
}

/**
 * COG(DEM)에서 XDWorld 지형 타일 한 장을 만든다 — **gzip 65x65 float32 LE**(행 0 = 북쪽).
 * sdb 지형과 같은 형식이라 `/__xddem__/` 라우트와 demBox 가 그대로 받는다.
 * nodata(-32767·-9999 등)는 0(해면)으로 눌러 지형이 꺼지지 않게 한다.
 */
async function renderCogDemTile(src, L, idx, idy) {
    const cog = src.cog;
    const span = 36 / Math.pow(2, L);
    const tWest = -180 + idx * span, tSouth = -90 + idy * span;
    const tEast = tWest + span, tNorth = tSouth + span;
    const [bw, bs, be, bn] = cog.info.bounds;
    if (tEast <= bw || tWest >= be || tNorth <= bs || tSouth >= bn) return null;

    const N = DEM_N;                                  // 65
    const [bx0, by0, bx1, by1] = cog.bbox;
    // 제어격자(9x9)로 소스 좌표를 잡는다(65x65라 영상보다 성글어도 충분하다)
    const G = 8;
    const gx = new Float64Array((G + 1) * (G + 1)), gy = new Float64Array((G + 1) * (G + 1));
    let sMinX = Infinity, sMinY = Infinity, sMaxX = -Infinity, sMaxY = -Infinity;
    for (let j = 0; j <= G; j++) {
        const lat = tNorth - (tNorth - tSouth) * (j / G);
        for (let i = 0; i <= G; i++) {
            const lon = tWest + (tEast - tWest) * (i / G);
            let p; try { p = cog.toLonLat.inverse([lon, lat]); } catch (e) { p = [NaN, NaN]; }
            gx[j * (G + 1) + i] = p[0]; gy[j * (G + 1) + i] = p[1];
            if (Number.isFinite(p[0])) { if (p[0] < sMinX) sMinX = p[0]; if (p[0] > sMaxX) sMaxX = p[0]; }
            if (Number.isFinite(p[1])) { if (p[1] < sMinY) sMinY = p[1]; if (p[1] > sMaxY) sMaxY = p[1]; }
        }
    }
    if (!Number.isFinite(sMinX)) return null;

    const need = (sMaxX - sMinX) / N;
    let pick = cog.levels[0];
    for (const lv of cog.levels) {
        if ((bx1 - bx0) / lv.width <= need) pick = lv;
        else break;
    }
    const resX = (bx1 - bx0) / pick.width, resY = (by1 - by0) / pick.height;
    const px0 = Math.max(0, Math.floor((sMinX - bx0) / resX) - 1);
    const px1 = Math.min(pick.width, Math.ceil((sMaxX - bx0) / resX) + 1);
    const py0 = Math.max(0, Math.floor((by1 - sMaxY) / resY) - 1);
    const py1 = Math.min(pick.height, Math.ceil((by1 - sMinY) / resY) + 1);
    if (px1 <= px0 || py1 <= py0) return null;
    let band;
    try { band = (await pick.image.readRasters({ window: [px0, py0, px1, py1] }))[0]; }
    catch (e) { return null; }
    const rw = px1 - px0, rh = py1 - py0;
    const nd = cog.nodata;
    const bad = (v) => !Number.isFinite(v) || v <= -30000 || (nd !== null && Math.abs(v - nd) < 1e-6);

    const grid = new Float32Array(N * N);
    let any = false;
    for (let gyi = 0; gyi < N; gyi++) {
        const fj = gyi / (N - 1) * G, j0 = Math.min(G - 1, Math.floor(fj)), tj = fj - j0;
        for (let gxi = 0; gxi < N; gxi++) {
            const fi = gxi / (N - 1) * G, i0 = Math.min(G - 1, Math.floor(fi)), ti = fi - i0;
            const a = j0 * (G + 1) + i0, b = a + 1, c = a + (G + 1), d = c + 1;
            const sx = (gx[a] * (1 - ti) + gx[b] * ti) * (1 - tj) + (gx[c] * (1 - ti) + gx[d] * ti) * tj;
            const sy = (gy[a] * (1 - ti) + gy[b] * ti) * (1 - tj) + (gy[c] * (1 - ti) + gy[d] * ti) * tj;
            if (!Number.isFinite(sx) || !Number.isFinite(sy)) continue;
            const ix = Math.round((sx - bx0) / resX - 0.5) - px0;
            const iy = Math.round((by1 - sy) / resY - 0.5) - py0;
            if (ix < 0 || iy < 0 || ix >= rw || iy >= rh) continue;
            const v = band[iy * rw + ix];
            if (bad(v)) continue;                 // nodata는 0(해면) 그대로 둔다
            grid[gyi * N + gxi] = v;
            any = true;
        }
    }
    if (!any) return null;
    return zlib.gzipSync(Buffer.from(grid.buffer));
}

// ============ 셰이프파일(.shp) ============
//
// `shapefile` 로 .shp + .dbf 를 GeoJSON 피처로 읽고, 좌표계는 **.prj(WKT)를 proj4에 그대로 넘긴다**
// (proj4가 WKT1을 파싱한다 — 실측: 한국 TM WKT도 그대로 통함). .prj가 없으면 후보 좌표계마다
// 데이터가 어디에 떨어지는지 계산해 돌려주고, 렌더러가 고르게 한다(미리보기 포함).
// 문자 인코딩은 .cpg 를 따르고 없으면 UTF-8 → 깨지면 EUC-KR 로 한 번 더 읽는다(국내 데이터 다수).
const SHP_CRS_CANDIDATES = [
    { epsg: 5186, label: 'EPSG:5186 중부원점(GRS80, m)' },
    { epsg: 5187, label: 'EPSG:5187 동부원점(GRS80, m)' },
    { epsg: 5185, label: 'EPSG:5185 서부원점(GRS80, m)' },
    { epsg: 5188, label: 'EPSG:5188 동해원점(GRS80, m)' },
    { epsg: 5179, label: 'EPSG:5179 UTM-K(GRS80, m)' },
    { epsg: 5174, label: 'EPSG:5174 중부원점(Bessel, m)' },
    { epsg: 5173, label: 'EPSG:5173 서부원점(Bessel, m)' },
    { epsg: 5176, label: 'EPSG:5176 동부원점(Bessel, m)' },
    { epsg: 32652, label: 'EPSG:32652 UTM 52N' },
    { epsg: 32651, label: 'EPSG:32651 UTM 51N' },
    { epsg: 3857, label: 'EPSG:3857 웹 메르카토르' },
    { epsg: 4326, label: 'EPSG:4326 경위도(변환 없음)' }
];

function shpSidecars(file) {
    const base = file.replace(/\.shp$/i, '');
    const pick = (ext) => {
        for (const e of [ext, ext.toUpperCase()]) { if (fs.existsSync(base + e)) return base + e; }
        return null;
    };
    return { dbf: pick('.dbf'), prj: pick('.prj'), cpg: pick('.cpg') };
}

/** 피처 좌표를 제자리에서 변환한다(깊이 상관없이 [x,y] 쌍까지 내려간다) */
function mapCoords(co, fn) {
    if (typeof co[0] === 'number') { const [x, y] = fn(co[0], co[1]); return co.length > 2 ? [x, y, co[2]] : [x, y]; }
    return co.map((c) => mapCoords(c, fn));
}

function geomBbox(geom, bbox) {
    const walk = (co) => {
        if (typeof co[0] === 'number') {
            if (co[0] < bbox[0]) bbox[0] = co[0];
            if (co[1] < bbox[1]) bbox[1] = co[1];
            if (co[0] > bbox[2]) bbox[2] = co[0];
            if (co[1] > bbox[3]) bbox[3] = co[1];
            return;
        }
        for (const c of co) walk(c);
    };
    if (geom && geom.coordinates) walk(geom.coordinates);
}

/**
 * 폴리곤 외곽링을 **반시계(CCW)로 맞춘다.**
 * 셰이프파일은 규격상 외곽링이 **시계방향(CW)**인데, 엔진은 그 상태로 주면 면을 그리지 않는다
 * (실측: 같은 좌표를 CCW로 뒤집으면 바로 보인다. GeoJSON 규격도 외곽링은 CCW다).
 * 내부 링(구멍)은 렌더러가 무시하므로 건드리지 않는다.
 */
function ringArea(r) {
    let s = 0;
    for (let i = 0; i < r.length - 1; i++) s += (r[i + 1][0] - r[i][0]) * (r[i + 1][1] + r[i][1]);
    return s;
}
function ensureCcw(geometry) {
    if (!geometry || !geometry.coordinates) return geometry;
    const fix = (poly) => { if (poly[0] && poly[0].length > 3 && ringArea(poly[0]) > 0) poly[0] = poly[0].slice().reverse(); return poly; };
    if (geometry.type === 'Polygon') geometry.coordinates = fix(geometry.coordinates);
    else if (geometry.type === 'MultiPolygon') geometry.coordinates = geometry.coordinates.map(fix);
    return geometry;
}

async function readShp(file, encoding) {
    const shapefile = require('shapefile');
    const { dbf } = shpSidecars(file);
    const features = [];
    const bbox = [Infinity, Infinity, -Infinity, -Infinity];
    const src = await shapefile.open(file, dbf, { encoding });
    for (;;) {
        const r = await src.read();
        if (r.done) break;
        if (!r.value || !r.value.geometry) continue;
        features.push(r.value);
        geomBbox(r.value.geometry, bbox);
    }
    return { features, bbox };
}

/**
 * .shp 읽기. crs(EPSG 번호)를 주면 그걸로, 없으면 .prj 로 변환해 EPSG:4326 GeoJSON을 돌려준다.
 * .prj 도 crs 도 없으면 `needCrs`와 후보별 착지 지점을 돌려준다.
 * sample 을 주면 그 개수만큼만 추려 보낸다(좌표계 고를 때 미리보기용).
 */
ipcMain.handle('read-shapefile', async (event, opts) => {
    const file = path.normalize(opts.file);
    if (!fs.existsSync(file)) return { error: '파일이 없습니다: ' + file };
    const { prj } = shpSidecars(file);

    let read;
    try {
        let enc = 'utf-8';
        const { cpg } = shpSidecars(file);
        if (cpg) {
            const c = fs.readFileSync(cpg, 'utf8').trim().toLowerCase();
            if (/949|euc|ks_c|korean/.test(c)) enc = 'euc-kr';
        }
        read = await readShp(file, enc);
        // 속성에 깨진 글자가 있으면 EUC-KR 로 한 번 더(국내 shp 는 cpg 가 없는 경우가 많다)
        const probe = JSON.stringify(read.features.slice(0, 20).map((f) => f.properties || {}));
        if (enc === 'utf-8' && /\uFFFD/.test(probe)) read = await readShp(file, 'euc-kr');
    } catch (e) {
        return { error: e.message };
    }
    if (!read.features.length) return { error: '피처가 없습니다' };

    const srcDef = opts.crs ? crsDef(Number(opts.crs)) : (prj ? fs.readFileSync(prj, 'utf8').trim() : null);
    if (!srcDef) {
        // 좌표계를 모른다 → 후보마다 데이터 중심이 어디로 가는지 계산해 돌려준다
        const cx = (read.bbox[0] + read.bbox[2]) / 2, cy = (read.bbox[1] + read.bbox[3]) / 2;
        const cands = [];
        for (const c of SHP_CRS_CANDIDATES) {
            const def = crsDef(c.epsg);
            if (!def) continue;
            try {
                const t = proj4(def, 'EPSG:4326');
                const [lon, lat] = t.forward([cx, cy]);
                const [w, s] = t.forward([read.bbox[0], read.bbox[1]]);
                const [e2, n] = t.forward([read.bbox[2], read.bbox[3]]);
                if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90) continue;
                const korea = lon > 124 && lon < 132.5 && lat > 32.5 && lat < 39.5;
                cands.push({
                    epsg: c.epsg, label: c.label, lon: +lon.toFixed(6), lat: +lat.toFixed(6), korea,
                    widthKm: +Math.abs((e2 - w) * 111.32 * Math.cos(lat * Math.PI / 180)).toFixed(2),
                    heightKm: +Math.abs((n - s) * 110.57).toFixed(2)
                });
            } catch (e) { /* 이 후보는 못 씀 */ }
        }
        cands.sort((a, b) => (b.korea - a.korea));
        return { needCrs: true, count: read.features.length, type: read.features[0].geometry.type, bbox: read.bbox, candidates: cands };
    }

    let feats = read.features;
    if (opts.sample && feats.length > opts.sample) {
        const step = Math.ceil(feats.length / opts.sample);
        feats = feats.filter((_, i) => i % step === 0);
    }
    let out;
    try {
        const t = proj4(srcDef, 'EPSG:4326');
        out = feats.map((f) => ({
            type: 'Feature',
            properties: opts.sample ? {} : (f.properties || {}),
            geometry: ensureCcw({ type: f.geometry.type, coordinates: mapCoords(f.geometry.coordinates, (x, y) => t.forward([x, y])) })
        }));
    } catch (e) {
        return { error: '좌표 변환 실패: ' + e.message };
    }
    const bbox = [Infinity, Infinity, -Infinity, -Infinity];
    for (const f of out) geomBbox(f.geometry, bbox);
    return {
        type: read.features[0].geometry.type, count: out.length, total: read.features.length,
        bbox, prj: prj ? path.basename(prj) : null, epsg: opts.crs || null,
        data: { type: 'FeatureCollection', features: out }
    };
});

// ============ COG 변환 (설치된 GDAL 빌려 쓰기) ============
//
// 오버뷰·내부타일이 없는 tif는 줌아웃 한 장에 수 초가 걸린다(실측 3,652ms). 그래서 드롭할 때
// COG로 바꿔서 열 수 있게 한다. 변환은 **이미 설치된 GDAL**을 찾아 쓴다 — 앱에 동봉하면
// 설치본이 100MB쯤 커지고, 사내 PC에는 QGIS가 깔려 있는 경우가 많다(사용자 지시 2026-10-14).
// 설정은 실제 서비스와 같게 JPEG 품질 85 · 256 블록 · 평균 리샘플 오버뷰.
let gdalTranslatePath = null;           // 한 번 찾으면 기억한다

function findGdalTranslate() {
    if (gdalTranslatePath && fs.existsSync(gdalTranslatePath)) return gdalTranslatePath;
    const names = process.platform === 'win32' ? ['gdal_translate.exe'] : ['gdal_translate'];
    const roots = [];
    if (process.platform === 'win32') {
        for (const base of ['C:/Program Files', 'C:/Program Files (x86)']) {
            let dirs = [];
            try { dirs = fs.readdirSync(base); } catch (e) { dirs = []; }
            for (const d of dirs) {
                if (/^QGIS/i.test(d) || /^GDAL/i.test(d)) roots.push(path.join(base, d, 'bin'), path.join(base, d));
            }
        }
        roots.push('C:/OSGeo4W/bin', 'C:/OSGeo4W64/bin');
    } else {
        roots.push('/usr/bin', '/usr/local/bin', '/opt/homebrew/bin');
    }
    for (const r of roots) {
        for (const n of names) {
            const f = path.join(r, n);
            if (fs.existsSync(f)) { gdalTranslatePath = f; return f; }
        }
    }
    // PATH 에 있으면 그것도 받아들인다
    try {
        const which = process.platform === 'win32' ? 'where' : 'which';
        const out = require('child_process').execFileSync(which, [names[0]], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
        if (out && fs.existsSync(out)) { gdalTranslatePath = out; return out; }
    } catch (e) { /* 없음 */ }
    return null;
}

ipcMain.handle('find-gdal', () => findGdalTranslate());

ipcMain.handle('pick-gdal', async () => {
    const r = await dialog.showOpenDialog({
        title: 'gdal_translate 실행 파일을 고르세요',
        properties: ['openFile'],
        filters: process.platform === 'win32' ? [{ name: 'gdal_translate', extensions: ['exe'] }] : []
    });
    if (r.canceled || !r.filePaths.length) return null;
    gdalTranslatePath = r.filePaths[0];
    return gdalTranslatePath;
});

/** 원본 tif -> 같은 폴더의 <이름>_cog.tif. 진행률은 'cog-progress'로 보낸다. */
ipcMain.handle('convert-to-cog', async (event, file) => {
    const exe = findGdalTranslate();
    if (!exe) return { error: 'gdal_translate를 찾지 못했습니다' };
    if (!fs.existsSync(file)) return { error: '파일이 없습니다: ' + file };
    const out = path.join(path.dirname(file), path.basename(file).replace(/\.tiff?$/i, '') + '_cog.tif');
    if (fs.existsSync(out)) return { path: out, reused: true };

    // 알파가 있으면 RGB + 내부 마스크로 나눠 넣는다(JPEG는 4밴드를 못 받는다)
    let bands = 3, isDem = false;
    try {
        const { fromFile } = require('geotiff');
        const t = await fromFile(file);
        const img = await t.getImage(0);
        bands = img.getSamplesPerPixel();
        const one = (await img.readRasters({ window: [0, 0, 1, 1] }))[0];
        isDem = bands === 1 && !(one instanceof Uint8Array);
    } catch (e) { /* 모르면 3밴드 영상으로 */ }
    // **DEM은 JPEG로 누르면 안 된다** — 손실 압축에 8비트라 고도가 망가진다.
    // 무손실 DEFLATE + PREDICTOR=2(차분)로 간다(사용자 지시 2026-10-14).
    const args = ['-of', 'COG'];
    if (isDem) {
        args.push('-co', 'COMPRESS=DEFLATE', '-co', 'PREDICTOR=2', '-co', 'RESAMPLING=BILINEAR');
    } else {
        if (bands >= 4) args.push('-b', '1', '-b', '2', '-b', '3', '-mask', '4');
        args.push('-co', 'COMPRESS=JPEG', '-co', 'QUALITY=85');
    }
    args.push('-co', 'BLOCKSIZE=256', '-co', 'OVERVIEW_RESAMPLING=AVERAGE', '-co', 'BIGTIFF=IF_SAFER', file, out);

    return await new Promise((resolve) => {
        const t0 = Date.now();
        const ps = require('child_process').spawn(exe, args, { windowsHide: true });
        let err = '';
        // gdal_translate 는 `0...10...20...100 - done.` 를 흘린다 — 마지막 숫자가 진행률
        const onOut = (buf) => {
            const m = String(buf).match(/(\d+)(?!.*\d)/);
            if (m) { try { event.sender.send('cog-progress', { file, percent: Math.min(100, Number(m[1])) }); } catch (e) { /* 창이 닫힘 */ } }
        };
        ps.stdout.on('data', onOut);
        ps.stderr.on('data', (b) => { err += String(b); onOut(b); });
        ps.on('error', (e) => resolve({ error: e.message }));
        ps.on('close', (code) => {
            if (code === 0 && fs.existsSync(out)) {
                const size = fs.statSync(out).size, src = fs.statSync(file).size;
                console.log(`[cog] ${path.basename(out)} ${src}B -> ${size}B (${Math.round((Date.now() - t0) / 100) / 10}s)`);
                resolve({ path: out, bytes: size, srcBytes: src, ms: Date.now() - t0 });
            } else {
                try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch (e) { /* 무시 */ }
                resolve({ error: (err.trim().split(/\r?\n/).pop() || `gdal_translate 종료 코드 ${code}`) });
            }
        });
    });
});

// ============ 지형 타일 폴백 (상위 레벨에서 잘라 만들기) ============
//
// terra-gen 전구 DEM은 바다처럼 평탄한 곳의 상세 레벨(8+) 타일을 생략한다. 엔진은 옆 타일(육지)은 받고
// 자기 타일은 404를 받으면 메시를 이어붙이지 못해 검은 쐐기 모양 이격이 생긴다(하와이 실측).
// 그래서 없는 타일은 가장 가까운 상위 타일의 해당 구간을 이중선형 보간해 응답한다.
// bil 타일 실측: gzip(65x65 float32 LE), 행 0 = 북쪽, 모서리 공유(64 간격). idy는 남쪽 원점.
// cop30 실측: 상위 레벨(≤7) 바다는 수심(-4,700m 안팎)이고 상세 레벨(≥8) 해안 타일의 바다는 0m라,
// 합성 타일을 그대로 붙이면 타일 경계에 수 km 절벽(검은 쐐기)이 선다. 합성 타일은 음수를 0(해면)으로 누른다.
// (상세 타일이 생략된 곳은 바다이므로 해면 아래 육지(사해 등)가 잘릴 일은 없다)
const DEM_N = 65;

/**
 * 폴더(XDWorld 배치) DEM을 sdb와 같은 인터페이스로: {L}/{IDY}/{IDY}_{IDX}.bil 파일을 읽어 준다.
 * terra-gen 폴더는 번호 패딩이 일정하지 않다(실측: 1만 미만은 4자리 `0007_0017.bil`, 이상은 8자리, 한 파일 안에서도
 * `7192_00017487.bil`처럼 섞임) → idy/idx 각각 8자리·4자리·무패딩 후보를 조합해 있는 파일을 찾는다. 맞은 조합을 기억해 다음엔 먼저 시도.
 */
function openDemDir(dir) {
    const pads = [(n) => String(n).padStart(8, '0'), (n) => String(n).padStart(4, '0'), (n) => String(n)];
    let lastHit = null; // [yi, xi]
    const candidates = () => {
        const list = [];
        if (lastHit) list.push(lastHit);
        for (let yi = 0; yi < pads.length; yi++) for (let xi = 0; xi < pads.length; xi++) if (!lastHit || lastHit[0] !== yi || lastHit[1] !== xi) list.push([yi, xi]);
        return list;
    };
    return {
        getTile: (L, idx, idy) => {
            for (const [yi, xi] of candidates()) {
                const y = pads[yi](idy), x = pads[xi](idx);
                const f = path.join(dir, String(L), y, `${y}_${x}.bil`);
                if (fs.existsSync(f)) {
                    lastHit = [yi, xi];
                    try { return fs.readFileSync(f); } catch (_) { return null; }
                }
            }
            return null;
        },
        close: () => {},
        info: { kind: 'terrain', schema: 'dir', format: 'bil' }
    };
}

/**
 * 지형 타일 높이에 배율을 곱한다(수직 과장). 엔진의 demRate는 |r|<1(평탄화)에서만 셰이더가 반응하고
 * 1보다 크면 CPU 높이만 커져 구멍이 생기므로(실측), 과장은 데이터 자체를 바꿔 CPU/GPU를 일치시킨다.
 * gzip(65x65 float32) → 배율 → gzip. nodata(≤ -30000)는 그대로.
 */
function scaleDemTile(blob, scale) {
    let u;
    try { u = zlib.gunzipSync(blob); } catch (_) { return blob; }
    if (u.length % 4 !== 0) return blob;
    const f = new Float32Array(u.buffer, u.byteOffset, u.length / 4);
    for (let i = 0; i < f.length; i++) if (f[i] > -30000) f[i] *= scale;
    return zlib.gzipSync(Buffer.from(f.buffer, f.byteOffset, f.byteLength));
}

// 데이터 최대 레벨 위로 몇 레벨까지 부드럽게 만들어 줄지. 3 = 정점 간격 1/8 (레벨 7 약 500m → 약 60m).
// 엔진은 면 단위로 음영을 넣어 메시가 성기면 삼각형이 그대로 보이므로, ArcGIS처럼 원 해상도 위에서는 3차 보간으로 메시를 촘촘히 한다.
// 그 위는 404 → 엔진이 마지막 레벨을 유지. 개발용 env XDV_DEM_UPSAMPLE로 바꿀 수 있다(0이면 끔).
const DEM_UPSAMPLE_LEVELS = process.env.XDV_DEM_UPSAMPLE !== undefined ? Math.max(0, parseInt(process.env.XDV_DEM_UPSAMPLE, 10) || 0) : 3;
// **기본은 꺼 둔다**(사용자 지시 2026-10-22) — 설정 패널 'DEM 메시 부드럽게'를 켜면 3레벨로 올라간다.
// 개발용 env `XDV_DEM_UPSAMPLE`을 준 경우에만 그 값으로 시작한다.
let demUpsampleLevels = process.env.XDV_DEM_UPSAMPLE !== undefined ? DEM_UPSAMPLE_LEVELS : 0;

function decodeDemGrid(blob) {
    try {
        const u = zlib.gunzipSync(blob);
        if (u.length !== DEM_N * DEM_N * 4) return null;
        return new Float32Array(u.buffer, u.byteOffset, DEM_N * DEM_N);
    } catch (_) {
        return null;
    }
}

/**
 * 부모 레벨 격자에서 3차(Catmull-Rom) 보간으로 자식 타일을 만든다. 타일 가장자리에서는 이웃 부모 타일의 샘플을
 * 끌어와 경계에서도 기울기가 이어지게 한다(없으면 가장자리 값으로 고정). nodata(≤ -30000)가 섞인 곳은 최근접 값.
 * clampNegative: 피라미드 안의 빠진 타일을 메울 때(cop30처럼 바다 상세 타일이 생략된 경우) 해안 타일(0m)과 절벽이
 *   안 생기게 음수를 0으로. 최대 레벨 위 업샘플링에서는 수심을 살려야 하니 false.
 */
function synthesizeDemTile(src, L, idx, idy, maxUp = 6, clampNegative = true) {
    for (let k = 1; k <= maxUp && L - k >= 0; k++) {
        const f = 2 ** k;
        const pL = L - k, pIdx = Math.floor(idx / f), pIdy = Math.floor(idy / f);
        const center = src.db.getTile(pL, pIdx, pIdy);
        if (!center) continue;
        const centerGrid = decodeDemGrid(center);
        if (!centerGrid) return null;

        // 이웃 부모 타일 격자 (dx: 동+, dy: 북+). 필요할 때만 읽고 캐시. 모서리 공유라 이웃의 0열 == 내 64열.
        const grids = new Map([['0,0', centerGrid]]);
        const grid = (dx, dy) => {
            const key = `${dx},${dy}`;
            if (!grids.has(key)) {
                const b = src.db.getTile(pL, pIdx + dx, pIdy + dy);
                grids.set(key, b ? decodeDemGrid(b) : null);
            }
            return grids.get(key);
        };
        const M = DEM_N - 1; // 64
        // 부모 격자 좌표 (col, rowFromNorth) — 범위 밖이면 이웃 타일에서
        const sample = (col, row) => {
            let dx = 0, dy = 0, c = col, r = row;
            if (c < 0) { dx = -1; c += M; } else if (c > M) { dx = 1; c -= M; }
            if (r < 0) { dy = 1; r += M; } else if (r > M) { dy = -1; r -= M; }   // 행 0이 북쪽: 위로 벗어나면 북쪽 이웃(idy+1)
            const g = (dx === 0 && dy === 0) ? centerGrid : grid(dx, dy);
            if (!g) return centerGrid[Math.min(M, Math.max(0, row)) * DEM_N + Math.min(M, Math.max(0, col))];
            return g[r * DEM_N + c];
        };
        const cubic = (p0, p1, p2, p3, t) => 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);

        const span = M / f;
        const ox = (idx - pIdx * f) * span;
        const oyTop = M - (idy - pIdy * f) * span - span;
        const out = new Float32Array(DEM_N * DEM_N);
        const col = new Float64Array(4);
        for (let r = 0; r < DEM_N; r++) {
            const fy = oyTop + r * span / M;
            const y0 = Math.floor(fy), ty = fy - y0;
            for (let c = 0; c < DEM_N; c++) {
                const fx = ox + c * span / M;
                const x0 = Math.floor(fx), tx = fx - x0;
                let bad = false;
                for (let j = -1; j <= 2; j++) {
                    const a = sample(x0 - 1, y0 + j), b = sample(x0, y0 + j), cc = sample(x0 + 1, y0 + j), d = sample(x0 + 2, y0 + j);
                    if (a <= -30000 || b <= -30000 || cc <= -30000 || d <= -30000) { bad = true; break; }
                    col[j + 1] = cubic(a, b, cc, d, tx);
                }
                let v = bad ? sample(Math.round(fx), Math.round(fy)) : cubic(col[0], col[1], col[2], col[3], ty);
                if (!bad) {
                    // 오버슈트 제거: 3차 보간은 급변부(해안 0m↔-3000m)에서 원래 값 범위를 넘어 튀고, DEM 배율을 곱하면 가시가 된다(실측).
                    // 값을 둘러싼 2×2 셀의 최소·최대 안으로 누른다(이중선형 범위). 셀 안은 여전히 3차 곡면.
                    const q0 = sample(x0, y0), q1 = sample(x0 + 1, y0), q2 = sample(x0, y0 + 1), q3 = sample(x0 + 1, y0 + 1);
                    const lo = Math.min(q0, q1, q2, q3), hi = Math.max(q0, q1, q2, q3);
                    if (v < lo) v = lo; else if (v > hi) v = hi;
                }
                if (clampNegative && v < 0) v = 0;
                out[r * DEM_N + c] = v;
            }
        }
        return zlib.gzipSync(Buffer.from(out.buffer, out.byteOffset, out.byteLength));
    }
    return null;
}

// ============ DEM 고도 색상 영상 (연속 그라데이션 + 힐셰이드) ============
//
// 엔진의 지형 색상은 셰이더가 u_demColorList[32]에서 구간 색 하나를 고르는 구조라(보간 없음, 32색 상한) 부드럽게 못 만든다.
// 대신 DEM 타일에서 256px 컬러 PNG를 만들어 영상 레이어로 덮는다. 램프는 렌더러가 256색으로 샘플해 넘기고 여기서 선형 보간.
// 힐셰이드는 격자 기울기로 계산(북서광 315°/고도각 45°), 배율(hillshade)로 강도 조절. 0이면 끔.

/** 색상 영상용 높이 격자: 실제 타일 → 없으면 상위에서 3차 보간(수심 유지). 영상은 어떤 레벨이든 만들어 준다(최대 8레벨 위까지). */
function demGridForColor(dem, L, idx, idy) {
    let blob = dem.db.getTile(L, idx, idy);
    if (!blob) blob = synthesizeDemTile(dem, L, idx, idy, 8, false);
    if (!blob) { if (process.env.XDREQ_DEBUG) console.log(`[demcolor] 격자 없음 ${L}/${idy}/${idx} (실제·상위 8레벨 모두 없음)`); return null; }
    const g = decodeDemGrid(blob);
    if (!g) console.warn(`[demcolor] 타일 디코딩 실패 ${L}/${idy}/${idx} (65x65 float32 gzip 아님)`);
    return g;
}

function renderDemColorTile(src, L, idx, idy) {
    const dem = imageSources.get(src.demSourceId);
    if (!dem || !dem.db) return null;
    const g = demGridForColor(dem, L, idx, idy);
    if (!g) return null;

    const { min, max, colors, alpha } = src.ramp;
    const range = (max - min) || 1;
    const nC = colors.length;
    const M = DEM_N - 1;
    // 격자 셀 크기(m): 타일 폭 36°/2^L, 65샘플. 위도 보정
    const tileDeg = 36 / 2 ** L;
    const latC = ((idy + 0.5) / (5 * 2 ** L)) * 180 - 90;
    const cellY = tileDeg / M * 111320;
    const cellX = cellY * Math.max(0.05, Math.cos(latC * Math.PI / 180));
    const shade = src.hillshade > 0;
    const zf = src.hillshade || 0;
    // 광원: 방위 315°(북서), 고도 45°
    const az = 315 * Math.PI / 180, el = 45 * Math.PI / 180;
    const lx = Math.sin(az) * Math.cos(el), ly = Math.cos(az) * Math.cos(el), lz = Math.sin(el);

    const at = (c, r) => g[Math.min(M, Math.max(0, r)) * DEM_N + Math.min(M, Math.max(0, c))];
    const rgba = Buffer.alloc(256 * 256 * 4);
    let any = false;
    for (let py = 0; py < 256; py++) {
        const fy = (py + 0.5) / 256 * M - 0.5;
        const y0 = Math.max(0, Math.min(M - 1, Math.floor(fy))), ty = Math.min(1, Math.max(0, fy - y0));
        for (let px = 0; px < 256; px++) {
            const fx = (px + 0.5) / 256 * M - 0.5;
            const x0 = Math.max(0, Math.min(M - 1, Math.floor(fx))), tx = Math.min(1, Math.max(0, fx - x0));
            const a = at(x0, y0), b = at(x0 + 1, y0), c = at(x0, y0 + 1), d = at(x0 + 1, y0 + 1);
            if (a <= -30000 || b <= -30000 || c <= -30000 || d <= -30000) continue; // nodata → 투명
            const h = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;

            // 램프 선형 보간
            const t = Math.min(1, Math.max(0, (h - min) / range)) * (nC - 1);
            const i0 = Math.floor(t), i1 = Math.min(nC - 1, i0 + 1), u = t - i0;
            let r = colors[i0][0] + (colors[i1][0] - colors[i0][0]) * u;
            let gg = colors[i0][1] + (colors[i1][1] - colors[i0][1]) * u;
            let bb = colors[i0][2] + (colors[i1][2] - colors[i0][2]) * u;

            if (shade) {
                // 중앙차분 기울기 (격자 단위 → m)
                const xi = Math.round(fx), yi = Math.round(fy);
                const dzdx = (at(xi + 1, yi) - at(xi - 1, yi)) * zf / (2 * cellX);
                const dzdy = (at(xi, yi - 1) - at(xi, yi + 1)) * zf / (2 * cellY);   // 행 0이 북쪽 → 북쪽이 +y
                const nl = Math.hypot(dzdx, dzdy, 1);
                const nx = -dzdx / nl, ny = -dzdy / nl, nz = 1 / nl;
                const s = Math.max(0, nx * lx + ny * ly + nz * lz);
                const k = 0.45 + 0.75 * s;   // 0.45(그늘) ~ 1.2(밝은 면)
                r *= k; gg *= k; bb *= k;
            }
            const o = (py * 256 + px) * 4;
            rgba[o] = Math.max(0, Math.min(255, Math.round(r)));
            rgba[o + 1] = Math.max(0, Math.min(255, Math.round(gg)));
            rgba[o + 2] = Math.max(0, Math.min(255, Math.round(bb)));
            rgba[o + 3] = alpha;
            any = true;
        }
    }
    return any ? encodePng(256, 256, 6, rgba) : null;
}

// ============ 기본 VWorld 지형(XDServer dem) 인코딩 ============
//
// 실측: requestLayerNode?Layer=dem 응답은 65×65 float32 LE(16,900B, 헤더 없음)인데 값은 높이가 아니라
//   raw = a × (높이 − 70),  a = (IDX mod 10 + 1) / 2   (0.5 ~ 5.0)
// 이다. 21개 타일(레벨 0~13)의 엔진 높이(getTerrHeight)와 대조해 확인. 배율 s 적용: raw' = a(s·h − 70) = s·raw + 70a(s − 1)
// → 엔진이 풀면 h' = s·h. 부모-자식 값 비율(a_c/a_p)이 정확히 맞는 것도 이 공식과 일치한다.
const baseDemFactor = (idx) => ((idx % 10) + 1) / 2;

// 기본 지형 프록시의 원본 응답 캐시(LRU)와 재시도. 실패한 타일은 엔진이 다시 요청하지 않고 높이 0으로 남기므로 여기서 최대한 살린다.
const baseTileCache = new Map();   // url -> { status, contentType, buf }
async function fetchBaseWithRetry(url, attempts = 3) {
    const hit = baseTileCache.get(url);
    if (hit) return hit;
    let lastErr = null;
    for (let i = 0; i < attempts; i++) {
        try {
            // Electron(Chromium) 스택으로 받는다. Node fetch는 중간 인증서가 빠진 서버(egiscloud 계열)에서
            // 곧바로 실패하지만 Chromium은 AIA로 받아와 통과한다(실측).
            const r = await net.fetch(url, { headers: { 'User-Agent': 'XDViewer' }, signal: AbortSignal.timeout(15000) });
            const buf = Buffer.from(await r.arrayBuffer());
            if (!r.ok && r.status >= 500) throw new Error(`HTTP ${r.status}`);
            const entry = { ok: r.ok, status: r.status, contentType: r.headers.get('content-type'), buf };
            if (r.ok) {
                if (baseTileCache.size >= 2500) baseTileCache.delete(baseTileCache.keys().next().value);
                baseTileCache.set(url, entry);
            }
            return entry;
        } catch (e) {
            lastErr = e;
            if (process.env.XDREQ_DEBUG) console.log(`[srv] base 재시도 ${i + 1}/${attempts} ${url.slice(-60)}: ${e.message}`);
            await new Promise(r => setTimeout(r, 300 * (i + 1)));
        }
    }
    throw lastErr || new Error('fetch failed');
}

// 파일 하나를 그대로 내보낸다(확장자로 MIME 판정)
const STATIC_TYPES = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8'
};
function sendFile(res, file) {
    fs.readFile(file, (err, buf) => {
        if (err) {
            res.writeHead(404);
            return res.end('No file');
        }
        res.writeHead(200, {
            'Access-Control-Allow-Origin': '*',
            'Content-Type': STATIC_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream'
        });
        res.end(buf);
    });
}

// 엔진 파일을 CDN에서 받아 userData에 캐시하고 경로를 돌려준다(같은 출처로 주기 위해).
const ENGINE_CDN = 'https://cdn.xdworld.kr';
const OSM_TILE_BASE = 'https://map.egisos.com/mbtiles/styles';
const OSM_VECTOR_BASE = 'https://map.egisos.com/mbtiles/data/openmaptiles';
// 래스터는 **사내 서버가 죽어 있을 때 공개 OSM 으로 넘어간다**(실측 2026-10-22: `/mbtiles` 전 경로 500,
// 운영 중인 map.egisos.com 앱 자체도 같은 주소를 쓰므로 서버 쪽 장애다). 한 번 실패하면 그 뒤로는
// 공개 쪽을 먼저 쓰되, 10분마다 사내 서버를 다시 떠 본다 — 고쳐지면 저절로 돌아온다.
// 벡터 배경지도 음영용 5m DEM 중계의 캐시. 16.9KB × 1,500 ≈ 25MB 상한.
const HS_MAX_LEVEL = 13;            // 서버 실측: 그 위는 NG
const HS_CACHE_MAX = 1500;
const hsCache = new Map();          // "L/IDX/IDY" -> {status, buf}
const hsInflight = new Map();
const OSM_TILE_FALLBACK = 'https://tile.openstreetmap.org';
// 벡터타일도 같은 이유로 폴백이 필요하다. **OpenFreeMap 은 OpenMapTiles 스키마에 키가 없어** 우리 렌더러·
// 라벨 오버레이가 쓰는 레이어 이름이 그대로 맞는다(실측 2026-10-22: z7·10·14 모두 200, mvt).
// 타일 경로에 날짜 버전이 들어가므로(`/planet/<버전>/{z}/{x}/{y}.pbf`) TileJSON 으로 한 번 받아 기억한다.
const PBF_FALLBACK_TILEJSON = 'https://tiles.openfreemap.org/planet';
let pbfFallbackTpl = null;
let pbfFallbackAt = 0;

async function pbfFallbackTemplate() {
    // 날짜 버전이 바뀌므로 하루마다 다시 받는다
    if (pbfFallbackTpl && Date.now() - pbfFallbackAt < 24 * 3600 * 1000) return pbfFallbackTpl;
    const r = await net.fetch(PBF_FALLBACK_TILEJSON);
    if (!r.ok) throw new Error(`TileJSON HTTP ${r.status}`);
    const j = await r.json();
    pbfFallbackTpl = (j.tiles || [])[0];
    pbfFallbackAt = Date.now();
    if (!pbfFallbackTpl) throw new Error('TileJSON 에 tiles 가 없음');
    return pbfFallbackTpl;
}

/** 벡터타일 한 장. 사내 → (실패 시) OpenFreeMap. 래스터와 같은 10분 재시도. */
async function fetchOsmVector(z, x, y) {
    const useFallbackFirst = Date.now() < osmFallbackUntil;
    const urls = [];
    if (!useFallbackFirst) urls.push(`${OSM_VECTOR_BASE}/${z}/${x}/${y}.pbf`);
    let last = null;
    for (const url of urls) {
        try {
            const r = await net.fetch(url, { headers: { 'User-Agent': 'XDViewer' } });
            if (r.ok) return { ok: true, status: 200, buf: Buffer.from(await r.arrayBuffer()) };
            last = { ok: false, status: r.status, buf: Buffer.alloc(0) };
        } catch (e) {
            last = { ok: false, status: 502, buf: Buffer.from(String(e.message)) };
        }
    }
    try {
        const tpl = await pbfFallbackTemplate();
        const url = tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y);
        const r = await net.fetch(url, { headers: { 'User-Agent': 'XDViewer' } });
        if (r.ok) {
            if (Date.now() >= osmFallbackUntil) {
                osmFallbackUntil = Date.now() + OSM_FALLBACK_RETRY_MS;
                console.log('[osm] 사내 벡터타일 서버가 응답하지 않아 OpenFreeMap 으로 대체합니다');
            }
            return { ok: true, status: 200, buf: Buffer.from(await r.arrayBuffer()) };
        }
        last = { ok: false, status: r.status, buf: Buffer.alloc(0) };
    } catch (e) {
        last = { ok: false, status: 502, buf: Buffer.from(String(e.message)) };
    }
    return last;
}
let osmFallbackUntil = 0;
const OSM_FALLBACK_RETRY_MS = 10 * 60 * 1000;

/** 래스터 타일 한 장. 사내 → (실패 시) 공개 OSM. */
async function fetchOsmRaster(style, z, x, y) {
    const tries = Date.now() < osmFallbackUntil
        ? [`${OSM_TILE_FALLBACK}/${z}/${x}/${y}.png`]
        : [`${OSM_TILE_BASE}/${style}/256/${z}/${x}/${y}.png`, `${OSM_TILE_FALLBACK}/${z}/${x}/${y}.png`];
    let last = null;
    for (const url of tries) {
        try {
            const r = await net.fetch(url, { headers: { 'User-Agent': 'XDViewer' } });
            if (r.ok) {
                if (url.startsWith(OSM_TILE_FALLBACK) && Date.now() >= osmFallbackUntil) {
                    osmFallbackUntil = Date.now() + OSM_FALLBACK_RETRY_MS;
                    console.log('[osm] 사내 타일 서버가 응답하지 않아 공개 OSM 타일로 대체합니다');
                }
                return { ok: true, status: 200, buf: Buffer.from(await r.arrayBuffer()) };
            }
            last = { ok: false, status: r.status, buf: Buffer.alloc(0) };
        } catch (e) {
            last = { ok: false, status: 502, buf: Buffer.from(String(e.message)) };
        }
    }
    return last;
}
const engineInflight = new Map();
async function engineFile(version, name) {
    const dir = path.join(app.getPath('userData'), 'engines', version);
    const file = path.join(dir, name);
    if (fs.existsSync(file) && fs.statSync(file).size > 0) return file;
    const key = version + '/' + name;
    if (!engineInflight.has(key)) {
        engineInflight.set(key, (async () => {
            const r = await net.fetch(`${ENGINE_CDN}/${version}/${name}`);
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const buf = Buffer.from(await r.arrayBuffer());
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(file, buf);
            console.log(`[engine] ${version}/${name} 내려받음 (${buf.length}B)`);
            return file;
        })().finally(() => engineInflight.delete(key)));
    }
    return engineInflight.get(key);
}

// 워커 폴더 등록 — 앱 폴더 밖(userData 캐시)에 있는 워커도 같은 출처(http)로 줘야 한다.
// 페이지가 http라 file: 워커는 브라우저가 차단한다.
const workerRoots = new Map();
let workerRootSeq = 0;
function workerHttpUrl(dir) {
    const abs = path.resolve(dir);
    let found = null;
    for (const [id, d] of workerRoots) { if (d === abs) { found = id; break; } }
    if (found === null) {
        found = ++workerRootSeq;
        workerRoots.set(found, abs);
    }
    return `http://127.0.0.1:${localFileServerPort}/__xdworker__/${found}/${WORKER_FILES[0]}`;
}

function ensureLocalFileServer() {
    if (localFileServer) return Promise.resolve(localFileServerPort);

    return new Promise((resolve) => {
        localFileServer = http.createServer((req, res) => {
            const urlPath = decodeURIComponent(req.url.split('?')[0]);

            // 벡터 배경지도 음영용 DEM 중계: /__xdhs__/<레벨>/<IDX>/<IDY>.bin → basemap 5m DEM
            // 렌더 워커가 타일마다 DEM을 받아 음영을 곱한다. 배경 지형 선택과 무관하게 이 레이어를 쓴다.
            if (urlPath.startsWith('/__xdhs__/')) {
                const hm = urlPath.match(/(\d+).(\d+).(\d+)\.bin$/);
                if (!hm) {
                    res.writeHead(404);
                    return res.end('Bad dem path');
                }
                const hsHead = {
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'public, max-age=604800',
                    'Content-Type': 'application/octet-stream'
                };
                // **레벨 상한 위는 서버에 묻지 않는다.** 5m DEM 은 L13 까지뿐이고 그 위는 2바이트 NG 다
                // (기본 지형 프록시 `/__xdbase__` 와 같은 처리).
                if (Number(hm[1]) > HS_MAX_LEVEL) {
                    res.writeHead(200, hsHead);
                    return res.end(BASE_NG);
                }
                // **응답을 캐시한다(NG 포함).** 음영은 타일마다 DEM 을 받고, 자료가 없는 곳(남한 밖)은
                // `demSampler` 가 레벨을 거슬러 올라가며 여러 장을 더 부른다 — 같은 칸을 수십 번 묻는다.
                // 캐시가 없으면 그 요청이 로컬 서버를 메워 **엔진의 지형 타일 요청이 밀리고**, 지형
                // 메시가 늦게 채워져 산지가 검게 남는다(실측 2026-10-22: 음영 켬 3,190px / 끔 0px).
                const hsKey = hm[1] + '/' + hm[2] + '/' + hm[3];
                const hit = hsCache.get(hsKey);
                if (hit) {
                    hsCache.delete(hsKey); hsCache.set(hsKey, hit);     // LRU 갱신
                    res.writeHead(hit.status, hsHead);
                    return res.end(hit.buf);
                }
                let pend = hsInflight.get(hsKey);
                if (!pend) {
                    const target = `https://basemap.egiscloud.com/XDServer/requestLayerNode?Layer=dem_korea_2019_2020_5m`
                        + `&Level=${hm[1]}&IDX=${hm[2]}&IDY=${hm[3]}&APIKey=E0FDA547-4949-3C18-ACCA-EC29D211B5FF`;
                    pend = net.fetch(target, { headers: { 'User-Agent': 'XDViewer' } })
                        .then(async (r) => ({ status: r.ok ? 200 : r.status, buf: Buffer.from(await r.arrayBuffer()) }))
                        .catch(() => ({ status: 200, buf: BASE_NG }));   // 실패도 '없음'으로 — 재시도 폭주를 막는다
                    hsInflight.set(hsKey, pend);
                }
                pend.then((out) => {
                    hsInflight.delete(hsKey);
                    hsCache.set(hsKey, out);
                    if (hsCache.size > HS_CACHE_MAX) hsCache.delete(hsCache.keys().next().value);
                    res.writeHead(out.status, hsHead);
                    res.end(out.buf);
                });
                return;
            }

            // OSM 벡터타일 중계: /__xdpbf__/data/v3/<z>/<x>/<y>.pbf → TileServer-GL의 openmaptiles
            // 렌더러(vector-tile-render.js)가 만드는 경로를 그대로 받는다. 래스터와 같은 이유로 중계한다
            // (타일 서버가 Origin 붙은 요청에 403).
            if (urlPath.startsWith('/__xdpbf__/')) {
                const vm = urlPath.match(/(\d+).(\d+).(\d+)\.pbf$/);
                if (!vm) {
                    res.writeHead(404);
                    return res.end('Bad pbf path');
                }
                fetchOsmVector(vm[1], vm[2], vm[3]).then(async (r) => {
                    const buf = r.buf;
                    if (process.env.XDREQ_DEBUG) console.log(`[srv] pbf ${r.status} ${vm[1]}/${vm[2]}/${vm[3]} ${buf.length}B`);
                    res.writeHead(r.ok ? 200 : r.status, {
                        'Access-Control-Allow-Origin': '*',
                        'Cache-Control': 'public, max-age=604800',
                        'Content-Type': 'application/x-protobuf'
                    });
                    res.end(buf);
                }).catch((e) => {
                    res.writeHead(502);
                    res.end(e.message);
                });
                return;
            }

            // OSM 래스터 스타일 중계: /__xdosm__/<스타일>/<z>/<x>/<y>.png
            // 타일 서버(map.egisos.com)가 **Origin 헤더가 붙은 요청에 403**을 돌려준다(실측: Origin 없이는 200).
            // 브라우저의 crossOrigin 이미지 로딩은 항상 Origin을 붙이므로 화면에 안 붙는다 → 메인이 대신 받아 같은 출처로 준다.
            if (urlPath.startsWith('/__xdosm__/')) {
                const om = urlPath.match(/^.__xdosm__.([A-Za-z0-9_-]+).(\d+).(\d+).(\d+)\.png$/);
                if (!om) {
                    res.writeHead(404);
                    return res.end('Bad osm path');
                }
                fetchOsmRaster(om[1], om[2], om[3], om[4]).then(async (r) => {
                    const buf = r.buf;
                    res.writeHead(r.ok ? 200 : r.status, {
                        'Access-Control-Allow-Origin': '*',
                        'Cache-Control': 'public, max-age=86400',
                        'Content-Type': 'image/png'
                    });
                    res.end(buf);
                }).catch((e) => {
                    if (process.env.XDREQ_DEBUG) console.log(`[srv] osm ${om[1]}/${om[2]}/${om[3]}/${om[4]}: ${e.message}`);
                    res.writeHead(502);
                    res.end(e.message);
                });
                return;
            }

            // 엔진: /__xdengine__/<버전>/<파일> → CDN에서 받아 캐시하고 같은 출처로 준다.
            // 페이지가 http라 CDN의 wasm을 직접 받으면 net::ERR_FAILED로 막힌다(실측).
            if (urlPath.startsWith('/__xdengine__/')) {
                const em = urlPath.match(/^.__xdengine__.([0-9A-Za-z._-]+).([A-Za-z0-9_.-]+)$/);
                if (!em) {
                    res.writeHead(404);
                    return res.end('Bad engine path');
                }
                engineFile(em[1], em[2]).then((file) => sendFile(res, file)).catch((e) => {
                    console.warn(`[srv] 엔진 ${em[1]}/${em[2]} 실패: ${e.message}`);
                    res.writeHead(502);
                    res.end(e.message);
                });
                return;
            }

            // 워커: /__xdworker__/<id>/<파일> → 등록해 둔 워커 폴더(앱 폴더 밖 캐시 포함)
            if (urlPath.startsWith('/__xdworker__/')) {
                const wm = urlPath.match(/^.__xdworker__.(\d+).([A-Za-z0-9_.-]+)$/);
                const wdir = wm && workerRoots.get(Number(wm[1]));
                if (!wdir) {
                    res.writeHead(404);
                    return res.end('Unknown worker');
                }
                return sendFile(res, path.join(wdir, wm[2]));
            }

            // 로컬 3D Tiles: /__xd3d__/<id>/v<버전>/<타일셋 안 상대경로> → 등록해 둔 폴더의 파일
            // 버전 구간을 두는 이유: 엔진이 타일셋 데이터를 **URL 단위로 캐시**해서 같은 URL을 다시 임포트하면
            // 아무것도 안 그려진다(실측). 고도 offset을 바꿀 때마다 버전을 올려 새 URL로 다시 읽게 한다.
            if (urlPath.startsWith('/__xd3d__/')) {
                const m = urlPath.match(/^\/__xd3d__\/(\d+)\/v\d+\/(.*)$/);
                const root = m && tilesetRoots.get(Number(m[1]));
                if (!root) {
                    res.writeHead(404);
                    return res.end('Unknown tileset');
                }
                const rel = m[2].split('\\').join('/');
                const file = path.join(root, rel);
                if (rel.includes('..') || !file.startsWith(root)) {
                    res.writeHead(403);
                    return res.end('Forbidden');
                }
                fs.readFile(file, (err, buf) => {
                    if (process.env.XDREQ_DEBUG) console.log(`[srv] ${err ? '404' : '200'} xd3d ${rel}`);
                    if (err) {
                        res.writeHead(404);
                        return res.end('No file');
                    }
                    const type = rel.endsWith('.json') ? 'application/json'
                        : /\.(png|jpg|jpeg)$/i.test(rel) ? (rel.endsWith('.png') ? 'image/png' : 'image/jpeg')
                            : 'application/octet-stream';
                    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': type });
                    res.end(buf);
                });
                return;
            }

            // 엔진 리소스(별상자 큐브맵 등): /__xdres__/<파일> → 앱 폴더 assets/<파일>
            // 엔진은 `SetResourceServerAddr`로 준 주소 뒤에 `StarBox/tycho2t3_80_px.jpg` 같은 상대 경로를 붙여 요청한다.
            if (urlPath.startsWith('/__xdres__/')) {
                const rel = urlPath.substring('/__xdres__/'.length).split('\\').join('/');
                const file = path.join(__dirname, 'assets', rel);
                if (rel.includes('..') || !file.startsWith(path.join(__dirname, 'assets'))) {
                    res.writeHead(403);
                    return res.end('Forbidden');
                }
                fs.readFile(file, (err, buf) => {
                    console.log(`[srv] ${err ? '404' : '200'} xdres ${rel}`);
                    if (err) {
                        res.writeHead(404);
                        return res.end('No resource');
                    }
                    const type = rel.endsWith('.jpg') ? 'image/jpeg' : rel.endsWith('.png') ? 'image/png' : 'application/octet-stream';
                    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': type });
                    res.end(buf);
                });
                return;
            }

            // 요청 단위 영상 타일: /__xdimg__/<id>/<L>/<IDY>/<IDY>_<IDX>.png
            if (urlPath.startsWith('/__xdimg__/')) {
                const m = urlPath.match(/^\/__xdimg__\/(\d+)\/(\d+)\/(\d+)\/\d+_(\d+)\.png$/);
                const src = m && imageSources.get(Number(m[1]));
                if (!src) {
                    res.writeHead(404);
                    return res.end('Unknown image source');
                }
                const L = Number(m[2]), idy = Number(m[3]), idx = Number(m[4]);

                const key = `${m[1]}/${L}/${idy}/${idx}`;
                const finish = (png) => {
                    if (process.env.XDREQ_DEBUG) console.log(`[srv] ${png ? '200' : '404'} xdimg ${key}`);
                    if (!png) {
                        res.writeHead(404);
                        return res.end('No data');
                    }
                    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'image/png' });
                    res.end(png);
                };
                const remember = (png) => {
                    if (png === null && src.kind === 'demcolor') return png;   // 색상 영상의 빈 결과는 캐시하지 않음(일시 오류일 수 있음)
                    if (src.cache.size >= 512) src.cache.delete(src.cache.keys().next().value);
                    src.cache.set(key, png);
                    return png;
                };
                const cached = src.cache.get(key);
                if (cached !== undefined) return finish(cached);

                const out = produceXdTile(src, L, idx, idy);   // Buffer|null, 커버리지 렌더는 Promise
                if (out && typeof out.then === 'function') {
                    out.then(remember).then(finish).catch((e) => {
                        console.warn(`[srv] xdimg ${key}: ${e.message}`);
                        res.writeHead(500);
                        res.end(e.message);
                    });
                    return;
                }
                return finish(remember(out));
            }

            // 배경 지형 프록시: /__xdbase__/<원 서버 경로>?<쿼리> → 선택한 지형 서버에서 받아 그대로(또는 배율 적용) 응답
            // 응답 형식 두 가지(실측):
            //   VWorld dem(encoding true)  — gzip 없는 65×65 float32 LE(16,900B), `raw = a·(높이−70)`로 인코딩
            //   basemap dem(encoding false) — gzip(65×65 float32 LE), 값이 곧 높이
            if (urlPath.startsWith('/__xdbase__/')) {
                const rest = req.url.substring('/__xdbase__'.length);   // 쿼리 포함 원 경로
                // **데이터에 없는 레벨은 서버에 묻지 않고 바로 `NG`로 답한다.**
                // 서버도 없는 레벨에는 200 + 본문 `NG`(2바이트)를 주므로 엔진이 보는 답은 같지만,
                // 왕복(수백 ms)이 사라진다. 엔진은 "타일 없음"을 기억하지 않고 **같은 타일을 계속
                // 다시 묻기 때문에**(샌드박스 주석) 그 지연이 쌓여 지형 메시가 검은 쐐기로 찢어졌다
                // (실측: 역삼공원 일대, 벡터 배경에서만. 샌드박스는 XHR 훅으로 같은 일을 한다).
                // 엔진 쪽 `setDemLevelRange`로 막는 길도 있으나 샌드박스에서 수면 메시가 깨지고
                // free()에서 트랩이 나 쓰지 않는다(2026-09-28 샌드박스 주석).
                const lvm = /[?&]Level=(\d+)/.exec(rest);
                if (lvm && baseTerrain.maxLevel >= 0 && Number(lvm[1]) > baseTerrain.maxLevel) {
                    baseNgServed++;
                    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/octet-stream' });
                    return res.end(BASE_NG);
                }
                const target = baseTerrain.url + rest;
                // 프록시가 실패 지점이 되면 엔진이 그 타일을 높이 0으로 그려 사각형 구멍이 생긴다(실측) → 3회 재시도 + 성공 응답 캐시
                fetchBaseWithRetry(target).then(async (r) => {
                    let buf = r.buf;
                    const qm = /Layer=[^&]+&Level=(\d+)&IDX=(\d+)&IDY=(\d+)/.exec(rest);
                    if (r.ok && qm && baseDemScale !== 1) {
                        const L = Number(qm[1]), idx = Number(qm[2]), idy = Number(qm[3]);
                        const gz = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
                        let raw = buf;
                        try { if (gz) raw = zlib.gunzipSync(buf); } catch (e) { raw = buf; }
                        if (raw.length === DEM_N * DEM_N * 4) {
                            const g = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
                            const out = new Float32Array(g.length);
                            const s = baseDemScale;
                            if (baseTerrain.encoding) {
                                // 인코딩된 값은 배율을 그대로 곱하면 안 된다: raw' = s·raw + 70a(s−1)
                                const a = baseDemFactor(idx), off = 70 * a * (s - 1);
                                for (let i = 0; i < g.length; i++) out[i] = s * g[i] + off;
                            } else {
                                for (let i = 0; i < g.length; i++) out[i] = s * g[i];
                            }
                            buf = Buffer.from(out.buffer);
                            if (gz) buf = zlib.gzipSync(buf);
                            if (process.env.XDREQ_DEBUG) console.log(`[srv] base dem ${L}/${idx}/${idy} x${s}${baseTerrain.encoding ? ' (인코딩)' : ''}`);
                        }
                    }
                    if (process.env.XDREQ_DEBUG) console.log(`[srv] base ${r.status} ${rest.slice(0, 140)} | ${r.contentType} | ${buf.length}B | ${buf.slice(0, 8).toString('hex')}`);
                    res.writeHead(r.status, { 'Access-Control-Allow-Origin': '*', 'Content-Type': r.contentType || 'application/octet-stream' });
                    res.end(buf);
                }).catch((e) => {
                    console.warn(`[srv] base proxy 실패(3회) ${rest.slice(0, 100)}: ${e.message}`);
                    res.writeHead(502);
                    res.end(e.message);
                });
                return;
            }

            // 요청 단위 지형 타일: /__xddem__/<id>/<L>/<IDY>/<IDY>_<IDX>.bil  (gzip bil blob 그대로)
            if (urlPath.startsWith('/__xddem__/')) {
                const m = urlPath.match(/^\/__xddem__\/(\d+)\/(\d+)\/(\d+)\/\d+_(\d+)\.bil$/);
                const src = m && imageSources.get(Number(m[1]));
                if (src && src.kind === 'cog') {            // GeoTIFF DEM — 요청 단위로 bil 생성
                    const L = Number(m[2]), idy = Number(m[3]), idx = Number(m[4]);
                    return Promise.resolve(renderCogDemTile(src, L, idx, idy)).then((buf) => {
                        if (!buf) { res.writeHead(404); return res.end('No tile'); }
                        res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/octet-stream' });
                        res.end(buf);
                    }).catch((e) => { res.writeHead(500); res.end(e.message); });
                }
                if (!src || !src.db) {
                    if (process.env.XDREQ_DEBUG) console.log(`[srv] 404 xddem (unmatched) ${urlPath}`);
                    res.writeHead(404);
                    return res.end(m ? 'Unknown terrain source' : 'Bad terrain tile path');
                }
                const L = Number(m[2]), idy = Number(m[3]), idx = Number(m[4]);
                // 데이터 최대 레벨 위 DEM_UPSAMPLE_LEVELS 레벨까지는 3차 보간으로 촘촘한 메시를 만들어 주고(부드러운 음영),
                // 그 위는 404 → 엔진이 마지막 레벨을 유지. 최대 레벨 안의 빠진 타일은 음수를 0으로 눌러 메운다(cop30 바다).
                const maxL = src.db.info.maxL;
                const beyond = Number.isFinite(maxL) && L > maxL;
                if (beyond && L > maxL + demUpsampleLevels) {
                    if (process.env.XDREQ_DEBUG) console.log(`[srv] 404 xddem ${m[1]}/${L}/${idy}/${idx} (> maxL ${maxL}+${demUpsampleLevels})`);
                    res.writeHead(404);
                    return res.end('Beyond max level');
                }
                let blob = beyond ? null : src.db.getTile(L, idx, idy);
                let synthesized = false;
                if (!blob) {
                    // 없는 타일은 상위 레벨에서 만들어 준다 (결과는 null 포함 캐시)
                    const key = `dem/${L}/${idy}/${idx}`;
                    if (src.cache.has(key)) {
                        blob = src.cache.get(key);
                    } else {
                        blob = synthesizeDemTile(src, L, idx, idy, 6, !beyond);
                        if (src.cache.size >= 512) src.cache.delete(src.cache.keys().next().value);
                        src.cache.set(key, blob);
                    }
                    synthesized = !!blob;
                }
                if (blob && src.demScale && src.demScale !== 1) blob = scaleDemTile(blob, src.demScale);
                if (process.env.XDREQ_DEBUG) console.log(`[srv] ${blob ? (synthesized ? '200*' : '200') : '404'} xddem ${m[1]}/${L}/${idy}/${idx}${src.demScale && src.demScale !== 1 ? ` x${src.demScale}` : ''}`);
                if (!blob) {
                    res.writeHead(404);
                    return res.end('No data');
                }
                res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/octet-stream' });
                return res.end(blob);
            }

            // 앱 자체(index.html·style.css·worker/·assets/ …)를 같은 출처로 제공한다.
            // **file:// 로 띄우면 CORS 이미지 로딩이 막혀** 엔진 WMTS 배경지도가 흰 화면이 된다(실측).
            {
                const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
                const appFile = path.join(__dirname, rel);
                if (!rel.includes('..') && appFile.startsWith(__dirname) && fs.existsSync(appFile) && fs.statSync(appFile).isFile()) {
                    return sendFile(res, appFile);
                }
            }

            const filePath = urlPath.substring(1); // 선행 / 제거
            if (process.env.XDREQ_DEBUG && urlPath.startsWith('/__xd')) console.log(`[srv] ??? unrouted ${urlPath}`);
            if (process.env.XDREQ_DEBUG && /\.(png|jpe?g|bil)$/i.test(filePath)) {
                console.log(`[srv] ${fs.existsSync(filePath) ? '200' : '404'} ${filePath}`);
            }
            if (fs.existsSync(filePath)) {
                const m = filePath.match(/\.(png|jpe?g)$/i);
                res.writeHead(200, {
                    'Access-Control-Allow-Origin': '*',
                    'Content-Type': m ? (/png/i.test(m[1]) ? 'image/png' : 'image/jpeg') : 'application/octet-stream'
                });
                fs.createReadStream(filePath).pipe(res);
            } else {
                res.writeHead(404);
                res.end('Not found');
            }
        });
        localFileServer.listen(0, '127.0.0.1', () => {
            localFileServerPort = localFileServer.address().port;
            console.log('Local file server on port', localFileServerPort);
            resolve(localFileServerPort);
        });
    });
}

// 자동 업데이트 설정
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

/** 메인 창 생성 */
function createWindow() {

    // 1. GPU 강제 활성화
    app.commandLine.appendSwitch('ignore-gpu-blacklist');
    app.commandLine.appendSwitch('enable-gpu-rasterization');
    app.commandLine.appendSwitch('enable-zero-copy');
    app.commandLine.appendSwitch('enable-native-gpu-memory-buffers');

    // 2. 메모리 확장
    app.commandLine.appendSwitch('js-flags', '--max-old-space-size=4096');

    // 브라우저 창 생성
    mainWindow = new BrowserWindow({
        width:  1024, // 창 너비
        height: 768, // 창 높이
        title: `XDViewer v${app.getVersion()}`, // 타이틀바에 버전 표시
        icon: path.join(__dirname, 'build', 'icon.ico'), // 창·작업표시줄 아이콘 (설치본 exe 아이콘은 electron-builder win.icon)
        // 개발용: XDV_HIDDEN=1이면 화면 밖(-32000,-32000)에 두고 작업표시줄에서도 숨겨 사용자 눈에 안 띄게 한다(CDP 검증용).
        // show:false로 숨기면 Chromium이 그리기를 멈춰 카메라 이동·렌더 검증이 안 된다(실측) → 화면 밖 배치.
        ...(process.env.XDV_HIDDEN ? { x: -32000, y: -32000, skipTaskbar: true, focusable: false } : {}),
        autoHideMenuBar: true, // 메뉴바 자동 숨김
        webPreferences: {
            webgl: true,
            backgroundThrottling: false,
            nodeIntegration: false, // Node.js 통합 비활성화
            contextIsolation: true, // 컨텍스트 격리 활성화
            preload: path.join(__dirname, 'preload.js'), // 프리로드 스크립트 경로
            sandbox: false
        }
    });
    

    // 브라우저 창에 HTML 파일 로드
    // **file:// 가 아니라 로컬 HTTP로 띄운다.** file:// 은 출처가 불투명해 CORS 이미지 로딩이 막히고
    // (엔진 WMTS 배경지도가 흰 화면), 워커도 file: 로만 만들 수 있어 제약이 많다.
    // GPU 프로세스가 죽으면 렌더러의 WebGL 컨텍스트가 끊긴다(3D Tiles를 오래 보다 보면 생긴다).
    // 렌더러 쪽에서는 CONTEXT_LOST_WEBGL 만 보이고 원인이 안 보이므로 여기서 사유를 남긴다.
    app.on('child-process-gone', (_e, details) => {
        console.error(`[proc] ${details.type} 종료: reason=${details.reason} exitCode=${details.exitCode}`);
    });
    mainWindow.webContents.on('render-process-gone', (_e, details) => {
        console.error(`[proc] 렌더러 종료: reason=${details.reason} exitCode=${details.exitCode}`);
    });

    mainWindow.loadURL(`http://127.0.0.1:${localFileServerPort}/index.html`);

    // 앱이 꺼진 상태에서 파일 더블클릭·명령줄 인자로 실행된 경우 대상을 렌더러에 전달
    // (렌더러는 엔진 준비 전까지 큐에 보관 후 처리)
    const initialTargets = getOpenTargetsFromArgv(process.argv);
    if (initialTargets.length) {
        mainWindow.webContents.once('did-finish-load', () => {
            for (const t of initialTargets) sendFileToRenderer(t);
        });
    }

    // XDTILE_DEBUG=1 실행 시 렌더러 콘솔을 메인 stdout으로 전달
    if (process.env.XDTILE_DEBUG) {
        mainWindow.webContents.on('console-message', (...args) => {
            const ev = args[0];
            const msg = (ev && typeof ev === 'object' && 'message' in ev) ? ev.message : args[2];
            console.log('[renderer]', msg);
        });
    }

    // 기본 F12 키 동작 비활성화 (DevTools 토글 방지)
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.key === 'F12') {
            event.preventDefault(); // 기본 동작 방지
            if (mainWindow.webContents.isDevToolsOpened()) {
                mainWindow.webContents.closeDevTools(); // DevTools 닫기
            } else {
                mainWindow.webContents.openDevTools({}); // DevTools 열기
            }
        }
    });



// 창 닫힘 처리
    mainWindow.on('closed', () => {
        mainWindow = null; // 창 참조 제거
    });

    // 파일 경로 선택 처리
    ipcMain.on('open-file-dialog', async (event) => {
        const result = await dialog.showOpenDialog(mainWindow, {
            properties: ['openFile'],
            filters: [
                { name: 'JSON/GeoJSON Files', extensions: ['json', 'geojson', 'meta'] }
            ]
        });

        if (!result.canceled && result.filePaths.length > 0) {
            const filePath = result.filePaths[0]; // 선택한 파일 경로
            event.sender.send('file-path', filePath); // 렌더러 프로세스로 파일 경로 전달
        }
    });
}

// 단일 인스턴스 보장: 이미 실행 중이면 새 창 대신 기존 창에 파일 전달
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    app.quit();
} else {
    app.on('second-instance', (event, argv) => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
        // 이미 떠 있는 창에 넘긴다(단일 인스턴스) — 두 번째 실행의 인자를 그대로 연다
        for (const t of getOpenTargetsFromArgv(argv)) sendFileToRenderer(t);
    });
}

/** Application이 준비된 후 실행할 스크립트를 지정 */
app.whenReady().then(async () => {
    // 로컬 타일 서버를 창보다 먼저 띄운다: 렌더러가 엔진 초기화 때 기본 지형 URL을 이 서버(프록시)로 잡아야 하므로
    await ensureLocalFileServer();

    createWindow(); // 메인 창 생성

    // XDWorld 엔진이 타일 URL을 file:// 프로토콜로 요청하는 문제 수정
    // file://mt1.google.com/... → https://mt1.google.com/... 로 리다이렉트
    const tileHosts = ['google.com', 'openstreetmap.org', 'arcgisonline.com', 'arcgis.com'];
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        if (details.url.startsWith('file://') && tileHosts.some(host => details.url.includes(host))) {
            callback({ redirectURL: details.url.replace('file://', 'https://') });
        } else {
            callback({});
        }
    });
    // 응답에 CORS 허용 헤더가 **없을 때만** 붙인다.
    // 무조건 추가하면 이미 `Access-Control-Allow-Origin`을 주는 서버(vworld·CDN)에서 헤더가 둘이 되어
    // 브라우저가 전부 막는다(실측: 앱을 http로 띄운 뒤 타일·wasm 요청이 전부 net::ERR_FAILED).
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        const headers = details.responseHeaders || {};
        const has = Object.keys(headers).some(k => k.toLowerCase() === 'access-control-allow-origin');
        if (has) return callback({});
        callback({ responseHeaders: { ...headers, 'Access-Control-Allow-Origin': ['*'] } });
    });
    // 자동 업데이트 체크 (프로덕션 환경에서만)
    if (app.isPackaged) {
        autoUpdater.checkForUpdatesAndNotify();
    }

// 앱 활성화 시 처리 (macOS)
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0)
            createWindow(); // 창이 없을 경우 새 창 생성
    });
});

// 자동 업데이트 이벤트 처리
autoUpdater.on('checking-for-update', () => {
    console.log('업데이트 확인 중...');
});

autoUpdater.on('update-available', (info) => {
    console.log('업데이트가 있습니다:', info.version);
});

autoUpdater.on('update-not-available', () => {
    console.log('최신 버전입니다.');
});

autoUpdater.on('download-progress', (progressObj) => {
    console.log(`다운로드 중: ${Math.round(progressObj.percent)}%`);
});

autoUpdater.on('update-downloaded', (info) => {
    dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: '업데이트 완료',
        message: `새 버전(${info.version})이 다운로드되었습니다. 앱을 재시작하면 업데이트가 적용됩니다.`,
        buttons: ['지금 재시작', '나중에']
    }).then((result) => {
        if (result.response === 0) {
            autoUpdater.quitAndInstall();
        }
    });
});

autoUpdater.on('error', (err) => {
    console.error('업데이트 오류:', err);
});

// 모든 창이 닫혔을 때의 처리
app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit(); // macOS가 아닌 경우 앱 종료
});


// 창 포커스 요청 처리 (동기 방식)
ipcMain.handle('focus-window', async () => {
    if (!mainWindow) return false;

    if (mainWindow.isMinimized()) mainWindow.restore();

    mainWindow.setAlwaysOnTop(true);
    mainWindow.show();
    mainWindow.moveTop();
    mainWindow.blur();
    mainWindow.focus();
    mainWindow.webContents.focus();
    mainWindow.setAlwaysOnTop(false);

    return true;
});

ipcMain.handle('get-app-version', () => {
    return app.getVersion();
});

// 로컬 파일을 HTTP URL로 변환 (디렉토리 구조 유지하여 텍스처 상대경로 해결)
// ============ XDWorld 공식 배포(GitHub) ============
//
// github.com/EgisCorp/XDWorld 의 `Release/<버전>/`에 engine(XDWorldEM.js/.wasm)과 worker(XDWorldWorker.js/.wasm)가
// 세트로 올라온다. 공식 README 경고: "2.29.3 버전에서 worker 파일이 업데이트되었습니다 … 엔진과 같이 배포된 파일로 교체".
// 실측으로도 워커 wasm이 2.30.0은 1,290,055B, 2.30.1은 1,301,641B로 다르다 → 엔진과 워커는 항상 같은 버전을 쓴다.
// CDN(cdn.xdworld.kr/<버전>/)의 엔진 파일은 Release의 것과 동일(254,211B 확인)하므로 엔진은 CDN에서, 워커는 GitHub raw에서 받는다.
const XD_REPO_API = 'https://api.github.com/repos/EgisCorp/XDWorld/contents/Release';
const XD_REPO_RAW = 'https://raw.githubusercontent.com/EgisCorp/XDWorld/main';
const XD_FALLBACK_RELEASES = ['2.30.1', '2.30.0'];   // 목록을 못 받을 때(오프라인 등) 쓸 값
let releaseCache = null;

/** 공식 배포 버전 목록(최신순). 실패하면 폴백 목록. */
ipcMain.handle('list-engine-releases', async () => {
    if (releaseCache) return releaseCache;
    try {
        const r = await net.fetch(XD_REPO_API, { headers: { 'User-Agent': 'XDViewer', 'Accept': 'application/vnd.github+json' } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const list = (await r.json())
            .filter(e => e.type === 'dir' && /^\d+\.\d+\.\d+$/.test(e.name))
            .map(e => e.name)
            .sort((a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]; });
        if (!list.length) throw new Error('버전 폴더가 없습니다');
        releaseCache = { versions: list, source: 'github' };
    } catch (e) {
        console.warn(`[release] 목록을 받지 못해 기본값 사용: ${e.message}`);
        releaseCache = { versions: XD_FALLBACK_RELEASES, source: 'fallback', error: e.message };
    }
    return releaseCache;
});

// ============ XDWorld 워커 (엔진 버전과 짝을 맞춘다) ============
//
// 워커(XDWorldWorker.js + .wasm)는 CDN에 없고(전 버전 404) 사이트마다 사본을 둔다. 빌드도 버전마다 다르다
// (샌드박스 stable용 wasm 1.29MB vs 저장소 번들 0.2MB 실측). 엔진이 `new Worker(url)`로 만들기 때문에
// http로는 못 주고 file: 경로여야 한다 → 버전별 워커를 받아 userData에 캐시하고 그 절대 경로를 넘긴다.
//
// 찾는 순서: 앱 폴더 `worker/<버전>/` → userData 캐시 → 원격 URL(`{version}` 치환) → 번들 `worker/`
const WORKER_FILES = ['XDWorldWorker.js', 'XDWorldWorker.wasm'];
const workerCacheDir = (version) => path.join(app.getPath('userData'), 'workers', version);
const hasWorker = (dir) => WORKER_FILES.every(f => { try { return fs.statSync(path.join(dir, f)).size > 0; } catch (_) { return false; } });
// 페이지가 http로 뜨므로 워커도 같은 출처(로컬 서버)에서 받는다 — file: 워커는 차단된다.
const workerFileUrl = (dir) => workerHttpUrl(dir);

async function downloadWorker(version, urlTemplate) {
    const dir = workerCacheDir(version);
    const tmp = dir + '.tmp';
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const name of WORKER_FILES) {
        const url = urlTemplate.replace(/\{version\}/g, version).replace(/XDWorldWorker\.js$/, name);
        // Chromium 네트워크 스택(net.fetch)을 쓴다: Node fetch는 중간 인증서가 빠진 사이트에서
        // UNABLE_TO_VERIFY_LEAF_SIGNATURE로 실패하지만(샌드박스 실측) 브라우저는 AIA로 받아와 통과한다.
        const r = await net.fetch(url, { headers: { 'User-Agent': 'XDViewer' } });
        if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < 1000) throw new Error(`${name}: 응답이 너무 작습니다(${buf.length}B)`);
        fs.writeFileSync(path.join(tmp, name), buf);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    return dir;
}

// 선택한 엔진 버전에 맞는 워커 경로를 돌려준다. { path, source, version, error? }
ipcMain.handle('ensure-worker', async (event, version, urlTemplate) => {
    const bundled = path.join(__dirname, 'worker');
    const local = path.join(bundled, String(version));
    if (hasWorker(local)) return { path: workerFileUrl(local), source: 'local', version };

    // ktx2 워커: 건물 파사드 텍스처(ktx2)는 워커가 푼다. 공식 배포 워커에는 아직 그 디코더가 없어
    // 건물이 흰 덩어리로 나온다 → 앱에 넣어 둔 최신 빌드(worker/ktx2)를 버전별 워커보다 먼저 쓴다.
    const ktx2 = path.join(bundled, 'ktx2');
    if (hasWorker(ktx2)) return { path: workerFileUrl(ktx2), source: 'ktx2', version };

    const cached = workerCacheDir(version);
    if (hasWorker(cached)) return { path: workerFileUrl(cached), source: 'cache', version };

    if (urlTemplate) {
        try {
            const dir = await downloadWorker(version, urlTemplate);
            console.log(`[worker] ${version} 내려받음 -> ${dir}`);
            return { path: workerFileUrl(dir), source: 'remote', version };
        } catch (e) {
            console.warn(`[worker] ${version} 내려받기 실패: ${e.message}`);
            return { path: './worker/XDWorldWorker.js', source: 'bundled', version, error: e.message };
        }
    }
    return { path: './worker/XDWorldWorker.js', source: 'bundled', version };
});

// 캐시된 워커 버전 목록 / 캐시 비우기 (설정 패널 표시용)
ipcMain.handle('list-cached-workers', () => {
    const root = path.join(app.getPath('userData'), 'workers');
    try { return fs.readdirSync(root).filter(v => hasWorker(path.join(root, v))); } catch (_) { return []; }
});
ipcMain.handle('clear-worker-cache', () => {
    const root = path.join(app.getPath('userData'), 'workers');
    try { fs.rmSync(root, { recursive: true, force: true }); return true; } catch (_) { return false; }
});

// 전체화면 토글 (오른쪽 아래 버튼 / F11)
ipcMain.handle('toggle-fullscreen', () => {
    if (!mainWindow) return false;
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return next;
});
ipcMain.handle('is-fullscreen', () => !!(mainWindow && mainWindow.isFullScreen()));

// 렌더러가 엔진 초기화(동기) 시점에 로컬 서버 포트를 알아야 해서 sendSync
ipcMain.on('get-local-server-port', (event) => { event.returnValue = localFileServerPort; });

// 3D Tiles 폴더 등록(동기): 같은 폴더는 같은 id를 돌려준다
const tilesetRoots = new Map();     // id → 폴더 절대경로
let tilesetRootSeq = 0;
ipcMain.on('register-tileset-root', (event, dir) => {
    try {
        const abs = path.resolve(dir);
        for (const [id, d] of tilesetRoots) {
            if (d === abs) return (event.returnValue = { id, port: localFileServerPort });
        }
        const id = ++tilesetRootSeq;
        tilesetRoots.set(id, abs);
        event.returnValue = { id, port: localFileServerPort };
    } catch (e) {
        event.returnValue = { error: e.message };
    }
});

ipcMain.handle('get-local-file-url', async (event, filePath) => {
    await ensureLocalFileServer();
    // 경로의 각 세그먼트를 개별 인코딩하여 디렉토리 구조 유지
    const segments = filePath.replace(/\\/g, '/').split('/');
    const encodedPath = segments.map(s => encodeURIComponent(s)).join('/');
    return `http://127.0.0.1:${localFileServerPort}/${encodedPath}`;
});

/**
 * 영상 소스를 등록하고, 엔진에 넘길 layerPath(로컬 HTTP URL)를 돌려준다.
 * 타일은 요청이 올 때마다 생성되므로 사전 변환이 없다.
 *   kind 'xdjpg'  : XDWorld 배치의 jpg 타일 -> png 변환
 *   kind 'xddds'  : XDWorld 배치의 dds 타일 -> png 변환(DXT1/3/5·무압축)
 *   kind 'xdktx2' : XDWorld 배치의 ktx2 타일 -> png 변환(Basis ETC1S)
 *   kind 'cog'    : GeoTIFF(COG) 한 장 -> 요청 단위로 잘라 png (proj4로 재투영)
 *   kind 'cesium' : EPSG:3857 피라미드 -> EPSG:4326 재투영
 */
ipcMain.handle('register-image-source', async (event, opts) => {
    await ensureLocalFileServer();
    const id = ++imageSourceSeq;

    const src = {
        kind: opts.kind,
        srcDir: opts.srcDir ? path.normalize(opts.srcDir) : null,
        scheme: opts.scheme,
        ext: opts.ext,
        srcMaxLv: opts.srcMaxLv,
        cache: new Map()      // 출력 png 캐시
    };
    let info = null;
    if (opts.kind === 'cog') {
        if (!opts.file || !fs.existsSync(opts.file)) return { error: '파일을 찾을 수 없습니다: ' + opts.file };
        try { src.cog = await openCog(path.normalize(opts.file)); }
        catch (e) { console.warn(`[register-image-source] ${opts.file}: ${e.message}`); return { error: e.message }; }
        info = src.cog.info;
        if (!info.tiled || info.overviews === 0) {
            console.warn(`[cog] ${path.basename(opts.file)}: 내부 타일/오버뷰가 없어 줌아웃이 느립니다(COG 변환 권장)`);
        }
    } else if (opts.kind === 'cesium') {
        src.getSrc = makeTileCache(src.srcDir, src.scheme, src.ext);
    } else if (opts.kind === 'demdir') {
        // 폴더 DEM도 서버를 거치게 해 배율(수직 과장)·합성이 되도록
        if (!opts.srcDir || !fs.existsSync(opts.srcDir)) return { error: '폴더를 찾을 수 없습니다: ' + opts.srcDir };
        src.db = openDemDir(src.srcDir);
        if (Number.isFinite(Number(opts.maxLevel))) src.db.info.maxL = Number(opts.maxLevel); // layer.meta level.max
        if (Array.isArray(opts.bounds) && opts.bounds.length === 4) src.db.info.bounds = opts.bounds.map(Number);
        info = src.db.info;
    } else if (opts.kind === 'demcolor') {
        // DEM 소스에서 색상 영상 타일을 만드는 영상 소스
        const dem = imageSources.get(Number(opts.demSourceId));
        if (!dem || !dem.db || dem.db.info.kind !== 'terrain') return { error: 'DEM 소스를 찾을 수 없습니다: ' + opts.demSourceId };
        src.demSourceId = Number(opts.demSourceId);
        src.ramp = opts.ramp;                 // { min, max, colors: [[r,g,b]…], alpha }
        src.hillshade = Number(opts.hillshade) || 0;
        info = { kind: 'imagery', bounds: opts.bounds || dem.db.info.bounds, minL: opts.minL, maxL: opts.maxL };
    } else if (opts.kind === 'sqlite' || opts.kind === 'pmtiles') {
        // 열기 실패(지형/미지원 격자/스키마)는 예외 대신 error 문자열로 돌려 렌더러가 안내한다
        try {
            src.db = (opts.kind === 'pmtiles' ? openPmTiles : openTileDb)(path.normalize(opts.file));
        } catch (e) {
            console.warn(`[register-image-source] ${opts.file}: ${e.message}`);
            return { error: e.message };
        }
        info = src.db.info;
    }
    imageSources.set(id, src);

    const route = info && info.kind === 'terrain' ? '__xddem__' : '__xdimg__';
    const url = `http://127.0.0.1:${localFileServerPort}/${route}/${id}`;
    if (process.env.XDREQ_DEBUG) console.log(`[register-image-source] id=${id} kind=${opts.kind} -> ${url}`);
    return { id, url, levels: opts.kind === 'cesium' ? xdLevelsForSource(opts.srcMaxLv) : null, info };
});

// 모든 타일 소스 캐시 비우기 (새로고침 버튼: 엔진 XDEPlanetRefresh 전에 호출해 현재 설정으로 타일을 다시 만들게)
ipcMain.handle('clear-tile-caches', () => {
    let n = 0;
    for (const src of imageSources.values()) { n += src.cache.size; src.cache.clear(); }
    return n;
});

// 지형 메시 업샘플 레벨 수 (0 = 끔). 지형 소스 캐시를 비우고, 렌더러가 XDEPlanetRefresh로 다시 받는다
ipcMain.handle('set-dem-upsample', (event, levels) => {
    demUpsampleLevels = Math.max(0, Math.min(6, parseInt(levels, 10) || 0));
    for (const src of imageSources.values()) if (src.db && src.db.info.kind === 'terrain') src.cache.clear();
    return demUpsampleLevels;
});

// 색상 영상 소스의 램프/힐셰이드 갱신 (타일은 렌더러가 레이어를 다시 만들어 다시 받는다)
ipcMain.handle('update-dem-color', (event, id, opts) => {
    const src = imageSources.get(id);
    if (!src || src.kind !== 'demcolor') return false;
    if (opts.ramp) src.ramp = opts.ramp;
    if (opts.hillshade !== undefined) src.hillshade = Number(opts.hillshade) || 0;
    src.cache.clear();
    return true;
});

// 기본 VWorld 지형 배율 (프록시 응답에 곱함). 렌더러가 XDEPlanetRefresh로 다시 받는다
let baseDemScale = 1;
ipcMain.handle('set-base-dem-scale', (event, scale) => { baseDemScale = Number(scale) || 1; return baseDemScale; });

// 배경 지형 서버(렌더러가 초기화 전에 알려준다). 기본은 basemap 5m DEM.
let baseTerrain = { url: 'https://basemap.egiscloud.com', encoding: false, maxLevel: 13 };
const BASE_NG = Buffer.from('NG');   // 서버가 없는 레벨에 주는 답과 같은 본문(2바이트)
let baseNgServed = 0;                // 서버 대신 돌려준 횟수(검증용)
ipcMain.on('set-base-terrain', (event, cfg) => {
    if (cfg && typeof cfg.url === 'string') baseTerrain = { url: cfg.url, encoding: !!cfg.encoding, maxLevel: Number.isFinite(cfg.maxLevel) ? cfg.maxLevel : 13 };
    event.returnValue = baseTerrain;
});

// 지형 소스의 높이 배율. 캐시(합성 타일 포함)는 원본 기준이라 응답 시점에 곱하므로 비우기만 한다
ipcMain.handle('set-dem-scale', (event, id, scale) => {
    const src = imageSources.get(id);
    if (!src || !src.db || src.db.info.kind !== 'terrain') return false;
    src.demScale = Number(scale) || 1;
    return true;
});

ipcMain.handle('unregister-image-source', (event, id) => {
    const src = imageSources.get(id);
    if (src && src.db) src.db.close();
    return imageSources.delete(id);
});

// URL 텍스트 받기. 렌더러는 file:// 출처라 원격 서버가 CORS 헤더를 안 주면 fetch가 막히므로 메인에서 받는다.
ipcMain.handle('fetch-text', async (event, url) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('http(s) URL만 받을 수 있습니다');
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return await res.text();
});

ipcMain.handle('read-geojson', async (event, filePath) => {
    return await fs.promises.readFile(filePath, 'utf-8');
});

ipcMain.handle('read-meta', async (event, filePath) => {
    const fileBuffer = await fs.promises.readFile(filePath);
    const detected = jschardet.detect(fileBuffer);

    if (detected.encoding === 'EUC-KR') {
        return iconv.decode(fileBuffer, 'EUC-KR');
    } else {
        return fileBuffer.toString(detected.encoding);
    }
});
