// 벡터타일 렌더 코어 (공유 ESM 모듈).
//
// **렌더 워커(vector-tile-worker.js)와 서비스워커(vector-tile-sw.js)가 같이 import 한다.**
// 예전에는 스타일 해석기(applyStyle/numAt/colorAt/matchFilter)와 drawLayers 가 두 파일에
// 복사되어 있었고 "한쪽만 고치면 폴백일 때 렌더가 달라진다"는 경고 주석으로 버텼다 —
// 이 모듈로 합치면서 그 이중 유지보수가 사라졌다. SW 폴백도 워커와 완전히 같은 파이프라인
// (디코딩 캐시 + 클리핑 + 데시메이션 + 공유 팔레트 bmp8)으로 그린다.
//
// 여기에는 **컨텍스트 의존이 없다**: fetch(스타일 로드)와 OffscreenCanvas 만 쓰므로
// 전용 워커와 SW 어느 쪽에서도 동작한다. 포트/메시지/캐시 같은 배선은 각자의 파일에 있다.
//
// 상태는 모듈 전역이다(스타일, 팔레트, 디코딩 캐시). import 하는 쪽마다 자기 컨텍스트에
// 한 벌씩 생기므로 서로 간섭하지 않는다 — 단 스타일/건물 플래그는 컨텍스트마다 따로
// 넣어 줘야 한다(워커는 페이지가, SW는 페이지의 sendVectorState 가 보낸다).
//
// 시작할 때 기본 style.json 을 스스로 읽는다(styleReady) — 페이지가 아직 아무 스타일도
// 안 골랐어도 초기 화면이 비지 않는다.

import Pbf from "./vendor/pbf.js";
import { VectorTile } from "./vendor/vector-tile.js";
// iyeti78_260922 원본 pbf 영속 캐시 — POI 워커(overlay-worker.js)도 같은 모듈을 import 해
// **같은 Cache API 저장소**를 공유한다(중복 다운로드 제거).
import { pbfCacheGet, pbfCachePut, PBF_QUERY } from "./pbf-cache.js";

// 타일 URL은 여기 없다 — 소스 pbf 는 SW(vector-tile-sw.js 의 fetchTileBuffer)가 받아서 넘겨준다.
// 오버줌으로 여러 화면 타일이 같은 부모 pbf 를 공유하므로 중복 제거를 한곳에서 해야 한다.
const VECTOR_MAXZOOM = 14;
// 렌더 해상도. 9/1 에 256→512(슈퍼샘플)로 올렸다가 **2026-09-02 에 256 으로 되돌렸다**(실기:
// "요즘 버벅인다" → "256을 디폴트로"). 512 는 같은 z 에서 픽셀 2배 + 상대 선폭 절반이라 도로가
// OSM 처럼 갈라져 보이지만, 픽셀이 4배라 draw·BMP 인코딩·엔진 디코딩이 모두 4배다.
// `?tile=512` 로 다시 켤 수 있다(setTileSize).
let TILE = 256;
export function setTileSize(n) {
	n = (n === 512) ? 512 : 256;
	if (n === TILE) { return; }
	TILE = n;
	// 크기에 묶인 캐시 캔버스를 버린다(다음 사용에서 새 크기로 다시 만든다)
	fillScratch = null; fillScratchCtx = null;
	maskCanvas = null; maskCtx = null;
	emptyMask = null;
}

// 한 경로에 담을 정점 상한. 캔버스 경로는 커질수록 lineTo 가 초선형으로 비싸진다
// (계측: 1,500정점 0.13µs/점, 21,000정점 1.2µs/점, 66,000정점 4.1µs/점).
// 레이어 전체를 한 경로에 담으면 그 꼬리에 걸린다 → 이 값마다 끊어서 칠한다.
// 너무 작으면 fill/stroke 호출이 늘어 원래 문제로 돌아가므로 수천 단위가 적당하다.
// ?maxpath=N 으로 런타임에 바꾼다(결정적 실험용): 상한을 확 낮췄는데도 꼬리가 안 줄면
// 원인은 경로 크기가 아니라 정점 수 자체다.
let MAX_PATH_VERTS = 4000;
export function setMaxPathVerts(n) { MAX_PATH_VERTS = n; }

// ---- 타일 경계 클리핑 ---------------------------------------------------------------
//
// 바운딩 박스 컬링은 "피처 **전체**가 타일 밖"인 경우만 걸러낸다. 그래서 해안선·행정경계·큰 수계처럼
// **한 피처가 타일을 가로지르며 정점을 10만 개 갖는** 경우엔 아무 일도 하지 못한다.
// 계측이 그 하나를 지목했다: 타일 정점 65,731개 중 55,276개(84%)가 피처 **하나**의 것이었고,
// 그 타일의 draw 는 250ms 였다. MAX_PATH_VERTS 상한도 소용없다 — 상한은 구멍 뚫린 폴리곤을
// 쪼개지 않으려고 피처 경계에서만 끊는데, 문제의 피처가 바로 그 쪼갤 수 없는 하나다.
//
// 그래서 경로에 넣기 **전에** 좌표를 타일 사각형으로 자른다. 오버줌에서 정점의 97%가 타일 밖이므로
// (z16 계측: 41,460정점 중 안쪽은 1,101개) 잘라내면 경로 자체가 작아진다.
const CLIP_MIN_VERTS = 256;		// 이보다 작은 링은 자르는 비용이 그냥 그리는 비용보다 크다
let clipBufA = new Float64Array(8192);
let clipBufB = new Float64Array(8192);
function ensureClipBuf(need) {
	if (clipBufA.length >= need) { return; }
	let n = clipBufA.length;
	while (n < need) { n <<= 1; }
	clipBufA = new Float64Array(n);
	clipBufB = new Float64Array(n);
}

// Sutherland–Hodgman 의 한 변. side: 0=x>=v, 1=x<=v, 2=y>=v, 3=y<=v.
// 자르는 도형이 볼록(사각형)이라 링 하나는 링 하나로 남는다. 경계를 따라가는 변이 생기지만
// **채우기 결과는 정확하다**. 구멍 링도 회전 방향이 보존되므로 nonzero 규칙에서 그대로 구멍이다.
// 버퍼가 모자라면 -1 — 호출자가 키워 재시도하거나 포기하고 원본으로 그린다.
function clipEdge(src, n, dst, side, v, cap) {
	let m = 0;
	let px = src[(n - 1) * 2], py = src[(n - 1) * 2 + 1];
	let pin = (side === 0) ? (px >= v) : (side === 1) ? (px <= v) : (side === 2) ? (py >= v) : (py <= v);
	for (let i = 0; i < n; i++) {
		let cx = src[i * 2], cy = src[i * 2 + 1];
		let cin = (side === 0) ? (cx >= v) : (side === 1) ? (cx <= v) : (side === 2) ? (cy >= v) : (cy <= v);
		if (cin !== pin) {
			if (m >= cap) { return -1; }
			if (side < 2) { let t = (v - px) / (cx - px); dst[m * 2] = v; dst[m * 2 + 1] = py + (cy - py) * t; }
			else { let t = (v - py) / (cy - py); dst[m * 2] = px + (cx - px) * t; dst[m * 2 + 1] = v; }
			m++;
		}
		if (cin) {
			if (m >= cap) { return -1; }
			dst[m * 2] = cx; dst[m * 2 + 1] = cy; m++;
		}
		px = cx; py = cy; pin = cin;
	}
	return m;
}

// 링 하나를 사각형으로 자른다. 결과는 clipBufA 에 (x,y) 쌍으로, 반환값은 정점 수.
// -1 이면 버퍼가 모자라 포기한 것(호출자가 원본을 그린다).
function clipRingToRect(coords, start, end, x0, y0, x1, y1) {
	let n = end - start;
	let cap = n + 64;
	for (let attempt = 0; attempt < 3; attempt++) {
		ensureClipBuf(cap * 2);
		let a = clipBufA, b = clipBufB;
		for (let i = 0; i < n; i++) {
			a[i * 2] = coords[(start + i) * 2];
			a[i * 2 + 1] = coords[(start + i) * 2 + 1];
		}
		// 넷 중 하나라도 0 이면(= 그 반평면 밖) 뒤는 건너뛴다. -1(버퍼 부족)도 그대로 흘러내려온다.
		let c = clipEdge(a, n, b, 0, x0, cap);
		if (c > 0) { c = clipEdge(b, c, a, 1, x1, cap); }
		if (c > 0) { c = clipEdge(a, c, b, 2, y0, cap); }
		if (c > 0) { c = clipEdge(b, c, a, 3, y1, cap); }
		if (c === 0) { return 0; }			// 이 사각형에 안 걸친다
		if (c > 0) { return c; }			// 결과는 clipBufA 에 있다(변 4개 = 짝수 번 교대)
		cap *= 2;							// 넘쳤다 → 키워서 다시
	}
	return -1;								// 세 번 키워도 안 되면 포기 — 호출자가 원본으로 그린다
}

// ---- 픽셀 격자 데시메이션 -------------------------------------------------------------
//
// 클리핑은 **원본 줌(z<=14)에서는 아무 일도 하지 않는다** — 그때는 클립 사각형이 소스 extent
// 전체(0~4096)와 같아서 자를 바깥이 없다. 그런데 꼬리 타일은 바로 그 원본 줌이었다:
// 한 피처가 정점 104,796개인데 전부 256픽셀 안에 들어간다(z14 에서 소스 1픽셀 = 16단위).
// **정점 대부분이 같은 픽셀에 겹쳐 찍히므로 화면에 아무 기여도 하지 않는다.**
// 그래서 화면좌표로 옮긴 뒤 직전에 남긴 점과 같은 자리면 버린다. 오차는 항상 tol 이하다
// (직전 "남긴" 점과 비교하므로 누적되지 않는다).
// 오버줌에서는 반대로 k 가 커서(z18이면 1픽셀=1단위) 거의 안 걸러진다 — 그쪽은 클리핑이 담당한다.
// 두 레버는 서로 겹치지 않고 상보적이다.
const DECIM_TOL = 0.4;					// 화면 픽셀

// 좌표열을 화면좌표로 옮겨 경로에 넣는다. 반환은 실제로 넣은 정점 수.
//
// **중복점 세 종류를 각각 다르게 버린다.**
//  (1) 원본에 그대로 있는 연속 같은 좌표 — MVT 지오메트리에 실제로 들어 있다. 무조건 버린다.
//  (2) 링을 닫으려고 첫 점을 끝에 한 번 더 넣은 것 — closePath() 가 하는 일이라 불필요하다.
//  (3) 화면에서 같은 자리에 찍히는 점 — 데시메이션(위 참고).
// 링에는 "마지막 점은 남긴다" 규칙을 쓰지 않는다. closePath() 가 어차피 시작점으로 되돌리므로
// 남길 이유가 없고, 오히려 직전 점 바로 옆에 겹치는 점을 하나씩 만들어낸다. 선은 반대로
// 끝점이 곧 선의 끝이라 남겨야 한다.
function emitPath(ctx, coords, start, end, k, ox, oy, close) {
	// (2) 링 끝에 붙은 시작점 반복을 떼어낸다.
	if (close) {
		while (end - start > 1
			&& coords[(end - 1) * 2] === coords[start * 2]
			&& coords[(end - 1) * 2 + 1] === coords[start * 2 + 1]) { end--; }
	}
	let last = end - 1;
	let lx = 0, ly = 0, m = 0;
	let psx = 0, psy = 0;
	for (let p = start; p < end; p++) {
		let sx = coords[p * 2], sy = coords[p * 2 + 1];
		if (p > start && sx === psx && sy === psy) { continue; }	// (1)
		psx = sx; psy = sy;
		let px = sx * k - ox, py = sy * k - oy;
		if (m === 0) { ctx.moveTo(px, py); lx = px; ly = py; m = 1; continue; }
		let dx = px - lx, dy = py - ly;
		if (dx < DECIM_TOL && dx > -DECIM_TOL && dy < DECIM_TOL && dy > -DECIM_TOL) {	// (3)
			if (close || p !== last) { continue; }
			if (dx === 0 && dy === 0) { continue; }		// 선이라도 완전히 겹치면 무의미
		}
		ctx.lineTo(px, py); lx = px; ly = py; m++;
	}
	if (close && m > 0) { ctx.closePath(); }
	return m;
}

// 폴리곤 링을 잘라 경로에 넣는다. 반환은 실제로 넣은 정점 수(-1 = 클리핑 실패, 호출자가 원본으로).
function emitClippedRing(ctx, coords, start, end, k, ox, oy, x0, y0, x1, y1) {
	let cnt = clipRingToRect(coords, start, end, x0, y0, x1, y1);
	if (cnt < 0) { return -1; }				// 클리핑 포기 → 호출자가 원본으로 그린다
	if (cnt === 0) { return 0; }			// 이 타일에 안 걸친다
	return emitPath(ctx, clipBufA, 0, cnt, k, ox, oy, true);
}

// 라인은 채우기가 아니라 그리기라 사각형으로 "닫아" 자를 수 없다(닫으면 없던 선이 생긴다).
// 대신 **양 끝점이 같은 바깥쪽 반평면에 있는 선분은 확실히 안 보이므로** 경로에서 빼고 그 자리에서
// 서브패스를 끊는다. 교점 계산이 없어 싸고, 버리는 선분이 보일 일이 없어 화면이 달라지지 않는다.
// 데시메이션(위 참고)도 여기서 함께 한다 — 남긴 점과 같은 픽셀이면 lineTo 를 생략한다.
function emitClippedLine(ctx, coords, start, end, k, ox, oy, x0, y0, x1, y1) {
	let emitted = 0, pen = false;
	let lx = 0, ly = 0;
	let ax = coords[start * 2], ay = coords[start * 2 + 1];
	for (let p = start + 1; p < end; p++) {
		let bx = coords[p * 2], by = coords[p * 2 + 1];
		if ((ax < x0 && bx < x0) || (ax > x1 && bx > x1) || (ay < y0 && by < y0) || (ay > y1 && by > y1)) {
			pen = false;
		} else {
			if (!pen) {
				lx = ax * k - ox; ly = ay * k - oy;
				ctx.moveTo(lx, ly); emitted++; pen = true;
			}
			let px = bx * k - ox, py = by * k - oy;
			let dx = px - lx, dy = py - ly;
			// 마지막 점은 선이 끊겨 보이지 않도록 남긴다(선은 끝점이 곧 선의 끝이다).
			// 다만 완전히 겹치는 점은 끝점이라도 무의미하다.
			if ((dx !== 0 || dy !== 0)
				&& (p === end - 1 || dx >= DECIM_TOL || dx <= -DECIM_TOL || dy >= DECIM_TOL || dy <= -DECIM_TOL)) {
				ctx.lineTo(px, py); lx = px; ly = py; emitted++;
			}
		}
		ax = bx; ay = by;
	}
	return emitted;
}

let styleLayers = [];			// fill/line 레이어(스타일 순서 보존, 건물은 _building 플래그)
let backgroundPaint = null;
let drawBuildings = true;	// 건물 풋프린트 항상 그림(index.html 의 setVectorBuildings 가 정한다)
export function setDrawBuildings(v) { drawBuildings = !!v; }

// ---- 스타일 (maplibre 레거시 서브셋 해석기) ----------------------------------------

let hillshade = false;					// 페이지가 켠다(setHillshade)
let hillshadeSpec = null;				// 스타일의 hillshade 레이어 paint(있으면 그 사양을 따른다)
let hillshadeAt = 0;					// 음영을 합성할 레이어 인덱스 — findHillshadeCut() 이 정한다
// 색 파서는 팔레트 코드의 parseColor 를 그대로 쓴다(아래 정의) — 같은 일을 두 번 만들지 않는다.
let hillshadeStrength = 0.55;			// 0=없음 1=강함
export function setHillshade(on, strength) {
	hillshade = !!on;
	if (typeof strength === "number") { hillshadeStrength = Math.max(0, Math.min(1, strength)); }
}

export function applyStyle(s) {
	// iyeti78_260922 캐시 키의 스타일 성분을 여기서 갱신한다(아래 renderCacheKey).
	// **레이어 수를 섞는다** — 파생 스타일이 내부 name 을 그대로 물려받았을 수 있어(그레이 등)
	// 이름만으로는 다른 스타일의 캐시를 잘못 맞출 수 있다(vector-tile-sw.js 의 옛 주석 그대로).
	{
		let ls = (s && s.layers) || [];
		g_styleKey = encodeURIComponent(((s && s.name) || "noname") + "-" + ls.length);
	}
	// 역사 바닥 칠은 **스타일이 켠다**(metadata['station-fill']) — 플래그를 따로 배선하면
	// SW·워커 핸드셰이크가 하나 더 늘고, 어긋나는 순간 잘못된 타일이 캐시에 박힌다.
	styleMeta = (s && s.metadata) || null;
	try { setStationFill(!!(styleMeta && styleMeta["station-fill"])); } catch (e) {}
	try { setCycleRoutes(!!(styleMeta && styleMeta["cycle-routes"])); } catch (e) {}
	try { setHikingRoutes(!!(styleMeta && styleMeta["hiking-routes"])); } catch (e) {}
	let layers = (s && s.layers) || [];
	backgroundPaint = null;
	styleLayers = [];
	hillshadeSpec = null;
	hillshadeAt = 0;
	for (let l of layers) {
		if (l.type === "symbol") { continue; }	// 라벨은 POI 오버레이 담당
		// **음영은 스타일이 정한다.** MapLibre 의 hillshade 레이어(raster-dem 소스)는 우리가 그릴 수
		// 없지만, 그 **페인트 사양은 쓸 수 있다** — 광원 방향·과장·그림자/하이라이트 색을 그대로 받아
		// DEM 합성에 넘긴다(applyHillshade). Stamen Terrain 실측값: 그림자 hsl(115,0%,25%),
		// 하이라이트/악센트 투명, 과장 0.6, 광원 300°. 하이라이트가 투명이라 **어두워지기만 한다**.
		if (l.type === "hillshade") {
			hillshadeSpec = l.paint || {};		// 색·광원만 받는다. **자리는 우리가 정한다**(아래 참고)
			continue;
		}
		// 건물은 **원래 스타일 순서 자리에** 플래그만 달아 둔다(vector-tile-sw.js 같은 수정과 동일).
		// 예전 2패스(도로 위 덧그림)는 건물이 도로 casing/이면도로를 덮어 접합부가 끊겨 보였다.
		// 건물 판단은 타입이 아니라 소스레이어로 — style.json 만 fill-extrusion 이고
		// positron/osm-bright 등은 평범한 fill 이라, 타입만 보면 그 스타일들을 놓친다.
		if (l.type === "fill-extrusion" || l["source-layer"] === "building") { l._building = true; }
		if (l.type === "background") { backgroundPaint = l.paint || {}; continue; }
		styleLayers.push(l);
	}
	hillshadeAt = findHillshadeCut();
	terrainMaskLayers = styleLayers.filter(l => l.type === "fill" &&
		(l["source-layer"] === "landcover" || l["source-layer"] === "park"));
	buildSharedPalette();	// 스타일이 바뀌면 공유 팔레트도 다시 유도한다(아래 주석 참고)
}

// **음영은 별도 레이어가 아니다 — 지도 밑에 깔리는 바탕이다**(사용자 지시).
// 한때 스타일의 hillshade 레이어 위치를 그대로 썼고, 그 레이어가 없는 스타일(OSM Basic 등)에서는
// **맨 마지막**에 얹었다 — 그러면 도로·물·라벨까지 같이 어두워진다. 지금은 스타일과 무관하게
// **지도 구조물(물·도로·건물·경계·라벨)이 시작되는 자리 바로 앞**에서 합성한다:
// 배경 → 땅덮개·토지이용 → **음영** → 물·도로·건물 → 라벨. 지형은 땅에만 얹히고 그 위 지도는 선명하다.
// **땅 채움 전부 뒤, 지도 구조물 앞**이 음영 자리다. "첫 구조물 앞"으로 잡았더니 그 뒤에 오는
// 땅 채움(국립공원·모래·빙하 — style.json 은 물 레이어 뒤에 있다)이 음영을 덮어, 확대하면
// 공원 안만 평평해 보였다(실기 지적: "osm 과 hillshade 는 공존해야").
const HS_LAND = ["landcover", "landuse", "park", "landuse_overlay"];
// **음영을 얹을 면은 색이 아니라 레이어로 가른다.** 처음엔 "초록이면 식생"으로 판정했는데
// 회색·Positron·Dark Matter·Fiord·Toner 처럼 **초록이 아닌 스타일에서는 음영이 아예 안 나왔다**
// (실기 지적). 대신 landcover/park 채움 레이어만 별도 캔버스에 그려 **덮인 자리**를 마스크로 쓴다 —
// 색과 무관하고, 도시(landuse)는 빠지므로 "산악 지형 부분만" 이라는 요구도 그대로 유지된다.
// 실측: 모든 로컬 스타일에 landcover/park 채움이 3~9개 있다(없으면 마스크 없이 육지 전체).
let terrainMaskLayers = [];
function findHillshadeCut() {
	let last = -1;
	for (let i = 0; i < styleLayers.length; i++) {
		let sl = styleLayers[i];
		if (sl.type === "fill" && HS_LAND.indexOf(sl["source-layer"]) >= 0) { last = i; }
	}
	return last + 1;		// 땅 채움이 없으면 0 = 배경 바로 위
}

// ---- 256색 공유 팔레트 (스타일에서 결정적으로 유도 — 타일/워커 무관 동일) ---------------
//
// 이력: 고정 RGB332 → 파스텔 뭉개짐. 선착순 등록 → 넘침이 타일마다 달라 옆 타일과 톤 어긋남.
// 타일별 빈도 기반 → 개선됐지만 여전히 타일마다 팔레트가 달라 미세한 차이가 남을 수 있었다.
//
// 최종: **팔레트를 타일 내용이 아니라 스타일에서 유도해 전 타일이 공유한다.**
//  - 배경색(줌 샘플) + 각 fill/line 레이어의 색(줌 샘플) + 반투명 레이어의 배경 합성색을 열거.
//  - 같은 스타일 JSON → 같은 열거 순서 → 모든 워커가 **동일한 팔레트**를 각자 계산한다(동기화 불필요).
//  - 팔레트에 없는 색(AA 경계, 예상 밖 합성)은 최근접으로 가는데, 그 선택도 결정적이라
//    **같은 색은 어느 타일에서든 같은 결과** — 타일 간 불일치가 구조적으로 불가능하다.
//  - 최근접 결과는 palLut에 남겨 타일을 넘어 재사용한다(리셋하지 않는다 — 그래서 일관적이고 싸다).
//
// 색 판별은 각 채널 상위 5비트(RGB555): 같은 버킷 색은 채널당 8/255 이내라 눈으로 구분되지 않는다.
const PAL_MAX = 256;
const palLut = new Int16Array(32768).fill(-1);	// RGB555 키 -> 팔레트 인덱스, -1 = 미계산(최근접으로)
const palR = new Uint8Array(PAL_MAX);
const palG = new Uint8Array(PAL_MAX);
const palB = new Uint8Array(PAL_MAX);
let palCount = 0;
let palOverflow = 0;					// 최근접으로 보낸 버킷 수(진단용, 세션 누적)

// CSS 색 문자열("hsl(...)", "#fff", "rgba(...)") → [r,g,b,a]. 1×1 캔버스로 브라우저 파서를 빌린다.
let _colorParseCtx = null;
function parseColor(css) {
	if (_colorParseCtx == null) { _colorParseCtx = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true }); }
	let c = _colorParseCtx;
	c.clearRect(0, 0, 1, 1);
	c.fillStyle = "#000"; c.fillStyle = css;	// 무효 문자열이면 직전 값이 남는다 → 검정 폴백
	c.fillRect(0, 0, 1, 1);
	let d = c.getImageData(0, 0, 1, 1).data;
	return [d[0], d[1], d[2], d[3] / 255];
}

// 색 등록. 중복 판단이 **두 단계**다:
//  - 정확히 같은 색(24비트)이면 당연히 한 번만.
//  - 그 외에는 RGB555 버킷당 하나 — 스타일 색끼리 미세하게 다른 것을 걸러 낸다.
// 단 **지형 계조(exact=true)는 버킷 규칙을 건너뛴다.** 음영 한 단계가 2~3단위라 555(8단위)
// 버킷에 4단계가 통째로 뭉쳐, 12단계를 등록했는데 팔레트에는 3개만 들어갔다(실측: 팔레트 80색,
// 산지 타일이 회색 판). 렌더러가 같은 값으로 스냅해 찍으므로 조회는 palExact 로 정확히 맞는다.
const palExact = new Map();				// "r,g,b" -> index
function palAdd(r, g, b, exact) {
	if (palCount >= PAL_MAX) { return; }
	let ek = (r << 16) | (g << 8) | b;
	if (palExact.has(ek)) { return; }
	let key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
	if (!exact && palLut[key] >= 0) { return; }		// 같은 버킷은 한 번만
	let i = palCount++;
	palR[i] = r; palG[i] = g; palB[i] = b;
	palExact.set(ek, i);
	if (exact) { palTileKeys.push(ek); }			// 타일 끝나면 되돌린다(palResetTile)
	else if (palLut[key] < 0) { palLut[key] = i; }
}

// 지형 램프는 **타일마다** 다시 만든다 — BMP8 은 파일마다 팔레트를 싣고 다니므로 가능하다.
// (스타일 색 접두 palBaseCount 개는 전 타일 공통이라 이웃 타일과 톤이 어긋나지 않는다.)
let palBaseCount = 0, palTileKeys = [];
function palResetTile() {
	for (let k of palTileKeys) { palExact.delete(k); }
	palTileKeys.length = 0;
	palCount = palBaseCount;
}

// applyStyle 후 호출. 스타일이 만들 수 있는 색을 열거해 팔레트를 고정한다.
const PAL_SAMPLE_ZOOMS = [0, 3, 6, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18];
function buildSharedPalette() {
	palLut.fill(-1);
	palExact.clear();
	palCount = 0;
	palOverflow = 0;

	// 배경색을 제일 먼저 — 화면에서 가장 넓은 색이라 반드시 팔레트에 있어야 한다.
	let bgAt = {};
	for (let z of PAL_SAMPLE_ZOOMS) {
		let css = (backgroundPaint && colorAt(backgroundPaint["background-color"], z)) || "hsl(47,26%,88%)";
		let c = parseColor(css);
		bgAt[z] = c;
		palAdd(c[0], c[1], c[2]);
	}

	// 각 레이어의 색 + (반투명이면) 배경 위 합성색. 열거 순서가 스타일 JSON 순서라 결정적이다.
	let lists = [styleLayers];
	for (let list of lists) {
		for (let sl of list) {
			let paint = sl.paint || {};
			let isLine = (sl.type === "line");
			let colorProp = isLine ? paint["line-color"]
				: (paint["fill-color"] != null ? paint["fill-color"] : paint["fill-extrusion-color"]);
			let opProp = isLine ? paint["line-opacity"]
				: (paint["fill-opacity"] != null ? paint["fill-opacity"] : paint["fill-extrusion-opacity"]);
			if (colorProp == null) { continue; }
			for (let z of PAL_SAMPLE_ZOOMS) {
				if (sl.minzoom != null && z < sl.minzoom) { continue; }
				if (sl.maxzoom != null && z >= sl.maxzoom) { continue; }
				let css = colorAt(colorProp, z);
				if (css == null) { continue; }
				let c = parseColor(css);
				let op = numAt(opProp, z);
				let a = c[3] * ((op == null) ? 1 : op);
				let bg = bgAt[z];
				if (a >= 1) {
					palAdd(c[0], c[1], c[2]);
				} else if (a > 0) {
					// 반투명 → 원색과 "배경 위 합성색" 둘 다. 합성색이 화면의 실제 평면색이다.
					palAdd(c[0], c[1], c[2]);
					palAdd(Math.round(c[0] * a + bg[0] * (1 - a)),
						Math.round(c[1] * a + bg[1] * (1 - a)),
						Math.round(c[2] * a + bg[2] * (1 - a)));
				}
			}
		}
	}

	palBaseCount = palCount;		// 여기까지가 전 타일 공통 접두
}

// ── 지형 계조 ─────────────────────────────────────────────────────────────────
// 음영·고도색조가 만드는 색을 **미리, 그리고 촘촘히** 넣는다. 처음엔 그림자 5단계만 넣었더니
// 산지 타일이 **38색만 쓰고 회색 판으로 계단**이 졌다(실측: 한 타일에서 상위 5색이 픽셀의 85%).
// 그래서 ① 남은 팔레트 예산을 세어 ② 단계 수를 예산에 맞춰 **균등**하게 정하고 ③ 렌더러가
// 그 단계에 **정확히 맞춰** 찍는다(applyHillshade 의 스냅). 디더링은 쓰지 않는다 — 확대하면 보인다.
//
// 조합 = 바탕색(≤4) × 고도띠(무 + 3) 이고, 조합마다 그림자·하이라이트 계단을 건다.
// 바탕색은 **음영보다 먼저 그려지는 레이어**의 채움색이다(그 위에만 음영이 얹힌다).
// 바탕색을 3개로 줄여 **남는 예산을 계조 단계에 몰아준다**(조합 12 → 단계 16). OSM Basic 기준
// 실제 바탕은 배경·주거지·땅덮개 3색이라 손실이 없다.
// 바탕색 후보 상한. **타일에 실제로 있는 색·고도띠만** 등록하므로(아래) 보통 2~4개만 쓴다 —
// 상한을 3으로 뒀더니 국립공원 채움처럼 4번째로 넓은 색이 램프를 못 받아, 음영을 얹어도
// 8비트 인덱싱이 원래 색으로 되돌려 **공원 안만 평평**해 보였다(실기 지적).
const HS_BASES_MAX = 6;

// 그림자·하이라이트 색은 **바탕 밝기에 따라** 고른다. 밝은 지도의 기본값(짙은 남회색 60%)을
// Dark Matter·Fiord 처럼 어두운 바탕에 쓰면 오히려 밝아져 기복이 거꾸로 읽힌다(실기 지적:
// "회색·Bright·Positron·Dark Matter·Fiord·Toner 에서는 안 보인다"). 어두운 바탕에서는
// 검정 그림자 + 흰 하이라이트를 조금 세게 준다. **스타일이 값을 정했으면 그 값을 그대로 쓴다.**
// 램프 등록(buildTerrainRamp)과 픽셀 합성(applyHillshade)이 같은 값을 써야 하므로 여기 한 곳에서만 정한다.
let hsDarkBase = false;
function hsColors(spec) {
	let getp = (k) => (spec[k] != null ? spec[k] : HS_DEFAULT[k]);
	let sh = parseColor(getp("hillshade-shadow-color"));
	let hi = parseColor(getp("hillshade-highlight-color"));
	let specHasHi = (hillshadeSpec && hillshadeSpec["hillshade-highlight-color"] != null);
	if (hsDarkBase && hillshadeSpec == null) {
		sh = [0, 0, 0, 0.55];
		hi = [255, 255, 255, 0.30];
	}
	// **하이라이트가 완전히 투명한 스타일(Stamen Terrain)에는 옅게 넣어 준다.** 사양 그대로면
	// 어두워지기만 해서 능선이 배경과 붙어 보인다 — 흰색 22% 를 바닥값으로.
	if (hi == null || hi[3] < 0.01) { hi = [255, 255, 255, specHasHi ? 0.22 : 0.30]; }
	return { sh: sh, hi: hi };
}
// 높이 그라데이션 — 띠를 늘릴수록 부드럽지만 조합이 늘어 음영 계단이 줄어든다(예산 256색).
// 실측 예산으로 5띠 × 바탕 3 × (1+계단) 이 들어간다.
const HYPSO_BAND_H = [200, 550, 1000, 1700];			// 고도띠 대표 높이(m) — 색은 hypsoColor 가 준다
let hsShadeN = 8, hsHighN = 3, hsMaxS = 0.3, hsMaxH = 0.11;	// applyHillshade 가 스냅할 계단
function buildTerrainRamp(bases, bands) {
	let spec = hillshadeSpec || HS_DEFAULT;
	let getp = (k) => (spec[k] != null ? spec[k] : HS_DEFAULT[k]);
	let cc = hsColors(spec);
	let shC = cc.sh, hiC = cc.hi;
	let exag = numAt(getp("hillshade-exaggeration"), 12);
	if (typeof exag !== "number") { exag = 0.5; }
	exag *= hillshadeStrength;
	hsMaxS = exag * shC[3];
	hsMaxH = exag * hiC[3];

	// 예산을 조합 수로 나눠 계단 수를 정한다. 그림자에 3/4, 하이라이트에 1/4.
	let combos = bases.length * bands.length;
	let budget = PAL_MAX - palBaseCount - 4;
	// 상한 24 → 36 (2026-08-31): 실측 팔레트 등록이 119/256(z13 산지)·93/256(z16)에 그쳐
	// 절반이 놀았다("256색을 잘 활용 못하는 것 아니냐" — 사용자 지적). 남는 예산을 계단 수로
	// 돌리면 음영 계조가 그만큼 부드러워진다. 36이면 조합 5개 기준 등록 ~180+45 로 여유도 남는다.
	let steps = Math.max(4, Math.min(36, Math.floor(budget / combos) - 1));
	hsShadeN = Math.max(3, Math.round(steps * 0.75));
	hsHighN = Math.max(1, steps - hsShadeN);

	if (self.__HS_DEBUG) {
		console.log("[ramp] z" + self.__HS_Z + " lv" + self.__HS_LV + " 평활" + self.__HS_PASS + " 바탕 " + bases.length + " 띠 " + bands.length +
			" → 계단 " + hsShadeN + "+" + hsHighN + " (예산 " + budget + ")");
	}
	for (let base of bases) {
		for (let bi of bands) {
			let m = base;
			if (bi > 0) {
				let hc = hypsoColor(HYPSO_BAND_H[bi - 1]);
				m = [base[0] + (hc[0] - base[0]) * HYPSO_ALPHA,
					base[1] + (hc[1] - base[1]) * HYPSO_ALPHA,
					base[2] + (hc[2] - base[2]) * HYPSO_ALPHA];
			}
			palAdd(Math.round(m[0]), Math.round(m[1]), Math.round(m[2]), true);
			for (let k = 1; k <= hsShadeN; k++) {
				let t = hsMaxS * k / hsShadeN;
				palAdd(Math.round(m[0] + (shC[0] - m[0]) * t), Math.round(m[1] + (shC[1] - m[1]) * t),
					Math.round(m[2] + (shC[2] - m[2]) * t), true);
			}
			for (let k = 1; k <= hsHighN; k++) {
				let t = hsMaxH * k / hsHighN;
				palAdd(Math.round(m[0] + (hiC[0] - m[0]) * t), Math.round(m[1] + (hiC[1] - m[1]) * t),
					Math.round(m[2] + (hiC[2] - m[2]) * t), true);
			}
		}
	}
}

function paletteIndex(r, g, b) {
	// 지형 계조는 렌더러가 등록된 값에 정확히 맞춰 찍는다 → 정확 일치가 먼저다(555 버킷보다 정밀).
	let ei = palExact.get((r << 16) | (g << 8) | b);
	if (ei !== undefined) { return ei; }
	let key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
	let i = palLut[key];
	if (i >= 0) { return i; }

	// 팔레트 밖(AA 경계·예상 밖 합성색) → 가장 가까운 색.
	// **캐시는 공통 접두(palBaseCount)에 든 결과만** 남긴다. 지형 램프 인덱스는 타일마다 색이
	// 달라지므로 캐시하면 다음 타일에서 엉뚱한 색이 나온다 — 실기 증상은 **검정 윤곽선**이었다.
	let best = 0, bestD = Infinity;
	for (let k = 0; k < palCount; k++) {
		let dr = r - palR[k], dg = g - palG[k], db = b - palB[k];
		let d = dr * dr + dg * dg + db * db;
		if (d < bestD) { bestD = d; best = k; if (d === 0) { break; } }
	}
	if (best < palBaseCount) { palLut[key] = best; }
	palOverflow++;
	return best;
}

// index.html VECTOR_STYLES의 "기본"과 같은 파일이어야 한다(현재 Qwant — OSM 스트리트 룩).
// 상대경로는 모듈이 아니라 **가져간 쪽의 전역 스코프** 기준으로 풀린다 — 워커도 SW도
// sandbox 루트에 있으므로 같은 파일이 잡힌다.
export let styleReady = loadStyle("./style/style-qwant.json");
async function loadStyle(url) {
	try {
		applyStyle(await (await fetch(url)).json());
	} catch (e) {
		applyStyle({ layers: [{ type: "background", paint: { "background-color": "hsl(47, 26%, 88%)" } }] });
	}
}

function numAt(v, zoom) {
	if (v == null) { return undefined; }
	if (typeof v === "number") { return v; }
	if (v.stops) {
		let stops = v.stops, base = v.base || 1;
		if (zoom <= stops[0][0]) { return stops[0][1]; }
		if (zoom >= stops[stops.length - 1][0]) { return stops[stops.length - 1][1]; }
		let i = 0;
		while (i < stops.length - 1 && stops[i + 1][0] <= zoom) { i++; }
		let [z0, v0] = stops[i], [z1, v1] = stops[i + 1];
		let t = (z1 === z0) ? 0 : (zoom - z0) / (z1 - z0);
		if (base !== 1) { t = (Math.pow(base, (zoom - z0)) - 1) / (Math.pow(base, (z1 - z0)) - 1); }
		return v0 + (v1 - v0) * t;
	}
	return undefined;
}

function colorAt(v, zoom) {
	if (v == null) { return undefined; }
	if (typeof v === "string") { return v; }
	if (v.stops) {
		let stops = v.stops, pick = stops[0][1];
		for (let s of stops) { if (zoom >= s[0]) { pick = s[1]; } }
		return pick;
	}
	return undefined;
}

function matchFilter(f, props, geomType) {
	if (!f) { return true; }
	switch (f[0]) {
		case "all": return f.slice(1).every(sf => matchFilter(sf, props, geomType));
		case "any": return f.slice(1).some(sf => matchFilter(sf, props, geomType));
		case "none": return !f.slice(1).some(sf => matchFilter(sf, props, geomType));
		case "==": return fval(f[1], props, geomType) == f[2];
		case "!=": return fval(f[1], props, geomType) != f[2];
		case ">": return fval(f[1], props, geomType) > f[2];
		case ">=": return fval(f[1], props, geomType) >= f[2];
		case "<": return fval(f[1], props, geomType) < f[2];
		case "<=": return fval(f[1], props, geomType) <= f[2];
		case "in": { let v = fval(f[1], props, geomType); return f.slice(2).indexOf(v) !== -1; }
		case "!in": { let v = fval(f[1], props, geomType); return f.slice(2).indexOf(v) === -1; }
		case "has": return props[f[1]] != null;
		case "!has": return props[f[1]] == null;
		default: return true;
	}
}
function fval(key, props, geomType) {
	if (key === "$type") { return geomType; }
	return props[key];
}

function geomTypeName(t) { return t === 1 ? "Point" : (t === 2 ? "LineString" : "Polygon"); }

// ---- pbf 소스 수급(공유) ------------------------------------------------------------
// 원래 SW(vector-tile-sw.js)에만 있었는데, XHR 직결 경로(index.html)가 워커에서도 pbf 를
// 직접 받게 되면서 공유 코어로 옮겼다(2026-08-28). 캐시·중복 합치기는 실행 컨텍스트별(SW/워커).
// **접속 프로토콜을 따라간다(2026-08-28, 사용자 지시).** 호스트는 218.235.89.19 고정 —
// https 페이지 -> https:8443, http 페이지 -> http:8080 (deploy/Caddyfile 의 8080 타일 프록시).
// 포트 하나는 한 프로토콜만 서빙할 수 있어 포트로 가른다.
// iyeti78_260930 **접속 주소로 타일서버를 고른다**(실기 "localhost 로 접속하면 218, 192 나 외부에서
// 접속하면 3dmap.egiscloud.com" → 주소 정정 "https://map.egisos.com/mbtiles/data/openmaptiles/…"). 판정식은 index.html · overlay.js · vector-tile-render.js 세 곳이
// **같아야 한다**(클래식 스크립트·모듈·워커라 서로 import 를 못 해 거울로 둔다 — 한 곳만 고치면 벡터지도와
// POI·압출이 서로 다른 서버를 본다). 원격은 https 정식 인증서라 218 의 http/https 폴백은 쓰지 않는다.
// self.location 은 SW·워커 스크립트 주소지만 호스트는 페이지와 같다(같은 오리진에서만 띄울 수 있다).
const TILE_LOCAL = /^(localhost|127\.0\.0\.1|\[?::1\]?)$/.test((self.location && self.location.hostname) || "localhost");
// 원격 = map.egisos.com 의 tileserver-gl(/mbtiles 접두사 아래). 데이터 id 가 "v3" 가 아니라 "openmaptiles"다(스키마는 같은 OpenMapTiles 3.16.0, z0~14 — 2026-09-30 확인). 래스터 스타일은 basic-preview 가 없어 osm-basic.
const TILE_DATA_ID = "v3";
// XDViewer: 타일 서버가 Origin 붙은 요청에 403을 주므로 앱의 로컬 서버(/__xdpbf__)가 대신 받아 준다.
// 경로의 데이터 id(z/x/y 앞 부분)는 중계가 무시한다 — 중계는 끝의 z/x/y 만 읽는다.
export const TILE_ORIGIN = ((self.location && self.location.origin) || "") + "/__xdpbf__";
// 맞은편 오리진 — 기본 오리진이 죽어 있으면(예: http 페이지인데 서버 8080 이 아직 타일 프록시
// 미적용 → CORS 로 전부 실패) fetchTileBuffer 가 이쪽으로 1회 재시도하고 성공하면 래치한다.
// localhost:5501(http) 개발이 서버 갱신과 무관하게 항상 뜨게 하는 안전판.
const TILE_ORIGIN_ALT = TILE_ORIGIN;	// XDViewer: 중계 하나뿐이라 맞은편 오리진이 없다
let g_pbfOrigin = TILE_ORIGIN;
let g_originProven = false;	// 현재 오리진에서 한 번이라도 성공하면 true — 그 전에는 매달림 방지 타임아웃을 건다
export function setPbfOrigin(origin) { g_pbfOrigin = origin; }	// 페이지 부팅 프로브가 확정한 오리진 방송(vector-tile-worker.js "pbf-origin")
function fetchMaybeTimed(url) {
	// 미확정 오리진이 TCP 수준에서 매달리면(방화벽 드롭 등) 폴백이 영영 안 온다 — 4초에 끊고 맞은편으로.
	if (g_originProven || typeof AbortController === "undefined") { return fetch(url); }
	let ac = new AbortController();
	let t = setTimeout(() => { try { ac.abort(); } catch (e) {} }, 4000);
	return fetch(url, { signal: ac.signal }).finally(() => clearTimeout(t));
}
export const PBF_URL = TILE_ORIGIN + "/data/" + TILE_DATA_ID + "/{z}/{x}/{y}.pbf";	// (참고용 — 실제 요청은 g_pbfOrigin 기준)
// **바이트 예산(2026-08-31).** 장수 상한(48)은 z14 pbf(100~300KB)로 차면 워커당 최대 ~15MB 인데,
// XHR 직결(8/28) 이후 렌더 워커가 각자 받아 각자 캐시하므로 풀 크기(≤4)만큼 배가된다(최대 60MB —
// "최근 메모리가 늘었다"의 주범). 워커당 4MB 로 죄면 풀 전체 16MB, 재사용 체감은 유지된다.
const PBF_CACHE_BUDGET = 4 * 1024 * 1024;	// (메모리 캐시 예산 — 영속 캐시는 pbf-cache.js 가 따로 든다)
let pbfBytes = 0;
function pbfPut(key, buf) {
	let old = pbfCache.get(key);
	if (old) { pbfBytes -= old.byteLength; pbfCache.delete(key); }
	pbfCache.set(key, buf);
	pbfBytes += buf.byteLength;
	while (pbfBytes > PBF_CACHE_BUDGET && pbfCache.size > 0) {
		let k = pbfCache.keys().next().value;
		pbfBytes -= pbfCache.get(k).byteLength;
		pbfCache.delete(k);
	}
}
const pbfInflight = new Map();	// url -> Promise<ArrayBuffer|null>
const pbfCache = new Map();		// url -> ArrayBuffer (삽입순 LRU)
export function fetchTileBuffer(src) {
	let path = "/data/" + TILE_DATA_ID + "/" + src.z + "/" + src.x + "/" + src.y + ".pbf";	// 캐시 키는 오리진 무관(래치돼도 재사용)
	let hit = pbfCache.get(path);
	if (hit) {
		pbfCache.delete(path); pbfCache.set(path, hit);	// 최근 사용으로 올린다
		return Promise.resolve(hit);
	}
	let flying = pbfInflight.get(path);
	if (flying) { return flying; }
	// iyeti78_260922 **메모리 다음은 영속 캐시**(pbf-cache.js). 이 워커가 처음 보는 타일이라도
	// 다른 워커나 지난 방문이 이미 받아 뒀으면 네트워크를 건너뛴다 — 같은 pbf 를 최대 6개
	// 컨텍스트가 각자 받던 것이 이걸로 한 번으로 모인다.
	let p = pbfCacheGet(src.z, src.x, src.y).then((cached) => {
		if (cached) { return cached; }
		return fetchMaybeTimed(g_pbfOrigin + path + PBF_QUERY)		// iyeti78_260928 데이터 버전(pbf-cache.js 주석)
		.then((r) => { if (r.ok) { g_originProven = true; return r.arrayBuffer(); } return null; })
		.catch(() => {			// 네트워크/CORS/매달림 — 맞은편 오리진 재시도, 성공하면 래치
			let alt = (g_pbfOrigin === TILE_ORIGIN) ? TILE_ORIGIN_ALT : TILE_ORIGIN;
			return fetch(alt + path + PBF_QUERY)
				.then((r) => (r.ok ? r.arrayBuffer() : null))
				.then((buf) => { if (buf) { g_pbfOrigin = alt; g_originProven = true; } return buf; })
				.catch(() => null);
		})
			.then((buf) => { if (buf) { pbfCachePut(src.z, src.x, src.y, buf); } return buf; });
	})
		.then((buf) => {
			pbfInflight.delete(path);
			if (buf) { pbfPut(path, buf); }
			return buf;
		});
	pbfInflight.set(path, p);
	return p;
}

export function tileSource(z, x, y) {
	// SW 가 이 함수로 소스 pbf 좌표를 정해 fetch 하고, renderTile 이 같은 함수로 스케일/오프셋을
	// 계산한다 — 공유 모듈이라 어긋날 수 없다(예전엔 두 파일에 복사되어 "같이 고칠 것" 주석으로 버텼다).
	// 경도는 주기적이라 랩, 위도는 아니라서 클램프 — 극지방 근처 메쉬가 유효범위 밖 y 를 요청하면
	// 가장 가까운 경계 타일로 늘어나 채워진다(완전히 빈 것보다 자연스럽다, 구멍 방지).
	let n = 1 << z;
	x = ((x % n) + n) % n;
	y = Math.max(0, Math.min(n - 1, y));
	if (z <= VECTOR_MAXZOOM) { return { z, x, y, scale: 1, ox: 0, oy: 0 }; }
	let dz = z - VECTOR_MAXZOOM, f = 1 << dz;
	let px = x >> dz, py = y >> dz;
	return { z: VECTOR_MAXZOOM, x: px, y: py, scale: f, ox: (x - px * f), oy: (y - py * f) };
}

// ---- 소스 타일 디코딩 캐시 -----------------------------------------------------------
//
// `loadGeometry()` 는 좌표를 실제로 풀어내는 무거운 작업인데, **바운딩 박스를 알려면 먼저 불러야
// 하므로 컬링으로 피할 수 없다.** 오버줌에서는 자식 타일마다 부모의 피처를 전부(예: 4,788개)
// 다시 디코딩하고 그중 99%를 버리게 된다 — z17이면 같은 일을 64번 한다.
// 그래서 **부모 타일 단위로 디코딩 결과(좌표 + 바운딩 박스)를 캐시**한다. 자식들은 그걸 재사용한다.
// SW 는 라운드로빈으로 나눠 주므로 워커마다 한 번씩은 디코딩하게 된다 — 부모당 최대 워커 수(≈4)회다.
// (한때 "같은 부모 = 같은 워커" 친화도로 1회까지 줄여 봤으나, 깊은 줌에서 화면이 부모 한두 장으로
//  덮이면 자식 전부가 워커 하나에 몰려 나머지가 노는 역효과가 더 컸다.)
const geomCache = new Map();		// "z/x/y" -> Map<sourceLayer, {extent, feats:[...]}>
// 부모 타일 몇 장분. typed array 로 바꿔 장당 메모리가 크게 줄었지만, 워커 4개가 각자 들고
// 있으므로(4배) 무작정 키우면 GC 압력으로 되돌아온다. 화면을 덮는 부모는 보통 1~4장인데,
// 화면 가장자리·팬 중에는 8장까지도 걸친다 — 3장이면 z15~16에서 같은 부모를 반복 디코딩하는
// 스래싱이 났다. 8장이어도 워커당 수 MB 수준이다.
const GEOM_CACHE_MAX = 8;

// 좌표는 **{x,y} 객체 배열이 아니라 평탄한 typed array 로** 저장한다.
// 객체로 들고 있으면 부모 한 장이 68,000개 넘는 작은 객체가 되고, 캐시 6장 × 워커 4개면
// 160만 개가 상주한다 → 매 GC 가 비싸지고, 그 멈춤이 그때 돌고 있던 경로 생성 루프에 찍힌다
// (계측에서 정점 4배에 시간 143배로 나타났다: 15,080정점 1.5ms vs 57,792정점 214ms).
// typed array 는 피처당 객체 2개로 끝나고, 속성 접근 없이 읽으므로 경로 생성 자체도 빠르다.
function decodeTile(buf) {
	let tile = new VectorTile(new Pbf(buf));
	let out = new Map();
	for (let name in tile.layers) {
		let layer = tile.layers[name];
		let feats = [];
		for (let i = 0; i < layer.length; i++) {
			let f = layer.feature(i);
			let rings = f.loadGeometry();

			let total = 0;
			for (let r of rings) { total += r.length; }
			let coords = new Int32Array(total * 2);		// x,y 쌍
			let ringEnds = new Uint32Array(rings.length);	// 각 링의 끝 인덱스(점 단위)
			// 링마다 바운딩 박스(x0,y0,x1,y1)와 회전 방향을 같이 둔다. 둘 다 그리기 단계에서 쓴다:
			//  - 박스: 링 단위 컬링. 피처 하나가 흩어진 링 수천 개인 경우(작은 수계·녹지 다발)가
			//    실제로 있는데, 피처 박스는 그 전체를 덮으므로 피처 단위 컬링이 아무것도 못 거른다.
			//  - 방향: 배치를 링 경계에서 끊어도 되는지 판단. 구멍 링은 자기 외곽 링과 **같은 경로**에
			//    있어야 nonzero 규칙에서 구멍으로 남는다. 외곽 링에서만 끊으면 안전하다.
			let ringBox = new Int32Array(rings.length * 4);
			let ringSign = new Int8Array(rings.length);

			let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
			let o = 0, ri = 0;
			for (let r of rings) {
				let rx0 = Infinity, ry0 = Infinity, rx1 = -Infinity, ry1 = -Infinity;
				let a2 = 0;
				for (let j = 0; j < r.length; j++) {
					let px = r[j].x, py = r[j].y;
					coords[o++] = px; coords[o++] = py;
					if (px < rx0) { rx0 = px; } if (px > rx1) { rx1 = px; }
					if (py < ry0) { ry0 = py; } if (py > ry1) { ry1 = py; }
					let q = r[(j + 1) % r.length];
					a2 += px * q.y - q.x * py;
				}
				ringBox[ri * 4] = rx0; ringBox[ri * 4 + 1] = ry0;
				ringBox[ri * 4 + 2] = rx1; ringBox[ri * 4 + 3] = ry1;
				ringSign[ri] = (a2 < 0) ? -1 : 1;		// 넓이 0(퇴화)은 외곽 쪽으로 — 무해하다
				if (rx0 < bx0) { bx0 = rx0; } if (rx1 > bx1) { bx1 = rx1; }
				if (ry0 < by0) { by0 = ry0; } if (ry1 > by1) { by1 = ry1; }
				ringEnds[ri++] = o >> 1;
			}

			let gtype = geomTypeName(f.type);

			// **링 방향(winding) 정규화 — "얼룩"의 원인 수정.** 우리는 레이어의 모든 폴리곤을 한 경로에
			// 모아 nonzero 규칙으로 한 번에 칠하는데, OSM 데이터에는 규약(외곽=한 방향)과 반대로 감긴
			// 피처가 섞여 있다(건물 압출에서도 확인). 반대로 감긴 폴리곤이 이웃 폴리곤과 **겹치면**
			// 겹친 영역이 상쇄되어 칠해지지 않고 배경이 비친다 — 반투명 landuse 에서 흰 얼룩으로 보였다.
			// 외곽 링은 전부 +1, 구멍 링(피처 첫 링과 반대 부호)은 전부 -1 방향으로 좌표 순서를 뒤집어
			// 통일한다 → 서로 다른 피처의 외곽끼리는 절대 상쇄되지 않고, 구멍은 계속 구멍으로 남는다.
			if (gtype === "Polygon" && ringEnds.length > 0) {
				let sign0 = ringSign[0];
				let startPt = 0;
				for (let r2 = 0; r2 < ringEnds.length; r2++) {
					let endPt = ringEnds[r2];
					let want = (ringSign[r2] === sign0) ? 1 : -1;	// 외곽=+1, 구멍=-1
					if (ringSign[r2] !== want) {
						for (let a = startPt, b = endPt - 1; a < b; a++, b--) {
							let tx = coords[a * 2], ty = coords[a * 2 + 1];
							coords[a * 2] = coords[b * 2]; coords[a * 2 + 1] = coords[b * 2 + 1];
							coords[b * 2] = tx; coords[b * 2 + 1] = ty;
						}
						ringSign[r2] = want;
					} else {
						ringSign[r2] = want;	// 부호 표기도 외곽/구멍 절대값으로 통일
					}
					startPt = endPt;
				}
			}

			feats.push({ gtype: gtype, props: f.properties, coords, ringEnds, ringBox, ringSign, bx0, by0, bx1, by1 });
		}
		out.set(name, { extent: layer.extent, feats: feats });
	}
	return out;
}

function getDecoded(src, buf) {
	let key = src.z + "/" + src.x + "/" + src.y;
	let hit = geomCache.get(key);
	if (hit) { geomCache.delete(key); geomCache.set(key, hit); return hit; }	// 최근 사용으로
	let dec = decodeTile(buf);
	geomCache.set(key, dec);
	while (geomCache.size > GEOM_CACHE_MAX) { geomCache.delete(geomCache.keys().next().value); }
	return dec;
}

// 반투명 fill 레이어 합성용 스크래치 캔버스(재사용). **왜 필요한가:** 같은 레이어의 반투명
// 폴리곤들이 겹칠 때, 배치 분할(MAX_PATH_VERTS) 위치가 타일마다 달라 겹침 영역에 알파가
// 한 번 먹는 타일과 두 번 먹는 타일이 생긴다 → 타일 경계에서 톤이 어긋난다(실화면 보고).
// 불투명으로 스크래치에 그린 뒤 레이어 전체를 한 번에 알파 합성하면 겹침·분할과 무관하게
// 균일하다(maplibre의 레이어 불투명도 의미와도 일치).
let fillScratch = null, fillScratchCtx = null;
function getFillScratchCtx() {
	if (fillScratchCtx == null) {
		fillScratch = new OffscreenCanvas(TILE, TILE);
		fillScratchCtx = fillScratch.getContext("2d");
	}
	return fillScratchCtx;
}

let maskCanvas = null, maskCtx = null;
function buildTerrainMask(decoded, z, src) {
	if (terrainMaskLayers.length === 0) { return null; }		// 마스크 없음 → 육지 전체(폴백)
	if (maskCanvas == null) {
		maskCanvas = new OffscreenCanvas(TILE, TILE);
		maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true });
	}
	maskCtx.clearRect(0, 0, TILE, TILE);
	drawLayers(maskCtx, terrainMaskLayers, decoded, z, src);
	// **곧바로 배열로 뽑는다.** 캔버스를 재사용하므로, DEM 을 기다리는 동안 다른 타일이 덮어쓸 수 있다.
	let d = maskCtx.getImageData(0, 0, TILE, TILE).data;
	let m = new Uint8Array(TILE * TILE);
	let any = 0;
	for (let k = 0, i = 3; k < m.length; k++, i += 4) {
		if (d[i] > 38) { m[k] = 1; any++; }			// 알파 15% 이상 = 덮였다(반투명 채움도 잡는다)
	}
	return any > 0 ? m : null;
}

function drawLayers(ctx, list, decoded, z, src) {
	for (let sl of list) {
		if (sl._building && !drawBuildings) { continue; }	// 건물 끄기(applyStyle 주석)
		if (sl.minzoom != null && z < sl.minzoom) { continue; }
		if (sl.maxzoom != null && z >= sl.maxzoom) { continue; }
		let layer = decoded.get(sl["source-layer"]);
		if (!layer) { continue; }
		let paint = sl.paint || {};
		let isLine = (sl.type === "line");
		let dctx = ctx;			// 그리기 대상(반투명 fill이면 스크래치로 바뀐다)
		let layerAlpha = 1;
		let k = TILE / layer.extent * src.scale;
		let ox = src.ox * TILE, oy = src.oy * TILE;

		if (isLine) {
			let col = colorAt(paint["line-color"], z);
			let w = numAt(paint["line-width"], z);
			if (col == null || w == null || w <= 0) { continue; }
			ctx.strokeStyle = col;
			ctx.lineWidth = Math.max(w, 0.4);
			ctx.lineJoin = "round";
			ctx.lineCap = "round";
			let op = numAt(paint["line-opacity"], z);
			ctx.globalAlpha = (op == null) ? 1 : op;
			let dash = paint["line-dasharray"];
			ctx.setLineDash(Array.isArray(dash) ? dash.map(d => d * ctx.lineWidth) : []);
		} else {
			let col = colorAt(paint["fill-color"] != null ? paint["fill-color"] : paint["fill-extrusion-color"], z);
			if (col == null) { continue; }
			let opP = (paint["fill-opacity"] != null) ? paint["fill-opacity"] : paint["fill-extrusion-opacity"];
			let op = numAt(opP, z);
			layerAlpha = (op == null) ? 1 : op;
			if (layerAlpha < 1) {
				// 반투명 레이어 → 스크래치에 불투명으로 그린 뒤 마지막에 한 번에 합성(위 주석)
				dctx = getFillScratchCtx();
				dctx.clearRect(0, 0, TILE, TILE);
				dctx.globalAlpha = 1;
			}
			dctx.fillStyle = col;
			dctx.setLineDash([]);
			if (dctx === ctx) { ctx.globalAlpha = layerAlpha; }
		}

		// **화면 밖 피처는 캔버스에 넣지 않는다.** 오버줌이면 부모 타일 하나를 여러 화면 타일이
		// 나눠 쓰는데(z17이면 64장), 그대로 두면 매 타일마다 부모의 **모든** 피처를 경로로 만들고
		// 래스터화까지 한다 — 실제로 보이는 건 1/64 뿐인데. 이게 draw 가 6ms 에서 360ms 로
		// 치솟던 원인이다. 아래는 이 타일에 대응하는 소스 좌표 범위(경로 계산 전에 미리 구해 둔다).
		let vx0 = ox / k, vx1 = (ox + TILE) / k;
		let vy0 = oy / k, vy1 = (oy + TILE) / k;
		// 선은 굵기의 절반만큼 밖에서도 걸쳐 보이고, 폴리곤 외곽선도 마찬가지라 여유를 준다.
		let m = ((isLine ? ctx.lineWidth : 1) * 0.5 + 1) / k;
		vx0 -= m; vx1 += m; vy0 -= m; vy1 += m;

		// 픽셀보다 작은 피처는 그려봐야 안 보인다. z14 처럼 피처가 수천 개인 줌에서
		// 작은 건물·용도지역이 대량으로 걸러진다(소스 좌표 기준 임계값).
		let minSpan = 0.75 / k;

		// **레이어의 모든 피처를 하나의 경로로 모아 한 번만 칠한다.** 색·굵기는 레이어 단위로
		// 이미 정해져 있으므로 피처마다 나눌 이유가 없다. 예전에는 피처마다 beginPath+fill 이라
		// z14 에서 fill/stroke 호출이 2,000회 가까이 났는데, 호출당 고정 비용(경로 확정·래스터화
		// 준비)이 커서 draw 시간의 대부분을 차지했다. 이제 레이어당 몇 회로 끝난다
		// (MAX_PATH_VERTS 마다 끊는다 — 아래 플러시 주석 참고).
		dctx.beginPath();
		let any = false;
		let batchVerts = 0;

		let feats = layer.feats;
		for (let i = 0; i < feats.length; i++) {
			let feat = feats[i];
			if (!matchFilter(sl.filter, feat.props, feat.gtype)) { continue; }

			// 바운딩 박스는 디코딩 때 미리 구해 뒀다(getDecoded) — 여기서는 비교만 한다.
			let bx0 = feat.bx0, by0 = feat.by0, bx1 = feat.bx1, by1 = feat.by1;
			if (bx1 < vx0 || bx0 > vx1 || by1 < vy0 || by0 > vy1) { continue; }
			if (!isLine && (bx1 - bx0) < minSpan && (by1 - by0) < minSpan) { continue; }

			let coords = feat.coords, ringEnds = feat.ringEnds;
			let ringBox = feat.ringBox, ringSign = feat.ringSign;
			let outerSign = ringSign.length ? ringSign[0] : 1;	// 첫 링은 정의상 외곽 링이다
			let start = 0;
			for (let ri = 0; ri < ringEnds.length; ri++) {
				let end = ringEnds[ri];

				// **링 단위 컬링.** 피처 박스는 흩어진 링 전체를 덮으므로 피처 단위로는 못 거른다.
				let b = ri * 4;
				if (ringBox[b + 2] < vx0 || ringBox[b] > vx1 || ringBox[b + 3] < vy0 || ringBox[b + 1] > vy1) {
					start = end; continue;
				}

				// **배치가 크면 여기서 끊어서 칠한다.** 캔버스 경로는 커질수록 lineTo 비용이 초선형으로
				// 늘어난다(계측: 1,500정점 0.13µs/점 → 66,000정점 4.1µs/점). 레이어를 통째로 한 경로에
				// 담았더니 그 꼬리가 타일당 270ms 였다.
				// **끊는 자리는 새 외곽 링 앞이다** — 구멍 링이 자기 외곽 링과 다른 경로로 떨어지면
				// nonzero 규칙에서 구멍이 아니라 채워진 도형이 된다. 선은 파트마다 독립이라 언제든 된다.
				if (any && batchVerts >= MAX_PATH_VERTS && (isLine || ringSign[ri] === outerSign)) {
					if (isLine) { dctx.stroke(); } else { dctx.fill(); }
					dctx.beginPath();
					batchVerts = 0;
					any = false;
				}

				// 큰 링만 자른다 — 작은 링은 자르는 값이 그리는 값보다 크다.
				let put = ((end - start) >= CLIP_MIN_VERTS)
					? (isLine
						? emitClippedLine(dctx, coords, start, end, k, ox, oy, vx0, vy0, vx1, vy1)
						: emitClippedRing(dctx, coords, start, end, k, ox, oy, vx0, vy0, vx1, vy1))
					: -1;
				// 안 잘랐거나 클리핑에 실패했으면 원본을 쓴다. **자르지 않아도 데시메이션은 한다** —
				// 원본 줌에서는 클리핑이 할 일이 없고(사각형 = extent 전체) 데시메이션만이 유효하다.
				if (put < 0) { put = emitPath(dctx, coords, start, end, k, ox, oy, !isLine); }
				if (put > 0) { any = true; }
				batchVerts += put;
				start = end;
			}
			drawnFeats++;
		}

		if (any) { if (isLine) { dctx.stroke(); } else { dctx.fill(); } }
		// 반투명 fill 레이어: 스크래치를 통째로 알파 합성 — 겹침/분할과 무관하게 균일한 톤
		if (dctx !== ctx) {
			ctx.globalAlpha = layerAlpha;
			ctx.drawImage(fillScratch, 0, 0);
		}
		ctx.globalAlpha = 1;
	}
}

// ---- 계측 -------------------------------------------------------------------------
// 병목이 어디인지(네트워크 / 파싱 / 그리기 / PNG 인코딩) 숫자로 확인하려고 둔다.
// 워커 콘솔은 DevTools 에 그대로 찍힌다. 필요 없어지면 이 블록과 addStat 호출만 지우면 된다.
// ---- 출력 포맷 ---------------------------------------------------------------------
//
// **PNG 대신 BMP 로 내보낸다.** 계측에서 `convertToBlob({type:'image/png'})` 이 전체의 95%를
// 차지했다(조용할 때도 타일당 44~86ms, 몰리면 3000ms 이상). PNG 는 deflate 압축이라 비싸다.
// BMP 는 압축이 없어서 헤더 54바이트 + 픽셀 복사가 전부다 — 1ms 수준.
//
// 크기는 20KB → 192KB 로 늘지만 **네트워크를 타지 않는다**: 이 응답은 서비스워커가 같은 프로세스의
// 엔진에게 바로 주는 것이라 전송 비용이 사실상 없다. 엔진 쪽 디코딩도 PNG(inflate) 보다 BMP(memcpy)가 싸다.
//
// 엔진 지원 확인: COpenGLTexture::loadTextureImage 가 JPG/PNG/DDS/ASTC/TGA/**BMP**/KTX2 를 순서대로
// 판별하고, CImageBMP 는 stb_image 로 디코딩한다(24비트 BI_RGB 는 표준 경로).
// 문제가 생기면 TILE_FORMAT 만 "png" 로 되돌리면 된다.
// "bmp8"  : 256색 인덱스 BMP (65KB). **빈도 기반 2패스 팔레트**(buildPalette 주석 참고)라
//           큰 평면은 항상 정확한 색, 넘침은 AA 경계색에만 — 예전 선착순 방식의 "타일마다
//           톤이 어긋나는" 아티팩트가 구조적으로 없다.
// "bmp24" : 무압축 24비트 BMP (192KB). 양자화 없음. 문제가 의심되면 이걸로 바꿔 갈라볼 것
//           (bmp24에서도 재현되면 팔레트 문제가 아니다).
// "png"   : 예전 방식. 느리다(계측상 전체의 95%).
// **bmp8 을 쓴다.** 한때 음영 켠 산지가 검게 나와 bmp24 로 갈라 봤지만(그러면 사라졌다),
// 원인은 포맷이 아니라 **팔레트를 적는 방식**이었다 — encodeBMP8 아래 주석 참고. 고친 뒤
// bmp8 로 같은 결과다(실측: 음영 켬 1,230 / 끔 1,222 픽셀, 남은 건 라벨 글자의 검정 테두리).
const TILE_FORMAT = "bmp8";		// "bmp8" | "bmp24" | "png"
export const TILE_MIME = (TILE_FORMAT === "png") ? "image/png" : "image/bmp";

// 24비트 BI_RGB, 상하 반전(bottom-up) — BMP 의 가장 표준적인 형태라 디코더 호환성이 가장 좋다.
// 타일은 배경 fill 로 전부 덮이는 불투명 이미지라 알파를 버려도 된다.
function encodeBMP24(img) {
	let w = img.width, h = img.height, src = img.data;
	let rowSize = w * 3;
	let pad = (4 - (rowSize % 4)) % 4;		// 각 행은 4바이트 정렬
	let stride = rowSize + pad;
	let pixelBytes = stride * h;
	let fileSize = 54 + pixelBytes;

	let buf = new ArrayBuffer(fileSize);
	let dv = new DataView(buf);
	let u8 = new Uint8Array(buf);

	// BITMAPFILEHEADER (14) + BITMAPINFOHEADER (40)
	dv.setUint16(0, 0x4D42, true);			// 'BM'
	dv.setUint32(2, fileSize, true);
	dv.setUint32(10, 54, true);				// 픽셀 데이터 오프셋
	dv.setUint32(14, 40, true);				// INFOHEADER 크기
	dv.setInt32(18, w, true);
	dv.setInt32(22, h, true);				// 양수 = bottom-up
	dv.setUint16(26, 1, true);				// planes
	dv.setUint16(28, 24, true);				// bpp
	dv.setUint32(30, 0, true);				// BI_RGB (무압축)
	dv.setUint32(34, pixelBytes, true);

	// RGBA(위→아래) → BGR(아래→위)
	let o = 54;
	for (let y = h - 1; y >= 0; y--) {
		let s = y * w * 4;
		for (let x = 0; x < w; x++) {
			u8[o++] = src[s + 2];	// B
			u8[o++] = src[s + 1];	// G
			u8[o++] = src[s];		// R
			s += 4;
		}
		o += pad;
	}
	return buf;
}

// 256색 인덱스 BMP. 팔레트는 이 타일에 실제로 나온 색을 0번부터 순서대로 담는다(paletteIndex).
// **디더링은 쓰지 않는다.** 8×8 순서 디더로 계조를 벌려 봤더니 타일을 확대했을 때 격자 무늬가
// 그대로 드러났다(실기 지적). 계조는 팔레트에 지형 램프를 넣는 것으로만 해결한다 — 단색이 낫다.
function encodeBMP8(img) {
	let w = img.width, h = img.height, src = img.data;
	let pad = (4 - (w % 4)) % 4;			// 인덱스 1바이트/픽셀 → 행 길이는 w
	let stride = w + pad;
	let pixelBytes = stride * h;
	let palBytes = 256 * 4;
	let offset = 14 + 40 + palBytes;
	let fileSize = offset + pixelBytes;

	let buf = new ArrayBuffer(fileSize);
	let dv = new DataView(buf);
	let u8 = new Uint8Array(buf);

	dv.setUint16(0, 0x4D42, true);			// 'BM'
	dv.setUint32(2, fileSize, true);
	dv.setUint32(10, offset, true);
	dv.setUint32(14, 40, true);
	dv.setInt32(18, w, true);
	dv.setInt32(22, h, true);				// 양수 = bottom-up
	dv.setUint16(26, 1, true);
	dv.setUint16(28, 8, true);				// 8bpp = 팔레트 인덱스
	dv.setUint32(30, 0, true);				// BI_RGB
	dv.setUint32(34, pixelBytes, true);

	// 팔레트는 스타일 적용 시 이미 고정돼 있다(buildSharedPalette) — 여기서는 인덱싱만 한다.
	let o = offset;
	for (let y = h - 1; y >= 0; y--) {
		let s = y * w * 4;
		for (let x = 0; x < w; x++) {
			u8[o++] = paletteIndex(src[s], src[s + 1], src[s + 2]);
			s += 4;
		}
		o += pad;
	}

	if (self.__HS_DEBUG && !self.__HS_DUMPED && self.__HS_Z >= 12 && self.__HS_SHADED) {
		// 회색으로 몰리는 픽셀의 **원본 색**을 찾는다(어느 단계에서 어긋나는지 가리는 유일한 방법).
		let hits = new Map();
		for (let k = 0; k < w * h; k++) {
			let o = k * 4, i = paletteIndex(src[o], src[o + 1], src[o + 2]);
			let key = i + "|" + src[o] + "," + src[o + 1] + "," + src[o + 2];
			hits.set(key, (hits.get(key) || 0) + 1);
		}
		let top = [...hits.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
			.map(([k, c]) => { let i = +k.split("|")[0]; return k.split("|")[1] + "→#" + i + "(" + palR[i] + "," + palG[i] + "," + palB[i] + ")×" + c; });
		if (top.length) {
			self.__HS_DUMPED = true;
			console.log("[pal] count=" + palCount + " " + top.join("  "));
		}
	}
	// **팔레트는 256칸을 꽉 채우고 biClrUsed 는 0(= 2^bpp 전부)으로 쓴다(2026-10-22).**
	// 전에는 `biClrUsed = palCount`(예: 45)만 적고 나머지 211칸을 0(검정)으로 남겼다. 파일 자체는
	// 규격에 맞고 브라우저는 제대로 읽지만(전수 확인: 인덱스가 biClrUsed 를 넘는 타일 0개),
	// **엔진의 자체 디코더에서는 음영 켠 산지가 검게 나왔다**(실측: 3,135픽셀 / 음영 끄면 0).
	// 디코더마다 팔레트 길이를 biClrUsed 로 잡느냐 256으로 잡느냐가 갈리므로, 두 해석이 같은 결과를
	// 내도록 만든다 — 안 쓰는 칸은 0번 색으로 메워 '검은 칸'을 아예 없앤다.
	dv.setUint32(46, 0, true);				// biClrUsed = 0 → 디코더는 2^8 = 256칸으로 읽는다
	for (let i = 0; i < 256; i++) {
		let k = (i < palCount) ? i : 0;		// 남는 칸은 0번 색 복사(검정 칸을 남기지 않는다)
		u8[54 + i * 4 + 0] = palB[k];
		u8[54 + i * 4 + 1] = palG[k];
		u8[54 + i * 4 + 2] = palR[k];
		u8[54 + i * 4 + 3] = 0;
	}
	return buf;
}

async function encodeTile(canvas, ctx) {
	if (TILE_FORMAT === "png") { return canvas.convertToBlob({ type: TILE_MIME }); }
	let img = ctx.getImageData(0, 0, TILE, TILE);
	// **음영을 켜도 8비트를 유지한다.** 한때 음영의 연속 계조가 스타일 색만 담은 팔레트에서 붕괴해
	// (어두운 픽셀 3,231개 중 2,405개가 한 색으로 뭉침) 24비트로 도망갔는데, 팔레트에 **지형 계조**를
	// 미리 등록해 8비트(타일당 65KB)로 되돌렸다 — buildSharedPalette 의 지형 램프 참고.
	let bytes = (TILE_FORMAT === "bmp8") ? encodeBMP8(img) : encodeBMP24(img);
	return new Blob([bytes], { type: TILE_MIME });
}

// net 은 여기 없다 — 소스 pbf 는 SW 가 받아서 넘겨준다(중복 제거 때문). 여기 숫자는 순수 CPU 비용이다.
const STAT_EVERY = 25;
// 성능이 잡혀서 로그는 꺼 둔다. 다시 만질 때 true 로 — 손대기 전에 이 숫자부터 볼 것
// (?pool=N, ?maxpath=N 계측 도구도 같이 쓴다).
const STAT_LOG = false;
let drawnFeats = 0;		// 이 타일에서 실제로 캔버스에 넣은 피처 수(계측용)
// **png 은 인코딩 비용이 아니다.** Canvas2D 는 fill()/stroke() 에서 실제로 칠하지 않고 미뤘다가
// getImageData() 에서 몰아서 한다. 그래서 여기 png 에 잡히는 시간의 대부분은 BMP 인코딩이 아니라
// **밀린 래스터화**다(계측: 팔레트 인덱싱 0.4ms, getImageData 2.7~13.3ms, 그리고 그 값이 피처 수에
// 비례한다 — 단순 복사라면 항상 같아야 한다). draw 를 줄여도 그만큼 png 으로 옮겨갈 뿐이다.
let stat = null;
function resetStat() { stat = { n: 0, parse: 0, draw: 0, png: 0, total: 0, feats: 0 }; }
resetStat();
function addStat(s) {
	stat.n++;
	stat.parse += s.parse; stat.draw += s.draw; stat.png += s.png; stat.total += s.total; stat.feats += s.feats;
	if (stat.n >= STAT_EVERY) {
		let a = (v) => (v / stat.n).toFixed(1);
		if (STAT_LOG) console.log(`[vtile] n=${stat.n} avg total=${a(stat.total)}ms  parse=${a(stat.parse)}  draw=${a(stat.draw)}  png=${a(stat.png)}  feats=${a(stat.feats)}`);
		resetStat();
	}
}

// ---- 렌더 -------------------------------------------------------------------------

// buf 는 SW 가 넘겨준 소스 pbf. **워커는 fetch 하지 않는다** — 오버줌 때문에 여러 화면 타일이
// 같은 부모 pbf 를 공유하는데, 워커마다 따로 받으면 같은 파일을 수십 번 내려받게 된다.
// 중복 제거와 캐시는 SW 의 fetchTileBuffer 가 담당한다. (buf 가 없으면 배경만 그린다.)
// ── DEM 음영기복(hillshade) ─────────────────────────────────────────────────
// 벡터 타일에는 지형 정보가 없다. 그래서 **엔진이 쓰는 DEM(egiscloud)을 우리도 받아** 렌더된
// 타일 위에 음영을 곱한다(Stamen Terrain 이 raster-dem 으로 하던 일을 대신한다).
//
// 서버 실측(2026-08-24):
//   URL   https://3dmap.egiscloud.com/XDServer/requestLayerNode?Layer=dem&Level=L&IDX=x&IDY=y&APIKey=…
//   본문  **65×65 float32 리틀엔디안 = 16,900 B 정확히**(헤더 없음), CORS `*` 라 워커에서 읽을 수 있다
//   격자  **등경위도**다(웹메르카토르 아님): 레벨 L 에서 가로 10·2^L 칸, 세로 5·2^L 칸 →
//         칸 하나가 36/2^L 도 정사각(경도·위도 각각). **IDY 는 남쪽이 0**(TMS).
//         검증: 설악산(128.4655, 38.1194) L13 → IDX 70193 (계산 70193.1), IDY 29152±2.
// 65×65 를 256px 타일에 깔면 텍셀당 4px 이라 확대해도 부드럽다(사용자 지적 그대로).
const DEM_URL = ((self.location && self.location.origin) || "") + "/__xdhs__/%L/%X/%Y.bin";	// XDViewer: 음영용 DEM 도 로컬 중계	// 5m DEM — gzip 응답(demTile 이 매직 보고 해제)
const DEM_N = 65;						// 한 변 샘플 수
// **egiscloud DEM 은 난독화가 없다(원시 높이 그대로)** — 복호를 끈다(2026-08-27, 엔진 encoding:false 와 짝).
// vworld(XDServer3d)로 되돌리면 true 로: h = raw / (((IDX%10)+1)·0.5) + 70 (TileMesh.h decodeValue)
const DEM_ENCODED = false;
const DEM_DECODE_BIAS = 70;			// 난독화 복호의 상수항(엔진과 같은 값)
const DEM_MAX_LEVEL = 13;			// 서버 실측: basemap 5m DEM 도 L13 까지(L14+ 는 NG)
const DEM_CACHE_MAX = 192;				// 16.9KB × 192 ≈ 3.2MB (레벨 폴백으로 상위 칸도 함께 쓴다)
const demCache = new Map();				// "L/x/y" -> Float32Array(65*65) | null(없음)
const demInflight = new Map();
export function cacheStats() {	// 워커 메모리 계측("__stats" 메시지) — 캐시 실사용량 스냅샷
	let geomB = 0;
	for (const m of geomCache.values()) {
		for (const l of m.values()) {
			for (const f of l.feats) { geomB += f.coords.byteLength + f.ringEnds.byteLength; }
		}
	}
	return { pbfN: pbfCache.size, pbfMB: Math.round(pbfBytes / 1048576 * 10) / 10,
		geomN: geomCache.size, geomMB: Math.round(geomB / 1048576 * 10) / 10, demN: demCache.size };
}
function demTileSpan(L) { return 36 / Math.pow(2, L); }		// 도(경도=위도)
async function demTile(L, ix, iy) {
	let key = L + "/" + ix + "/" + iy;
	if (demCache.has(key)) { return demCache.get(key); }
	if (demInflight.has(key)) { return demInflight.get(key); }
	let pr = (async () => {
		try {
			let r = await fetch(DEM_URL.replace("%L", L).replace("%X", ix).replace("%Y", iy));
			if (!r.ok) { return null; }
			let b = await r.arrayBuffer();
			if (b.byteLength !== DEM_N * DEM_N * 4) {
				// **크기가 다르면 gzip 인지부터 본다**(2026-08-28) — 서버가 65×65 타일을
				// Content-Encoding 헤더 없이 gzip 본문으로 줄 수 있다(엔진 onTileMeshLoadedData 와
				// 같은 순서: 매직 1f 8b 확인 -> 해제). 그래도 16,900B 가 아니면 우리가 아는 포맷이
				// 아니다 — 조용히 포기(음영만 빠진다).
				let u8 = new Uint8Array(b);
				if (u8.length > 2 && u8[0] === 0x1f && u8[1] === 0x8b && typeof DecompressionStream === "function") {
					try {
						b = await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
					} catch (e) { return null; }
				}
				if (b.byteLength !== DEM_N * DEM_N * 4) { return null; }
			}
			// **원본은 난독화돼 있다 — IDX 로 나눈 값이라 칸마다 배율이 다르다.**
			// 그대로 쓰면 이웃 칸끼리 높이가 3/2·4/3·2배씩 어긋나 **타일 경계마다 세로줄, 화면 전체엔
			// 밝기 격자**가 생긴다(실기 보고 2회). 엔진 CTileMesh::decodeValue(TileMesh.h) 와 같은 식:
			//   h = value / (((IDX % 10) + 1) * 0.5) + 70
			// 실측 확인: 대청봉 raw 5672.6(IDX%10=6) → 1690.7m(참값 1708), 여의도 → 13.4m.
			let g = new Float32Array(b);
			if (DEM_ENCODED) {
				let fM = ((ix % 10) + 1) * 0.5;
				for (let k = 0; k < g.length; k++) { g[k] = g[k] / fM + DEM_DECODE_BIAS; }
			}
			// **전부 0 이면 "없음"으로 돌린다(2026-08-28)** — 5m 레이어는 측량 범위(남한) 밖을
			// 0 으로 채운 타일로 주기 때문에, 그대로 쓰면 커버리지 경계가 각진 무음영(흰) 블록이
			// 된다(진부령 서측 실기). null 을 돌리면 demSampler 가 상위 레벨(L8 — 전 한반도 보유)로
			// 메워 뭉툭하게라도 음영이 이어진다. 바다도 걸리지만 상위 레벨 역시 0/없음이라 결과 동일.
			for (let k = 0; k < g.length; k++) { if (g[k] !== 0) { return g; } }
			return null;
		} catch (e) { return null; }
	})();
	demInflight.set(key, pr);
	let grid = await pr;
	demInflight.delete(key);
	demCache.set(key, grid);
	if (demCache.size > DEM_CACHE_MAX) { demCache.delete(demCache.keys().next().value); }
	return grid;
}
// 웹메르카토르 타일(z/x/y) 을 덮는 DEM 격자 샘플러. 등경위도 격자라 **타일마다 위도 방향으로
// 늘어난다** — 픽셀의 위도를 역메르카토르로 구해 샘플한다.
async function demSampler(z, x, y, padDeg) {
	// 레벨 맞추기: DEM 샘플 간격 0.5625/2^L 도 ↔ 타일 픽셀 360/(2^z·256) 도.
	// 노드 간격(STEP 4픽셀)에 맞추면 2^L = 2^z/10 → **L = z − 3**.
	// (한때 z−4 로 잡았는데 샘플이 절반 해상도라 능선이 뭉개져 "음영이 약하다"로 보였다.)
	// **없으면 위 레벨을 쓴다**(벡터 타일의 오버줌과 같은 원리 — 사용자 지시). 실측: 서버 DEM 은
	// L13 까지만 있고 L14+ 는 137바이트 오류 본문을 준다 → z17 타일이 통째로 음영 없이 나왔다.
	//
	// **칸 단위로 이어 붙인다.** "그 레벨이 통째로 없을 때만" 상위로 내려가면, 한 칸만 빠진 경우
	// 그 자리에 음영이 빠진 **구멍**이 남는다(실기 지적). 받아 온 칸 중 하나라도 null 이면
	// 상위 레벨 샘플러를 하나 더 쌓아, 세밀한 값이 없는 곳만 상위 값으로 메운다.
	// (바다는 어느 레벨에도 없거나 0m 라 육지 마스크가 걸러 낸다 — 가짜 지형은 안 생긴다.)
	let want = Math.max(1, Math.min(DEM_MAX_LEVEL, z - 3));
	let chain = [], usedL = -1, coarseL = -1;	// coarseL = 실제로 섞인 가장 거친 레벨(평활 강도 기준)
	// **찾을 때까지 위로 올라간다**(하한 L1). 3단계만 시도했더니 고해상도가 없는 지역에서 타일이
	// 통째로 음영 없이 나와 **격자**가 보였다(실기 지적). 서버 실측 커버리지:
	//   전 지구 L1~L7 있음 / 일본·몽골 L9 까지 / 바다 L7 까지 / 한국 L13 까지
	// → 어디서든 어느 레벨에선가는 자료가 있으므로, 음영이 빠진 타일이 생기지 않는다.
	for (let L = want; L >= 1; L--) {
		let r = await demSamplerAt(L, z, x, y, padDeg);
		if (r == null) { continue; }				// 이 레벨은 전부 없음 → 더 위로
		if (usedL < 0) { usedL = L; }				// 실제로 쓴 가장 세밀한 레벨
		coarseL = L;								// 체인에 붙을 때마다 갱신 — 마지막이 가장 거칠다
		chain.push(r.fn);
		if (r.complete) { break; }				// 빈 칸이 없으면 더 받을 이유가 없다
	}
	if (chain.length === 0) { return null; }
	if (chain.length === 1) { chain[0].level = usedL; chain[0].levelCoarse = coarseL; return chain[0]; }
	let f = function height(lon, lat) {
		for (let k = 0; k < chain.length; k++) {
			let h = chain[k](lon, lat);
			if (h != null) { return h; }
		}
		return null;
	};
	f.level = usedL;
	f.levelCoarse = coarseL;
	return f;
}
async function demSamplerAt(L, z, x, y, padDeg) {
	let span = demTileSpan(L);
	let n = Math.pow(2, z);
	let lon0 = x / n * 360 - 180, lon1 = (x + 1) / n * 360 - 180;
	let latOf = (yy) => { let t = Math.PI * (1 - 2 * yy / n); return 180 / Math.PI * Math.atan(Math.sinh(t)); };
	let lat1 = latOf(y), lat0 = latOf(y + 1);			// lat0=남, lat1=북
	// 이 타일을 덮는 DEM 칸들을 미리 받아 둔다(보통 1~4장).
	// **패딩(타일 밖 한 노드)까지 포함해야 한다** — 안 그러면 가장자리 샘플이 "받지 않은 칸"을 가리켜
	// 자료 없음으로 떨어지고, 그 줄이 **타일 경계마다 어두운 선**으로 보인다(실기 확인).
	// 3차 보간(아래)은 좌우로 노드 하나씩 더 본다 → 받는 범위도 그만큼 넓힌다.
	let pd = (padDeg || 0) + span / (DEM_N - 1) * 2;
	let ix0 = Math.floor((lon0 - pd + 180) / span), ix1 = Math.floor((lon1 + pd + 180) / span);
	let iy0 = Math.floor((lat0 - pd + 90) / span), iy1 = Math.floor((lat1 + pd + 90) / span);
	let grids = new Map();
	let jobs = [];
	for (let ix = ix0; ix <= ix1; ix++) {
		for (let iy = iy0; iy <= iy1; iy++) {
			jobs.push(demTile(L, ix, iy).then(g => grids.set(ix + "/" + iy, g)));
		}
	}
	await Promise.all(jobs);
	let vals = [...grids.values()];
	if (vals.every(g => g == null)) { return null; }				// 이 레벨은 전부 없음
	let complete = vals.every(g => g != null);						// 하나라도 비면 상위 레벨로 메운다
	// **빠진 칸은 대체하지 않는다.** 한때 받아 둔 다른 칸으로 때웠는데(줄무늬를 막으려고), 그건
	// 바다처럼 DEM 이 없는 곳에 **가짜 지형**을 그려 해안선에 줄을 만들었다. 대신 null 을 돌려주고
	// 호출부가 "자료 없음"으로 처리한다(음영을 아예 얹지 않는다).
	// 경위도 → 높이. **격자 전체를 하나의 노드 좌표계로 보고 3차(Catmull-Rom) 보간**한다.
	// 이중선형은 칸 경계에서 기울기가 꺾여(C0), 확대하면 그 꺾임이 **격자 모양 얼룩**으로 드러났다
	// (실기 지적 — DEM 12m 격자가 z16+ 에서 화면 몇 픽셀씩 차지한다). 3차는 C1 이라 매끄럽다.
	// 노드 좌표: 칸 하나가 64칸(65노드)이고 **경계 노드는 이웃 칸과 같은 값**(실측 확인)이라
	// 전역 노드 번호 = 칸번호×64 + 칸안번호 로 이어 붙일 수 있다.
	let ROWS = 64 * 5 * Math.pow(2, L);					// 전역 행 수(북에서 남으로)
	let nodeAt = (GX, GY) => {
		let ix = Math.floor(GX / 64), gx = GX - ix * 64;
		let ry = Math.floor(GY / 64), gy = GY - ry * 64;
		let iy = (5 * Math.pow(2, L)) - 1 - ry;			// IDY 는 남쪽이 0
		let g = grids.get(ix + "/" + iy);
		if (g == null) { return null; }
		return g[gy * DEM_N + gx];
	};
	let cr = (p0, p1, p2, p3, t) => {					// Catmull-Rom
		let t2 = t * t, t3 = t2 * t;
		return 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
	};
	return { complete: complete, fn: function height(lon, lat) {
		let GXf = (lon + 180) / span * 64;
		let GYf = (90 - lat) / span * 64;				// 북에서 남으로
		if (GYf < 1 || GYf > ROWS - 2) { return null; }
		let gx0 = Math.floor(GXf), gy0 = Math.floor(GYf);
		let tx = GXf - gx0, ty = GYf - gy0;
		let rows = [];
		for (let j = -1; j <= 2; j++) {
			let c = [];
			for (let i = -1; i <= 2; i++) {
				let v = nodeAt(gx0 + i, gy0 + j);
				if (v == null) { return null; }			// 칸이 없으면 음영을 얹지 않는다(가짜 지형 금지)
				c.push(v);
			}
			rows.push(cr(c[0], c[1], c[2], c[3], tx));
		}
		return cr(rows[0], rows[1], rows[2], rows[3], ty);
	} };
}
// ── 고도 색조(hypsometric tint) ────────────────────────────────────────────
// 종이 지형도처럼 **높이에 따라 바탕색**을 얹는다(사용자 요청). 음영이 형태를 주고, 색조가
// 고도를 준다 — 저지대 초록 → 구릉 카키 → 산지 갈색 → 고산 회백. 벡터 색을 완전히 덮지 않도록
// 알파는 낮게(HYPSO_ALPHA) 두고, 음영과 같은 자리(스타일의 hillshade 위치)에서 함께 합성한다.
const HYPSO = [
	[0,    [176, 200, 158]], [200,  [200, 209, 152]], [500,  [214, 201, 142]],
	[900,  [206, 178, 128]], [1300, [188, 154, 118]], [1800, [186, 170, 160]], [2500, [225, 225, 225]],
];
// 알파는 옅게. 0.42 로 뒀더니 산 전체가 카키색 판이 돼 지형색(숲·초지)이 사라졌다(실기 지적).
// 고도띠가 이산이라 알파가 낮을수록 띠 경계도 눈에 덜 띈다.
const HYPSO_ALPHA = 0.2;
// **색조는 고도띠로만 얹는다.** 연속 색조는 팔레트(256색)를 벗어나 계단이 지고, 저지대까지
// 물들여 "도심·평지가 어두워 보인다"는 지적을 낳았다. 60m 아래는 색조 없음.
const HYPSO_BAND_LO = 60;

function bandOf(h) {
	if (h < 350) { return 0; }
	if (h < 750) { return 1; }
	if (h < 1300) { return 2; }
	return 3;
}
// **산지 마스크 안에서만(2026-08-31 절충).** 전면 색조는 평평한 고지대 시가지·나대지의 바탕색을
// 물들여 한 번 뺐다가("바탕색이 바뀌는 건 빼자"), landcover/park 마스크 안(산지·녹지)에만 얹는
// 절충으로 되살렸다(사용자 지시). 마스크 밖은 관통 음영이 있어도 색조는 없다 — 픽셀 루프의
// band 계산이 마스크를 같이 본다.
let hypso = true;						// 음영과 함께 켜고 끈다(setHillshade 의 두 번째 인자와 별도)

export function setHypso(on) { hypso = !!on; }
function hypsoColor(h) {
	if (h <= HYPSO[0][0]) { return HYPSO[0][1]; }
	for (let i = 1; i < HYPSO.length; i++) {
		if (h <= HYPSO[i][0]) {
			let [h0, c0] = HYPSO[i - 1], [h1, c1] = HYPSO[i];
			let t = (h - h0) / (h1 - h0);
			return [c0[0] + (c1[0] - c0[0]) * t, c0[1] + (c1[1] - c0[1]) * t, c0[2] + (c1[2] - c0[2]) * t];
		}
	}
	return HYPSO[HYPSO.length - 1][1];
}

// 렌더된 픽셀에 음영을 입힌다. **광원·과장·색은 스타일의 hillshade 레이어를 따른다**(applyStyle 에서
// 물어 둔 hillshadeSpec). 없으면 아래 기본값 — 검정 그림자 + 흰 하이라이트, 북서 45°.
// MapLibre 의미를 따라: 빛을 등진 면에 **그림자색을 알파 합성**, 마주한 면에 하이라이트색을 합성한다.
// (Stamen Terrain 은 하이라이트가 투명이라 어두워지기만 한다 — 실측 사양 그대로다.)
// 사양 없는 스타일(우리가 만든 것들·OSM Basic 등)의 기본값. **불투명 검정은 쓰지 않는다** —
// 처음에 그림자 rgba(0,0,0,1)·과장 0.5 로 뒀더니 OSM Basic 이 회색 판으로 덮여 지도 색이 죽었다.
// 그림자는 짙은 남회색을 60% 로, 하이라이트는 흰색 30% 로 — 색을 살린 채 기복만 읽히게 한다.
let emptyMask = null;	// 마스크 없는 타일용 전부-0 마스크(재사용) — applyHillshade 주석 참고
const HS_DEFAULT = {
	"hillshade-shadow-color": "rgba(45,48,58,0.6)",
	"hillshade-highlight-color": "rgba(255,255,255,0.3)",
	"hillshade-exaggeration": 0.5,
	"hillshade-illumination-direction": 315,
};
async function applyHillshade(ctx, z, x, y, mask) {
	// **마스크 없는 타일은 "전부 마스크 밖"으로 취급한다(2026-08-31).** landcover 피처가 없는
	// 타일은 mask 가 null 인데, 이걸 "육지 전체"로 해석하면 이웃(마스크 있는) 타일과 톤이 갈려
	// **타일 크기의 사각 얼룩**이 된다(실기: 중국 장자커우 일대 패치워크 / 울산 성안동 도심).
	// 전부-0 마스크로 바꿔치면 규칙이 픽셀 단위로 통일된다: 색조·저경사 음영은 없음,
	// **급경사 관통(aS≥0.06, z14 이하)만** 남는다 — 북한 산악 무음영 블록 해법(r36)은 그대로 산다.
	if (!mask) {
		if (z >= 15) { return false; }			// 깊은 줌은 관통도 없으니 통째로 생략(성능)
		if (!emptyMask) { emptyMask = new Uint8Array(TILE * TILE); }
		mask = emptyMask;
	}
	// 패딩 한 노드 = STEP/256 타일 = 그만큼의 경위도. 넉넉히 두 노드분을 여유로 준다.
	let padDeg = 2 * (4 / TILE) * (360 / Math.pow(2, z));
	let sample = await demSampler(z, x, y, padDeg);
	if (sample == null) { return false; }
	let spec = hillshadeSpec || HS_DEFAULT;
	let getp = (k) => (spec[k] != null ? spec[k] : HS_DEFAULT[k]);
	let exag = numAt(getp("hillshade-exaggeration"), z);
	if (typeof exag !== "number") { exag = 0.5; }
	exag *= hillshadeStrength;						// 칩의 세기(기본 1.0)와 곱
	// **줌으로 끄지 않는다**(사용자 지시: 확대해도 굴곡이 보여야 한다). 한때 z15+ 를 재웠는데
	// 가까이서 지형을 볼 수 없다는 지적이 나왔다 — 대신 경사 게이트가 평지만 걸러 낸다.
	let dir = numAt(getp("hillshade-illumination-direction"), z);
	if (typeof dir !== "number") { dir = 315; }

	let n = Math.pow(2, z);
	let lon0 = x / n * 360 - 180, lonSpan = 360 / n;
	let latOf = (yy) => { let t = Math.PI * (1 - 2 * yy / n); return 180 / Math.PI * Math.atan(Math.sinh(t)); };
	let midLat = latOf(y + 0.5);
	// 격자 노드 65×65(= DEM 원본과 같은 급)에 **한 칸씩 패딩**을 둔다. 패딩이 없으면 타일 가장자리에서
	// 한쪽만 보는 미분이 되어 이웃 타일과 값이 어긋나고, 그게 **타일 경계마다 어두운 줄**로 보인다
	// (실기 확인). 패딩 노드는 타일 밖 좌표를 샘플할 뿐 그리지는 않는다.
	const STEP = 4, GI = TILE / STEP + 1, PAD = 1, GN = GI + PAD * 2;
	let mPerNodeX = lonSpan / TILE * STEP * 111320 * Math.cos(midLat * Math.PI / 180);
	let mPerNodeY = (latOf(y) - latOf(y + 1)) / TILE * STEP * 111320;
	// 높이와 함께 **육지 마스크**를 만든다. 바다(≤0m)와 자료 없음(null)은 음영 대상이 아니다 —
	// 육지 50m 옆이 0m 로 뚝 떨어지면 해안선을 따라 검은 줄이 생긴다(실기 보고: "바닷가에 줄").
	const SEA_M = 0.5;
	let hs = new Float32Array(GN * GN);
	let land = new Uint8Array(GN * GN);
	let landCount = 0;
	for (let j = 0; j < GN; j++) {
		let lat = latOf(y + ((j - PAD) * STEP) / TILE);
		for (let i = 0; i < GN; i++) {
			let h = sample(lon0 + ((i - PAD) * STEP) / TILE * lonSpan, lat);
			let ok = (h != null && h > SEA_M);
			hs[j * GN + i] = ok ? h : 0;
			land[j * GN + i] = ok ? 1 : 0;
			if (ok) { landCount++; }
		}
	}
	if (landCount === 0) { return false; }		// 전부 바다 — 손대지 않는다
	// **자료보다 잘게 그릴 때는 저역통과.** DEM 격자(L13 ≈ 12m)보다 노드 간격이 촘촘해지면
	// 12m 규모의 미세 기복이 화면에서 얼룩덩어리로 커진다(실기 지적, z16+). 격자/노드 비율만큼
	// 3×3 이항 평활을 돌린다 — 큰 형태(능선·골짜기)는 남고 자잘한 것만 눌린다.
	// **원하는 레벨이 아니라 실제로 쓴 레벨**로 계산해야 한다. 고해상도가 없어 상위 레벨로 폴백한
	// 지역(일본 L9·바다 L7)에서 원하는 레벨로 계산했더니 평활이 0 패스가 되어 **블록 무늬**가 남았다.
	// **가장 거친 레벨 기준으로 평활한다(2026-08-31).** 결손 폴백으로 한 타일에 L13·L11 칸이 섞이면
	// 세밀한 레벨(usedL) 기준 패스로는 거친 칸이 덜 눌려 칸 단위로 질감이 달라진다("레벨이 달라
	// 보인다" — 실기, 고성 원암리). 섞인 것 중 거친 쪽에 맞추면 질감이 고르다(세밀 칸은 약간 손해).
	let effL = (sample.levelCoarse > 0 ? sample.levelCoarse : sample.level);
	let demCellM = demTileSpan(effL > 0 ? effL : Math.max(1, Math.min(DEM_MAX_LEVEL, z - 3)))
		/ (DEM_N - 1) * 111320 * Math.cos(midLat * Math.PI / 180);
	// **ceil 이다(round 아님).** 노드 간격이 DEM 셀과 비슷해지는 순간(비율 1.0~1.5)부터 노드 잡음이
	// 블록 무늬로 보인다 — round 면 0패스가 되어 그대로 나온다(실기: 일본 z13, 1m 양자화된 해외 DEM).
	// 상한 3 → 6 (2026-08-31): z17+ 는 필요 패스가 4~6인데 3에서 잘려 12m 급 DEM 잡음이
	// 얼룩덩어리로 남았다(깊은 줌 실기). 패스당 3×3 이항 평활 O(67²)라 6패스도 비용은 무시 수준.
	// 깊은 줌(z15+)은 등화에 +2패스 더 — 등화까지만 하면 12m 요철이 화면에서 아메바 모양
	// 회색 반점으로 남는다(실기: "산지역 음영이 이상하다, 부드럽게"). 패스당 O(67²)라 비용 무시.
	let extraP = Math.max(0, Math.min(2, z - 14));
	let passes = Math.max(0, Math.min(8, Math.ceil(Math.log2(demCellM / Math.max(1e-6, mPerNodeX))) + extraP));
	self.__HS_LV = sample.level; self.__HS_PASS = passes;		// 계측용(__HS_DEBUG 로그)
	for (let pz = 0; pz < passes; pz++) {
		let tmp = new Float32Array(GN * GN);
		for (let j = 0; j < GN; j++) {
			for (let i = 0; i < GN; i++) {
				let sum = 0, wsum = 0;
				for (let dj = -1; dj <= 1; dj++) {
					for (let di = -1; di <= 1; di++) {
						let jj = j + dj, ii = i + di;
						if (jj < 0 || jj >= GN || ii < 0 || ii >= GN || !land[jj * GN + ii]) { continue; }
						let w = (di === 0 ? 2 : 1) * (dj === 0 ? 2 : 1);
						sum += hs[jj * GN + ii] * w; wsum += w;
					}
				}
				tmp[j * GN + i] = wsum > 0 ? sum / wsum : hs[j * GN + i];
			}
		}
		hs.set(tmp);
	}
	let img = ctx.getImageData(0, 0, TILE, TILE);
	let d8 = img.data;
	// **바탕색은 타일이 실제로 그린 색에서 센다.** 스타일에서 추정하던 시절엔 줌별 불투명도 합성 탓에
	// 화면의 98%를 차지하는 색(202,228,190)이 후보에서 빠져 램프가 통째로 헛돌았다(실측).
	// 4픽셀 간격 표본이면 넓은 면은 반드시 걸린다(16k 표본).
	let hist = new Map();
	for (let py = 0; py < TILE; py += 4) {
		for (let px = 0; px < TILE; px += 4) {
			let o = (py * TILE + px) * 4;
			if (mask && !mask[py * TILE + px]) { continue; }		// 지형 마스크 안만 램프 대상
			let k = (d8[o] << 16) | (d8[o + 1] << 8) | d8[o + 2];
			hist.set(k, (hist.get(k) || 0) + 1);
		}
	}
	let tops = [...hist.entries()].sort((a, b) => b[1] - a[1]).slice(0, HS_BASES_MAX)
		.filter(e => e[1] >= 32)			// 표본 16,384 중 32(0.2%) 미만은 바탕이 아니다
		.map(e => [(e[0] >> 16) & 255, (e[0] >> 8) & 255, e[0] & 255]);
	if (tops.length === 0) { return false; }		// 녹색 면이 없는 타일(도심·바다) — 손대지 않는다
	// **이 타일에 실제로 있는 고도띠만** 등록한다. 대부분의 타일은 1~2개 띠만 걸치므로,
	// 아낀 예산이 그대로 음영 계단 수가 된다(전 띠를 등록하면 계단이 7개까지 떨어진다).
	let bandSet = [];
	for (let k = 0; k < GN * GN; k++) {
		let bi = (hypso && land[k] && hs[k] >= HYPSO_BAND_LO) ? bandOf(hs[k]) + 1 : 0;	// 색조 꺼짐이면 띠 0개 — 예산 전부 음영 계단으로
		if (bandSet.indexOf(bi) < 0) { bandSet.push(bi); }
	}
	bandSet.sort((a, b) => a - b);
	// **바탕이 어두우면 그림자·하이라이트를 바꿔 쓴다**(hsColors). 램프와 합성이 같은 값을 봐야 한다.
	let lum0 = (tops[0][0] * 299 + tops[0][1] * 587 + tops[0][2] * 114) / 1000;
	hsDarkBase = (lum0 < 110);
	palResetTile();
	buildTerrainRamp(tops, bandSet);
	let cc = hsColors(spec);
	let shadowC = cc.sh, highC = cc.hi;
	// ── 다중방향 음영기복(multidirectional hillshade) ──────────────────────────
	// 광원 하나로 비추면 **빛을 등진 사면이 통째로 뭉개져** 그쪽 지형을 읽을 수 없다. 그래서
	// gdaldem 의 `hillshade -multidirectional`(USGS Barron 의 oblique-weighted 방식)처럼
	// **네 방향에서 비추고 가중 평균**한다: 주 방향 기준 −90° / −45° / 0° / +45°, 가중치 1:2:2:1.
	// 정면(0°)과 그 옆(−45°)에 무게를 실어 주 방향의 인상은 남기되, 등진 사면도 다른 광원이 살린다.
	// 태양 고도는 45° 고정(관행) — 스타일의 illumination-direction 이 주 방향을 정한다.
	// **하드 클램프 + 감마는 쓰지 않는다.** 게인 3.2 로 벌린 뒤 ±1 에서 자르니 확대했을 때 사면 대부분이
	// 최대치에 붙어 **회색 판으로 포화**됐다(실기 지적). tanh 로 부드럽게 재우면 같은 대비에서
	// 계조가 살아 남는다 — 광역에서는 능선이 그대로 또렷하고, 확대해도 판이 되지 않는다.
	const HS_AZ_OFF = [-90, -45, 0, 45], HS_W = [1, 2, 2, 1], HS_GAIN = 2.4;
	// 경사 게이트 임계(기울기 = tan θ). DEM 복호 뒤에는 값이 진짜 미터라 각도로 말할 수 있다.
	// **줌에 따라 올린다(2026-08-31).** 고정 2°→12° 는 광역에서는 평지를 잘 지키지만, z15+ 에서는
	// 12m 격자 DEM 의 완경사 미세기복(밭·구릉)이 2° 를 넘겨 마스크 안 landcover 가 회색 얼룩이 된다
	// (실기 재보고 — 흰 바탕은 관통 금지로 이미 깨끗). 확대할수록 "진짜 사면"만 남긴다:
	// z14 이하 2°/12° 그대로, z16 5°/17°, z18+ 8°/22°.
	let zx = Math.max(0, Math.min(4, z - 14));
	const SLOPE_LO = Math.tan((2 + 1.5 * zx) * Math.PI / 180), SLOPE_HI = Math.tan((12 + 2.5 * zx) * Math.PI / 180);
	// **줌 감쇠(2026-08-31).** 확대할수록 음영 세기를 부드럽게 낮춘다 — z14 이하 1.0, z16 ×0.59,
	// z18+ ×0.42. 전에 z15+ 를 통째로 재웠다가 "확대해도 굴곡이 보여야 한다"로 기각된 적이 있어
	//(위 주석) 끄는 게 아니라 감쇠만 한다. 경사 게이트 상향과 함께 평지 얼룩·산지 반점을 잡는다.
	const HS_ZFADE = 1 / (1 + 0.35 * zx);
	let wSum = HS_W[0] + HS_W[1] + HS_W[2] + HS_W[3];
	let el = 45 * Math.PI / 180, cosZ = Math.sin(el);		// 평지에서의 조도(= sin(고도))
	let lights = HS_AZ_OFF.map((off, k) => {
		let a = (dir + off) * Math.PI / 180;
		return { sx: -Math.cos(el) * Math.sin(a), sy: Math.cos(el) * Math.cos(a), sz: Math.sin(el), w: HS_W[k] / wSum };
	});
	let shA = new Float32Array(GN * GN), hiA = new Float32Array(GN * GN);
	for (let j = 0; j < GN; j++) {
		for (let i = 0; i < GN; i++) {
			if (!land[j * GN + i]) { shA[j * GN + i] = 0; hiA[j * GN + i] = 0; continue; }	// 바다·무자료
			// 이웃이 바다면 그 방향은 **자기 높이와 같다고** 본다 — 해안 절벽을 만들지 않는다.
			let iL = (i > 0 && land[j * GN + i - 1]) ? i - 1 : i;
			let iR = (i < GN - 1 && land[j * GN + i + 1]) ? i + 1 : i;
			let jU = (j > 0 && land[(j - 1) * GN + i]) ? j - 1 : j;
			let jD = (j < GN - 1 && land[(j + 1) * GN + i]) ? j + 1 : j;
			let dzdx = (iR === iL) ? 0 : (hs[j * GN + iR] - hs[j * GN + iL]) / ((iR - iL) * mPerNodeX);
			let dzdy = (jD === jU) ? 0 : (hs[jD * GN + i] - hs[jU * GN + i]) / ((jD - jU) * mPerNodeY);
			// **완만한 곳은 음영을 재운다.** 게인(3.2)이 0.5° 경사까지 눈에 보이게 키워서 평야가
			// 통째로 어두워졌다(실기 지적). 경사 2° 아래는 0, 12° 위는 100% 로 매끄럽게 올린다
			// — 색조(hypso)는 그대로 두므로 평야도 고도색은 남는다.
			let gmag = Math.sqrt(dzdx * dzdx + dzdy * dzdy);
			let sw = (gmag - SLOPE_LO) / (SLOPE_HI - SLOPE_LO);
			if (sw <= 0) { shA[j * GN + i] = 0; hiA[j * GN + i] = 0; continue; }
			if (sw > 1) { sw = 1; } else { sw = sw * sw * (3 - 2 * sw); }		// smoothstep
			sw *= HS_ZFADE;		// 줌 감쇠 — 그림자·하이라이트 공통(위 주석)
			let len = Math.sqrt(dzdx * dzdx + dzdy * dzdy + 1);
			let dot = 0;
			for (let k = 0; k < 4; k++) {
				let L = lights[k];
				let c = (-dzdx * L.sx + dzdy * L.sy + L.sz) / len;
				dot += L.w * (c < 0 ? 0 : c);		// 음수(완전한 그늘)는 0 — 광원별로 자른 뒤 섞는다
			}
			// 평지(dot = cosZ)를 0 으로 두고 위아래로 가른다 — 평지는 스타일 색이 그대로 남는다.
			let d = (dot - cosZ) / (1 - cosZ);		// −1(등짐) … 0(평지) … 1(정면)
			// 다중방향은 광원별로 잘라 평균하므로 |d| 가 작다(0.05~0.2) → 게인으로 벌리고 tanh 로 재운다.
			d = Math.tanh(d * HS_GAIN);
			shA[j * GN + i] = d < 0 ? Math.min(1, -d) * exag * shadowC[3] * sw : 0;
			hiA[j * GN + i] = d > 0 ? Math.min(1, d) * exag * highC[3] * sw : 0;
		}
	}
	let landF = new Float32Array(GN * GN);
	for (let k = 0; k < GN * GN; k++) { landF[k] = land[k]; }
	let bil = (arr, i0, j0, tx, ty) => {
		let a = arr[j0 * GN + i0], b = arr[j0 * GN + i0 + 1];
		let c = arr[(j0 + 1) * GN + i0], e = arr[(j0 + 1) * GN + i0 + 1];
		return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + e * tx) * ty;
	};
	for (let py = 0; py < TILE; py++) {
		let gy = py / STEP + PAD, j0 = Math.min(GN - 2, gy | 0), ty = gy - j0;
		for (let px = 0; px < TILE; px++) {
			let gx = px / STEP + PAD, i0 = Math.min(GN - 2, gx | 0), tx = gx - i0;
			let aS = bil(shA, i0, j0, tx, ty), aH = bil(hiA, i0, j0, tx, ty);
			let hh = hypso ? bil(hs, i0, j0, tx, ty) : 0;
			let landHere = hypso ? bil(landF, i0, j0, tx, ty) : 0;
			// **고도띠**: 팔레트에 등록한 대표 높이 색만 쓴다(연속 색조는 팔레트를 벗어나 계단이 진다).
			// 60m 아래는 색조 없음 — 도심·평야가 초록으로 물드는 것을 막는다(실기 지적).
			let band = ((!mask || mask[py * TILE + px]) && landHere > 0.5 && hh >= HYPSO_BAND_LO) ? bandOf(hh) : -1;	// 색조는 산지 마스크 안에서만(절충)
			if (aS < 0.002 && aH < 0.002 && band < 0) { continue; }
			let o = (py * TILE + px) * 4;
			let r = d8[o], g = d8[o + 1], b = d8[o + 2];
			// 마스크 밖(도시·물·나대지)은 지도 색 그대로 — 단 **경사 음영이 충분히 강하면 관통**한다
			// (2026-08-28). OSM landcover 가 없는 산악(북한·민통선)이 육지 전체 '나대지'로 떨어져
			// 커버리지 경계 모양의 무음영 흰 블록이 됐다(진부령 서측 실기). 도시·평야는 경사가
			// 작아 aS/aH 가 문턱을 못 넘으므로 원래 보호가 유지된다.
			// **깊은 줌(z15+)에서는 관통 금지(2026-08-31).** 관통은 광역 뷰(z14 이하)에서 landcover 없는
			// 산악(북한 등)이 통째로 무음영 블록이 되는 것을 막는 장치인데, 확대해서 보면 흰 나대지·
			// 농경지의 **바탕색을 회색 얼룩으로 바꿔** 놓는다(실기: 고성 원암리 "바탕색이 바뀌는 건 빼자").
			if (mask && !mask[py * TILE + px] && (z >= 15 || (aS < 0.06 && aH < 0.06))) { continue; }
			if (band >= 0) {
				let hc = hypsoColor(HYPSO_BAND_H[band]);
				r += (hc[0] - r) * HYPSO_ALPHA; g += (hc[1] - g) * HYPSO_ALPHA; b += (hc[2] - b) * HYPSO_ALPHA;
			}
			// **팔레트 계단에 스냅**한다. 안 하면 8비트 인덱싱이 제멋대로 가까운 색을 골라
			// 넓은 사면이 몇 개 색으로 뭉친다(실측: 산지 타일 38색, 상위 5색이 85%).
			if (aS > 0) {
				aS = Math.round(aS / hsMaxS * hsShadeN) / hsShadeN * hsMaxS;
				r += (shadowC[0] - r) * aS; g += (shadowC[1] - g) * aS; b += (shadowC[2] - b) * aS;
			}
			if (aH > 0) {
				aH = Math.round(aH / hsMaxH * hsHighN) / hsHighN * hsMaxH;
				r += (highC[0] - r) * aH; g += (highC[1] - g) * aH; b += (highC[2] - b) * aH;
			}
			d8[o] = r; d8[o + 1] = g; d8[o + 2] = b;
		}
	}
	if (self.__HS_DEBUG) {
		let smp = [];
		for (let k = 0; k < 5; k++) {
			let px = 40 + k * 40, py = 128, o = (py * TILE + px) * 4;
			smp.push(px + ":" + d8[o] + "," + d8[o + 1] + "," + d8[o + 2]);
		}
		let mnS = 9, mxS = -9;
		for (let k = 0; k < shA.length; k++) { if (shA[k] < mnS) { mnS = shA[k]; } if (shA[k] > mxS) { mxS = shA[k]; } }
		console.log("[hs]", z + "/" + x + "/" + y, "maxS=" + hsMaxS.toFixed(3), "shA " + mnS.toFixed(3) + "~" + mxS.toFixed(3),
			"steps " + hsShadeN + "/" + hsHighN, "px " + smp.join(" "));
	}
	ctx.putImageData(img, 0, 0);
	return true;
}

// iyeti78_260921 **일방통행 화살표(자체 패스)는 걷어냈다 — 실기 "도로에서 방향표시는 빼자".**
// 2026-09-01 에 실기 요청으로 넣었던 것이다(z16+ 에서 transportation 의 oneway=1/-1 라인을 따라
// ~90px 간격 V자). 되살리려면 git 이력에서 drawOnewayArrows / ONEWAY_MIN_Z 를 찾을 것.
// ── 지하철 노선·출구 (2026-09-03) ───────────────────────────────────
// 「대중교통」 스타일에서 노선색·출구 번호·역사 발자국을 **타일에 직접 그린다**.
// 엔진 폴리곤으로 올리면 지형고도가 필요한데 카메라 밖은 DEM 이 로드 전이라 0 이다
// (실측 부산 terr=0) — 바닥 칠이 통째로 묻힌다. 타일 픽셀은 곧 지도라 그 문제가 없고,
// 모든 줌에서 나오며(소스 maxzoom 14 와 무관) 드로우콜도 안 는다.
//
// **권역별 지연 로드**: 세계 41권역이면 6MB 라 통째로 못 든다. index.json 으로 권역 상자만
// 받고, 타일과 겹치는 권역 파일만 받아 캐시한다(생성기 tools/make_subway.py).
// **권역셋 팩토리** — 지하철과 자전거 종주길이 같은 구조를 쓴다(index.json + 권역 파일 지연 로드).
// 두 벌을 복사해 두면 한쪽만 고치는 사고가 난다(렌더 코어를 SW·워커로 복사해 뒀다가 겪은 것과 같다).
function makeRegionSet(dir, tag, parse) {
	let index = null;				// [{id, bbox:[s,w,n,e], file}]
	let indexReady = null;
	const region = new Map();		// id -> parse() 결과
	const loading = new Map();		// id -> Promise
	let on = false;

	async function loadIndex() {
		try {
			let r = await fetch(new URL(dir + "index.json", self.location.href).href);
			if (!r.ok) { throw new Error("HTTP " + r.status); }
			let j = await r.json();
			index = (j.regions || []).filter(x => x && x.bbox && x.file);
			console.log("[" + tag + "] 권역 " + index.length + "개 색인");
		} catch (e) {
			index = [];
			console.warn("[" + tag + "] 색인 실패", e);
		}
	}

	function loadRegion(r) {
		let pr = loading.get(r.id);
		if (pr) { return pr; }
		pr = (async () => {
			try {
				let res = await fetch(new URL(dir + r.file, self.location.href).href);
				if (!res.ok) { throw new Error("HTTP " + res.status); }
				region.set(r.id, parse(await res.json(), r.id));
			} catch (e) {
				region.set(r.id, parse({}, r.id));		// 재시도 폭주 방지
				console.warn("[" + tag + "] " + r.id + " 로드 실패", e);
			}
		})();
		loading.set(r.id, pr);
		return pr;
	}

	return {
		get on() { return on; },
		setOn(v) {
			on = !!v;
			if (on && indexReady == null) { indexReady = loadIndex(); }
		},
		// 이 타일에 필요한 권역을 확보한다. **renderTile 이 이걸 await 해야 한다** —
		// 안 기다리면 데이터가 빠진 타일이 그대로 캐시된다(실측: z18 에 색 노선 없음).
		async ensureFor(z, x, y) {
			if (!on) { return; }
			if (indexReady) { await indexReady; }
			if (!index || !index.length) { return; }
			let [lon0, lat0, lon1, lat1] = tileLonLatBox(z, x, y, 0.1);
			let jobs = null;
			for (let r of index) {
				let [s0, w0, n0, e0] = r.bbox;
				if (e0 < lon0 || w0 > lon1 || n0 < lat0 || s0 > lat1) { continue; }
				if (region.has(r.id)) { continue; }
				(jobs || (jobs = [])).push(loadRegion(r));
			}
			if (jobs) { await Promise.all(jobs); }
		},
		// 이 타일 상자와 겹치는 권역들의 데이터(이미 받아 둔 것만).
		regionsIn(lon0, lat0, lon1, lat1) {
			let out = null;
			if (!index) { return out; }
			for (let r of index) {
				let [s0, w0, n0, e0] = r.bbox;
				if (e0 < lon0 || w0 > lon1 || n0 < lat0 || s0 > lat1) { continue; }
				let d = region.get(r.id);
				if (d) { (out || (out = [])).push(d); }
			}
			return out;
		},
	};
}

const subwaySet = makeRegionSet("./appdata/subway/", "subway", (j, id) => {
	let lines = [];
	for (let ln of (j.lines || [])) {
		for (let path of (ln.paths || [])) {
			if (!path || path.length < 2) { continue; }
			lines.push(Object.assign(bbox2(path), { path, colour: ln.colour || "#7A7F8C" }));
		}
	}
	let exits = (j.exits || []).filter(e => e && isFinite(e.lon) && isFinite(e.lat));	// col(노선색)·ref·wc 를 그대로 들고 간다
	if (lines.length || exits.length) {
		console.log("[subway] " + id + " 노선조각 " + lines.length + " · 출구 " + exits.length);
	}
	return { lines, exits };
});

// 자전거 종주길(국가·국제 노선). 지하철과 달리 **이름표를 같이 싣는다** — 노선이 길어
// 어느 종주길인지가 색만으로는 안 갈린다(생성기 tools/make_cycle.py).
const cycleSet = makeRegionSet("./appdata/cycle/", "cycle", (j, id) => {
	let lines = [];
	for (let rt of (j.routes || [])) {
		let paths = rt.paths || [], grades = rt.grades || [];
		for (let i = 0; i < paths.length; i++) {
			let path = paths[i];
			if (!path || path.length < 2) { continue; }
			// grades[i] 는 구간(정점 i→i+1)마다 한 글자인 경사 등급 문자열(tools/grade_cycle.py).
			// DEM 이 남한만 있어 해외 권역에는 없다 — 그때는 노선색 하나로 그린다.
			let g = grades[i];
			lines.push(Object.assign(bbox2(path), {
				path, colour: rt.colour || "#0B6FC4", name: rt.name || "", km: rt.km || 0,
				grade: (typeof g === "string" && g.length === path.length - 1) ? g : null,
			}));
		}
	}
	if (lines.length) { console.log("[cycle] " + id + " 노선조각 " + lines.length); }
	return { lines };
});

// 하이킹 노선(백두대간·정맥·둘레길·올레, 2026-09-11) — 자전거 종주길과 같은 구조.
// **colour 가 데이터에 없다**(생성기 tools/make_hiking.py, coverage 10%뿐이라 뺐다) — 색은
// 카테고리 4단으로 아래 hikingCategory() 가 정한다. 이름표는 자전거처럼 **엔진 라벨**이 담당
// (overlay-worker.js 의 emitHikingNames) — 그쪽은 색을 스스로 다시 판정해야 한다(overlay.js
// loadHikingRoutes 가 attaches, 아래 hikingCategory 와 반드시 같은 규칙을 유지할 것).
const hikingSet = makeRegionSet("./appdata/hiking/", "hiking", (j, id) => {
	let lines = [];
	for (let rt of (j.routes || [])) {
		for (let path of (rt.paths || [])) {
			if (!path || path.length < 2) { continue; }
			lines.push(Object.assign(bbox2(path), {
				path, name: rt.name || "", network: rt.network || "",
			}));
		}
	}
	if (lines.length) { console.log("[hiking] " + id + " 노선조각 " + lines.length); }
	return { lines };
});

let styleMeta = null;			// 스타일 metadata(팔레트 예약 목록 등)

export function setStationFill(on) { subwaySet.setOn(on); }
export function setCycleRoutes(on) { cycleSet.setOn(on); }
export function setHikingRoutes(on) { hikingSet.setOn(on); }

function bbox2(pts) {
	let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9;
	for (let c of pts) {
		if (c[0] < minx) { minx = c[0]; }
		if (c[0] > maxx) { maxx = c[0]; }
		if (c[1] < miny) { miny = c[1]; }
		if (c[1] > maxy) { maxy = c[1]; }
	}
	return { minx, miny, maxx, maxy };
}

// 경위도 → 이 타일의 캔버스 픽셀. z/x/y 는 화면 타일 기준(오버줌이어도 같은 식이다).
function lonLatToPx(lon, lat, z, x, y) {
	let n = Math.pow(2, z);
	let wx = (lon + 180) / 360 * n;
	let s = Math.sin(lat * Math.PI / 180);
	let wy = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
	return [(wx - x) * TILE, (wy - y) * TILE];
}

// 이 타일이 덮는 경위도 상자(여백 포함). 역사·노선이 같이 쓴다.
function tileLonLatBox(z, x, y, pad) {
	let n = Math.pow(2, z);
	let lon0 = x / n * 360 - 180, lon1 = (x + 1) / n * 360 - 180;
	let ty0 = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI;
	let ty1 = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 1) / n))) * 180 / Math.PI;
	let lat0 = Math.min(ty0, ty1), lat1 = Math.max(ty0, ty1);
	let mx = (lon1 - lon0) * pad, my = (lat1 - lat0) * pad;
	return [lon0 - mx, lat0 - my, lon1 + mx, lat1 + my];
}

// ── 타일 자신의 피처에 칠하기 (2026-09-04, 「남색 테두리 결함」 수정) ──────────────────────
// 스타일이 같은 지하철을 subway-case(흰 최대 11px)+subway(남색 최대 7.5px, z16)로 먼저 그리는데
// 권역 좌표로 그리는 우리 선(옛 6.0px)은 서로 **다른 소스**라 기하가 어긋나고 폭도 더 얇아
// 남색이 양옆으로 삐져나왔다(실측 잔존 남색: 빈 z16 8,027px · 프라하 z16 3,680px+tram 596px ·
// 종각 z16 2,518px). 해법은 자전거 종주길과 같다 — **타일 자신의 피처에 노선색을 직접 칠한다**
// (paintCycleOnTile 의 자매 함수). 같은 기하라 어긋날 수 없다.
// **필드는 짐작이 아니라 실측**(node 로 pbf 를 직접 받아 class/subclass 조합을 세었다, 2026-09-04):
//   class="transit", subclass ∈ {subway, light_rail, tram, monorail}
//   class="rail",    subclass="funicular"   ← funicular 은 transit 이 아니라 rail 아래에 있다
// (빈·프라하·종각·런던 DLR·마닐라 LRT·충칭·하네다 모노레일·리옹 푸니쿨라 8곳 표본으로 확인)
// **지하철 선형은 z14 타일에만 있다**(z8~13 각 도시 실측 0건 — "낮은 줌은 축약본이 아니다" 패턴,
// poi z11~14·건물 z13~14 와 같은 사정). 매칭도 z14 부터만 시도한다 — 그 아래는 후보가 없다.
const SUBWAY_TILE_MIN_Z = 14;
// **정점 거리 임계값·매칭 비율은 실측으로 정했다** — 두 단계 측정이 필요했다.
// 1) 권역 정점 → 타일 피처 최근접(선분거리)만 보면 중앙값 0.2~1.0m, 10m 안에서 대부분 포화된다
//    (빈 66.3%·프라하 79.7%·종각 72.7%). 그런데 실제 매칭은 **반대 방향**(타일 자신의 피처 →
//    권역 선분)이고 타일 피처는 tippecanoe 가 **같은 속성끼리 도시 전체를 하나의 MultiLineString
//    으로 합쳐** 놓는다(실측: 빈 z14 타일에 tram 피처가 **딱 1개**인데 그 안의 "링"은 20개 —
//    거의 다 이 타일과 무관한 도시 반대편 트랙이라 8정점 표본이 전부 벗어나 ratio 0.00이 나온다.
//    이건 무해하다 — 화면 밖 링은 스타일도 이 타일에 안 그린다). 진짜 이 타일을 지나가는 링은
//    소수인데, 그마저 권역 쪽 노선이 **평균 66조각/노선**(빈 2,304조각÷35노선)으로 잘게 쪼개져
//    있어 근처 조각 하나만으로는 8정점 중 다 못 잡는다(실측 ratio 0.50·0.33·0.22 같은 애매한 값).
// 2) 그래서 **후보 수집 반경을 넓히고**(아래 hits, 타일폭의 0.6배 패딩 — 빈 후보 5→25개, 프라하
//    2→59개) **거리·비율 문턱을 같이 스윕**해 잔존 남색 픽셀로 직접 골랐다(빈·프라하·종각 z16):
//    15m/60%(자전거와 같음) 1,607/3,277/0 → 25m/30% **181/0/0**(빈 97.7%·프라하 100% 감소) →
//    25m/20% 0/0/0(완전 소거되지만 상호환승역처럼 노선이 겹치는 곳에서 8정점 중 2개만 맞아도
//    엉뚱한 색을 다수결로 뽑을 위험이 커진다). **25m/30%** 를 택했다 — 남는 181px 는 실측상
//    crossover/spur 같은 관계에 안 걸린 지선 조각(자전거 3% 미매칭과 같은 성격)로 보인다.
const SUBWAY_MATCH_M = 25;
const SUBWAY_MATCH_RATIO = 0.3;

// 타일 피처 종류 → 스타일 레이어 id. **폭은 이 레이어에서 그대로 읽는다**(numAt) — 폭을 따로
// 베끼면 스타일이 바뀔 때 다시 어긋난다. subway·light_rail 만 흰 케이싱이 있다(스타일 참고,
// tram·monorail·funicular 는 케이싱 레이어가 없어 코어 색 하나뿐이다).
const SUBWAY_STYLE_MAP = {
	subway: { core: "subway", case: "subway-case" },
	light_rail: { core: "light-rail", case: "light-rail-case" },
	tram: { core: "tram", case: null },
	monorail: { core: "monorail", case: null },
	funicular: { core: "monorail", case: null },	// 스타일 monorail 레이어 필터가 funicular 도 문다
};

function subwayStyleKey(pr) {
	if (!pr) { return null; }
	if (pr.class === "transit") {
		let s = pr.subclass;
		return (s === "subway" || s === "light_rail" || s === "tram" || s === "monorail") ? s : null;
	}
	if (pr.class === "rail" && pr.subclass === "funicular") { return "funicular"; }
	return null;
}

function styleLayerById(id) {
	for (let l of styleLayers) { if (l.id === id) { return l; } }
	return null;
}

// 타일의 지하철류(subway/light_rail/tram/monorail/funicular) 피처 중 권역 노선과 겹치는 것만
// 노선색으로 덧칠한다. **폭은 스타일 레이어에서 그대로 읽는다** — subway-case(흰 케이싱)까지
// 덮어야 남색이 하나도 안 남는다(코어만 덮으면 흰 테두리 밖으로 남색 실선이 계속 보인다).
// 매칭은 paintCycleOnTile 과 같은 **선분 거리**(정점 최근접 금지 — 부산 지하철 실측 정점 간격
// 중앙 157m·최대 2,224m, 정점으로 재면 "가까운 노선 없음"이 나온다). 그린 피처 수를 돌려준다.
function paintSubwayOnTile(ctx, decoded, src, hits, z) {
	let layer = decoded && decoded.get("transportation");
	if (!layer || !layer.feats) { return 0; }
	let E = layer.extent;
	let n = 1 << src.z;
	const toLocal = (lon, lat) => {
		let wx = (lon + 180) / 360 * n;
		let sn = Math.sin(lat * Math.PI / 180);
		let wy = (0.5 - Math.log((1 + sn) / (1 - sn)) / (4 * Math.PI)) * n;
		return [(wx - src.x) * E, (wy - src.y) * E];
	};
	let segs = [], cols = [];
	for (let r of hits) {
		let prev = toLocal(r.path[0][0], r.path[0][1]);
		for (let q = 1; q < r.path.length; q++) {
			let cur = toLocal(r.path[q][0], r.path[q][1]);
			segs.push(prev[0], prev[1], cur[0], cur[1]);
			cols.push(r.colour);
			prev = cur;
		}
	}
	if (!segs.length) { return 0; }
	let latC = Math.atan(Math.sinh(Math.PI * (1 - 2 * (src.y + 0.5) / n))) * 180 / Math.PI;
	let tileM = 40075017 * Math.cos(latC * Math.PI / 180) / n;
	let tol = SUBWAY_MATCH_M / tileM * E, tol2 = tol * tol;

	const nearest = (X, Y) => {			// 가장 가까운 노선 선분의 색(허용 오차 안) 또는 null
		let bd = Infinity, bc = null;
		for (let i = 0, c = 0; i < segs.length; i += 4, c++) {
			let ax = segs[i] - X, ay = segs[i + 1] - Y;
			let bx = segs[i + 2] - X, by = segs[i + 3] - Y;
			let dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
			let t = L2 > 1e-9 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
			let px = ax + t * dx, py = ay + t * dy, dd = px * px + py * py;
			if (dd < bd) { bd = dd; bc = cols[c]; }
		}
		return bd <= tol2 ? bc : null;
	};

	let kf = TILE / E * src.scale, ox = src.ox * TILE, oy = src.oy * TILE;
	let mrg = 8 / kf;
	let vx0 = ox / kf - mrg, vx1 = (ox + TILE) / kf + mrg;
	let vy0 = oy / kf - mrg, vy1 = (oy + TILE) / kf + mrg;
	let k = TILE / 512;

	// 종류(subclass)별 케이싱·코어 폭을 스타일에서 한 번씩만 읽어 둔다.
	let widthCache = new Map();		// key -> {coreW, caseW}
	const widthsFor = (key) => {
		let ww = widthCache.get(key);
		if (ww) { return ww; }
		let m = SUBWAY_STYLE_MAP[key];
		let coreL = m && styleLayerById(m.core);
		let caseL = m && m.case && styleLayerById(m.case);
		let coreW = (coreL && numAt(coreL.paint["line-width"], z)) || 3;
		let caseW = (caseL && numAt(caseL.paint["line-width"], z)) || 0;
		ww = { coreW, caseW };
		widthCache.set(key, ww);
		return ww;
	};

	let byCore = new Map();			// "key|colour" -> {colour, runs:[]}
	let byCase = new Map();			// key -> runs:[]
	let painted = 0;
	let feats = layer.feats;
	for (let i = 0; i < feats.length; i++) {
		let f = feats[i];
		if (f.gtype !== 2 && f.gtype !== "LineString") { continue; }
		let key = subwayStyleKey(f.props);
		if (!key) { continue; }
		if (f.bx1 < vx0 || f.bx0 > vx1 || f.by1 < vy0 || f.by0 > vy1) { continue; }
		let coords = f.coords, ringEnds = f.ringEnds, start = 0;
		for (let ri = 0; ri < ringEnds.length; ri++) {
			let end = ringEnds[ri];
			// 정점을 최대 8개만 표본으로 봐 다수결 — 전 정점을 재면 밀집 타일에서 비싸다
			let step = Math.max(1, Math.floor((end - start) / 8));
			let ok = 0, tot = 0, vote = new Map();
			for (let q = start; q < end; q += step) {
				let c = nearest(coords[q * 2], coords[q * 2 + 1]);
				tot++;
				if (c) { ok++; vote.set(c, (vote.get(c) || 0) + 1); }
			}
			if (tot > 0 && ok / tot >= SUBWAY_MATCH_RATIO) {
				let bestC = null, bestN = 0;
				for (let [c, cnt] of vote) { if (cnt > bestN) { bestN = cnt; bestC = c; } }
				let ck = key + "|" + bestC;
				let arr = byCore.get(ck);
				if (!arr) { arr = { colour: bestC, runs: [] }; byCore.set(ck, arr); }
				arr.runs.push([coords, start, end]);
				let carr = byCase.get(key);
				if (!carr) { carr = []; byCase.set(key, carr); }
				carr.push([coords, start, end]);
				painted++;
			}
			start = end;
		}
	}
	if (!painted) { return 0; }
	ctx.save();
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	ctx.setLineDash([]);
	ctx.globalAlpha = 1;
	const strokeRuns = (runs) => {
		ctx.beginPath();
		for (let [cd, a, b2] of runs) {
			ctx.moveTo(cd[a * 2] * kf - ox, cd[a * 2 + 1] * kf - oy);
			for (let q = a + 1; q < b2; q++) { ctx.lineTo(cd[q * 2] * kf - ox, cd[q * 2 + 1] * kf - oy); }
		}
		ctx.stroke();
	};
	// **케이싱을 종류별로 먼저 깐다** — 스타일의 subway-case(흰 최대 11px)까지 덮어야 남색이
	// 하나도 안 남는다. +1.5px 여유는 스트로크 경계의 안티에일리어싱 번짐을 감안한 것이다.
	ctx.strokeStyle = "rgba(255,255,255,0.95)";
	for (let [key, runs] of byCase) {
		let { caseW } = widthsFor(key);
		if (caseW <= 0) { continue; }
		ctx.lineWidth = caseW + 1.5 * k;
		strokeRuns(runs);
	}
	for (let [ck, val] of byCore) {
		let key = ck.slice(0, ck.indexOf("|"));
		let { coreW, caseW } = widthsFor(key);
		// 케이싱이 없는 종류(트램·모노레일·푸니쿨라)는 우리 쪽 흰 테두리를 얇게 둘러 배경과 갈린다.
		if (caseW <= 0) {
			ctx.strokeStyle = "rgba(255,255,255,0.92)";
			ctx.lineWidth = coreW + 2.2 * k;
			strokeRuns(val.runs);
		}
		ctx.strokeStyle = val.colour;
		ctx.lineWidth = coreW + 1.2 * k;
		strokeRuns(val.runs);
	}
	ctx.restore();
	return painted;
}

// iyeti78_260922 **도로명 타일 직접 그리기는 걷어냈다.** 2026-09-21 에 넣었다가 같은 날 실기가
// "원래대로 돌리자, 지금 너무 이상하다"로 기각했고 그 뒤 기본 꺼짐으로만 남아 있었다. 죽은 분기를
// 두면 캐시 키 성분(nr)과 SW·워커 핸드셰이크(setRoadNames/roadnames 메시지)가 계속 딸려 다닌다.
// 도로명은 엔진 라벨이 그린다(overlay.js buildRoadImage + point.setLineAlign).
// **되살리려면 git 이력에서 `drawRoadNames` / `setRoadNames` / `?roadtile` 을 찾을 것** — 그 안에
// 소스레이어 실측(z4~14 등급별 존재 줌)도 같이 있다. 되살릴 때는 화면 품질(글자 겹침·간격·
// 등급별 노출)부터 손봐야 한다.

// ── 렌더 결과 영속 캐시 (2026-09-22) ─────────────────────────────────────────
// **왜 코어로 옮겼나.** 캐시 키와 정리 규칙이 vector-tile-sw.js 안에만 있었는데, 실제 기본
// 경로는 index.html 의 XHR 훅이 `/vtile/` 를 가로채 **렌더 워커로 직결**시켜 SW 를 지나지 않는다.
// 그래서 40MB 짜리 영속 캐시가 **한 번도 안 쓰이고**, 새로고침마다 화면 전체를 다시
// 디코드·드로우·인코딩했다(실측: 재방문 요청 1,248 -> 1,233 으로 거의 안 줄었다).
// 이제 워커가 직접 이 캐시를 읽고 쓴다. **키를 한 곳에서만 만들어야** SW 폴백 경로와 엇갈리지 않는다.
export const RENDER_CACHE = "vtile-render-v5";	// v5: 렌더 코어 공유화 — SW 폴백도 워커와 같은 파이프라인(bmp8)
export const RENDER_CACHE_MAX = 600;			// ≈ 600 × 66KB(bmp8) ≈ 40MB 상한
let g_styleKey = "boot";						// applyStyle 이 갱신
// iyeti78_260922 **RENDER_VER 이 여기로 왔다**(전에는 vector-tile-sw.js). 렌더 결과를 굽는 주체가
// 이 코어이고, 이제 워커·SW 가 같은 캐시를 쓰므로 버전도 한 곳에서만 정해야 한다.
// **렌더러를 고치면 이 숫자를 올릴 것.** 캐시 키에 들어가서 옛 타일이 자동으로 버려진다 —
// 안 올리면 사용자 브라우저에 옛 그림(디더 무늬·바다 위 회색 얼룩 등)이 계속 남는다.
// 변경 이력은 vector-tile-sw.js 의 (이전) 주석 줄에 그대로 남겨 두었다.
export const RENDER_VER = "r71";	// r71: BMP8 팔레트를 256칸·biClrUsed=0 으로 기록 — 음영 켠 산지의 검은 얼룩(2026-10-22)
// (이전) RENDER_VER = "r70";	// r70: 원격(192·외부) 접속의 벡터타일 소스를 map.egisos.com(openmaptiles)으로 전환 — 소스 데이터가 달라져 218 로 그린 옛 렌더 캐시와 섞이지 않게(2026-09-30)
// (이전) RENDER_VER = "r69";	// r69: 도로명 타일 렌더링 제거(엔진 라벨로 일원화) / r68: 렌더 결과 영속 캐시를 워커가 직접 사용 + 음영 z 임계 통일(6->7 주 경로)
export function renderCacheKey(z, x, y) {
	// 내용이 달라지는 축을 전부 넣는다 — 하나라도 빠지면 **다른 조건으로 구운 타일이 그대로 나온다**.
	return "/__vtile__/" + RENDER_VER + "/" + g_styleKey + "/"
		+ (drawBuildings ? 1 : 0) + (hillshade ? "h" : "") + (TILE === 512 ? "x2" : "")
		+ "/" + z + "/" + x + "/" + y;
}
let renderCachePuts = 0;
export async function renderCacheGet(z, x, y) {
	try {
		const c = await caches.open(RENDER_CACHE);
		return (await c.match(renderCacheKey(z, x, y))) || null;
	} catch (e) { return null; }		// Cache API 불가 환경이면 캐시 없이 진행
}
export async function renderCachePut(z, x, y, blob) {
	if (blob == null) { return; }
	try {
		const c = await caches.open(RENDER_CACHE);
		const key = renderCacheKey(z, x, y);
		// 워커가 여럿이라 같은 타일을 동시에 구울 수 있다 — 넣기 직전 한 번 더 본다.
		if (await c.match(key)) { return; }
		await c.put(key, new Response(blob, { headers: { "Content-Type": blob.type || "image/bmp" } }));
		// Cache API 에 LRU 는 없지만 keys() 가 삽입 순서를 유지하므로(Chromium) 앞에서부터 지운다.
		// 매번 세면 비싸서 **64회마다** 한 번만 — 상한을 최대 63장(≈4MB) 넘길 수 있고 그건 무해하다.
		if ((++renderCachePuts & 63) === 0) {
			const keys = await c.keys();
			if (keys.length > RENDER_CACHE_MAX) {
				for (const k of keys.slice(0, keys.length - RENDER_CACHE_MAX)) { c.delete(k); }
			}
		}
	} catch (e) {}
}


// **노선색은 모든 줌에서 나온다** — 타일에 직접 그리므로 소스 maxzoom(14)과 무관하다.
// 굵기는 줌에 따라 키운다(가까이 갈수록 도로와 눈에 띄게 갈려야 한다). z14+ 는 위 함수로
// 타일 자신의 피처에 칠해 스타일의 남색 테두리를 같은 기하로 덮는다 — 이 경로(자체 좌표 선)는
// 타일에 피처가 없거나 매칭이 실패했을 때만 쓰는 **폴백**이다(자전거 종주길과 같은 구조).
function drawSubwayLines(ctx, decoded, src, z, x, y) {
	if (!subwaySet.on) { return; }
	let [lon0, lat0, lon1, lat1] = tileLonLatBox(z, x, y, 0.08);
	// **매칭 후보(hits)는 더 넓게 모은다.** 권역 노선은 평균 66조각/노선으로 잘게 쪼개져 있어
	// (빈 2,304조각÷35노선) 타일 폭의 8% 패딩(위 lon0..lat1, 배지·폴백용)만으로는 근처 조각을
	// 놓친다(실측: 그 패딩으로는 빈 후보 5개 → 타일 자신의 트램 링과 매칭 실패). 0.6배로 넓히면
	// 25개로 늘어난다 — 매칭은 어차피 SUBWAY_MATCH_M(25m)로 걸러지므로 넓게 모아도 오탐이 늘지
	// 않는다(선분 자체가 멀면 그냥 후보에서 안 뽑힌다).
	let [hlon0, hlat0, hlon1, hlat1] = tileLonLatBox(z, x, y, 0.6);
	let regs = subwaySet.regionsIn(lon0, lat0, lon1, lat1);
	if (!regs) { return; }
	let k = TILE / 512;
	let w = (z <= 9 ? 1.6 : z <= 11 ? 2.4 : z <= 13 ? 3.2 : z <= 15 ? 4.4 : z <= 17 ? 6.0 : 8.0) * k;
	// 색이 같은 조각끼리 묶어 경로를 한 번씩만 칠한다(레이어 배칭과 같은 이유).
	let byColour = new Map();
	let hits = [];
	for (let d of regs) {
		for (let i = 0; i < d.lines.length; i++) {
			let r = d.lines[i];
			if (r.maxx < lon0 || r.minx > lon1 || r.maxy < lat0 || r.miny > lat1) { continue; }
			let arr = byColour.get(r.colour);
			if (!arr) { arr = []; byColour.set(r.colour, arr); }
			arr.push(r.path);
		}
		for (let i = 0; i < d.lines.length; i++) {
			let r = d.lines[i];
			if (r.maxx < hlon0 || r.minx > hlon1 || r.maxy < hlat0 || r.miny > hlat1) { continue; }
			hits.push(r);
		}
	}
	if (!byColour.size) { return; }
	// **팔레트에 자리를 잡아 둔다.** 타일은 256색 BMP8 이라 등록 안 된 색은 인코딩에서 가장
	// 가까운 기존 색으로 스냅된다(실측: 3호선 #EF7C1C 가 모노레일 #C07A2B 로 바뀌어 노선색이
	// 통째로 사라졌다 — 캔버스엔 4,470색인데 출력엔 0색). **스타일 접두에 넣지 않는다** —
	// 세계 노선색은 181종이라 접두로 넣으면 지형 램프 예산이 죽는다. 지형 램프와 같은 방식으로
	// **그 타일에 실제로 쓰인 색만** exact 등록한다(타일 끝에 palResetTile 이 되돌린다).
	for (let col of byColour.keys()) {
		let c = parseColor(col);
		palAdd(c[0], c[1], c[2], true);
	}
	// **z14+ 는 타일 피처에 칠한다**(위 함수 주석) — 매칭이 0이면(타일에 지하철 피처가 없거나
	// 이 노선이 안 걸리면) 아래 자체 선으로 폴백한다.
	if (z >= SUBWAY_TILE_MIN_Z && decoded && src) {
		let done = 0;
		try { done = paintSubwayOnTile(ctx, decoded, src, hits, z); } catch (e) { done = 0; }
		if (done > 0) { return; }
	}
	ctx.save();
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	ctx.setLineDash([]);
	ctx.globalAlpha = 1;
	const stroke = (paths) => {
		ctx.beginPath();
		for (let path of paths) {
			let p = lonLatToPx(path[0][0], path[0][1], z, x, y);
			ctx.moveTo(p[0], p[1]);
			for (let q = 1; q < path.length; q++) {
				p = lonLatToPx(path[q][0], path[q][1], z, x, y);
				ctx.lineTo(p[0], p[1]);
			}
		}
		ctx.stroke();
	};
	// 케이싱을 전부 먼저 깔아야 노선끼리 겹칠 때 흰 선이 위 노선을 자르지 않는다
	ctx.strokeStyle = "rgba(255,255,255,0.92)";
	ctx.lineWidth = w + 2.2 * k;
	for (let paths of byColour.values()) { stroke(paths); }
	ctx.lineWidth = w;
	for (let [col, paths] of byColour) {
		ctx.strokeStyle = col;
		stroke(paths);
	}
	ctx.restore();
}

// 출구 번호 배지. 확대해야 의미가 있으므로 z15 부터 점, z16 부터 번호를 찍는다.
// **아이콘으로 계단/에스컬레이터/엘리베이터를 가를 수 없다** — OSM 에 그 정보가 없다
// (출입구 노드에 태그가 없고, 별도 요소는 지하철과 연결이 0건. 근접 40m 매칭도 3~7%).
// 대신 휠체어 접근 가능(wc=y)이면 테두리를 굵게 한다.
// 색의 상대휘도(0~1). 배지 위 글자를 흰색으로 둘지 검은색으로 둘지 가른다.
function lumOf(css) {
	let c = parseColor(css);
	const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
	return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
}

function drawSubwayExits(ctx, z, x, y) {
	if (!subwaySet.on || z < 15) { return; }
	let [lon0, lat0, lon1, lat1] = tileLonLatBox(z, x, y, 0.06);
	let regs = subwaySet.regionsIn(lon0, lat0, lon1, lat1);
	if (!regs) { return; }
	let k = TILE / 512;
	let r = (z >= 18 ? 11 : z >= 17 ? 9 : z >= 16 ? 7 : 4) * k;
	let showNum = z >= 16;
	let hits = [];
	for (let d of regs) {
		for (let i = 0; i < d.exits.length; i++) {
			let e = d.exits[i];
			if (e.lon < lon0 || e.lon > lon1 || e.lat < lat0 || e.lat > lat1) { continue; }
			hits.push(e);
			if (hits.length > 400) { break; }		// 안전판
		}
	}
	if (!hits.length) { return; }
	ctx.save();
	ctx.setLineDash([]);
	ctx.globalAlpha = 1;
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	ctx.font = "bold " + Math.round(r * 1.15) + "px sans-serif";
	// **배경은 그 출구가 속한 노선색이다**(실기 "출입구 배경색도 지하철 라인이랑 같은색으로").
	// 색은 생성기가 파일에 넣어 준다(`col`) — 렌더러와 워커가 런타임에 각자 최근접을 재면
	// 두 배지가 서로 다른 색이 될 수 있고 비용도 두 배다. 없으면 지하철 표지 남색.
	for (let e of hits) {
		let p = lonLatToPx(e.lon, e.lat, z, x, y);
		let bg = e.col || "#1B3C7A";
		ctx.beginPath();
		ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
		ctx.fillStyle = bg;
		ctx.fill();
		ctx.lineWidth = (e.wc === "y" ? 2.4 : 1.4) * k;
		ctx.strokeStyle = "#FFFFFF";
		ctx.stroke();
		if (showNum && e.ref) {
			// 노선색이 밝으면(9호선 금색·2호선 연두) 흰 글자가 안 읽힌다 — 그때만 검은 글자.
			ctx.fillStyle = lumOf(bg) > 0.55 ? "#12141A" : "#FFFFFF";
			ctx.fillText(String(e.ref), p[0], p[1] + 0.5 * k);
		}
	}
	ctx.restore();
}

// ── 자전거 종주길 (2026-09-03, 실기 "유명한 자전거 종주길 같은거 랭크를 올려서 멀리서도") ──
// 타일에는 **z13 부터만** 자전거길이 있고(팔당·서울한강·안동 z8~z12 = cycleway 0건) 그나마
// 노선이 아니라 조각이라 종주길로 안 읽힌다 → 지하철과 같은 방식으로 권역 파일을 타일에 직접
// 그린다. 광역 줌이 이 기능의 존재 이유이므로 **z5 부터** 나오고, 굵기·색으로 스타일의 주인공
// 선(#1F8A4C 자전거 지정도로)보다 위에 선다.
// 경사 등급 색(tools/grade_cycle.py 의 GRADE_BINS 와 짝) — 자전거 지도 관행대로
// 평지 초록 → 급경사 빨강. 0 <2% · 1 2~4% · 2 4~6% · 3 6~9% · 4 ≥9%.
const CYCLE_GRADE_COLS = ["#2E9E52", "#9DC013", "#EFBE00", "#EE7A16", "#D6362B"];
// **경사는 z10 부터만 그린다.** 그 아래에서는 선이 2~3px 이라 케이싱 안의 코어가 1px 미만이라
// 색이 뭉개진다 — 광역에서는 노선색 하나가 더 잘 읽힌다(경사 100m 해상도도 화면 밑이다).
const CYCLE_GRADE_MIN_Z = 10;

// **확대하면 타일 자신의 자전거길에 색을 입힌다**(2026-09-04, 실기 "딱봐도 중복인데 뭔가
// 이상하지 않아?" / "색을 칠하려면 제대로 칠하고 아니면 칠하지 말아").
// 우리 노선 좌표는 Douglas-Peucker 40m 라 타일의 cycleway 선과 **다른 기하**다 — 같은 길에
// 초록(타일 `cycle-designated`)과 노선색(우리 선)이 나란히 어긋나 그려졌다. 자체 선을 아무리
// 굵게 해도 어긋남은 안 없어진다. 그래서 z14 부터는 **타일 피처를 골라 그 위에 칠한다** —
// 같은 기하라 어긋날 수가 없고, 스타일의 초록 선을 그대로 덮는다.
// 실측: z14 타일 12장 표본에서 노선 정점 298개 중 **288개(97%)** 가 타일 cycleway 40m 안에 있다.
// 매칭이 하나도 없는 타일(나머지 3% · 자전거길이 없는 구간)은 **자체 선으로 폴백**한다 —
// 안 그러면 노선이 통째로 끊긴다.
// **노선색은 데이터가 정한다 — 줌이 바뀌어도 안 바뀐다**(2026-09-04, 실기 "레벨이 바껴도
// 색상이 바뀌면 안된다고 한거지. 자전거길이 다르면 색상이 달라도 된다").
// 예전엔 생성기의 `colour_for()` 가 **권역을 봤다**: 권역 상자가 겹쳐(일본 상자가 lon 129 부터라
// 경주를 덮는다) 같은 「동해안 자전거 길(경북)」이 kr `#1F4E9C` 파랑 · jp `#B8860B` 주황으로
// 두 파일에 들어갔고, 줌·타일에 따라 어느 사본을 쓰는지 달라져 **색이 바뀌었다**.
// 지금은 색이 **노선 이름만의 함수**다(실측: 이름이 같은데 색이 둘 이상인 노선 0개).
const CYCLE_TILE_MIN_Z = 14;
const CYCLE_MATCH_M = 40;			// 노선 좌표 단순화 오차와 같은 값

// 타일의 자전거길 피처 중 종주길과 겹치는 것만 노선색으로 덧칠한다. 그린 피처 수를 돌려준다.
function paintCycleOnTile(ctx, decoded, src, hits, w, kk) {
	let layer = decoded && decoded.get("transportation");
	if (!layer || !layer.feats) { return 0; }
	let E = layer.extent;
	let n = 1 << src.z;
	const toLocal = (lon, lat) => {
		let wx = (lon + 180) / 360 * n;
		let sn = Math.sin(lat * Math.PI / 180);
		let wy = (0.5 - Math.log((1 + sn) / (1 - sn)) / (4 * Math.PI)) * n;
		return [(wx - src.x) * E, (wy - src.y) * E];
	};
	// 노선 선분을 타일 로컬 좌표로(이 상자와 겹치는 것만 — regionsIn 이 이미 걸렀다)
	let segs = [], cols = [];
	for (let r of hits) {
		let prev = toLocal(r.path[0][0], r.path[0][1]);
		for (let q = 1; q < r.path.length; q++) {
			let cur = toLocal(r.path[q][0], r.path[q][1]);
			segs.push(prev[0], prev[1], cur[0], cur[1]);
			cols.push(r.colour);
			prev = cur;
		}
	}
	if (!segs.length) { return 0; }
	// 허용 오차를 extent 단위로 — 타일 지상폭은 위도에 따라 달라진다
	let latC = Math.atan(Math.sinh(Math.PI * (1 - 2 * (src.y + 0.5) / n))) * 180 / Math.PI;
	let tileM = 40075017 * Math.cos(latC * Math.PI / 180) / n;
	let tol = CYCLE_MATCH_M / tileM * E, tol2 = tol * tol;

	const nearest = (X, Y) => {			// 가장 가까운 노선 선분의 색(허용 오차 안) 또는 null
		let bd = Infinity, bc = null;
		for (let i = 0, c = 0; i < segs.length; i += 4, c++) {
			let ax = segs[i] - X, ay = segs[i + 1] - Y;
			let bx = segs[i + 2] - X, by = segs[i + 3] - Y;
			let dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
			let t = L2 > 1e-9 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
			let px = ax + t * dx, py = ay + t * dy, dd = px * px + py * py;
			if (dd < bd) { bd = dd; bc = cols[c]; }
		}
		return bd <= tol2 ? bc : null;
	};

	let kf = TILE / E * src.scale, ox = src.ox * TILE, oy = src.oy * TILE;
	let mrg = 8 / kf;
	let vx0 = ox / kf - mrg, vx1 = (ox + TILE) / kf + mrg;
	let vy0 = oy / kf - mrg, vy1 = (oy + TILE) / kf + mrg;
	let byCol = new Map(), painted = 0;
	let feats = layer.feats;
	for (let i = 0; i < feats.length; i++) {
		let f = feats[i];
		if (f.gtype !== 2 && f.gtype !== "LineString") { continue; }
		let pr = f.props;
		if (!pr || (pr.subclass !== "cycleway" && pr.bicycle !== "designated")) { continue; }
		if (f.bx1 < vx0 || f.bx0 > vx1 || f.by1 < vy0 || f.by0 > vy1) { continue; }
		let coords = f.coords, ringEnds = f.ringEnds, start = 0;
		for (let ri = 0; ri < ringEnds.length; ri++) {
			let end = ringEnds[ri];
			// 정점을 최대 8개만 표본으로 봐 다수결 — 전 정점을 재면 밀집 타일에서 비싸다
			let step = Math.max(1, Math.floor((end - start) / 8));
			let ok = 0, tot = 0, vote = new Map();
			for (let q = start; q < end; q += step) {
				let c = nearest(coords[q * 2], coords[q * 2 + 1]);
				tot++;
				if (c) { ok++; vote.set(c, (vote.get(c) || 0) + 1); }
			}
			if (tot > 0 && ok / tot >= 0.6) {
				let bestC = null, bestN = 0;
				for (let [c, cnt] of vote) { if (cnt > bestN) { bestN = cnt; bestC = c; } }
				let arr = byCol.get(bestC);
				if (!arr) { arr = []; byCol.set(bestC, arr); }
				arr.push([coords, start, end]);
				painted++;
			}
			start = end;
		}
	}
	if (!painted) { return 0; }
	ctx.save();
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	ctx.setLineDash([]);
	ctx.globalAlpha = 1;
	const strokeRuns = (runs) => {
		ctx.beginPath();
		for (let [cd, a, b2] of runs) {
			ctx.moveTo(cd[a * 2] * kf - ox, cd[a * 2 + 1] * kf - oy);
			for (let q = a + 1; q < b2; q++) { ctx.lineTo(cd[q * 2] * kf - ox, cd[q * 2 + 1] * kf - oy); }
		}
		ctx.stroke();
	};
	ctx.strokeStyle = "rgba(255,255,255,0.92)";
	ctx.lineWidth = w + 2.6 * kk;
	for (let runs of byCol.values()) { strokeRuns(runs); }
	ctx.lineWidth = w;
	for (let [col, runs] of byCol) { ctx.strokeStyle = col; strokeRuns(runs); }
	ctx.restore();
	return painted;
}

function drawCycleRoutes(ctx, decoded, src, z, x, y) {
	if (!cycleSet.on) { return; }
	let [lon0, lat0, lon1, lat1] = tileLonLatBox(z, x, y, 0.08);
	let regs = cycleSet.regionsIn(lon0, lat0, lon1, lat1);
	if (!regs) { return; }
	let k = TILE / 512;
	// 지하철보다 굵다 — 멀리서 보이는 것이 목적이고, 종주길은 겹치는 노선이 적어 굵어도 안 엉킨다.
	let w = (z <= 6 ? 2.0 : z <= 8 ? 2.8 : z <= 10 ? 3.6 : z <= 12 ? 4.6 : z <= 14 ? 5.6 : z <= 16 ? 7.0 : 9.0) * k;
	let byColour = new Map();
	let hits = [];
	// **권역 상자가 겹쳐 같은 노선이 두 파일에서 온다** — 이름+시작좌표로 걸러야 같은 길을 두 번
	// 그리지 않는다(데이터를 지우면 안 된다: 국가를 가로지르는 노선은 각 권역에 다 있어야 한다).
	let seenSeg = regs.length > 1 ? new Set() : null;
	for (let d of regs) {
		for (let i = 0; i < d.lines.length; i++) {
			let r = d.lines[i];
			if (r.maxx < lon0 || r.minx > lon1 || r.maxy < lat0 || r.miny > lat1) { continue; }
			if (seenSeg) {
				let key = r.name + "|" + r.path[0][0].toFixed(4) + "," + r.path[0][1].toFixed(4);
				if (seenSeg.has(key)) { continue; }
				seenSeg.add(key);
			}
			let arr = byColour.get(r.colour);
			if (!arr) { arr = []; byColour.set(r.colour, arr); }
			arr.push(r.path);
			hits.push(r);
		}
	}
	if (!byColour.size) { return; }
	// 팔레트 자리 예약 — 등록 안 된 색은 BMP8 인코딩에서 가장 가까운 기존 색으로 스냅된다
	// (지하철 노선색이 통째로 사라졌던 것과 같은 함정). 타일 끝에 palResetTile 이 되돌린다.
	for (let col of byColour.keys()) {
		let c = parseColor(col);
		palAdd(c[0], c[1], c[2], true);
	}
	// **z14+ 는 타일 피처에 칠한다**(위 주석). 매칭이 0 이면 아래 자체 선으로 폴백한다.
	if (z >= CYCLE_TILE_MIN_Z && decoded && src) {
		let done = 0;
		try { done = paintCycleOnTile(ctx, decoded, src, hits, w, k); } catch (e) { done = 0; }
		// **이름표는 타일에 굽지 않는다** — 엔진 라벨(overlay-worker 의 emitCycleNames)이 세운다.
		// 여기서 drawCycleNames 를 부르면 타일 글자와 엔진 라벨이 겹쳐 두 벌이 된다(한 번 그랬다).
		if (done > 0) { return; }
	}
	ctx.save();
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	ctx.setLineDash([]);
	ctx.globalAlpha = 1;
	const stroke = (paths) => {
		ctx.beginPath();
		for (let path of paths) {
			let p = lonLatToPx(path[0][0], path[0][1], z, x, y);
			ctx.moveTo(p[0], p[1]);
			for (let q = 1; q < path.length; q++) {
				p = lonLatToPx(path[q][0], path[q][1], z, x, y);
				ctx.lineTo(p[0], p[1]);
			}
		}
		ctx.stroke();
	};
	// 케이싱을 전부 먼저 깔아야 노선끼리 겹칠 때 흰 선이 위 노선을 자르지 않는다
	ctx.strokeStyle = "rgba(255,255,255,0.92)";
	ctx.lineWidth = w + 2.6 * k;
	for (let paths of byColour.values()) { stroke(paths); }
	ctx.lineWidth = w;
	for (let [col, paths] of byColour) {
		ctx.strokeStyle = col;
		stroke(paths);
	}
	// **경사 코어는 걷어냈다**(2026-09-04, 실기 "방금추가한 경사는 없애는게 나을거 같다.
	// 곡선인데 너무 꺾여있다"). 노선 좌표가 Douglas-Peucker **40m** 로 줄어 있어 확대하면
	// 곡선이 긴 현으로 잘린다 — 실측 한국 6,257 구간 중 **300m 초과가 53.9%**, 900m 이상이 504개다.
	// 그 위에 등급 색을 얹으면 케이싱(노선색)과 코어가 서로 다른 밀도의 중복 경로에서 어긋나
	// 꺾임이 그대로 드러난다. **데이터(`grades`)와 생성기(tools/grade_cycle.py)는 남겼다** —
	// 다시 만들려면 Overpass 재조회 + DEM 1,357타일이라 비싸다. 되살리려면 이 블록만 되돌리고
	// CYCLE_GRADE_COLS / CYCLE_GRADE_MIN_Z 를 그대로 쓰면 된다(git 이력 a164763b2).
	// **되살리기 전에 단순화부터 낮출 것** — 지금 굵기에서는 40m 오차가 확대 시 그대로 보인다.
	ctx.restore();
	// **이름표는 타일에 굽지 않는다**(2026-09-04, 실기 "도로명처럼 표현해 줘야지 /
	// 벡터타일에 글자를 박으니 안보여") — 256색 BMP 로 눌려 얇은 획이 뭉갠다. 지금은
	// 도로명과 같은 엔진 라벨(overlay-worker 의 emitCycleNames + setLineAlign)이 세운다.
	// drawCycleNames 는 되살릴 때를 위해 아래에 남겨 뒀다(호출만 뺐다).
}

// 종주길 이름표. **색만으로는 어느 길인지 안 갈린다** — 노선이 수백 km 라 한 화면에 한두
// 줄기만 보이고, 그 색이 무엇인지 알려 줄 범례가 지도에 없다. 이름을 선 위에 직접 얹는다.
// 노선당 이 타일에서 **한 번만** 찍는다(같은 이름이 줄줄이 서면 지하철 출구처럼 지저분해진다).
function drawCycleNames(ctx, z, x, y, hits, k) {
	if (z < 6) { return; }							// 그보다 멀면 한 타일이 대륙만 해 이름이 뭉친다
	let cx = TILE * 0.5, cy = TILE * 0.5;
	let best = new Map();							// 이름 -> {d, px, py, ang, colour}
	for (let r of hits) {
		if (!r.name) { continue; }
		// 타일 중앙에 가장 가까운 정점을 그 노선의 자리로 삼는다(선 위에 확실히 얹힌다).
		let bi = -1, bd = Infinity, bp = null;
		for (let q = 0; q < r.path.length; q++) {
			let p = lonLatToPx(r.path[q][0], r.path[q][1], z, x, y);
			if (p[0] < 0 || p[0] > TILE || p[1] < 0 || p[1] > TILE) { continue; }
			let d = (p[0] - cx) * (p[0] - cx) + (p[1] - cy) * (p[1] - cy);
			if (d < bd) { bd = d; bi = q; bp = p; }
		}
		if (bi < 0) { continue; }
		let cur = best.get(r.name);
		if (cur && cur.d <= bd) { continue; }
		// 진행 방향으로 눕힌다 — 선을 가로지르는 가로 글자는 노선을 끊어 보이게 한다.
		let j = bi + 1 < r.path.length ? bi + 1 : bi - 1;
		let p2 = lonLatToPx(r.path[j][0], r.path[j][1], z, x, y);
		let ang = Math.atan2(p2[1] - bp[1], p2[0] - bp[0]);
		if (j < bi) { ang += Math.PI; }
		if (ang > Math.PI / 2) { ang -= Math.PI; }		// 글자가 뒤집히지 않게 접는다
		if (ang < -Math.PI / 2) { ang += Math.PI; }
		best.set(r.name, { d: bd, px: bp[0], py: bp[1], ang, colour: r.colour });
	}
	if (!best.size) { return; }
	ctx.save();
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	ctx.lineJoin = "round";
	let fs = Math.round((z <= 9 ? 11 : z <= 12 ? 12 : 13) * k);
	ctx.font = "bold " + fs + "px sans-serif";
	for (let [name, b] of best) {
		ctx.save();
		ctx.translate(b.px, b.py);
		ctx.rotate(b.ang);
		ctx.strokeStyle = "rgba(255,255,255,0.95)";		// 흰 halo — 선 위에서도 읽힌다
		ctx.lineWidth = 3.2 * k;
		ctx.strokeText(name, 0, -(fs * 0.95));
		ctx.fillStyle = b.colour;
		ctx.fillText(name, 0, -(fs * 0.95));
		ctx.restore();
	}
	ctx.restore();
}

// ── 하이킹 노선(백두대간·정맥·둘레길·올레, 2026-09-11) ──────────────────────────
// 자전거 종주길과 같은 구조(makeRegionSet → 팔레트 예약 → 타일 자체 피처 덧칠 → 폴백 자체 선 →
// 엔진 라벨)를 그대로 옮긴다. **색은 노선마다가 아니라 카테고리 4단이다**(실기 지시 — 198개에
// 개별 색을 주면 대비 검증이 불가능하고 "너무 만들어서 조잡해보여"가 재발한다). 식별은 이름표가 한다.
// **판별은 이름·네트워크만의 함수여야 한다** — 권역·줌을 보면 안 된다(실기 "레벨이 바뀌어도
// 색상이 바뀌면 안된다고 한거지"). 실측(kr.json 191 노선, node 로 직접 집계):
//   network=nwn 10개 = "백두대간" 1개 + 정맥 8개(금남호남정맥·금남정맥·한남금북정맥·한북정맥·
//   낙남정맥·금북정맥·낙동정맥·호남정맥) + 예외 1개(구룡연산도, 정맥이 아니지만 nwn 로 태깅돼
//   있다 — 그래도 이 함수는 network 만 보므로 정맥색을 받는다. 데이터 그대로 두고 배선만 한다).
// "해외 유명 트레일"은 OSM 국제 도보망 태그 network=iwn 로 가른다(유럽 E-노선 관행 — 미국 국립
// 종주길 등 자국 안에서 "national"인 트레일은 각국 스킴대로 nwn 인 경우가 많아 이 값만으로 다
// 걸러지지는 않는다, 확인이 안 된 것). kr.json 에는 iwn 이 0건이라 지금은 이 버킷이 안 쓰이지만
// 해외 권역 파일이 나중에 추가돼도(로더는 권역을 하드코딩하지 않는다) 이름·네트워크만으로 갈린다.
// **overlay.js 의 loadHikingRoutes 가 엔진 라벨 색을 위해 같은 규칙을 다시 구현한다** — POI 워커는
// 렌더 워커와 별도 번들이라 이 함수를 공유 import 할 수 없다(SW·렌더워커 쌍과 다른 경계). 규칙을
// 바꾸면 **양쪽 다** 고칠 것.
const HIKING_CAT_COLOR = {
	baekdu: "#C92931",		// 백두대간
	jeongmaek: "#1D747E",	// 정맥(8개)
	intl: "#B62E9B",		// 해외 유명 트레일
	dulle: "#834EC4",		// 둘레길·올레(그 외 전부 — 기본값)
};
function hikingCategory(name, network) {
	if (name === "백두대간") { return "baekdu"; }
	if (network === "nwn") { return "jeongmaek"; }
	if (network === "iwn") { return "intl"; }
	return "dulle";
}
// 카테고리별 최소 줌 — 백두대간이 가장 멀리서부터 보이고, 둘레길·올레(198개 중 다수)는
// 가까이서만 켠다(z5 부터 다 켜면 화면이 198개 선으로 덮인다).
const HIKING_MIN_Z = { baekdu: 4, jeongmaek: 5, intl: 5, dulle: 7 };
// 굵기(×k, k=TILE/512) — 자전거 drawCycleRoutes 의 w 함수를 베이스로 카테고리 배수만 얹는다.
// z<=6/8/10/12/14/16/>16 순서. 정맥·해외는 배수 1.0(자전거 기본 그대로), 백두대간은 굵게,
// 둘레길·올레는 198개가 한 화면에 몰릴 수 있어 가늘게.
const HIKING_BASE_W = [2.0, 2.8, 3.6, 4.6, 5.6, 7.0, 9.0];
const HIKING_CAT_MUL = { baekdu: 1.3, jeongmaek: 1.0, intl: 1.0, dulle: 0.85 };
function hikingWidth(cat, z, k) {
	let i = z <= 6 ? 0 : z <= 8 ? 1 : z <= 10 ? 2 : z <= 12 ? 3 : z <= 14 ? 4 : z <= 16 ? 5 : 6;
	return HIKING_BASE_W[i] * (HIKING_CAT_MUL[cat] || 1) * k;
}
// **하이킹 트레일은 z12 부터 타일에 있다** — 자전거(z13)·지하철(z14)과 다르다. 짐작하지 않고
// 직접 셌다(node 로 pbf 191 노선 대표점 표본, z7~z14): z11 이하는 path/footway/steps **0건**,
// z12 70/191 히트, z13 182/191, z14 186/191. 자전거의 z13~14 근거를 그대로 베끼면 z12 가 빈다.
const HIKING_TILE_MIN_Z = 12;
const HIKING_MATCH_M = 40;			// 노선 좌표 단순화 오차와 같은 값(생성기 tools/make_hiking.py SIMPLIFY_M)
const HIKING_SUBCLASS = new Set(["path", "footway", "steps"]);

// 타일의 도보류(path/footway/steps) 피처 중 하이킹 노선과 겹치는 것만 카테고리색으로 덧칠한다.
// 매칭은 자전거·지하철과 같은 **선분 거리**(정점 최근접 금지). 그린 피처 수를 돌려준다.
function paintHikingOnTile(ctx, decoded, src, hits, z, kk) {
	let layer = decoded && decoded.get("transportation");
	if (!layer || !layer.feats) { return 0; }
	let E = layer.extent;
	let n = 1 << src.z;
	const toLocal = (lon, lat) => {
		let wx = (lon + 180) / 360 * n;
		let sn = Math.sin(lat * Math.PI / 180);
		let wy = (0.5 - Math.log((1 + sn) / (1 - sn)) / (4 * Math.PI)) * n;
		return [(wx - src.x) * E, (wy - src.y) * E];
	};
	let segs = [], cats = [];
	for (let r of hits) {
		let prev = toLocal(r.path[0][0], r.path[0][1]);
		for (let q = 1; q < r.path.length; q++) {
			let cur = toLocal(r.path[q][0], r.path[q][1]);
			segs.push(prev[0], prev[1], cur[0], cur[1]);
			cats.push(r.cat);
			prev = cur;
		}
	}
	if (!segs.length) { return 0; }
	let latC = Math.atan(Math.sinh(Math.PI * (1 - 2 * (src.y + 0.5) / n))) * 180 / Math.PI;
	let tileM = 40075017 * Math.cos(latC * Math.PI / 180) / n;
	let tol = HIKING_MATCH_M / tileM * E, tol2 = tol * tol;

	const nearest = (X, Y) => {			// 가장 가까운 노선 선분의 카테고리(허용 오차 안) 또는 null
		let bd = Infinity, bc = null;
		for (let i = 0, c = 0; i < segs.length; i += 4, c++) {
			let ax = segs[i] - X, ay = segs[i + 1] - Y;
			let bx = segs[i + 2] - X, by = segs[i + 3] - Y;
			let dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
			let t = L2 > 1e-9 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
			let px = ax + t * dx, py = ay + t * dy, dd = px * px + py * py;
			if (dd < bd) { bd = dd; bc = cats[c]; }
		}
		return bd <= tol2 ? bc : null;
	};

	let kf = TILE / E * src.scale, ox = src.ox * TILE, oy = src.oy * TILE;
	let mrg = 8 / kf;
	let vx0 = ox / kf - mrg, vx1 = (ox + TILE) / kf + mrg;
	let vy0 = oy / kf - mrg, vy1 = (oy + TILE) / kf + mrg;

	let byCat = new Map();			// cat -> runs:[]
	let painted = 0;
	let feats = layer.feats;
	for (let i = 0; i < feats.length; i++) {
		let f = feats[i];
		if (f.gtype !== 2 && f.gtype !== "LineString") { continue; }
		let pr = f.props;
		if (!pr || !HIKING_SUBCLASS.has(pr.subclass)) { continue; }
		if (f.bx1 < vx0 || f.bx0 > vx1 || f.by1 < vy0 || f.by0 > vy1) { continue; }
		let coords = f.coords, ringEnds = f.ringEnds, start = 0;
		for (let ri = 0; ri < ringEnds.length; ri++) {
			let end = ringEnds[ri];
			// 정점을 최대 8개만 표본으로 봐 다수결 — 전 정점을 재면 밀집 타일에서 비싸다
			let step = Math.max(1, Math.floor((end - start) / 8));
			let ok = 0, tot = 0, vote = new Map();
			for (let q = start; q < end; q += step) {
				let c = nearest(coords[q * 2], coords[q * 2 + 1]);
				tot++;
				if (c) { ok++; vote.set(c, (vote.get(c) || 0) + 1); }
			}
			if (tot > 0 && ok / tot >= 0.6) {
				let bestC = null, bestN = 0;
				for (let [c, cnt] of vote) { if (cnt > bestN) { bestN = cnt; bestC = c; } }
				let arr = byCat.get(bestC);
				if (!arr) { arr = []; byCat.set(bestC, arr); }
				arr.push([coords, start, end]);
				painted++;
			}
			start = end;
		}
	}
	if (!painted) { return 0; }
	ctx.save();
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	ctx.setLineDash([]);
	ctx.globalAlpha = 1;
	const strokeRuns = (runs) => {
		ctx.beginPath();
		for (let [cd, a, b2] of runs) {
			ctx.moveTo(cd[a * 2] * kf - ox, cd[a * 2 + 1] * kf - oy);
			for (let q = a + 1; q < b2; q++) { ctx.lineTo(cd[q * 2] * kf - ox, cd[q * 2 + 1] * kf - oy); }
		}
		ctx.stroke();
	};
	// 케이싱은 자전거와 동일한 값(rgba(255,255,255,0.92), +2.6*k **고정** 가산) — 배경 분리용이지
	// 위계용이 아니므로 카테고리 배수를 주지 않는다(실기/spec 지시).
	ctx.strokeStyle = "rgba(255,255,255,0.92)";
	for (let [cat, runs] of byCat) {
		ctx.lineWidth = hikingWidth(cat, z, kk) + 2.6 * kk;
		strokeRuns(runs);
	}
	for (let [cat, runs] of byCat) {
		ctx.strokeStyle = HIKING_CAT_COLOR[cat];
		ctx.lineWidth = hikingWidth(cat, z, kk);
		strokeRuns(runs);
	}
	ctx.restore();
	return painted;
}

function drawHikingRoutes(ctx, decoded, src, z, x, y) {
	if (!hikingSet.on) { return; }
	let [lon0, lat0, lon1, lat1] = tileLonLatBox(z, x, y, 0.08);
	let regs = hikingSet.regionsIn(lon0, lat0, lon1, lat1);
	if (!regs) { return; }
	let k = TILE / 512;
	let byCat = new Map();			// cat -> paths[]
	let hits = [];
	let seenCat = new Set();
	for (let d of regs) {
		for (let r of d.lines) {
			if (r.maxx < lon0 || r.minx > lon1 || r.maxy < lat0 || r.miny > lat1) { continue; }
			let cat = hikingCategory(r.name, r.network);
			if (z < HIKING_MIN_Z[cat]) { continue; }		// 최소 줌 밖 — 이 카테고리는 아직 안 켠다
			let arr = byCat.get(cat);
			if (!arr) { arr = []; byCat.set(cat, arr); }
			arr.push(r.path);
			hits.push({ path: r.path, cat });
			seenCat.add(cat);
		}
	}
	if (!byCat.size) { return; }
	// **팔레트에 자리를 잡아 둔다** — 등록 안 된 색은 BMP8 인코딩에서 가장 가까운 기존 색으로
	// 스냅된다(지하철 3호선 선례). 카테고리 4색뿐이라 buildSharedPalette 에 넣지 않아도 저렴하다.
	for (let cat of seenCat) {
		let c = parseColor(HIKING_CAT_COLOR[cat]);
		palAdd(c[0], c[1], c[2], true);
	}
	// **z12+ 는 타일 피처에 칠한다**(위 함수 주석 — 실측 최소줌). 매칭이 0이면 아래 폴백.
	if (z >= HIKING_TILE_MIN_Z && decoded && src) {
		let done = 0;
		try { done = paintHikingOnTile(ctx, decoded, src, hits, z, k); } catch (e) { done = 0; }
		// **이름표는 타일에 굽지 않는다** — 엔진 라벨(overlay-worker 의 emitHikingNames)이 세운다.
		if (done > 0) { return; }
	}
	ctx.save();
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	ctx.setLineDash([]);
	ctx.globalAlpha = 1;
	const stroke = (paths) => {
		ctx.beginPath();
		for (let path of paths) {
			let p = lonLatToPx(path[0][0], path[0][1], z, x, y);
			ctx.moveTo(p[0], p[1]);
			for (let q = 1; q < path.length; q++) {
				p = lonLatToPx(path[q][0], path[q][1], z, x, y);
				ctx.lineTo(p[0], p[1]);
			}
		}
		ctx.stroke();
	};
	ctx.strokeStyle = "rgba(255,255,255,0.92)";
	for (let [cat, paths] of byCat) {
		ctx.lineWidth = hikingWidth(cat, z, k) + 2.6 * k;
		stroke(paths);
	}
	for (let [cat, paths] of byCat) {
		ctx.strokeStyle = HIKING_CAT_COLOR[cat];
		ctx.lineWidth = hikingWidth(cat, z, k);
		stroke(paths);
	}
	ctx.restore();
}

export async function renderTile(z, x, y, buf) {
	let t0 = performance.now();
	let canvas = new OffscreenCanvas(TILE, TILE);
	// BMP 인코딩이 매 타일 getImageData 로 픽셀을 읽어가므로 CPU 백킹을 요청한다
	// (없으면 읽을 때마다 GPU→CPU 왕복이 생기고 브라우저가 콘솔로 경고한다).
	let ctx = canvas.getContext("2d", { willReadFrequently: true });

	// **타일칸 팔레트를 비운다.** 지금까지 이 일을 음영(applyHillshade)만 했는데, 음영이 꺼져
	// 있으면 아무도 안 불러 타일 전용 등록(노선색 등)이 쌓여 팔레트가 찬다.
	palResetTile();

	let bg = backgroundPaint ? colorAt(backgroundPaint["background-color"], z) : "hsl(47,26%,88%)";
	if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, TILE, TILE); }

	// **이 타일에 필요한 권역을 먼저 확보한다.** 안 기다리면 로드 전에 그린 타일이 그 상태로
	// 캐시돼 지하철이 빠진 채 영영 남는다(실측: z18 타일에 색 노선이 없었다).
	if (subwaySet.on) { try { await subwaySet.ensureFor(z, x, y); } catch (e) {} }
	if (cycleSet.on) { try { await cycleSet.ensureFor(z, x, y); } catch (e) {} }
	if (hikingSet.on) { try { await hikingSet.ensureFor(z, x, y); } catch (e) {} }

	let src = tileSource(z, x, y);
	let t1 = performance.now();	// net 은 이제 SW 가 부담한다 → 여기서는 항상 0에 가깝다

	let t2 = t1, t3 = t1;
	drawnFeats = 0;
	// **음영은 벡터 그림 "밑"에 깔린다**(사용자 지시). 스타일이 hillshade 레이어를 가진 자리에서
	// 끊어 앞부분(배경·landcover)만 먼저 그리고 → 음영 합성 → 나머지(물·도로·건물)를 그 위에 그린다.
	// 그래야 골짜기·능선이 초록 면에 드러나면서도 도로·물이 음영에 흐려지지 않는다.
	let cut = hillshade ? hillshadeAt : -1;
	self.__HS_Z = z;
	let shaded = false;			// 음영이 이미 얹혔는지(타일 데이터가 없을 때 뒤에서 한 번 더 시도)
	if (buf) {
		// parse = 부모 타일 디코딩. 캐시에 있으면 0에 가깝다(오버줌에서 자식들이 공유).
		let decoded = getDecoded(src, buf);
		t2 = performance.now();
		if (cut >= 0) {
			drawLayers(ctx, styleLayers.slice(0, cut), decoded, z, src);
			// iyeti78_260922 **아래 z >= 7 분기와 같은 값이어야 한다.** 어제 음영 최소 줌을 6 -> 7 로
			// 올렸는데(지구본 부하 절감) **이쪽 주 경로를 빠뜨렸다** — 스타일에 hillshade 레이어가
			// 있는 것(Stamen Terrain 등)은 이 경로를 타므로 z6 에서 DEM 을 계속 받고 있었다.
			// 두 호출부가 갈리면 "어떤 스타일에서만 느리다"가 되고 원인을 찾기 어렵다.
			if (z >= 7) {
				try {
					let mask = hillshade ? buildTerrainMask(decoded, z, src) : null;
					shaded = await applyHillshade(ctx, z, x, y, mask);
				} catch (e) {}
			}
			drawLayers(ctx, styleLayers.slice(cut), decoded, z, src);
		} else {
			drawLayers(ctx, styleLayers, decoded, z, src);	// 건물 포함(스타일 순서 자리, 도로 아래)
		}
		// 오버레이보다 먼저 그려 그 위 특수 노선색·출구 배지가 도로명을 덮지 않게 한다.
		// 대중교통 스타일: 역사 바닥 칠 → 그 위에 노선색. 둘 다 타일에 직접 그린다.
		try { drawSubwayLines(ctx, decoded, src, z, x, y); } catch (e) { console.warn('[subway] 노선 그리기 실패', e); }
		try { drawSubwayExits(ctx, z, x, y); } catch (e) { console.warn('[subway] 출구 그리기 실패', e); }
		// 사이클 스타일: 자전거 종주길을 맨 위에. 이 스타일의 주인공이다.
		try { drawCycleRoutes(ctx, decoded, src, z, x, y); } catch (e) { console.warn('[cycle] 종주길 그리기 실패', e); }
		// 하이킹 스타일: 백두대간·정맥·둘레길·올레를 카테고리색으로.
		try { drawHikingRoutes(ctx, decoded, src, z, x, y); } catch (e) { console.warn('[hiking] 노선 그리기 실패', e); }
		t3 = performance.now();
	}

	// 타일 데이터가 없어 위에서 아무것도 안 그린 경우(바다·자료 공백)에도 음영은 얹는다.
	// iyeti78_260921 **임계를 6 -> 7 로 올렸다**(실기 "6레벨 정도까지는 osm 그릴 때 산의 명암
	// 안 그려도 될 것 같다"). 원래 근거("z ≤ 5 는 DEM 칸이 화면보다 커서 의미가 없고, 그 줌은
	// 타일 수가 많아 비용만 든다")가 z6 에도 그대로 적용된다 — 지구본~대륙 화면에서 산 명암은
	// 보이지도 않으면서 DEM 을 받아 합성하는 비용만 든다. 지구본 화면의 부하를 줄이는 쪽이다.
	if (hillshade && !shaded && z >= 7) { try { shaded = await applyHillshade(ctx, z, x, y); } catch (e) {} }

	self.__HS_SHADED = shaded;
	let blob = await encodeTile(canvas, ctx);
	let t4 = performance.now();

	addStat({ parse: t2 - t1, draw: t3 - t2, png: t4 - t3, total: t4 - t0, feats: drawnFeats });
	return blob;
}

// **최종 안전망 — 실패할 수 없는 경로.** pbf 파싱/스타일 레이어 순회를 전혀 안 거치고
// 배경색만 채워 인코딩한다. renderTile 자체가 던졌을 때(손상된 pbf, 그리기 중 예외 등)
// SW 의 fetch 핸들러가 이걸로 응답해서, 빈 응답(예전엔 500 — 지구본 회전 시 타일이 영구히
// 투명하게 남던 원인) 대신 최소한 배경색 타일이라도 나가게 한다.
export async function renderBackgroundOnly(z) {
	let canvas = new OffscreenCanvas(TILE, TILE);
	let ctx = canvas.getContext("2d", { willReadFrequently: TILE_FORMAT !== "png" });
	let bg = (backgroundPaint && colorAt(backgroundPaint["background-color"], z)) || "hsl(47,26%,88%)";
	ctx.fillStyle = bg;
	ctx.fillRect(0, 0, TILE, TILE);
	return encodeTile(canvas, ctx);
}

