// 벡터 타일 렌더 서비스워커.
// WMTS가 요청하는 가짜 URL(./vtile/{z}/{x}/{y}.png)을 가로채 벡터타일을 스타일대로 그린 이미지로 응답한다.
// 엔진은 결과를 평범한 래스터로 알고 지형에 입힌다.
// (엔진의 유저 타일 콜백은 이 버전에서 발화하지 않아, WMTS-URL 가로채기가 유일한 클라이언트 렌더 경로.)
//
// **렌더는 페이지가 소유한 워커 풀(vector-tile-worker.js)에 위임한다.** SW는 워커를 만들 수 없다 —
// ServiceWorkerGlobalScope 에 `Worker` 생성자가 없어서(Chrome은 SW의 중첩 전용워커 미지원)
// 예전에 여기서 `new Worker()`를 호출했다가 스크립트 평가 단계에서 `ReferenceError: Worker is not
// defined` 로 죽었고, SW가 설치조차 안 돼 /vtile/ 요청이 정적 서버까지 내려가 404가 났다.
// (증상은 "벡터지도만 조용히 안 됨"이라 인증서 문제로 오진하기 쉬웠다.)
//
// 대신 **SW도 MessagePort 는 가질 수 있다**는 점을 쓴다. 페이지가 워커를 띄우고 MessageChannel 의
// 한쪽을 SW에 넘겨주면, 그 뒤로 SW와 워커가 페이지를 거치지 않고 직접 주고받는다
// (타일당 왕복 1회, 메인 스레드 부담 없음 — 메인 스레드는 엔진 렌더 루프를 돌리고 있으므로 중요).
// 포트가 아직 없거나(SW가 페이지보다 먼저 깨어남) 워커가 응답하지 않으면 **SW가 직접 그린다**.
// 그래서 어떤 경우에도 벡터지도가 죽지는 않는다.
//
// **렌더 본체는 vector-tile-render.js(공유 코어)에 있다.** 워커와 SW 폴백이 같은 코어를 import
// 하므로 어느 경로로 그려도 결과가 같다(예전엔 해석기가 두 파일에 복사되어 있어 "같이 고칠 것"
// 주석으로 버텼다). 이 파일에 남은 것은 SW 고유의 배선뿐이다: fetch 가로채기, pbf 다운로드
// (중복 합치기+캐시), 렌더 결과 Cache API, 워커 포트 풀, 수명주기(need-state 핸드셰이크).

import {
	styleReady, applyStyle as applyStyleCore, setDrawBuildings,
	tileSource, renderTile, renderBackgroundOnly, TILE_MIME, setHillshade,
	fetchTileBuffer, setTileSize,
	// iyeti78_260922 캐시 키·상수·정리는 **코어가 소유한다** — 워커도 같은 것을 써야 한다.
	RENDER_VER, RENDER_CACHE, renderCacheKey, renderCachePut } from "./vector-tile-render.js";	// fetchTileBuffer/PBF_URL 은 공유 코어로 이동(2026-08-28)

// 절대 URL — overlay.js의 POI_PBF_URL과 같은 이유(로컬 Live Server + 원격 Caddy 타일서버, 크로스 오리진).

// ---- 렌더 결과 캐시 (Cache API) -----------------------------------------------------
// pbf 는 HTTP 캐시(Caddy max-age=7일)가 이미 처리한다. 안 되던 것은 **SW가 합성한 응답** —
// 리로드/재방문마다 보이는 타일 전부를 다시 디코드+드로우+인코딩했다. 완성된 BMP 블롭을
// Cache API 에 넣어 두면 같은 (스타일, 건물 플래그, z/x/y) 요청은 즉시 반환된다.
// 키에 스타일 이름과 건물 플래그가 들어가므로 스타일/건물을 바꾸면 자연히 다른 키가 된다.
// **렌더러(팔레트/합성/winding 등 — vector-tile-render.js 포함)를 고칠 때마다 이 버전을 올릴 것.**
// 캐시 키는 스타일+타일만 알고 코드 버전을 모르므로, 안 올리면 옛 코드가 렌더한 타일이 새 타일과
// 섞여 나온다(실제로 겪음 — 팔레트를 세 번 바꾸는 동안 중간 버전 타일이 캐시에 남아
// "타일이 또 이상해"가 됐다). 옛 버전 캐시는 activate에서 자동 삭제된다.
// **렌더러를 고치면 이 숫자를 올릴 것.** 캐시 키에 들어가서 옛 타일이 자동으로 버려진다 —
// 안 올리면 사용자 브라우저에 옛 그림(예: 디더 무늬·바다 위 회색 얼룩)이 계속 남는다.
// (RENDER_VER 은 2026-09-22 에 vector-tile-render.js 로 옮겼다 — 아래는 이력 보존용 주석이다)
// (이전) const RENDER_VER = "r67";	// r67: 음영기복 최소 줌 6 -> 7 (지구본~대륙 화면에서 산 명암 생략)
// (이전) const RENDER_VER = "r66";	// r66: 도로명을 타일 직접 그리기로 이동 — 실기 지시로 기본값은 다시 엔진 라벨(?roadtile=1 로만 켬)
// (이전) const RENDER_VER = "r65";	// r65: 일방통행 화살표 제거(실기 "도로에서 방향표시는 빼자")
// (이전) const RENDER_VER = "r64";	// r64: 하이킹 노선(백두대간·정맥·둘레길·올레) 카테고리 색 — 타일 직접 칠 + 폴백선
// (이전) const RENDER_VER = "r63";	// r63: 하이킹 등고선 제거(실기 결정 — 아래 (이전) r62 참조)
// (이전) RENDER_VER = "r62";	// r62: 지하철 노선색을 타일 피처에 직접 칠한다(남색 테두리 제거) + 하이킹 스타일·등고선
// (이전) RENDER_VER = "r61";	// r61: 앱 데이터를 /data/ 밖(appdata/)으로 — 배포에서 타일서버 프록시에 먹혀 404 였다
// (이전) RENDER_VER = "r60";	// r60: 타일 글자 호출 잔재 제거
// (이전) RENDER_VER = "r59";	// r59: 확대 시 종주길을 타일 자전거길 피처에 직접 칠한다
// (이전) RENDER_VER = "r58";	// r58: 자전거 종주길 경사 코어 제거
// (이전) RENDER_VER = "r57";	// r57: 자전거 종주길 경사 코어 + 출입구 배지 노선색
// (이전) RENDER_VER = "r56";	// r56: 자전거 종주길을 타일에 직접(data/cycle/) + 권역셋 로더 일반화
// (이전) RENDER_VER = "r55";	// r55: 세계 지하철 — 권역별 지연 로드(data/subway/index.json)
// (이전) RENDER_VER = "r47";	// r47: 렌더 해상도 기본 512→256 (캐시 키를 갈라야 옛 512 타일이 안 나온다)
// (이전) RENDER_VER = "r46";	// r43: 마스크 없는 타일은 전부-마스크-밖 취급(관통 음영만) — 타일 단위 톤 패치워크 제거
// 캐시를 건너뛰고 받을 앱 스크립트(위 fetch 핸들러 참고). 워커·공유 코어·오버레이만 — 벤더는 안 바뀐다.
const APP_JS = ["vector-tile-worker.js", "vector-tile-render.js", "overlay.js", "overlay-worker.js"];
// RENDER_CACHE / 상한 / 프루닝 / 키 조립은 전부 코어로 갔다(위 import). 여기서는 쓰기만 한다.
let buildingsFlag = true;				// 캐시 키의 건물 성분(렌더 상태 자체는 코어가 든다)
let hillshadeFlag = false;				// 캐시 키의 음영 성분 — 켜고 끄면 같은 URL 도 내용이 다르다
// 렌더 해상도(기본 256 / `?tile=512` 로 슈퍼샘플). **캐시 키에 반드시 넣는다** — 안 넣으면
// 다른 해상도로 구운 타일이 그대로 나온다.
let tileSizeFlag = 256;

// iyeti78_260922 캐시 키 갱신은 **코어의 applyStyle 이 직접 한다**(g_styleKey). 여기서 따로
// 얹으면 워커 경로와 키가 갈릴 수 있어 걷어냈다 — SW 는 코어 것을 그대로 부른다.
const applyStyle = applyStyleCore;

// ---- 영상·지형(XDServer) 영구 캐시 (iyeti78_260930) ---------------------------------
// 실기 "영상이나 지형도 레이어 요청을 서비스워커에서 처리하면". 엔진이 메인 스레드 XHR 로 부르는
// basemap/3dmap.egiscloud.com/XDServer/requestLayerNode(위성 CompleteMap_2023[_ktx2] · DEM)를
// Cache API 에 7일 둔다. 서버는 영상에 max-age=1800(30분)만 주고 ETag 가 없어, 30분이 지나거나
// 재방문하면 **전부 다시 받았다**(실측 남천삼익비치 한 화면 = 영상 113 + DEM 76 요청).
// index.html 의 XHR 훅(메모리 32MB)은 DEM 을 새로고침 전까지만 들고, L14+ "NG" 대답도 거기서 한다 —
// 그 요청은 여기까지 안 온다. 여기는 **정상 응답의 영구 저장**만 맡는다.
//
// **실패도 200 으로 온다** — 없는 타일에 `200 + text/plain "NG"`(2바이트), 커버리지 밖은 "없음" XML.
// 그걸 넣으면 구멍이 7일간 박히므로 **200 이면서 text/*·xml 이 아니고 16바이트 이상**인 것만 넣는다
// (정상은 ktx2·DEM application/octet-stream, jpg image/jpeg — 2026-09-30 확인).
// 키에서 APIKey 를 뺀다 — 키가 바뀌어도 같은 타일이고, 캐시 키에 비밀이 남을 이유도 없다.
// 비보안 컨텍스트(http://192.168.x)는 SW 자체가 없어 이 경로도 없다(그땐 서버 max-age 만 남는다).
const LAYER_HOSTS = ["basemap.egiscloud.com", "3dmap.egiscloud.com"];
const LAYER_CACHE = "xdlayer-v1";
const LAYER_TTL_MS = 7 * 24 * 3600 * 1000;
// 장수 상한(FIFO, pbf-cache.js 와 같은 방식). ktx2 약 17KB · jpg 약 57KB · DEM 약 2~17KB —
// 데스크톱 6,000장 ≈ ktx2 기준 100MB(jpg 만이면 340MB), 모바일 2,000장.
const LAYER_CACHE_MAX = /Android|iPhone|iPad|Mobile/i.test(self.navigator.userAgent || "") ? 2000 : 6000;
const LAYER_STAMP = "x-cached-at";
let layerPuts = 0;
let layerStat = { hit: 0, miss: 0, stored: 0, skipped: 0 };		// 검증용 — 페이지가 {type:"layer-stats"} 로 묻는다
function layerCacheKey(u) {
	let q = u.searchParams;
	return "/__xdlayer__/" + [q.get("Layer"), q.get("Level"), q.get("IDX"), q.get("IDY")].join("/");
}
async function layerCacheFetch(e, u) {
	let key = layerCacheKey(u);
	let cache = null;
	try {
		cache = await caches.open(LAYER_CACHE);
		let hit = await cache.match(key);
		if (hit && Date.now() - Number(hit.headers.get(LAYER_STAMP) || 0) < LAYER_TTL_MS) {
			layerStat.hit++;
			return hit;
		}
		if (hit) { cache.delete(key); }		// 만료 — 지우고 새로 받는다
	} catch (err) { cache = null; }
	layerStat.miss++;
	let res = await fetch(e.request);		// 원래 요청 그대로(APIKey 포함) — 실패는 그대로 엔진에 넘긴다
	if (cache && res.status === 200) {
		let type = res.headers.get("content-type") || "";
		if (/^text\/|xml/i.test(type)) { layerStat.skipped++; return res; }
		let copy = res.clone();
		e.waitUntil(copy.arrayBuffer().then(async (buf) => {
			if (buf.byteLength < 16) { layerStat.skipped++; return; }
			// 합성 응답에 CORS 헤더를 다시 단다 — 엔진 XHR 은 cors 모드라 이게 없으면 읽지 못한다.
			await cache.put(key, new Response(buf, { headers: {
				"Content-Type": type || "application/octet-stream",
				"Access-Control-Allow-Origin": "*",
				[LAYER_STAMP]: String(Date.now()) } }));
			layerStat.stored++;
			if ((++layerPuts & 63) === 0) {
				let keys = await cache.keys();
				if (keys.length > LAYER_CACHE_MAX) {
					for (let k of keys.slice(0, keys.length - LAYER_CACHE_MAX)) { cache.delete(k); }
				}
			}
		}).catch(() => {}));
	}
	return res;
}
self.addEventListener("message", (ev) => {
	if (ev.data && ev.data.type === "layer-stats" && ev.ports && ev.ports[0]) { ev.ports[0].postMessage(layerStat); }
});

// ---- SW 라이프사이클 + fetch 가로채기 --------------------------------------------

self.addEventListener("install", (e) => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(Promise.all([
	self.clients.claim().then(requestState),
	// 옛 버전 렌더 캐시 정리 — RENDER_CACHE 주석 참고(코드가 바뀌면 옛 타일이 섞여 나온다)
	caches.keys().then((names) => Promise.all(
		names.filter((n) => n.startsWith("vtile-render-") && n !== RENDER_CACHE)
			.map((n) => caches.delete(n))
	)).catch(() => {})
])));

// **서비스워커는 유휴 상태가 되면 종료되고 다음 이벤트에 새로 시작한다 → 전역 변수(건물 플래그,
// 런타임 선택된 스타일)가 초기값으로 돌아간다.** 그대로 두면 "잠시 후 평면 건물이 사라진다"거나
// "고른 스타일이 기본 style.json으로 되돌아간다"처럼 재현하기 까다로운 버그가 된다.
// 그래서 시작할 때마다 페이지에 현재 상태를 다시 달라고 요청한다(페이지의 sendVectorState가 응답).
async function requestState() {
	try {
		let cs = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
		for (let c of cs) { c.postMessage({ type: "need-state" }); }
	} catch (e) {}
}
requestState();

let styleVersion = 0;			// 런타임 스타일 변경 시 증가 → 타일 재요청 유도용

self.addEventListener("message", (e) => {
	let m = e.data || {};
	if (m.type === "style") {			// 런타임 스타일 교체(index.html의 setVectorStyle)
		applyStyle(m.style);
		styleVersion++;
		if (e.ports && e.ports[0]) { e.ports[0].postMessage({ ok: true, version: styleVersion }); }
	} else if (m.type === "hillshade") {	// DEM 음영기복 on/off (index.html의 setHillshadeEnabled)
		hillshadeFlag = !!m.on;
		setHillshade(m.on, m.strength);
	} else if (m.type === "buildings") {	// 건물 평면 채움 on/off (index.html의 setBuildingMode)
		buildingsFlag = !!m.draw;
		setDrawBuildings(m.draw);
	} else if (m.type === "tile") {		// 렌더 해상도 256/512 (index.html 의 ?tile=)
		tileSizeFlag = (m.size === 512) ? 512 : 256;
		setTileSize(tileSizeFlag);		// SW 폴백(포트가 없을 때 직접 그리는 경로)도 같은 크기로
	} else if (m.type === "curtain") {	// 커튼 on/off — vtile-served 신호 게이트(아래 주석)
		curtainWatching = !!m.on;
	} else if (m.type === "render-ports-reset") {
		// 페이지가 포트 묶음을 새로 보내기 직전에 온다. 옛 포트는 상대가 이미 버려서 응답이 오지
		// 않는데, 그대로 두면 라운드로빈이 그걸 골라 타임아웃(수 초)까지 타일이 멈춘다.
		clearRenderPorts();
	} else if (m.type === "render-port") {	// 페이지가 준 렌더 워커 포트(index.html의 sendRenderPorts)
		addRenderPort(e.ports[0]);
	}
});

// ---- 렌더 워커 풀 (포트만 보관, 생성은 페이지가) ----------------------------------

let renderPorts = [];		// 살아 있는 워커 포트들
let rrIndex = 0;			// 라운드로빈 커서
let reqSeq = 0;				// 요청 상관 id
const pending = new Map();	// id -> {resolve, timer, port}
// 이 안에 응답이 없으면 상대가 사라진 것으로 보고 포트를 버린 뒤 SW가 직접 그린다.
// 죽은 포트는 postMessage 가 조용히 성공하므로 타임아웃이 유일한 탐지 수단이다 →
// 너무 길면 그만큼 타일이 멈춰 보인다. 정상 렌더는 수십 ms 수준이라 여유는 충분하다.
const RENDER_TIMEOUT_MS = 5000;

function clearRenderPorts() {
	for (let p of renderPorts) { try { p.close(); } catch (e) {} }
	renderPorts = [];
	// 이 포트들을 기다리던 요청은 폴백으로 돌린다(안 그러면 타임아웃까지 매달린다).
	for (let [id, p] of pending) { clearTimeout(p.timer); p.resolve(null); }
	pending.clear();
}

function addRenderPort(port) {
	if (!port) { return; }
	port.onmessage = (ev) => {
		let r = ev.data || {};
		if (r.type !== "rendered") { return; }
		let p = pending.get(r.id);
		if (!p) { return; }				// 타임아웃 뒤 뒤늦게 온 응답 — 버린다
		pending.delete(r.id);
		clearTimeout(p.timer);
		p.resolve(r.error ? null : r.blob);
	};
	renderPorts.push(port);
}

function dropPort(port) {
	let i = renderPorts.indexOf(port);
	if (i !== -1) { renderPorts.splice(i, 1); }
}

// ---- pbf 소스 타일 fetch (중복 제거 + 캐시) -----------------------------------------
//
// **오버줌 때문에 화면 타일 여러 장이 같은 소스 pbf 하나를 가리킨다.** 소스 maxzoom 이 14인데
// WMTS 는 18레벨까지 요청하므로 z15는 4장, z16은 16장, z17은 64장이 같은 z14 부모를 본다.
// 이걸 각 워커가 따로 받으면 **같은 128KB 파일을 수십 번 내려받는다**(실제로 그러고 있었다 —
// DevTools 에 같은 6510.pbf 가 10회 넘게 찍혔고, 계측에서 net 이 전체의 70~80%였던 주범).
// 그래서 네트워크는 여기서 한 번만 처리하고 워커에는 버퍼를 넘긴다.


// 워커에 렌더를 맡기고 Blob 을 받는다. 포트가 없거나 실패/타임아웃이면 null → 호출자가 직접 그린다.
function renderViaWorker(z, x, y, buf, src) {
	if (renderPorts.length === 0) { return Promise.resolve(null); }

	// **라운드로빈으로 고르게 나눈다.**
	// 한때 부모 키 해시로 "같은 부모 = 같은 워커"(친화도)를 준 적이 있는데 역효과였다:
	// 깊은 줌에서는 화면 전체가 부모 한두 장으로 덮이므로 자식 64장이 워커 하나에 몰리고
	// 나머지는 놀았다. 타일 하나가 줄 끝에서 오래 대기하는 증상으로 나타난다.
	// 워커마다 디코딩 캐시가 있으니 라운드로빈이어도 부모당 디코딩은 워커 수(≈4)회로 끝난다 —
	// 자식마다 디코딩하던 예전(64회)에 비하면 충분하고, 부하는 고르다.
	let port = renderPorts[rrIndex++ % renderPorts.length];
	let id = ++reqSeq;
	return new Promise((resolve) => {
		let timer = setTimeout(() => {
			pending.delete(id);
			// 응답이 없는 포트는 상대(페이지/워커)가 사라진 것으로 본다. 버리고 폴백.
			dropPort(port);
			resolve(null);
		}, RENDER_TIMEOUT_MS);
		pending.set(id, { resolve, timer, port });
		try {
			// buf 는 **전송(transfer)하지 않고 복제**한다 — 같은 부모 타일을 다른 화면 타일이
			// 또 쓰므로 캐시에 원본을 남겨야 한다. 128KB 구조화 복제는 fetch 한 번보다 훨씬 싸다.
			// **플래그를 요청에 같이 실어 보낸다.** 캐시 키는 SW 의 플래그로 만드는데 실제 렌더는
			// 워커가 자기 플래그로 한다 — 둘이 어긋나면(토글 직후, 워커 재생성 직후) **잘못된 내용이
			// 그 키에 박혀 영구히** 남는다. 요청마다 실으면 키와 내용이 항상 같다.
			port.postMessage({ type: "render", id: id, z: z, x: x, y: y, buf: buf,
				hs: hillshadeFlag, bld: buildingsFlag, ts: tileSizeFlag });
		} catch (err) {	// 포트가 이미 닫힘
			clearTimeout(timer);
			pending.delete(id);
			dropPort(port);
			resolve(null);
		}
	});
}

// 초기 로딩 커튼용: 타일을 응답할 때마다 페이지에 알린다. index.html이 "타일이 어느 정도 나간 뒤
// 새 타일이 잠시 안 오면 초기 로드 끝"으로 판단해 커튼을 걷는다. 비동기 fire-and-forget이라
// 타일 응답을 지연시키지 않는다.
// **커튼이 걷힌 뒤에는 보내지 않는다** — 안 그러면 세션 내내 모든 타일 응답마다 clients.matchAll()을
// 돌린다. 페이지가 {type:'curtain', on:bool}로 켜고 끈다(showMapCurtain/revealMapCurtain).
let curtainWatching = true;		// SW가 새로 깨어나면 초기 로드일 수 있으니 기본 켜짐
function notifyTileServed() {
	if (!curtainWatching) { return; }
	self.clients.matchAll().then((cs) => {
		for (const c of cs) { c.postMessage({ type: "vtile-served" }); }
	}).catch(() => {});
}

self.addEventListener("fetch", (e) => {
	let u = new URL(e.request.url);

	// **우리 앱 스크립트는 HTTP 캐시를 건너뛰고 받는다.** 배포 서버(tileserver:8443)는 Cache-Control 을
	// 보내지 않아 브라우저가 휴리스틱 캐시로 **옛 렌더러 JS** 를 계속 쓴다 — 실기 증상은
	// "배포본에서만 지형 음영이 안 보인다"였다(로컬 serve.py 는 no-store 라 안 겪는다).
	// 모듈 워커의 정적 import 는 URL 에 버전을 못 붙이므로, 제어 중인 SW 가 여기서 강제로 새로 받는다.
	if (u.origin === self.location.origin && APP_JS.indexOf(u.pathname.split("/").pop()) >= 0) {
		e.respondWith(fetch(e.request, { cache: "reload" }).catch(() => fetch(e.request)));
		return;
	}

	// iyeti78_260930 영상·지형(XDServer) 영구 캐시 — 아래 layerCacheFetch 주석.
	if (LAYER_HOSTS.indexOf(u.hostname) >= 0 && u.pathname.endsWith("/XDServer/requestLayerNode")) {
		e.respondWith(layerCacheFetch(e, u));
		return;
	}

	let m = u.pathname.match(/\/vtile\/(\d+)\/(\d+)\/(\d+)\.png$/);
	if (!m) { return; }
	let z = +m[1], x = +m[2], y = +m[3];
	e.respondWith((async () => {
		try {
			// 캐시 키의 스타일 성분은 스타일 로드 후에야 확정된다(코어 g_styleKey).
			await styleReady;
			let cacheKey = renderCacheKey(z, x, y);		// **키는 코어가 만든다** — 워커와 같은 식
			let cache = null;
			try {
				cache = await caches.open(RENDER_CACHE);
				let hit = await cache.match(cacheKey);
				if (hit) { notifyTileServed(); return hit; }
			} catch (e2) { cache = null; }		// Cache API 불가 환경이면 캐시 없이 진행

			// 소스 pbf 는 여기서 한 번만 받는다(오버줌으로 여러 화면 타일이 같은 부모를 공유).
			let src = tileSource(z, x, y);
			let buf = await fetchTileBuffer(src);

			// 1) 워커 풀에 위임(파싱·그리기·인코딩을 병렬로).
			let blob = await renderViaWorker(z, x, y, buf, src);
			let degraded = false;				// 안전망 경로로 나온 결과는 캐시하지 않는다
			// 2) 폴백 — SW 스레드에서 직접 그린다(직렬이지만 화면은 나온다). 코어가 공유라 결과는 워커와 동일.
			if (blob == null) {
				try {
					blob = await renderTile(z, x, y, buf);
				} catch (renderErr) {
					// 3) 폴백조차 던지면(손상된 pbf, 그리기 중 예외 등) 마지막 안전망 —
					// 벡터 파싱 없이 배경색만 채워서 빈 응답(=영구 투명 구멍)을 막는다.
					console.error("[vector-tile-sw] renderTile 실패, 배경색으로 대체", renderErr);
					blob = await renderBackgroundOnly(z);
					degraded = true;
				}
			}
			// Content-Type 은 참고용이다 — 엔진은 바이트 시그니처로 포맷을 판별한다
			// (COpenGLTexture::loadTextureImage). URL 확장자가 .png 인 것도 무관하다.
			notifyTileServed();		// 초기 로딩 커튼용 신호(index.html) — 응답을 막지 않는다
			let resp = new Response(blob, { headers: { "Content-Type": blob.type || "image/bmp" } });
			// 정상 렌더(+실데이터)만 캐시한다 — 일시 실패로 나온 배경색 타일이 눌러앉으면 안 된다.
			if (cache && buf && !degraded) {
				// 저장·프루닝 규칙도 코어가 소유한다(renderCachePut) — 워커와 같은 상한을 쓴다.
				renderCachePut(z, x, y, blob);
			}
			return resp;
		} catch (err) {
			// 여기까지 오면 tileSource/fetchTileBuffer 등 렌더 이전 단계가 실패한 것 — 그래도
			// 빈 응답(500) 대신 배경색 타일을 낸다. renderBackgroundOnly는 z만 있으면 되므로
			// 이 단계에서도 안전하다(styleReady를 못 기다렸을 수 있어 배경색이 임시값일 수 있으나,
			// 스타일 로드가 끝나면 다음 요청부터 정상 색이 나온다).
			console.error("[vector-tile-sw] fetch handler 완전 실패", err);
			try { return new Response(await renderBackgroundOnly(z), { headers: { "Content-Type": TILE_MIME } }); }
			catch (e2) { return new Response("", { status: 500 }); }
		}
	})());
});
