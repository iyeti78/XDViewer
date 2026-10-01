// POI/지명 라벨 생성 워커.
// 메인 스레드에서 무거운 작업(MVT 파싱 + 라벨 비트맵 생성)을 덜어낸다.
// 엔진 호출(createPoint/setImage/addObject)과 지형고도(getTerrHeightFast)는 WASM이라 메인 스레드에만 있고,
// 여기서는 파싱·필터·비트맵(ImageData)까지만 만들어 transferable로 돌려준다.

let Pbf = null;
let VectorTile = null;
let sprite = null;			// { image: ImageBitmap, meta: {...} }
// iyeti78_260922 원본 pbf 영속 캐시 — **렌더 워커와 같은 Cache API 저장소를 공유한다**.
// 같은 z14 pbf 를 렌더 워커 ≤4 개 + 이 POI 워커 2 개가 각자 받고 있었다(각자 자기 메모리
// 캐시만 보고 서로를 모른다). 개발 서버가 no-store 라 브라우저 HTTP 캐시도 안 걸린다.
import { pbfCacheGet, pbfCachePut, PBF_QUERY } from "./pbf-cache.js";

let cfg = null;				// 메인에서 받은 스타일/색상/크기/URL 상수 (단일 소스)
// POI 워커 분리(2026-09-07, 사용자 지시 "POI 라벨도 워커를 2개 돌려야 할 것 같아" — 계측 근거는
// scratchpad/poi_worker_vs_main.js, area→첫 응답 p95 668~928ms·max 987~1,413ms). 역할은 cfg.init 때
// 한 번 정해진다(런타임 전환 없음): "single"(기본, 워커 1개 — 옛 동작과 완전히 동일) /
// "primary"(place·poi·road·building·peak — 엔진 declutter 공유 레이어 place_layer/poi_layer/
// road_layer/peak_layer 가 쓰는 종류) / "secondary"(hn_·ex_·cy_ — declutter 없는 전용 레이어
// hn_layer/ex_layer/rdr_layer 가 쓰는 종류. rd_/sh_ 는 road_ 와 seen·roadPos·shieldPos 를 한 순회에서
// 공유해야 해서(같은 transportation_name feature 루프) 갈라 두면 자리 겹침 판정이 서로를 못 봐 —
// **primary 에 그대로 남긴다**, overlay.js POI_WORKER_SPLIT 주석 참고).
let workerRole = "single";
let fontsReady = false;
const seen = new Set();				// feature id 중복 제거 (여러 줌 타일에 같은 지명이 겹침)
// 도로 번호 방패의 노선별 배치 좌표: "모양|번호" → [[lon,lat],...]. 격자 키로 dedup 하면 셀 크기가
// **파싱 시점의 AGL** 에 묶여, 줌을 오르내니며 훑는 동안 고도 버킷마다 다른 스케일의 격자가 겹겹이
// 쌓인다(서로 못 거름 — 실기 [105]x3 [104]x4 밀집). 좌표 목록 + 실거리 검사는 스케일과 무관하다.
const shieldPos = new Map();
// 반복 도로명(rd_)의 이름별 배치 좌표 — 간격(AGL×0.2)이 줌 종속인데 150m 고정 격자는 저고도에서
// 깐 촘촘한 라벨을 고고도에서 못 거른다(방패와 같은 문제, 실기 "스트리트 번호도 실거리로").
const roadPos = new Map();
// **"받았다"와 "다 봤다"는 다르다.** 예전엔 fetchedTileKeys 하나로 둘을 겸했는데, 그래서 타일이
// 세션당 딱 한 번만 파싱됐다. 그 한 번이 하필 카메라가 멀 때였으면 그 타일의 POI 는 거리 필터에
// 전부 걸러지고, 나중에 그 위를 날아가도 타일을 다시 읽지 않으니 **영영 안 나왔다**.
// (건물에만 이 문제를 우회하려고 'refillBuildings' 메시지가 따로 있었다 — 이제 필요 없다.)
// 그래서 셋으로 나눈다:
//   tileBuf   : 받아 둔 pbf. 카메라가 가까워지면 **다시 파싱**한다(네트워크는 다시 안 탄다).
//   tileDone  : 일시적 필터(거리/점유/고도)로 버린 게 하나도 없어 더 볼 필요가 없는 타일.
//   inflight  : 진행 중 요청 합치기.
const tileBuf = new Map();			// key -> ArrayBuffer (LRU)
let pbfUseAlt = false;	// pbf 오리진 폴백 래치(맞은편 오리진 사용 중이면 true)
let pbfProven = false;
let hnStat = { tiles: 0, high: 0, tried: 0, far: 0, made: 0 };	// 건물번호 진단(__stats)	// 현재 오리진에서 한 번이라도 성공하면 true — 그 전에는 매달림 방지 타임아웃
const TILE_BUF_MAX = 64;			// z14 pbf 가 100~300KB → 대략 20MB 상한
const tileDone = new Set();
// **404(그 줌에 아예 없는 타일)는 tileDone 과 따로 둔다 — 2026-09-17.**
// 둘 다 "다시 묻지 않는다"지만 수명이 정반대다: tileDone 은 "지금 조건에서 더 볼 게 없다"라
// 조건이 바뀌면 풀어야 하고, 404 는 **서버에 영영 없으므로 절대 풀면 안 된다.**
// 한 집합에 섞여 있던 탓에, 축출 때 재파싱을 열려고 tileDone 을 비우면 404 기억까지 같이
// 날아가 헛된 404 요청이 줌 수만큼 다시 나갔다(이 저장소가 dem 에서 이미 겪은
// "실패는 기억되지 않는다" 함정과 똑같은 모양). 축출은 패닝 중에도 흔해 그 비용이 반복된다.
const tileMissing = new Set();
// 보류가 남은 타일을 **어떤 조건에서** 처리했는지. 그 조건이 그대로면 다시 파싱해도 결과가 같으므로
// 건너뛴다. (계측: 시부야 z14 타일이 매 이동마다 "보류 1053개"를 똑같이 반복했다 — 그 1,053개는
// 거리가 아니라 밀집 제거 그리드에 걸린 것이라 카메라가 가까워져도 풀리지 않는다. 셀 크기가
// 바뀌어야, 즉 고도가 바뀌어야 풀린다.)
const tileSig = new Map();			// key -> 마지막 처리 조건 서명
const inflight = new Map();			// key -> Promise

// **파싱 결과 캐시(2026-09-07)** — tileBuf(원본 pbf)는 그대로인데, deferred>0 인 타일은 조건이
// 바뀔 때마다(areaSignature) `processTile` 이 pbf 를 처음부터 다시 훑었다: 레이어의 모든
// feature(i) 를 다시 만들고 loadGeometry() 로 좌표를 다시 디코드한다(vendor/vector-tile.js 실측 —
// 캐싱 없이 매번 varint 를 다시 읽는다). 계측: 강남 도산공원 왕복 90스텝에서 타일 처리 567회 중
// 96.5%(547회)가 2회째 이후 — 최다 66회(14/13974/6348).
// **카메라 거리·고도는 필터에만 영향하고 "무엇이 디코드되는가"는 안 바꾼다** — properties·geometry
// 는 pbf 바이트가 정하지 스타일이 정하지 않는다. 그래서 레이어(피처 속성+geometry) 디코드 결과를
// **타일+레이어 단위로만** 캐싱한다. 표기(nameMode/labelDark/transitLabel/poiColorByClass 등)는
// 여기 캐싱하지 않고 매번 캐시된 속성에서 새로 계산한다 — 스타일이 바뀌어도 항상 최신을 반영한다
// (표기가 안 바뀌면 이 캐시가 스타일 변경에 낡은 값을 줄 여지가 아예 없다).
// tileBuf 와 생사를 같이 한다(같은 두 자리 — LRU 축출/완료 처리 — 에서 같이 지운다). 데이터 소스가
// 바뀌는 유일한 메시지(`pbfOrigin`)는 같은 데이터셋의 대체 오리진(코드 주석 "맞은편 오리진")이라
// 내용이 같다고 보고 그대로 둔다 — tileBuf 도 그 메시지에서 안 비운다(기존 동작).
// `PARSE_CACHE=false` 로 되돌리면 예전처럼 매번 재파싱(A/B 검증용).
const PARSE_CACHE = true;
const parsedLayerCache = new Map();	// tileKey -> Map(layerName -> FeatureShim[])
let parseCacheHit = 0, parseCacheMiss = 0, parseCacheEvict = 0, parseCacheFeat = 0;	// __stats 로 노출
function getLayerFeatures(tileKey, kindName, layer) {
	if (!PARSE_CACHE) {
		let arr0 = new Array(layer.length);
		for (let i = 0; i < layer.length; i++) { arr0[i] = layer.feature(i); }
		return arr0;
	}
	let byKind = parsedLayerCache.get(tileKey);
	if (byKind == null) { byKind = new Map(); parsedLayerCache.set(tileKey, byKind); }
	let arr = byKind.get(kindName);
	if (arr !== undefined) { parseCacheHit++; return arr; }
	parseCacheMiss++;
	arr = new Array(layer.length);
	for (let i = 0; i < layer.length; i++) {
		let f = layer.feature(i);
		let geom = f.loadGeometry();	// PBF 좌표 디코드 — 이 레이어에서 딱 한 번만
		arr[i] = { properties: f.properties, extent: f.extent, id: f.id, type: f.type, loadGeometry: function () { return geom; } };
	}
	byKind.set(kindName, arr);
	parseCacheFeat += arr.length;
	// iyeti78_260922 **자체 상한을 둔다.** 종전에는 tileBuf(64장) 축출에 얹혀서만 지워졌는데,
	// tileBuf 에서 빠지지 않은 채 오래 사는 타일이 쌓이면 이 캐시만 조용히 자란다 — 여기 들어 있는
	// 것은 키 문자열이 아니라 **디코드된 geometry(typed array)** 라 장당 비용이 크다.
	// tileBuf 와 같은 64장으로 맞춘다(둘의 생사를 같이 두는 기존 설계를 그대로 따른다).
	// 삽입 순서 앞에서부터 버린다 — Map 이 삽입 순서를 보존하므로 FIFO 다(tileBuf 축출과 같은 규칙).
	while (parsedLayerCache.size > TILE_BUF_MAX) {
		let oldest = parsedLayerCache.keys().next().value;
		if (oldest === tileKey) { break; }		// 방금 넣은 것을 지우면 이번 호출이 헛돈다
		parsedLayerCache.delete(oldest);
		parseCacheEvict++;
	}
	return arr;
}
// tileBuf 가 지워지는 자리(LRU 축출·완료 처리)와 같이 지운다 — 버퍼 없는 캐시가 남으면
// 다음 파싱이 근거(원본 바이트) 없는 값을 계속 주는 상태가 될 수 있다(지금은 그 경로가 없지만
// 방어적으로 짝을 맞춘다). `counted`=true 면 "상한 초과로 버렸다" 계측에 반영(조용한 유실 방지).
function dropParseCache(key, counted) {
	if (parsedLayerCache.delete(key) && counted) { parseCacheEvict++; }
}
// 건물 스킵 사유별 집계(area 요청마다 리셋). POI_LOG 로 켠다.
// 이걸로 후보 넷 중 셋을 기각했다 — 예산소진 0(BUILDING_MAX 12,000 중 200 남짓 사용),
// span초과 0, 구멍판정 0~6. 실제 범인은 거리 필터(area 당 16~27개)였고, 첫 꼭짓점 하나로
// 판정하던 걸 바운딩 박스로 고쳤다.
// 타일 보류/스킵 진단 로그([poi] 시도/추가/상점제외/거리밖/밀집, [bld] 사유별).
// 평소엔 끈다 — 시부야급 밀도에서는 area 요청마다 여러 줄이 쏟아진다.
// "POI/건물이 왜 안 나오나"를 다시 볼 때 true 로. (벡터타일 쪽은 vector-tile-worker.js 의 STAT_LOG)
const POI_LOG = false;
let poiStat = { tried: 0, added: 0, shop: 0, far: 0, cell: 0, dup: 0, noname: 0 };
let bldStat = { tried: 0, added: 0, budget: 0, span: 0, hole: 0, filter: 0, dup: 0, small: 0, cat: 0 };
// 산봉우리 통계 — saddle(고개) 제외 수와 중복 제거 수가 이 기능의 진단 근거다(둘 다 설계상 큰 값).
let peakStat = { added: 0, saddle: 0, noEle: 0, far: 0, dup: 0 };
// 강 이름 통계 — 등급 밖(작은 물길)과 중복이 대부분이라 이 둘이 진단 근거다.
let riverStat = { added: 0, cls: 0, far: 0, dup: 0 };
let buildingBudget = 0;				// area 요청당 남은 건물 수(과부하 방지, handleArea에서 리셋)
let outlineWidth = 1;				// 라벨 텍스트 외곽선 두께. **0이면 외곽선/그림자 없이 채움만**(벡터지도).
let labelDark = false;				// true면 진한 글자색 + 볼드(벡터지도). 메인이 {type:'outline',width,dark}로 설정.
let labelTheme = "light";			// 라벨 테마(light/dark/night/mono) — 값 정의는 overlay.js labelTheme 주석 참고.
// 굵기도 모드별 — 벡터지도는 외곽선이 없어 글자가 형태를 다 감당해야 하므로 한 단계 굵게(overlay.js 주석 참고).
function labelWeight() { return labelDark ? cfg.LABEL_FONT_WEIGHT_DARK : cfg.LABEL_FONT_WEIGHT; }
// 테두리 색 — 글자와 반대 밝기(진한 글자엔 흰 테두리). overlay.js의 labelOutlineColor와 같은 규칙.
function labelOutlineColor() { return labelDark ? cfg.LABEL_OUTLINE_COLOR_DARK : cfg.LABEL_OUTLINE_COLOR; }

// ── 이름 표기(지명·POI·도로명 공통) ─────────────────────────────────────────
// 규칙과 근거는 overlay.js 의 nameMode 주석 참고. 값은 'labelopt' 메시지로 받는다.
// 대중교통 스타일이면 역·출구 POI 를 더 멀리서부터 만든다(그 지도의 주인공이다).
let transitLabel = false;
// 지하철 출입구 [lon, lat, ref, wc, …] — **타일이 아니라 권역 파일에서 온다**(overlay.js 가
// 카메라가 든 권역만 받아 넘긴다). 타일 poi 의 entrance 는 `ref` 필드가 아예 없고 `name` 이
// 4% 뿐이라 라벨이 13개에서 멈췄다 — 그래서 데이터 파일이 유일한 길이다(CLAUDE.md).
let transitExits = [];
// 자전거 종주길 이름표 — [{name, colour, pts:[lon1,lat1,lon2,lat2, …]}].
// **타일에 글자를 굽지 않는다**(실기 "벡터타일에 글자를 박으니 안보여") — 256색 BMP 로 눌려
// 얇은 획이 뭉갠다. 도로명과 같은 엔진 라벨(setLineAlign)로 세운다.
let cycleLabel = false;
let cycleRoutes = [];
let cycleStat = { n: 0, made: 0, far: 0, near: 0 };
// 이름별 배치 좌표 — 같은 노선 이름이 한 화면에 여러 번 서는 것을 막는다(도로명 roadPos 와
// 같은 규칙: 격자 키가 아니라 **실거리**로 잰다 — 간격이 줌 종속이라 고정 격자로는 못 거른다).
const cyclePos = new Map();		// name -> [[lon, lat], …]
// 하이킹 노선 이름표(백두대간·정맥·둘레길·올레) — 자전거와 같은 구조. colour 는 overlay.js
// loadHikingRoutes 가 카테고리 4단으로 미리 붙여 보낸다(이 워커는 판별 규칙을 모른다).
let hikingLabel = false;
let hikingRoutes = [];
let hikingStat = { n: 0, made: 0, far: 0, near: 0 };
const hikingPos = new Map();		// name -> [[lon, lat], …]
let exitStat = { n: 0, gate: 0, far: 0, made: 0 };
// 역 좌표 → 노선색 [lon, lat, '#RRGGBB', …]. 타일에는 역이 어느 노선인지가 없어 좌표로 잇는다.
let stationColours = [];

// 가장 가까운 역의 노선색(300m 안). 없으면 null.
// 가장 가까운 **노선 선분**의 색(maxM 안). 표는 [lon1, lat1, lon2, lat2, '#RRGGBB', …].
// **정점 최근접으로 재면 안 된다** — 노선 좌표는 Douglas-Peucker 로 줄여 놔서 직선 구간의
// 정점이 드물다(실측 부산: 전 노선 좌표 538개, 정점 간격 중앙 157m · 90% 679m · **최대 2,224m**).
// 그래서 직선 한복판의 역이 "가까운 노선 없음"이 되어 기본색(남색)으로 떨어졌다
// (실기: "부산 1호선은 오렌지색인데 왜 남색으로 그려지나"). 선분 거리는 밀도와 무관하다.
function stationColourAt(lon, lat, maxM) {
	if (!stationColours || stationColours.length === 0) { return null; }
	let kx = Math.cos(lat * Math.PI / 180);
	let best = null, bd = Infinity;
	for (let i = 0; i < stationColours.length; i += 5) {
		let ax = (stationColours[i] - lon) * kx, ay = stationColours[i + 1] - lat;
		let bx = (stationColours[i + 2] - lon) * kx, by = stationColours[i + 3] - lat;
		let dx = bx - ax, dy = by - ay;
		let L2 = dx * dx + dy * dy;
		let t = L2 > 1e-18 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
		let px = ax + t * dx, py = ay + t * dy;
		let dd = px * px + py * py;
		if (dd < bd) { bd = dd; best = stationColours[i + 4]; }
	}
	return (Math.sqrt(bd) * 111320 < (maxM || 300)) ? best : null;
}

// "#RRGGBB" → [r,g,b]
function hexRgb(h) {
	let v = parseInt(String(h).replace("#", ""), 16);
	return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

// 「강남」 → 「강남역」. 타일 name 은 역 이름만 들어 있을 때가 많아 그대로 두면 무엇인지 안 갈린다.
// 이미 역/станция 류로 끝나면 붙이지 않는다.
function stationLabel(name) {
	let s = String(name || "").trim();
	if (!s) { return s; }
	// **「역」은 한글 이름에만 붙인다**(2026-09-04, 실기 "해외 지하철도 한국이나 일본처럼").
	// 그냥 붙이면 「Châtelet역」·「Times Square역」·「Александровский сад역」이 된다 —
	// 타일 name 이 그 나라 표기라 한국식 접미사가 어울리지 않는다. 한글이 들어간 이름만 붙이고,
	// 이미 역/驛/站/Station/Bahnhof/Gare 류로 끝나면 그대로 둔다.
	if (/(역|驛|站|Station|station|Bahnhof|Gare|Estación|Stazione|Stanice|입구)$/.test(s)) { return s; }
	if (!/[가-힣]/.test(s)) { return s; }
	return s + "역";
}
let nameMode = "ko";			// 'ko' | 'foreign' | 'dual'
let nameLang = "en";			// 'en'(영어→로마자) | 'ja' | 'zh'
let nameOrder = "ko";			// 병기 순서: 'ko' 한글 먼저 | 'foreign' 외국어 먼저
let sizeScale = 1.0;			// 라벨 글자 크기 배율(메뉴). 비트맵을 이 크기로 굽는다
// iyeti78_260921 **밝은 OSM(labelDark)에서는 1px 줄인다**(실기 "osm 모드일 때는 글자 크기를
// 1포인트 줄여도 될 것 같다"). 같은 화면에서 밝은 배경 + 진한 글자 + **테두리 없음**(같은 날
// 뺐다)이라 글자가 더 또렷하게 읽혀, 종전 크기는 상대적으로 커 보인다.
// 배율(sizeScale)이 아니라 **절대 1px** 이다 — 배율로 주면 큰 글자와 작은 글자에 서로 다른
// 폭이 깎여 등급 간 크기 차가 흐트러진다. 하한은 8px(그 아래는 안티에일리어싱이 글자를 뭉갠다).
// 밝은 OSM 글자 글로우 — overlay.js 의 labelGlowOn/Off 와 **같은 값**이어야 한다(두 경로가
// 갈리면 같은 라벨이 화면에서 다르게 보인다). 켜고 끄는 스위치는 메인이 cfg 로 넘긴다.
function labelGlowOn(ctx) {
	if (!labelDark || (cfg && cfg.LABEL_GLOW === false)) { return false; }
	ctx.shadowColor = (cfg && cfg.LABEL_GLOW_COLOR) || "rgba(255,255,255,0.95)";
	ctx.shadowBlur = ((cfg && cfg.LABEL_GLOW_BLUR) || 3) * cfg.LABEL_DPR;
	ctx.shadowOffsetX = 0;
	ctx.shadowOffsetY = 0;
	return true;
}
function labelGlowOff(ctx) {
	ctx.shadowColor = "rgba(0,0,0,0)";
	ctx.shadowBlur = 0;
	ctx.shadowOffsetY = 0;
}
function labelPx(base) {
	let px = Math.round(base);
	return labelDark ? Math.max(8, px - 1) : px;
}
let placeColorByClass = true;	// 지명 등급색
let poiColorByClass = true;		// POI 분류색(배지)

// **영어와 로마자는 다른 선택지다.** name:en 은 사람이 쓴 영문명(서울시청 → Seoul City Hall),
// name:latin 은 자동 음역(→ Seoulsicheong)이다. 섞으면 어느 쪽인지 알 수 없어 따로 고르게 했다.
// 한자 문화권에서 name:latin 은 믿을 수 없다(실측: 神楽坂眠科 → "shén lè bǎn mián kē" — 중국어 병음).
function foreignName(props) {
	// iyeti78_260928 표기 override 를 먼저 본다(overlay.js WATER_NAME_FOREIGN 주석 참고).
	// 원본 데이터는 그대로 두고 **표시만** 바꾼다 — 키는 name:ko 다.
	let ov = (cfg && cfg.WATER_NAME_FOREIGN) ? cfg.WATER_NAME_FOREIGN[props["name:ko"]] : null;
	if (ov) {
		if (nameLang === "ja" && ov.ja) { return ov.ja; }
		if (nameLang === "zh" && ov.zh) { return ov.zh; }
		if (nameLang === "en" && ov.en) { return ov.en; }
	}
	if (nameLang === "ja") { return props["name:ja"] || null; }
	if (nameLang === "zh") { return props["name:zh"] || props["name:zh-Hans"] || props["name:zh-Hant"] || null; }
	if (nameLang === "latin") { return props["name:latin"] || null; }
	return props["name:en"] || null;	// 'en' = 사람이 쓴 영문명만(로마자로 안 내려간다)
}
// main = 1행, sub = 2행(없으면 null → 한 줄). 병기의 2행은 **폴백하지 않는다**.
function pickName(props) {
	let ko = props["name:ko"] || props.name;
	if (nameMode === "foreign") {
		// "외국어만"이므로 한글로는 안 내려간다 — 선택 언어가 없으면 영어/로마자, 그것도 없을 때만 한글.
		return { main: foreignName(props) || props["name:en"] || props["name:latin"] || ko, sub: null };
	}
	if (nameMode === "dual") {
		let f = foreignName(props);
		// 순서 선택 — 어느 쪽을 1행(크고 진하게)에 둘지. 2행은 작고 옅다.
		if (f && f !== ko) {
			return (nameOrder === "foreign") ? { main: f, sub: ko } : { main: ko, sub: f };
		}
	}
	return { main: ko, sub: null };
}

// 글자 내부 음영(위 밝게 → 아래 어둡게). 메인 overlay.js의 labelFillStyle과 같은 규칙 —
// 계수는 cfg.LABEL_SHADE_LIFT / LABEL_SHADE_DROP 를 공유하므로 값 정의는 overlay.js 한 곳뿐이다.
function labelFillStyle(ctx, rgb, yTop, yBottom) {
	if (cfg.LABEL_SOLID_FILL) { return "rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")"; }
	// 모드별로 음영 방향이 다르다(overlay.js 상수 주석 참고 — 밝은 글자는 위를 밝게, 진한 글자는 아래를 어둡게).
	let lift = (labelDark ? cfg.LABEL_SHADE_LIFT_DARK : cfg.LABEL_SHADE_LIFT) || 0;
	let drop = (labelDark ? cfg.LABEL_SHADE_DROP_DARK : cfg.LABEL_SHADE_DROP) || 0;
	if (lift <= 0 && drop <= 0) { return "rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")"; }
	let up = (c) => Math.round(c + (255 - c) * lift);
	let down = (c) => Math.round(c * (1 - drop));
	let g = ctx.createLinearGradient(0, yTop, 0, yBottom);
	g.addColorStop(0, "rgb(" + up(rgb[0]) + "," + up(rgb[1]) + "," + up(rgb[2]) + ")");
	g.addColorStop(0.55, "rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")");
	g.addColorStop(1, "rgb(" + down(rgb[0]) + "," + down(rgb[1]) + "," + down(rgb[2]) + ")");
	return g;
}

// POI 밀집 제거(디클러터링): 경위도 그리드 셀당 1개만 통과시켜 도심처럼 POI가 촘촘한 곳에서
// 배지가 서로 겹쳐 뒤덮이는 것을 막는다.
//
// **세션 내내 누적되던 것이 "시부야에서 처음엔 POI가 쏟아지다가 이후엔 거의 안 나옴"의 원인이었다.**
// clear 에서만 비웠으니 오래 돌아다닐수록 그리드가 차서 새 POI가 전부 기각됐다.
// → **area 요청마다 다시 만든다**(아래 poiPlaced 로 이미 배치된 것만 되살린다).
//
// 키에 셀 크기를 넣은 건 별개다. "고도가 다르면 그리드가 다른데 키는 정수쌍뿐이라 충돌한다"고
// 의심해서 넣었는데, **재 보니 충돌은 0건이었다** — 키의 위도 성분이 셀 크기가 다르면 거의 항상
// 달라져서 경도가 겹쳐도 키 전체는 안 겹친다. 증상의 원인이 아니었다.
// 그래도 되돌리지 않는다: 셀 크기가 키에 있으면 "그리드가 다르면 키도 다르다"가 우연이 아니라
// 구조로 보장된다. 같은 의심을 다시 하지 않게 이 사실을 남겨 둔다.
let poiOccupiedCells = new Set();
// 이미 메인에 보내 화면에 올라간 POI의 [경도, 위도, id]. area 요청마다 이걸로 점유 그리드를 다시 만든다
// (누적하지 않으면서도, 이미 그려진 라벨과는 계속 안 겹치게 하려면 이 목록이 필요하다).
// 메인(overlay.js)이 카메라 기준 far 밖으로 멀어진 라벨을 지우면 'evict' 메시지로 알려주므로
// (evictFarLabels 참고), 여기서도 같은 id를 지워야 한다 — 안 지우면 seen에 계속 남아 있어
// 나중에 다시 가까워져도 워커가 "이미 만들었다"고 거부해 라벨이 영영 재생성되지 않는다.
// area 요청은 카메라가 실제로 움직였을 때만 오므로(overlay.js 의 poiLastPose 게이트) 이 O(n) 재구성이
// 매 프레임 도는 일은 없다. (let인 이유: evict가 filter로 통째로 교체한다.)
let poiPlaced = [];

// 카메라 틸트 비례 배율(1 = 수직, 0.3 = 수평 하한). 눕힐수록 place/road 의 지면거리
// 필터를 줄여 지평선 방향 라벨의 생성 자체를 줄인다 — 화면공간 겹침 제거는 엔진
// declutter 몫이고, 이쪽은 파싱·비트맵·업로드 부하 절감이다. handleArea 가 갱신한다.
let tiltFactor = 1;
let tiltDeg = 90;

// 범례 칩 제외 목록(2026-09-08) — **표는 overlay.js 한 곳뿐**(PLACE_LEGEND_GROUPS 등). 여기는 그
// 표를 안 받는다 — 메인이 꺼진 그룹을 실제 class 문자열 배열로 펼쳐(expandExcluded) area 메시지에
// 실어 보내고, 여기는 그 배열을 Set 으로만 바꿔 조회한다(handleArea 가 매 호출 갱신).
let excludePlaceSet = new Set();
let excludePoiSet = new Set();
let excludeRoadClassSet = new Set();
let excludeRoadStructSet = new Set();

// 카메라 고도(m)에 비례해 셀 크기(m)를 정한다 — 줌아웃할수록 성기게, 줌인할수록 촘촘하게.
// **값은 overlay.js 에 있다**(POI_CELL_*). 여기 하드코딩돼 있던 걸 옮겼다 — 이 저장소는 상수를
// overlay.js 한 곳에 두고 cfg 로 넘기는 규칙인데 이것만 예외였고, 그래서 "POI를 더 그리고 싶다"에
// 어디를 만져야 하는지가 안 보였다.
function poiCellMeters(camAlt) {
	let lo = (cfg && cfg.POI_CELL_MIN) || 10;
	let hi = (cfg && cfg.POI_CELL_MAX) || 1500;
	let r = (cfg && cfg.POI_CELL_ALT_RATIO) || 0.015;
	return Math.max(lo, Math.min(hi, (camAlt || 0) * r));
}
function poiCellKey(lon, lat, camAlt) {
	let m = poiCellMeters(camAlt);
	let cellLat = m / 111320;
	let cellLon = cellLat / Math.max(0.15, Math.cos(lat * Math.PI / 180));	// 위도에 따른 경도 간격 보정
	// 셀 크기를 키에 포함한다 — 없으면 고도가 다른 그리드끼리 정수쌍이 우연히 같아져 엉뚱한 곳을 막는다.
	return Math.round(m) + "|" + Math.floor(lon / cellLon) + ":" + Math.floor(lat / cellLat);
}

// 보류를 풀 수 있는 조건만 서명에 넣는다: 셀 크기(고도에서 나온다)와 카메라 중심.
// 이 둘이 안 바뀌면 같은 타일을 다시 파싱해도 같은 것만 또 버린다.
// ── 지명 밀도 격자 ────────────────────────────────────────────────────────────
// POI 격자와 같은 발상이지만 **등급이 있다**: 큰 단위(시·도)일수록 넓은 셀을 차지하고, 그 셀에는
// 같거나 작은 단위가 못 들어온다. 없을 때는 far 안의 모든 동네가 라벨이 돼서(도심 수십 개) 엔진
// declutter 가 등급 상관없이 "가까운 것부터" 쳐냈다 — 그래서 시·구·동이 뒤섞여 보였다.
let placePlaced = [];					// [lon, lat, id, rank] — area 요청마다 점유를 다시 만드는 재료
let placeOccupied = new Map();			// cellKey -> 그 칸을 차지한 가장 큰 단위의 rank

function placeRankOf(cls) {
	let r = cfg && cfg.PLACE_RANK ? cfg.PLACE_RANK[cls] : undefined;
	if (r === undefined) { r = (cfg && cfg.PLACE_RANK_DEFAULT != null) ? cfg.PLACE_RANK_DEFAULT : 7; }
	return r;
}
// 셀 크기(m). 고도에 비례하므로 줌아웃해도 화면상 간격이 대체로 일정하다.
function placeCellMeters(camAlt, rank) {
	let ratio = (cfg && cfg.PLACE_CELL_ALT_RATIO) || 0.055;
	let lo = (cfg && cfg.PLACE_CELL_MIN) || 250;
	let hi = (cfg && cfg.PLACE_CELL_MAX) || 120000;
	let span = (cfg && cfg.PLACE_RANK_SPAN) ? (cfg.PLACE_RANK_SPAN[rank] || 1) : 1;
	return Math.max(lo, Math.min(hi, (camAlt || 0) * ratio)) * span;
}
function placeCellKey(lon, lat, m) {
	let cellLat = m / 111320;
	let cellLon = cellLat / Math.max(0.15, Math.cos(lat * Math.PI / 180));
	return Math.round(m) + "|" + Math.floor(lon / cellLon) + ":" + Math.floor(lat / cellLat);
}
// 자기 칸과 이웃 8칸을 본다 — 칸 경계에 걸린 두 지명이 붙어 버리는 것을 막는다(봉우리와 같은 이유).
function placeCellTaken(lon, lat, rank, camAlt) {
	let m = placeCellMeters(camAlt, rank);
	let cellLat = m / 111320;
	let cellLon = cellLat / Math.max(0.15, Math.cos(lat * Math.PI / 180));
	let gx = Math.floor(lon / cellLon), gy = Math.floor(lat / cellLat);
	let mk = Math.round(m);
	for (let dx = -1; dx <= 1; dx++) {
		for (let dy = -1; dy <= 1; dy++) {
			let owner = placeOccupied.get(mk + "|" + (gx + dx) + ":" + (gy + dy));
			if (owner !== undefined && owner <= rank) { return true; }	// 같거나 큰 단위가 이미 차지
		}
	}
	return false;
}
function placeCellClaim(lon, lat, rank, camAlt) {
	let key = placeCellKey(lon, lat, placeCellMeters(camAlt, rank));
	let prev = placeOccupied.get(key);
	if (prev === undefined || rank < prev) { placeOccupied.set(key, rank); }
}
// area 요청마다: 이미 붙어 있는 지명으로 점유를 다시 만든다(고도가 바뀌면 셀 크기도 바뀐다).
function rebuildPlaceOccupancy(camAlt) {
	placeOccupied = new Map();
	if (cfg && cfg.POI_DECLUTTER === false) { return; }		// 「라벨 정리」를 끄면 격자도 안 쓴다
	for (let p of placePlaced) { placeCellClaim(p[0], p[1], p[3], camAlt); }
}

// **축출 세대(2026-09-17).** 라벨을 메모리에서 내리면(evict) 그 타일을 다시 파싱해야 하는데,
// areaSignature 는 카메라 조건만 보므로 "같은 자리로 돌아오면" 서명이 글자 그대로 재현된다.
// 그러면 아래 handleArea 의 `tileSig.get(key) === areaSig` 가 참이 되어 **재파싱을 통째로
// 건너뛰고**, seen 에서 지워진 id 들이 다시 만들어질 기회 자체가 없어진다.
// (실측: 서울 -> 지구본 -> 같은 좌표 재진입에서 wanted 14 / plan 0, 서명이 첫 진입과 byte 동일.
//  지명 37·POI 687 이 0/0 이 되고 20초를 더 기다려도, requestPoiOnce() 를 불러도 안 돌아왔다.
//  clearPoi+poi_map 으로만 회복된 이유는 그 경로가 tileSig/tileDone 을 통째로 비우기 때문이다.)
// 그래서 축출이 실제로 일어날 때마다 이 값을 올려 서명을 강제로 다르게 만든다 —
// 건물번호 h·도로반복 r·대중교통 s·하이킹 hk 비트를 넣은 것과 같은 계열의 처방이다.
let evictGen = 0;

function areaSignature(camAlt, center) {
	let cell = Math.round(poiCellMeters(camAlt));
	let g = 0.002;						// 약 200m — 이보다 작은 이동으로는 거리 필터 결과가 안 바뀐다
	let lon = center ? Math.round(center.lon / g) : 0;
	let lat = center ? Math.round(center.lat / g) : 0;
	// 틸트 버킷(15° 단위)을 반드시 포함한다 — 없으면 눕혀서 유예(deferred)된 라벨이
	// 카메라를 다시 세워도 "같은 조건"으로 보여 영영 재생성되지 않는다.
	let tb = Math.round(tiltDeg / 15);
	// 건물번호 게이트(HN_MAX_ALT) 통과 여부 1비트 — 수직으로 내려와 정지하면 고도 셀·격자·틸트가
	// 하강 마지막 파싱과 같은 버킷일 수 있어, 이 비트가 없으면 게이트를 통과했는데도 재파싱이
	// 영영 안 온다(실기: 착지 직후 hn 0개, 옆으로 400m 움직이자 317개 — 카운터로 확인).
	let hb = (cfg && cfg.HN_MAX_ALT && camAlt > cfg.HN_MAX_ALT) ? 1 : 0;
	// 거리명 반복 게이트(ROAD_REPEAT.maxAlt) 통과 여부 1비트 — 위와 같은 이유다(2026-09-02).
	let rb = (cfg && cfg.ROAD_REPEAT && cfg.ROAD_REPEAT.maxAlt && camAlt > cfg.ROAD_REPEAT.maxAlt) ? 1 : 0;
	// 대중교통 우대 on/off 1비트 — 스타일을 바꿨는데 조건이 같아 보이면 재파싱이 안 온다
	// (건물번호 h·도로반복 r 과 같은 함정. 실측: 우선권을 줬는데 출구가 13개 그대로였다).
	let sb = transitLabel ? 1 : 0;
	// 하이킹 이름표 on/off 1비트 — 같은 이유(건물번호 h·도로반복 r·대중교통 s 선례). 없으면
	// 스타일을 하이킹으로 바꿔도 tileSig 가 "같은 조건"으로 보여 emitHikingNames 만으로는 부족한
	// 타일 재파싱(향후 하이킹 전용 타일 게이트가 생길 경우)이 영영 안 올 수 있다.
	let hkb = hikingLabel ? 1 : 0;
	return cell + "|" + lon + ":" + lat + "|t" + tb + "|h" + hb + "|r" + rb + "|s" + sb + "|hk" + hkb + "|e" + evictGen;
}

// area 요청마다 호출: 점유 그리드를 이미 배치된 POI 기준으로 새로 만든다.
function rebuildOccupancy(camAlt) {
	poiOccupiedCells = new Set();
	if (cfg && cfg.POI_DECLUTTER === false) { return; }		// 끄면 점유를 쓰지 않으므로 만들 필요도 없다
	for (let p of poiPlaced) { poiOccupiedCells.add(poiCellKey(p[0], p[1], camAlt)); }
}

// 라벨 비트맵 생성 최적화: 라벨마다 캔버스를 새로 만들지 않고 공유 캔버스 재사용(할당/GC 감소).
let _measureCtx = null;
function measureCtx() { if (_measureCtx == null) { _measureCtx = new OffscreenCanvas(8, 8).getContext('2d'); } return _measureCtx; }
// 라벨마다 getImageData로 픽셀을 읽어가므로 willReadFrequently를 켠다. 이게 없으면 캔버스가
// GPU에 올라가 읽을 때마다 GPU→CPU 왕복이 생긴다(브라우저가 콘솔로 경고). 켜면 CPU 백킹으로
// 유지되어 읽기가 빨라진다 — 라벨 수천 개를 굽는 구조라 차이가 크다.
const CTX_2D_OPT = { willReadFrequently: true };
let _drawCanvas = null, _drawCtx = null;
// 고DPI 라벨: 캔버스는 CSS 치수 × LABEL_DPR 물리 픽셀로 잡고 변환을 걸어, 그리기 코드는
// CSS 단위 그대로 쓴다(메인 overlay.js 의 LABEL_DPR 주석 참고). shadow*만 transform 미적용이라
// 사용처에서 DPR() 을 직접 곱한다. 결과 ImageData 는 물리 해상도이고, 메인이 imageScale 로 되돌린다.
function DPR() { return (cfg && cfg.LABEL_DPR) || 1; }
// 라벨 비트맵 폭·높이를 cfg.LABEL_W_ALIGN 의 배수로(기본 4) — overlay.js 의 labelAlignUp 주석 참고.
// 실기 모바일 라벨 찢어짐의 남은 후보(드라이버 행 정렬)를 가르기 위한 것이고, 남는 자리는 투명이다.
function alignUp(v) {
	let a = (cfg && cfg.LABEL_W_ALIGN) || 1; return (a <= 1) ? v : Math.ceil(v / a) * a;
}
function drawCtx(w, h) {	// width/height 대입은 캔버스+컨텍스트 상태를 초기화(clear)함 → 매번 깨끗한 상태
	let pw = Math.ceil(w * DPR()), ph = Math.ceil(h * DPR());
	if (_drawCanvas == null) { _drawCanvas = new OffscreenCanvas(pw, ph); _drawCtx = _drawCanvas.getContext('2d', CTX_2D_OPT); }
	else { _drawCanvas.width = pw; _drawCanvas.height = ph; }
	_drawCtx.setTransform(DPR(), 0, 0, DPR(), 0, 0);
	return _drawCtx;
}
let _iconCanvas = null, _iconCtx = null;
function iconCtx(w, h) {
	if (_iconCanvas == null) { _iconCanvas = new OffscreenCanvas(w, h); _iconCtx = _iconCanvas.getContext('2d', CTX_2D_OPT); }
	else { _iconCanvas.width = w; _iconCanvas.height = h; }
	return _iconCtx;
}

// 위/경도 -> 타일 인덱스 (Web Mercator). 극점 클램프.
function lonLatToTile(lon, lat, z) {
	let n = Math.pow(2, z);
	let clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
	let x = Math.floor((lon + 180) / 360 * n);
	let latRad = clampedLat * Math.PI / 180;
	let y = Math.floor((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n);
	x = Math.max(0, Math.min(n - 1, x));
	y = Math.max(0, Math.min(n - 1, y));
	return { x: x, y: y };
}

// 동시 진행 pbf fetch 수 제한 + 취소. handleArea 한 번에 최대 8개 줌(place/road 공용)이 각자
// MAX_TILES_PER_ZOOM개까지 동시에 fetch를 쏠 수 있어(줌별 상한이지 전역 상한이 아님), 실제로는
// 수십~백여 개가 한꺼번에 나가 브라우저 동시 연결 한도를 넘긴다 — 여기서 전역으로 동시 실행 개수를
// 제한하고 초과분은 큐에 쌓아 순서대로 흘려보낸다.
const MAX_CONCURRENT_FETCHES = 8;
let activeFetchCount = 0;
const fetchQueue = [];					// 아직 시작 안 한 { key, run } — 뷰포트가 바뀌면 여기서 바로 제거 가능
const pendingFetches = new Map();		// key -> AbortController (이미 네트워크 요청 중인 것만)

function pumpFetchQueue() {
	while (activeFetchCount < MAX_CONCURRENT_FETCHES && fetchQueue.length > 0) {
		let job = fetchQueue.shift();
		activeFetchCount++;
		job.run().finally(() => {
			activeFetchCount--;
			pumpFetchQueue();
		});
	}
}

// pbf 타일을 준다. 이미 다 본 타일이면 null, 받아 둔 게 있으면 네트워크 없이 그걸 준다.
function fetchTile(zoom, tx, ty) {
	let key = zoom + "/" + tx + "/" + ty;
	if (tileDone.has(key) || tileMissing.has(key)) { return Promise.resolve(null); }

	let hit = tileBuf.get(key);
	if (hit !== undefined) {
		tileBuf.delete(key); tileBuf.set(key, hit);		// 최근 사용으로
		return Promise.resolve(hit);
	}
	let pending = inflight.get(key);
	if (pending) { return pending; }

	// iyeti78_260928 데이터 버전을 URL 에 붙인다 — 근거는 pbf-cache.js 의 TILE_DATA_VER 주석.
	// 이 워커의 세 경로(기본·폴백·재시도)가 모두 이 함수를 지나므로 여기 한 곳이면 된다.
	let subUrl = u => u.replace("{z}", zoom).replace("{x}", tx).replace("{y}", ty) + PBF_QUERY;
	// **영속 캐시 먼저.** 렌더 워커가 이미 받아 뒀거나 지난 방문에서 남은 것이면 네트워크를 건너뛴다.
	// 실패해도(캐시 불가 환경) 아래 네트워크 경로로 그대로 흐른다.
	let url = subUrl(pbfUseAlt && cfg.POI_PBF_URL_ALT ? cfg.POI_PBF_URL_ALT : cfg.POI_PBF_URL);
	let p = pbfCacheGet(zoom, tx, ty).then(cached => {
		// **그 사이에 취소됐으면 여기서 멈춘다.** 캐시 조회가 비동기라 그동안 카메라가 움직여
		// cancelStaleFetches 가 이 키를 버렸을 수 있는데, 그때 큐에 뒤늦게 넣으면 필요 없는
		// 요청이 나간다(취소는 fetchQueue/pendingFetches 만 보므로 아직 둘 다에 없는 이 구간을
		// 못 잡는다). 취소는 inflight 에서도 지우므로 **우리 Promise 가 아직 등록돼 있는지**로 안다.
		if (inflight.get(key) !== p) { return null; }
		if (cached != null) {
			tileBuf.set(key, cached);
			while (tileBuf.size > TILE_BUF_MAX) {
				let evictKey = tileBuf.keys().next().value;
				tileBuf.delete(evictKey);
				dropParseCache(evictKey, true);
			}
			inflight.delete(key);
			return cached;
		}
		return new Promise(resolve => {
		let run = () => {
			let controller = new AbortController();
			pendingFetches.set(key, controller);
			let discoverTimer = (!pbfProven && cfg.POI_PBF_URL_ALT)	// 미확정 오리진 매달림 방지(4초) — 영역 취소 abort 와 구분한다
				? setTimeout(() => { controller.__timedOut = true; try { controller.abort(); } catch (e) {} }, 4000)
				: null;
			// **404 와 일시적 실패를 구분한다.** 데이터셋에 없는 줌(예: minzoom 4 인 소스에 z0~3)은
			// 몇 번을 물어도 없으므로 tileDone 에 넣어 다시 묻지 않는다. 안 그러면 카메라가 움직일
			// 때마다 헛된 404 가 줌 수만큼 나간다. 네트워크 오류·5xx 는 다음에 다시 시도한다.
			return fetch(url, { signal: controller.signal })
				.then(res => {
					if (discoverTimer) { clearTimeout(discoverTimer); }
					if (res.ok) { pbfProven = true; return res.arrayBuffer(); }
					if (res.status === 404) { tileMissing.add(key); }		// 영구 — 축출로 풀리지 않는다(위 주석)
					return null;
				})
				.catch(err => {		// 네트워크/CORS/매달림 — 맞은편 오리진 재시도(성공하면 래치). 영역 취소 abort 는 제외
					if (discoverTimer) { clearTimeout(discoverTimer); }
					if (!cfg.POI_PBF_URL_ALT || (err && err.name === "AbortError" && !controller.__timedOut)) { return null; }
					let c2 = new AbortController();	// 타임아웃으로 죽은 signal 을 재사용하면 폴백도 즉사한다
					pendingFetches.set(key, c2);
					return fetch(subUrl(pbfUseAlt ? cfg.POI_PBF_URL : cfg.POI_PBF_URL_ALT), { signal: c2.signal })
						.then(res => { if (res.ok) { pbfUseAlt = !pbfUseAlt; pbfProven = true; return res.arrayBuffer(); } return null; })
						.catch(() => null);
				})
				.then(buf => {
					pendingFetches.delete(key);
					inflight.delete(key);
					if (buf != null) {
						pbfCachePut(zoom, tx, ty, buf);		// 다음 방문·다른 워커가 쓸 수 있게 남긴다
						tileBuf.set(key, buf);
						while (tileBuf.size > TILE_BUF_MAX) {
							let evictKey = tileBuf.keys().next().value;
							tileBuf.delete(evictKey);
							dropParseCache(evictKey, true);	// 원본 없이 캐시만 남기지 않는다 — 상한 초과 유실로 센다
						}
					}
					resolve(buf);
				});
		};
		fetchQueue.push({ key: key, run: run });
		pumpFetchQueue();
		});
	});
	inflight.set(key, p);
	return p;
}

// GBA(GlobalBuildingAtlas) 건물 타일(2026-09-30) — v3 poi/place/road 와 **완전히 다른 호스트·
// 다른 데이터셋**이라 "g/" 접두사로 tileBuf/tileDone/tileMissing/tileSig/inflight/pendingFetches
// 네임스페이스를 분리한다(같은 z/x/y 라도 내용이 다르므로 접두사 없이 fetchTile 의 키를 그대로
// 쓰면 서로 덮어쓴다). 영속 캐시(pbf-cache.js)도 ns="gba" 로 같은 이유로 분리(2026-09-30 그 모듈에
// ns 매개변수 추가). fetchQueue/동시성 상한은 poi fetch 와 공유 — 전역 동시 연결 수 규약은 하나다.
// ALT 오리진 폴백은 없다 — 개발용 LAN 단일 호스트라 왕복 재시도로 지연만 늘어난다.
// iyeti78_260930 **압출 건물 소스는 교체가 아니라 고르기다**(실기 "3D 건물에 버튼을 하나 추가해서 GBA 를
// 연결해서 볼 수 있게"). 「압출」 = v3 의 "building"(z14), 「GBA」 = GlobalBuildingAtlas "buildings"(**z15**).
// GBA 는 별도 레이어라 줌도 타일 상한도 v3(POI) 와 따로 간다(실기 "15레벨이 가능한 이유는 어차피 다른
// 레이어"). z15 타일은 z14 의 1/4 면적이라 **상한을 4배**로 줘야 같은 땅을 덮는다 — z14 상한(14장)을
// 그대로 쓰면 z15 는 거의 늘 초과해 건물이 통째로 사라진다(이 파일의 bbox 확장 때 실측한 함정).
// 네임스페이스("o/"·"g/")는 v3 POI job 의 "z/x/y" 와 떨어뜨려 둔다 — 같은 키면 POI job 이 먼저
// tileDone 을 찍어 건물 fetch 가 null 로 끝난다. 영속 캐시는 OSM 이 v3 와 **같은 ns**(같은 내용이라
// POI 가 받아 둔 것을 그대로 쓴다), GBA 는 "gba".
// 행정경계 소스 — v3 pbf 를 그대로 쓴다(fetchBuildingTile 은 src 만 바꾸면 되는 일반 함수다).
const BOUNDARY_ZOOMS = [14, 12, 10, 8, 6, 4];		// 깊은 것부터 — 상한 안에 드는 첫 줌(handleArea)
// 상한 49장(7×7). 16·36 이면 9km 고도에서 z12 가 안 들어가 읍면동이 빠졌다(실측 36 → z10). 경계 타일은 작고
// (z12 수 KB) 대개 캐시다.
const BOUNDARY_MAX_TILES = 49;
// 국가 2 · 시도 4 · 시군구 6 · 일반구 7 · 읍면동 8 · 법정동/리 10 (메인 칩: 국가/시도/시=6+7/읍면=8/동=10)
const BOUNDARY_LEVELS = new Set([2, 4, 6, 7, 8, 10]);
function boundarySource() {
	return { name: "bnd", ns: "bnd/", url: ((pbfUseAlt && cfg.POI_PBF_URL_ALT) ? cfg.POI_PBF_URL_ALT : cfg.POI_PBF_URL) + PBF_QUERY, cacheNs: undefined };
}
// 타일의 boundary 레이어 → 등급별 선 묶음. **해상 경계(maritime)는 뺀다** — 바다 위 영해선이라 지도에서 국경으로
// 읽히지 않고(실측 부산 z6: 해상 4 / 육상 2), 지형 높이가 없는 곳이라 선이 떠 보인다.
// 좌표는 Float64Array(lon,lat 교대) + 파트 길이로 넘겨 **전송(transfer)** 한다 — z10 타일 하나가 2천 점이다.
function processBoundaryTile(buf, tileX, tileY, zoom) {
	let items = [], transfer = [];
	let layer = new VectorTile(new Pbf(buf)).layers.boundary;
	if (layer == null) { return { items: items, transfer: transfer }; }
	let byLevel = new Map();		// level → { coords: number[], parts: number[] }
	for (let i = 0; i < layer.length; i++) {
		let f = layer.feature(i);
		let p = f.properties;
		let lv = +p.admin_level;
		if (!BOUNDARY_LEVELS.has(lv) || p.maritime === 1 || p.maritime === true) { continue; }
		let acc = byLevel.get(lv);
		if (acc == null) { acc = { coords: [], parts: [] }; byLevel.set(lv, acc); }
		for (let ring of f.loadGeometry()) {
			if (ring.length < 2) { continue; }
			for (let pt of ring) {
				let ll = tileLocalToLonLat(tileX, tileY, zoom, f.extent, pt.x, pt.y);
				acc.coords.push(ll[0], ll[1]);
			}
			acc.parts.push(ring.length);
		}
	}
	for (let [lv, acc] of byLevel) {
		if (acc.parts.length === 0) { continue; }
		let coords = new Float64Array(acc.coords);
		transfer.push(coords.buffer);
		items.push({ boundary: true, tile: zoom + "/" + tileX + "/" + tileY, zoom: zoom, level: lv, coords: coords, parts: acc.parts });
	}
	return { items: items, transfer: transfer };
}

let bldSrc = null;			// handleArea 가 area 요청마다 정한다(processTile 의 지붕 인덱스도 이걸 본다)
function buildingSourceFor(name) {
	if (name === "gba") {
		// cap: 건물 시야 최대 4,000m 반경(8km 사각형)을 z15 로 덮는 장수 — 위도 37.5° 에서 z15 한 장이 약 970m 라
		// 한 변 9~10장 = 최대 100장. 넘치면 handleArea 가 가까운 것부터 자른다.
		return { name: "gba", ns: "g/", zoom: cfg.GBA_ZOOM, layer: "buildings", cap: cfg.GBA_MAX_TILES,
			max: cfg.BUILDING_MAX_GBA, url: cfg.GBA_PBF_URL, cacheNs: "gba" };
	}
	return { name: "osm", ns: "o/", zoom: cfg.POI_FETCH_ZOOM, layer: "building", cap: cfg.MAX_TILES_PER_ZOOM,
		max: cfg.BUILDING_MAX, url: ((pbfUseAlt && cfg.POI_PBF_URL_ALT) ? cfg.POI_PBF_URL_ALT : cfg.POI_PBF_URL) + PBF_QUERY, cacheNs: undefined };
}
function fetchBuildingTile(zoom, tx, ty, src) {
	let key = src.ns + zoom + "/" + tx + "/" + ty;
	if (tileDone.has(key) || tileMissing.has(key)) { return Promise.resolve(null); }
	let hit = tileBuf.get(key);
	if (hit !== undefined) { tileBuf.delete(key); tileBuf.set(key, hit); return Promise.resolve(hit); }
	let pending = inflight.get(key);
	if (pending) { return pending; }
	if (!src.url) { return Promise.resolve(null); }
	let url = src.url.replace("{z}", zoom).replace("{x}", tx).replace("{y}", ty);
	let p = pbfCacheGet(zoom, tx, ty, src.cacheNs).then(cached => {
		if (inflight.get(key) !== p) { return null; }	// fetchTile 과 같은 경합 방지(위 주석 참고)
		if (cached != null) {
			tileBuf.set(key, cached);
			while (tileBuf.size > TILE_BUF_MAX) {
				let evictKey = tileBuf.keys().next().value;
				tileBuf.delete(evictKey);
				dropParseCache(evictKey, true);
			}
			inflight.delete(key);
			return cached;
		}
		return new Promise(resolve => {
			let run = () => {
				let controller = new AbortController();
				pendingFetches.set(key, controller);
				return fetch(url, { signal: controller.signal })
					.then(res => {
						if (res.ok) { return res.arrayBuffer(); }
						if (res.status === 404) { tileMissing.add(key); }
						return null;
					})
					.catch(() => null)
					.then(buf => {
						pendingFetches.delete(key);
						inflight.delete(key);
						if (buf != null) {
							pbfCachePut(zoom, tx, ty, buf, src.cacheNs);
							tileBuf.set(key, buf);
							while (tileBuf.size > TILE_BUF_MAX) {
								let evictKey = tileBuf.keys().next().value;
								tileBuf.delete(evictKey);
								dropParseCache(evictKey, true);
							}
						}
						resolve(buf);
					});
			};
			fetchQueue.push({ key: key, run: run });
			pumpFetchQueue();
		});
	});
	inflight.set(key, p);
	return p;
}

// 뷰포트가 이동해 더 이상 필요없는(=이번 wantedKeys에 없는) 타일 요청을 취소한다.
// 아직 대기 중이면 큐에서 바로 제거(네트워크조차 안 나감), 이미 네트워크 중이면 abort.
// inflight 에서도 지워 나중에 다시 필요해지면 재요청된다(취소된 요청의 Promise 를 물려주면 안 된다).
function cancelStaleFetches(wantedKeys) {
	for (let i = fetchQueue.length - 1; i >= 0; i--) {
		if (!wantedKeys.has(fetchQueue[i].key)) {
			inflight.delete(fetchQueue[i].key);
			fetchQueue.splice(i, 1);
		}
	}
	for (let [key, controller] of pendingFetches) {
		if (!wantedKeys.has(key)) {
			controller.abort();
			pendingFetches.delete(key);
			inflight.delete(key);
		}
	}
}

// 현재 화면 rect의 타일들을 선택→fetch→파싱→비트맵 생성 후 메인에 전송.
// poiFilter/placeFilter: 카메라 중심 지면거리 박스. roadCenter: 카메라 중심(도로는 등급별 far로 필터).
// loadPlace/loadPoi/loadRoad/loadHouse: 체크박스 상태 — 꺼진 종류는 아예 안 받아온다.
// loadHouse(건물번호)는 2026-09-08 이전엔 loadPoi 에 얹혀 있었다 — 지금은 지명 줄의 칩(overlay.js
// houseActive)로 옮겨졌다. **exclude*** 는 범례 칩(2026-09-08, class 단위 필터) — 이미 켜진 종류
// 안에서 분류만 골라 끈다. hidePeakKind/hideRiverKind 는 「자연」 칩(kind 단위 필터 — mountain_peak/
// waterway+water_name 은 class 축이 없어 place/poi/road 와 다른 방식이다, overlay.js 주석 참고).
function handleArea(rect, poiFilter, placeCenter, camAlt, tilt, roadCenter, buildingFilter, loadPlace, loadPoi, loadRoad, loadBuilding, loadPeak, loadHouse,
	excludePlaceClasses, excludePoiClasses, excludeRoadClasses, excludeRoadStructs, hidePeakKind, hideRiverKind, buildingSource, loadBoundary, boundaryRect) {
	bldSrc = buildingSourceFor(buildingSource);
	tiltDeg = (tilt == null) ? 90 : tilt;
	tiltFactor = Math.max(0.3, Math.min(1, tiltDeg / 90));
	excludePlaceSet = new Set(excludePlaceClasses || []);
	excludePoiSet = new Set(excludePoiClasses || []);
	excludeRoadClassSet = new Set(excludeRoadClasses || []);
	excludeRoadStructSet = new Set(excludeRoadStructs || []);
	// 줌 -> 그릴 소스레이어. z14는 place+poi+도로명+건물 모두.
	// **워커 분리(2026-09-07)** — `workerRole` 이 "secondary" 면 place/poi(실제 라벨)/도로명/건물 압출/
	// 산·강 등은 전혀 만들지 않는다(그 종류는 "primary" 워커가 전담). "primary" 는 반대로 건물번호를
	// 만들지 않는다(아래 housenumber pseudo-kind). "single"(워커 1개, 되돌리기)은 둘 다 종전과 동일하게
	// 전부 만든다 — 이 분기 자체가 없던 것과 같은 결과가 나오도록 설계했다(POI_WORKER_SPLIT=false 검증용).
	let kindsByZoom = new Map();
	if (workerRole !== "secondary") {
		if (loadPlace) {
			for (let z of cfg.PLACE_FETCH_ZOOMS) {
				if (!kindsByZoom.has(z)) kindsByZoom.set(z, []);
				kindsByZoom.get(z).push("place");
			}
			// 공항 라벨(aerodrome_label — name + IATA)도 지명 칩(2026-09-01)
			for (let z of (cfg.AERO_FETCH_ZOOMS || [])) {
				if (!kindsByZoom.has(z)) kindsByZoom.set(z, []);
				kindsByZoom.get(z).push("aerodrome_label");
			}
		}
		if (loadPoi) {
			// poi 는 z11~14 에 걸쳐 있고 낮은 줌이 z14 의 부분집합이 아니다(overlay.js 주석 참고).
			for (let z of (cfg.POI_FETCH_ZOOMS || [cfg.POI_FETCH_ZOOM])) {
				if (!kindsByZoom.has(z)) kindsByZoom.set(z, []);
				kindsByZoom.get(z).push("poi");
			}
		}
		if (loadRoad) {
			// 등급별 LOD: 상위 등급은 낮은 줌에 있으므로 여러 줌에서 fetch(높은 고도에서도 로드)
			for (let z of cfg.ROAD_FETCH_ZOOMS) {
				if (!kindsByZoom.has(z)) kindsByZoom.set(z, []);
				kindsByZoom.get(z).push("transportation_name");
			}
		}
		// 건물은 2026-09-30 부터 kindsByZoom(v3) 에 안 넣는다 — GBA 로 소스가 옮겨가 완전히 다른
		// 호스트/타일셋이라 v3 job 에 섞으면 같은 자리에 두 소스가 겹쳐 그려진다(Z-파이팅).
		// 아래(kindsByZoom 루프 뒤) buildingPlan 이 같은 zoom(POI_FETCH_ZOOM)의 타일 범위를 별도로
		// 구해 fetchBuildingTile 로 독립 처리한다 — wantRoofIdx(POI 지붕)만 이 루프의 흔적을 아직 본다.
		if (loadPeak) {
			// 산봉우리는 **z7~z12 에만 있다**(서버 실측 — z6 이하와 z14 에는 레이어가 아예 없다).
			// kind 문자열이 곧 소스레이어 이름이다.
			// **hidePeakKind(2026-09-08, 「봉우리」칩)** — class 축이 없는 kind 라 통째로 뺀다.
			if (!hidePeakKind) {
				for (let z of (cfg.PEAK_FETCH_ZOOMS || [])) {
					if (!kindsByZoom.has(z)) kindsByZoom.set(z, []);
					kindsByZoom.get(z).push("mountain_peak");
				}
			}
			// 강 이름은 같은 칩(「자연」)이 켠다 — 줌 분포가 산과 달라 목록을 따로 둔다(overlay.js 주석).
			// **hideRiverKind(2026-09-08, 「한강」칩)** — waterway 뿐 아니라 water_name(호수·만)도
			// 같이 뺀다. 둘 다 RIVER_COLOR 를 그대로 쓰는 "물 이름"이라 같은 칩으로 묶었다(overlay.js
			// PLACE_LEGEND_GROUPS 주석 참고, 아래 water_name 블록도 이 칩을 본다).
			if (!hideRiverKind) {
				for (let z of (cfg.RIVER_FETCH_ZOOMS || [])) {
					if (!kindsByZoom.has(z)) kindsByZoom.set(z, []);
					kindsByZoom.get(z).push("waterway");
				}
			}
			// 호수·만(water_name)·공원 이름(park)도 자연지물 — 같은 칩(2026-09-01). water_name 은
			// 위 hideRiverKind 를 같이 보고(한강 칩), park 는 범례에 없어 마스터에만 종속된다.
			if (!hideRiverKind) {
				for (let z of (cfg.WATERNAME_FETCH_ZOOMS || [])) {
					if (!kindsByZoom.has(z)) kindsByZoom.set(z, []);
					kindsByZoom.get(z).push("water_name");
				}
			}
			// park(공원 이름)는 범례 칩이 없다 — 마스터(loadPeak)에만 종속.
			for (let z of (cfg.PARK_FETCH_ZOOMS || [])) {
				if (!kindsByZoom.has(z)) kindsByZoom.set(z, []);
				kindsByZoom.get(z).push("park");
			}
		}
	}
	// 건물번호(housenumber) — **pseudo-kind**(2026-09-07). "primary" 는 만들지 않는다(secondary 전담).
	// **게이트는 loadHouse(2026-09-08)** — 지명 줄의 칩(overlay.js houseActive/toggleHouseChip).
	// 예전엔 loadPoi 에 얹혀 있었다가 별도 POI 체크박스(showHouse)를 거쳐, 지금은 지명 마스터
	// (showPlace)와 AND 된 칩 상태다 — 워커 입장에서는 그냥 boolean 하나(변한 게 없다).
	if (workerRole !== "primary" && loadHouse) {
		if (!kindsByZoom.has(cfg.POI_FETCH_ZOOM)) kindsByZoom.set(cfg.POI_FETCH_ZOOM, []);
		kindsByZoom.get(cfg.POI_FETCH_ZOOM).push("housenumber");
	}
	let areaSig = areaSignature(camAlt, placeCenter || roadCenter);

	// 건물 전용 타일 플랜(GBA, 2026-09-30) — kindsByZoom(v3) 과 완전히 분리된 목록이다(위 주석,
	// "건물은 kindsByZoom 에 안 넣는다"). **loadBuilding 만 켜져 있고 나머지가 전부 꺼져 있어도**
	// (kindsByZoom 이 통째로 빌 수 있다) 건물은 나와야 하므로, 아래 kindsByZoom.size===0 조기반환
	// 판정에도 이 결과가 같이 들어간다. 타일 범위는 다른 kind 들과 같은 줌(POI_FETCH_ZOOM)·같은
	// rect 를 쓴다(building 은 옛 v3 시절에도 항상 이 줌 하나였다).
	// iyeti78_260930 **행정경계(boundary) 전용 플랜** — 실기 "라벨을 그리려고 어차피 쿼리를 날리는데 체크박스로
	// 행정경계를 표시하자". 같은 v3 pbf 의 boundary 레이어를 선으로 보낸다. 건물처럼 **별도 네임스페이스("bnd/")**
	// 로 받는다 — tileDone 은 라벨 종류를 구분하지 않아서, 같은 "z/x/y" 에 얹으면 지명 때문에 이미 "다 봤음"인
	// 타일에서 경계를 영영 못 뽑는다(setPeakVisible 의 retile 주석과 같은 함정). 캐시 ns 는 v3 와 같아(내용이 같다)
	// 네트워크는 대개 영속 캐시에서 끝난다.
	// **줌은 한 번에 하나만** — 같은 경계가 z4·z6·z8… 에 겹쳐 있어 둘 이상 그리면 이중선이 된다. 상한 안에서
	// **가장 깊은 줌**을 고른다(깊을수록 선이 정확하다). 짝수 줌만 쓴다 — 데이터가 짝수 줌에서 등급이 바뀐다
	// (실측 서울·부산: z4~8 국가·시도, z10 시군구 추가, z12+ 읍면동).
	let boundaryPlan = [], boundaryWanted = new Set(), boundaryZoom = -1;
	// 범위는 **지형 bbox 가 아니라 카메라 둘레**(메인 boundaryRect, 반경 = 고도 × 2). 지형 bbox 는 가장 깊은 줌
	// 타일들의 합이라 9km 고도에서 z14 몇 장(화면 앞쪽 일부)만 덮었다 — 경계는 화면 전체에 있어야 읽힌다.
	if (workerRole !== "secondary" && loadBoundary) {
		let br = boundaryRect || rect;
		for (let bz of BOUNDARY_ZOOMS) {
			let a = lonLatToTile(br.minx, br.maxy, bz), b = lonLatToTile(br.maxx, br.miny, bz);
			if ((b.x - a.x + 1) * (b.y - a.y + 1) > BOUNDARY_MAX_TILES) { continue; }
			boundaryZoom = bz;
			let src = boundarySource();
			for (let tx = a.x; tx <= b.x; tx++) {
				for (let ty = a.y; ty <= b.y; ty++) {
					let key = src.ns + bz + "/" + tx + "/" + ty;
					boundaryWanted.add(key);
					if (tileDone.has(key) || tileMissing.has(key)) { continue; }
					boundaryPlan.push({ tx: tx, ty: ty, zoom: bz, src: src });
				}
			}
			break;
		}
		// 줌을 알린다 — 메인이 다른 줌의 선을 걷는다(안 걷으면 고도를 바꿀 때 이중선이 된다).
		self.postMessage({ type: "boundaryZoom", zoom: boundaryZoom });
	}
	let buildingPlan = [];
	let buildingWanted = new Set();
	if (workerRole !== "secondary" && loadBuilding) {
		let bz = bldSrc.zoom;
		// iyeti78_260930 **GBA 는 지형 bbox 가 아니라 카메라 둘레(건물 시야 반경)로 받는다**(실기 "GBA 건물만
		// 15레벨이라서 좀 더 넓게"). 메인이 GBA 일 때 buildingFilter 를 그 사각형으로 보낸다(overlay.js).
		// 그리고 **상한을 넘어도 통째로 버리지 않고 가까운 타일부터 상한만큼** 받는다 — 옛 규칙(넘으면
		// 스킵)을 넓은 범위에 그대로 쓰면 고도를 조금만 올려도 건물이 전부 사라진다. OSM 은 옛 동작 그대로.
		let bRect = (bldSrc.name === "gba" && buildingFilter != null) ? buildingFilter : rect;
		let bMinTile = lonLatToTile(bRect.minx, bRect.maxy, bz);
		let bMaxTile = lonLatToTile(bRect.maxx, bRect.miny, bz);
		let bTileCount = (bMaxTile.x - bMinTile.x + 1) * (bMaxTile.y - bMinTile.y + 1);
		if (bldSrc.name === "gba") {
			let cx = (bRect.minx + bRect.maxx) / 2, cy = (bRect.miny + bRect.maxy) / 2;
			let ct = lonLatToTile(cx, cy, bz);
			let tiles = [];
			for (let tx = bMinTile.x; tx <= bMaxTile.x; tx++) {
				for (let ty = bMinTile.y; ty <= bMaxTile.y; ty++) { tiles.push([tx, ty, (tx - ct.x) * (tx - ct.x) + (ty - ct.y) * (ty - ct.y)]); }
			}
			tiles.sort(function (a, b) { return a[2] - b[2]; });	// 가까운 것부터 — 예산도 근경부터 쓴다
			if (tiles.length > bldSrc.cap) {
				if (POI_LOG) console.log("[bld] gba z" + bz + " 타일 " + tiles.length + "장 → 가까운 " + bldSrc.cap + "장만");
				tiles.length = bldSrc.cap;
			}
			for (let t of tiles) {
				let gkey = bldSrc.ns + bz + "/" + t[0] + "/" + t[1];
				buildingWanted.add(gkey);
				if (tileDone.has(gkey) || tileMissing.has(gkey) || tileSig.get(gkey) === areaSig) { continue; }
				buildingPlan.push({ tx: t[0], ty: t[1], zoom: bz });
			}
		} else if (bTileCount <= bldSrc.cap) {
			for (let tx = bMinTile.x; tx <= bMaxTile.x; tx++) {
				for (let ty = bMinTile.y; ty <= bMaxTile.y; ty++) {
					let gkey = bldSrc.ns + bz + "/" + tx + "/" + ty;
					buildingWanted.add(gkey);
					if (tileDone.has(gkey) || tileMissing.has(gkey) || tileSig.get(gkey) === areaSig) { continue; }
					buildingPlan.push({ tx: tx, ty: ty, zoom: bz });
				}
			}
		} else if (POI_LOG) {
			console.log("[bld] " + bldSrc.name + " z" + bz + " 스킵: 타일 " + bTileCount + "장 > 상한 " + bldSrc.cap);
		}
	}

	// ── 지하철 출입구 POI (2026-09-03, 실기 "지하철 출입구도 가까이 가면 poi로 표현하자") ──
	// **타일 플랜 앞에, 그리고 `plan.length === 0`·`kindsByZoom.size === 0` 조기 반환 앞에** 둔다 —
	// 카메라가 멈춰 있으면 볼 타일이 없어 플랜이 비는데(tileSig 가 같다) 그때도 출구는 나와야 한다.
	// **워커 분리 후에는 이게 더 중요해졌다** — "secondary" 는 place/poi/road/building/peak 를
	// 전혀 안 만들므로 그 체크박스들이 전부 꺼져 있으면(POI 만 켜고 나머지 끈 경우 등) kindsByZoom 이
	// 자주 비는데, 그래도 대중교통 출구·자전거 이름표는 여전히 나와야 한다("primary" 는 반대로 이 둘을
	// 아예 안 만든다 — 워커당 중복 방송 방지, 아래 role 체크).
	if (workerRole !== "primary") {
		emitTransitExits(roadCenter || placeCenter, camAlt);
		emitCycleNames(roadCenter || placeCenter, camAlt);
		emitHikingNames(roadCenter || placeCenter, camAlt);
	}
	if (kindsByZoom.size === 0 && buildingWanted.size === 0 && boundaryWanted.size === 0) {
		cancelStaleFetches(new Set());	// 아무 종류도 안 보임 → 진행 중이던 요청 전부 취소
		return;
	}

	// POI가 든 z14를 먼저
	// **저줌(지명) 우선** (2026-08-11): 도시·국가명은 z4~13 타일 몇 장이면 나오는데, z14(POI·건물·
	// 도로 — 타일 수 최다)를 먼저 돌리면 그 뒤로 밀려 "도시 이름이 늦게 뜨는" 체감이 됐다.
	// 오름차순이면 국가→도시→동네 순으로 큰 지명부터 빨리 붙는다.
	let orderedZooms = Array.from(kindsByZoom.keys()).sort(function (a, b) { return a - b; });

	// 이번 뷰포트에서 실제로 필요한 타일 키를 먼저 다 모은 뒤, 그 집합에 없는 진행 중 요청을 취소한다
	// (카메라가 이동해 안 보이게 된 영역의 fetch를 계속 붙들고 있지 않도록).
	let wanted = new Set();
	let plan = [];
	for (let zoom of orderedZooms) {
		let kinds = kindsByZoom.get(zoom);
		let minTile = lonLatToTile(rect.minx, rect.maxy, zoom);	// 북서
		let maxTile = lonLatToTile(rect.maxx, rect.miny, zoom);	// 남동
		let tileCount = (maxTile.x - minTile.x + 1) * (maxTile.y - minTile.y + 1);
		// **저줌(z<=5)은 상한을 완화한다(2026-08-27).** 세계뷰의 지형 bbox 는 경도 폭이 180° 라
		// z4 조차 14장을 넘어 **모든 place 줌이 스킵**됐다 — 워커 경로로는 세계뷰 국가명이 아예
		// 안 나오고, 지금까지는 "워커 ready 전 첫 area 가 메인 폴백을 타는" 경합이 우연히 가려 줬다
		// (경합에서 지면 빈 지구본, 실측). z4 는 전 세계가 256장이라 32장 상한이면 충분히 안전하다.
		let zoomCap = (zoom <= 5) ? Math.max(cfg.MAX_TILES_PER_ZOOM, 32) : cfg.MAX_TILES_PER_ZOOM;
		if (tileCount > zoomCap) {
			// **조용히 넘어가면 안 된다.** POI/건물은 z14 에만 있어서, 고도가 높아 z14 가 여기서
			// 걸리면 "POI가 아예 안 나온다"가 된다. 원인을 화면에서 알 수 있게 남긴다.
			if (POI_LOG) console.log("[poi] z" + zoom + " 스킵: 타일 " + tileCount + "장 > 상한 "
				+ zoomCap + " (고도를 낮추거나 MAX_TILES_PER_ZOOM 을 올릴 것)");
			continue;	// 영역이 너무 큼 — 상위 줌이 커버
		}
		for (let tx = minTile.x; tx <= maxTile.x; tx++) {
			for (let ty = minTile.y; ty <= maxTile.y; ty++) {
				let key = zoom + "/" + tx + "/" + ty;
				wanted.add(key);
				// 이미 다 봤거나, 지난번과 같은 조건이면 다시 볼 이유가 없다.
				if (tileDone.has(key) || tileMissing.has(key) || tileSig.get(key) === areaSig) { continue; }
				// **wantRoofIdx 는 여기서 확정**(2026-09-07) — 예전엔 processTile 안에서 kinds 로
				// 판정했지만(같은 워커가 poi 도 housenumber 도 다 처리하던 시절엔 그걸로 충분했다),
				// "secondary" 워커는 "poi" 를 절대 안 받으므로(housenumber pseudo-kind만) 그 판정이
				// 항상 거짓이 되어 지붕을 못 붙인다. **building 은 항상 POI_FETCH_ZOOM(=14) 한 줌에만
				// 실린다**(옛 코드 그대로) — 그래서 zoom 을 명시로 검사해 예전과 정확히 같은 줌에서만
				// true 가 되게 한다(다른 poi 줌(z10~13)까지 새로 지붕 스캔을 벌이지 않도록 — 회귀 방지).
				let wantRoofIdx = !!loadBuilding && zoom === cfg.POI_FETCH_ZOOM
					&& (kinds.indexOf("poi") !== -1 || kinds.indexOf("housenumber") !== -1);
				plan.push({ tx: tx, ty: ty, zoom: zoom, kinds: kinds, wantRoofIdx: wantRoofIdx });
			}
		}
	}
	for (let gk of buildingWanted) { wanted.add(gk); }
	for (let bk of boundaryWanted) { wanted.add(bk); }	// 행정경계도 같은 취소 판정에	// building(GBA) 도 같은 취소 판정에 넣는다(위 areaSig 주석)
	cancelStaleFetches(wanted);

	// **볼 타일이 하나도 없으면 여기서 끝.** 예전에는 이 판정 전에 rebuildOccupancy를 무조건
	// 돌렸는데, poiPlaced가 수만 개면 정지 상태에서도 area 요청마다(지형 bbox 변화 감지 등)
	// 수만 번의 셀 키 문자열 생성이 반복됐다. 점유 그리드는 실제로 타일을 팔 때만 필요하다.
	// buildingPlan 도 같이 본다 — v3 plan 이 비어도(다른 종류가 전부 꺼져 있어도) 건물만 새로
	// 봐야 할 타일이 있으면 계속 진행해야 한다.
	if (plan.length === 0 && buildingPlan.length === 0 && boundaryPlan.length === 0) { return; }

	buildingBudget = bldSrc.max;	// area 요청마다 건물 예산 리셋(소스별 — GBA 는 밀도 22배)
	bldStat = { tried: 0, added: 0, budget: 0, span: 0, hole: 0, filter: 0, dup: 0, small: 0, cat: 0 };
	poiStat = { tried: 0, added: 0, shop: 0, far: 0, cell: 0, dup: 0, noname: 0 };
	peakStat = { added: 0, saddle: 0, noEle: 0, far: 0, dup: 0 };
	riverStat = { added: 0, cls: 0, far: 0, dup: 0 };
	// 점유 그리드는 누적하지 않는다 — 이번 고도 기준으로, 이미 배치된 POI 만으로 다시 만든다.
	rebuildOccupancy(camAlt);
	rebuildPlaceOccupancy(camAlt);

	for (let job of plan) {
		(function (tx, ty, zoom, kinds, wantRoofIdx) {
			// **wantRoofIdx 인 job 은 GBA 건물 타일도 같이 받는다**(2026-09-30) — POI 지붕 인덱스의
			// 재료가 이제 v3 pbf 가 아니라 별도 호스트에 있다(위 processTile 주석). fetchBuildingTile
			// 은 buildingPlan 의 몫과 **캐시를 공유**하므로(같은 "g/z/x/y" 키) 이중 네트워크가 아니다.
			// OSM 소스면 지붕 재료가 **같은 v3 타일 안**("building")에 있어 따로 받지 않는다(processTile 이 buf 를 쓴다).
			let bldBufP = (wantRoofIdx && bldSrc.name === "gba") ? fetchBuildingTile(zoom, tx, ty, bldSrc) : Promise.resolve(null);
			Promise.all([fetchTile(zoom, tx, ty), bldBufP]).then(([buf, bldBuf]) => {
				if (!buf) { return; }
				let { items, transfer, deferred } = processTile(buf, tx, ty, zoom, kinds, poiFilter, placeCenter, camAlt, roadCenter, buildingFilter, wantRoofIdx, bldBuf);
				// 일시적 사유로 버린 게 없으면 이 타일은 끝 — 버퍼도 버려 메모리를 아낀다.
				// 남은 게 있으면 버퍼를 들고 있다가 **조건이 바뀌었을 때** 다시 판다(areaSignature).
				let tkey = zoom + "/" + tx + "/" + ty;
				if (deferred === 0) { tileDone.add(tkey); tileBuf.delete(tkey); tileSig.delete(tkey); dropParseCache(tkey, false); }
				else { tileSig.set(tkey, areaSig); }
				if (POI_LOG && deferred > 0) {
					console.log("[poi] " + tkey + " 보류 " + deferred + "개 (조건 " + areaSig + ")");
				}
				if (POI_LOG && kinds.indexOf("poi") !== -1 && poiStat.tried > 0) {
					console.log("[poi] 시도=" + poiStat.tried + " 추가=" + poiStat.added
						+ " | 상점제외=" + poiStat.shop + " 거리밖=" + poiStat.far
						+ " 밀집=" + poiStat.cell + " 중복=" + poiStat.dup
						+ "  (셀 " + Math.round(poiCellMeters(camAlt)) + "m, 고도 " + Math.round(camAlt) + "m)");
				}
				if (POI_LOG && kinds.indexOf("waterway") !== -1 && (riverStat.added + riverStat.cls) > 0) {
					console.log("[river] 추가=" + riverStat.added + " | 등급밖=" + riverStat.cls
						+ " 거리밖=" + riverStat.far + " 중복=" + riverStat.dup);
				}
				if (POI_LOG && kinds.indexOf("mountain_peak") !== -1 && (peakStat.added + peakStat.saddle) > 0) {
					console.log("[peak] 추가=" + peakStat.added + " | 고개제외=" + peakStat.saddle
						+ " 고도없음=" + peakStat.noEle + " 거리밖=" + peakStat.far + " 중복=" + peakStat.dup);
				}
				// **"building" 은 여기 kinds 에 절대 없다**(2026-09-30 GBA 분리) — bldStat 로그는
				// 아래 buildingPlan 전용 디스패치 루프에서 찍는다.
				if (items.length > 0) {
					self.postMessage({ type: "labels", items: items }, transfer);
				}
			}).catch(err => {
				// **processTile 은 fetchTile().then() 안(비동기)에서 불린다** — handleArea 의 try/catch
				// (self.onmessage)는 동기 구간만 감싸므로 여기서 던지면 조용히 unhandled rejection 으로
				// 사라져 "그 타일만 결과가 0"으로 보인다(2026-09-08 실측 — 로그가 없으면 오진하기 쉽다).
				self.postMessage({ type: "error", message: "tile " + zoom + "/" + tx + "/" + ty + ": " + (err && err.stack || err) });
			});
		})(job.tx, job.ty, job.zoom, job.kinds, job.wantRoofIdx);
	}

	// 행정경계 디스패치(위 boundaryPlan 주석). 카메라와 무관한 데이터라 한 번 뽑으면 그 타일은 끝이다.
	for (let job of boundaryPlan) {
		(function (tx, ty, zoom, src) {
			fetchBuildingTile(zoom, tx, ty, src).then(buf => {
				if (!buf) { return; }
				let tkey = src.ns + zoom + "/" + tx + "/" + ty;
				let r = processBoundaryTile(buf, tx, ty, zoom);
				tileDone.add(tkey); tileBuf.delete(tkey);
				if (r.items.length > 0) { self.postMessage({ type: "labels", items: r.items }, r.transfer); }
			}).catch(err => {
				self.postMessage({ type: "error", message: "boundary tile " + zoom + "/" + tx + "/" + ty + ": " + (err && err.stack || err) });
			});
		})(job.tx, job.ty, job.zoom, job.src);
	}

	// 건물(GBA) 전용 디스패치 — v3 plan 과 별도 루프(2026-09-30). fetchBuildingTile 은 위 wantRoofIdx
	// job 과 캐시를 공유하므로("g/z/x/y" 키), 어느 쪽이 먼저 요청해도 네트워크는 한 번만 나간다.
	for (let job of buildingPlan) {
		(function (tx, ty, zoom, src) {
			fetchBuildingTile(zoom, tx, ty, src).then(buf => {
				if (!buf) { return; }
				let { items, deferred, budgetDeferred } = processBuildingTile(buf, tx, ty, zoom, buildingFilter, src);
				let tkey = src.ns + zoom + "/" + tx + "/" + ty;
				if (deferred === 0) { tileDone.add(tkey); tileBuf.delete(tkey); tileSig.delete(tkey); dropParseCache(tkey, false); }
				// iyeti78_260930 **예산으로 보류한 타일은 "같은 조건이면 건너뛰기"(tileSig)를 걸지 않는다.**
				// 걸면 카메라가 멈춰 있는 동안 영영 다시 안 본다(실측 GBA 넓힌 뒤: 81장 중 52장에서 멈춤 —
				// 오늘 아침 "필터 밖" 보류와 같은 모양의 함정). 대신 메인에 한 번 더 요청해 달라고 알려
				// **가까운 것부터 여러 번에 나눠** 채운다(플랜이 거리순이다). 이미 세운 건물은 seen 이 걸러 낸다.
				else if (budgetDeferred > 0) { tileSig.delete(tkey); self.postMessage({ type: "bldMore" }); }
				else { tileSig.set(tkey, areaSig); }
				if (POI_LOG && bldStat.tried > 0) {
					console.log("[bld] 시도=" + bldStat.tried + " 추가=" + bldStat.added
						+ " | 예산소진=" + bldStat.budget + " 중복=" + bldStat.dup
						+ " span초과=" + bldStat.span + " 구멍판정=" + bldStat.hole
						+ " 필터밖=" + bldStat.filter + " 3점미만=" + bldStat.small
						+ " 분류=" + bldStat.cat + "/" + bldStat.added
						+ " (예산 " + buildingBudget + "/" + cfg.BUILDING_MAX + ")");
				}
				if (items.length > 0) { self.postMessage({ type: "labels", items: items }, []); }
			}).catch(err => {
				self.postMessage({ type: "error", message: "gba tile " + zoom + "/" + tx + "/" + ty + ": " + (err && err.stack || err) });
			});
		})(job.tx, job.ty, job.zoom, bldSrc);
	}
}

// 카메라 근처 지하철 출입구를 POI 라벨로 굽는다. 타일이 아니라 권역 파일이 원본이다.
// **게이트가 둘이다**: 대중교통 스타일일 때만(transitLabel), 그리고 카메라 상대고도(AGL)가
// EXIT_MAX_ALT 아래일 때만. 광역에서는 타일에 찍힌 배지가 그 역할을 하고, 출구는 역 하나에
// 8~12개라 조금만 올라가도 화면이 배지로 덮인다.
function emitTransitExits(center, camAlt) {
	if (!transitLabel || !transitExits.length || !center) { return; }
	let far = cfg.POI_EXIT_FAR || 1500;
	let maxAlt = cfg.POI_EXIT_MAX_ALT || 1000;
	exitStat = { n: transitExits.length / 5, gate: 0, far: 0, made: 0 };
	if (camAlt && camAlt > maxAlt) { exitStat.gate = 1; return; }
	let items = [], transfer = [];
	for (let i = 0; i < transitExits.length; i += 5) {
		let lon = transitExits[i], lat = transitExits[i + 1];
		if (groundDist(center.lon, center.lat, lon, lat) > far) { exitStat.far++; continue; }
		let id = "ex_" + i;
		if (seen.has(id)) { continue; }
		let img = buildExitImage(transitExits[i + 2], transitExits[i + 3], transitExits[i + 4]);
		seen.add(id);
		exitStat.made++;
		items.push({ id: id, lon: lon, lat: lat, near: 1, far: far, w: img.width, h: img.height, buf: img.data.buffer });
		transfer.push(img.data.buffer);
		if (items.length >= 400) { break; }			// 안전판 — 역 밀집 지역에서 한 틱에 몰리지 않게
	}
	if (items.length > 0) { self.postMessage({ type: "labels", items: items }, transfer); }
	if (POI_LOG) {
		console.log("[exit] 후보=" + exitStat.n + " 생성=" + exitStat.made
			+ " | 거리밖=" + exitStat.far + " 고도게이트=" + exitStat.gate);
	}
}

// 자전거 종주길 이름을 도로명처럼 세운다(엔진 setLineAlign — 선을 따라 눕는다).
// **노선당 화면에 하나**: 화면 반경 안의 첫 정점을 대표점으로 잡고 바로 끝낸다(도로 방패와 같은
// 규칙 — 고정 중간점은 광역 타일에서 거의 항상 화면 밖이라 라벨이 0 이 된다).
// id 에 좌표를 넣어 카메라가 옮겨 가면 새 자리에 다시 서고, 옛것은 evict 가 회수한다.
function emitCycleNames(center, camAlt) {
	if (!cycleLabel || !cycleRoutes.length || !center) { return; }
	let far = cfg.CYCLE_NAME_FAR || 800000;
	// 표시 반경 — far 와 고도의 작은 쪽. 저고도에서 far 를 그대로 쓰면 전국 노선이 다 걸린다.
	let reach = Math.min(far, Math.max((camAlt || 0) * 3, 20000));
	// **반복 간격 = AGL × 2.0** — 도로명 반복(`ROAD_REPEAT.k` = 2.0)과 **같은 값**이다.
	// 실기가 "도로명처럼"을 두 번 말했으므로 상수도 그쪽에 맞춘다. 0.8 로 시작했다가 되돌렸다
	// (실기 "반복되는거도 위치를 맞추면 될거 같다" — 같은 이름이 화면에서 서로 붙어 보였다.
	// 종주길 이름은 「동해안 자전거 길(경북)」처럼 길어서 도로명보다 더 벌려야 한다).
	// 근거는 도로명과 같다: 틸트 60° 기준 화면 지상폭 ≈ AGL×2 → 한 화면에 하나가 서고, 옆으로
	// 옮겨 그것이 나갈 즈음 다음 것이 든다. 더 자주 보려면 이 계수를 낮춘다.
	let gap = Math.min(200000, Math.max(800, (camAlt || 0) * 2.0));
	// 라벨 far 는 **반경**이다 — 고도가 바뀌면 축출되고 그 고도의 간격으로 다시 선다
	// (도로 방패·이름 반복과 같은 수명 규칙). 안 그러면 줌을 오르내릴 때마다 쌓인다.
	let lfar = Math.max(20000, reach);
	cycleStat = { n: cycleRoutes.length, made: 0, far: 0, near: 0, one: 0 };
	let items = [];

	// 한 자리에 라벨 하나를 놓는다(간격·중복 검사 포함). 놓았으면 true.
	const put = (r, arr, f, i, gapMin) => {
		let lon = f[i], lat = f[i + 1];
		if (groundDist(center.lon, center.lat, lon, lat) > reach) { cycleStat.far++; return false; }
		for (let k = 0; k < arr.length; k++) {
			if (groundDist(arr[k][0], arr[k][1], lon, lat) < gapMin) { cycleStat.near++; return false; }
		}
		// **방향점은 바로 다음 정점이 아니라 앞으로 gap/6 만큼 간 점**이다. 좌표가 40m 단순화라
		// 인접 정점만 보면 각도가 지터로 튀어 라벨이 선을 안 따라 보인다(실기 "길따라서 기울여줘").
		let j = i, ahead = 0, look = Math.max(120, gap / 6);
		while (j + 3 < f.length && ahead < look) {
			ahead += groundDist(f[j], f[j + 1], f[j + 2], f[j + 3]);
			j += 2;
		}
		if (j === i) { j = Math.max(0, i - 2); }		// 도막 끝이면 뒤쪽으로 잡는다
		if (j === i) { return false; }
		let id = "cy_" + r.name + "@" + lon.toFixed(5) + ":" + lat.toFixed(5);
		if (seen.has(id)) { return false; }
		seen.add(id);
		arr.push([lon, lat]);
		if (arr.length > 400) { arr.shift(); }
		cycleStat.made++;
		items.push({ id: id, road: true, roadName: r.name, color: r.colour,
			lon: lon, lat: lat, lon2: f[j], lat2: f[j + 1], near: 1, far: lfar });
		return true;
	};

	for (let r of cycleRoutes) {
		if (!r.name || !r.paths) { continue; }
		let arr = cyclePos.get(r.name);
		if (!arr) { arr = []; cyclePos.set(r.name, arr); }
		let placed = 0;
		// **길이 누적은 노선 전체에 걸쳐 이어 간다.** 조각마다 리셋하면 간격이 큰 줌에서 라벨이
		// 통째로 0 이 된다 — 실측 한국은 조각 465개에 **중앙 1.3km**, 100km 넘는 조각이 1개뿐이라
		// 광역 간격(120km)에 걸리는 조각이 사실상 없었다(만든 라벨 0개).
		let acc = gap * 0.5;
		for (let f of r.paths) {
			for (let i = 0; i + 3 < f.length; i += 2) {
				acc += groundDist(f[i], f[i + 1], f[i + 2], f[i + 3]);
				if (acc < gap) { continue; }
				acc = 0;
				if (put(r, arr, f, i, gap * 0.9)) { placed++; }
				if (placed >= 40) { break; }		// 안전판 — 한 노선이 한 틱을 독차지하지 않게
			}
			if (placed >= 40) { break; }
		}
		// **노선당 최소 1개 보장** — 간격이 노선 길이보다 크면 위 루프가 0개로 끝난다(광역에서
		// 짧은 노선이 통째로 이름 없이 남는다). 카메라에서 가장 가까운 점에 하나 시도한다.
		// 도로명의 "도막당 최소 1개 보장"과 같은 규칙이고, 간격 검사는 그대로 받는다.
		if (placed === 0) {
			let bf = null, bi = -1, bd = Infinity;
			for (let f of r.paths) {
				for (let i = 0; i + 3 < f.length; i += 2) {
					let d = groundDist(center.lon, center.lat, f[i], f[i + 1]);
					if (d < bd) { bd = d; bf = f; bi = i; }
				}
			}
			if (bf && put(r, arr, bf, bi, gap * 0.9)) { cycleStat.one++; }
		}
	}
	if (items.length > 0) { self.postMessage({ type: "labels", items: items }); }
	if (POI_LOG) {
		console.log("[cycle] 노선 " + cycleStat.n + " 생성 " + cycleStat.made + "(보장 " + cycleStat.one
			+ ") 반경밖 " + cycleStat.far + " 간격중복 " + cycleStat.near + " 간격 " + Math.round(gap) + "m");
	}
}

// 하이킹 노선 이름표(백두대간·정맥·둘레길·올레). **emitCycleNames 를 그대로 옮긴 것이다** —
// 새로 발명하지 않는다(spec 지시). id 접두만 hk_(자전거는 cy_), 화면 far 는 cfg.HIKING_NAME_FAR.
function emitHikingNames(center, camAlt) {
	if (!hikingLabel || !hikingRoutes.length || !center) { return; }
	let far = cfg.HIKING_NAME_FAR || 800000;
	let reach = Math.min(far, Math.max((camAlt || 0) * 3, 20000));
	// 반복 간격 = AGL × 2.0 — 도로명 반복(ROAD_REPEAT.k)·자전거 종주길과 같은 값(spec 지시).
	let gap = Math.min(200000, Math.max(800, (camAlt || 0) * 2.0));
	let lfar = Math.max(20000, reach);
	hikingStat = { n: hikingRoutes.length, made: 0, far: 0, near: 0, one: 0 };
	let items = [];

	const put = (r, arr, f, i, gapMin) => {
		let lon = f[i], lat = f[i + 1];
		if (groundDist(center.lon, center.lat, lon, lat) > reach) { hikingStat.far++; return false; }
		for (let k = 0; k < arr.length; k++) {
			if (groundDist(arr[k][0], arr[k][1], lon, lat) < gapMin) { hikingStat.near++; return false; }
		}
		let j = i, ahead = 0, look = Math.max(120, gap / 6);
		while (j + 3 < f.length && ahead < look) {
			ahead += groundDist(f[j], f[j + 1], f[j + 2], f[j + 3]);
			j += 2;
		}
		if (j === i) { j = Math.max(0, i - 2); }
		if (j === i) { return false; }
		let id = "hk_" + r.name + "@" + lon.toFixed(5) + ":" + lat.toFixed(5);
		if (seen.has(id)) { return false; }
		seen.add(id);
		arr.push([lon, lat]);
		if (arr.length > 400) { arr.shift(); }
		hikingStat.made++;
		items.push({ id: id, road: true, roadName: r.name, color: r.colour,
			lon: lon, lat: lat, lon2: f[j], lat2: f[j + 1], near: 1, far: lfar });
		return true;
	};

	for (let r of hikingRoutes) {
		if (!r.name || !r.paths) { continue; }
		let arr = hikingPos.get(r.name);
		if (!arr) { arr = []; hikingPos.set(r.name, arr); }
		let placed = 0;
		let acc = gap * 0.5;
		for (let f of r.paths) {
			for (let i = 0; i + 3 < f.length; i += 2) {
				acc += groundDist(f[i], f[i + 1], f[i + 2], f[i + 3]);
				if (acc < gap) { continue; }
				acc = 0;
				if (put(r, arr, f, i, gap * 0.9)) { placed++; }
				if (placed >= 40) { break; }
			}
			if (placed >= 40) { break; }
		}
		if (placed === 0) {
			let bf = null, bi = -1, bd = Infinity;
			for (let f of r.paths) {
				for (let i = 0; i + 3 < f.length; i += 2) {
					let d = groundDist(center.lon, center.lat, f[i], f[i + 1]);
					if (d < bd) { bd = d; bf = f; bi = i; }
				}
			}
			if (bf && put(r, arr, bf, bi, gap * 0.9)) { hikingStat.one++; }
		}
	}
	if (items.length > 0) { self.postMessage({ type: "labels", items: items }); }
	if (POI_LOG) {
		console.log("[hiking] 노선 " + hikingStat.n + " 생성 " + hikingStat.made + "(보장 " + hikingStat.one
			+ ") 반경밖 " + hikingStat.far + " 간격중복 " + hikingStat.near + " 간격 " + Math.round(gap) + "m");
	}
}

// 링의 부호있는 면적(tile 좌표). 외곽/구멍은 winding 부호로 구분(외곽=첫 링과 같은 부호).
function ringArea(ring) {
	let a = 0;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		a += ring[j].x * ring[i].y - ring[i].x * ring[j].y;
	}
	return a / 2;
}

// ── 건물 카테고리 분류(260811) ──────────────────────────────────────────────
// **기본 꺼짐(2026-08-11)** — "카테고리 구분하지 말고 인스턴스 한방에 최대한" 지시로 색 구분을
// 접었다. 분류(POI 공간조인 포함)는 워커 CPU 를 먹으므로 계산 자체를 게이트한다.
// **2026-09-18: overlay.js 의 건물 채움색이 카테고리에서 발자국 면적(규모) 기준으로 바뀌어
// item.cat 은 더 이상 색에 쓰이지 않는다**(선택 추출 메타로만 남아 있다). BLD_CATEGORY 를 꺼도
// 화면 색은 그대로다 — 끄면 워커 CPU 만 아낀다(계측 전이라 기본값은 유지).
const BLD_CATEGORY = true;	// 2026-08-12 재활성(용도별 색상, 지금은 미사용 필드) — subclass 우선이라 의원 과잉분류 없음
// 대부분 building=yes 라 태그만으로는 못 가른다(사용자 지적). 순서:
//   ① 건물 피처 자체 태그(class/type/building) ② 같은 타일 pbf 의 poi 레이어에서 footprint
//   안에 들어오는 POI 의 class ③ 이름 접미사(대학교/병원/호텔/백화점 …).
// 카테고리: RESIDENTIAL / COMMERCIAL / PUBLIC / MEDICAL / INDUSTRIAL / RELIGIOUS (+ 미분류 null).
// **OSM 위키 Key:building 의 값 분류를 그대로 옮긴 표**(2026-08-13).
// https://wiki.openstreetmap.org/wiki/Ko:Key:building — 위키가 값을 주거/상업/종교/시민/농업/
// 스포츠/창고/차고/기술 … 로 묶어 두었으므로, 우리 색 카테고리에 그 묶음을 대응시켰다.
// **추론은 하지 않는다** — 여기 없는 값(대표적으로 building=yes)은 분류 없이 회색으로 남는다.
// 실제 데이터의 대부분이 yes 라 화면 대부분이 회색인 것이 정상이다(억지 분류가 더 나쁘다).
const BLD_TAG_CAT = {
	// 주거 Accommodation
	apartments: "RESIDENTIAL", apartment: "RESIDENTIAL", bungalow: "RESIDENTIAL", cabin: "RESIDENTIAL",
	detached: "RESIDENTIAL", annexe: "RESIDENTIAL", dormitory: "RESIDENTIAL", farm: "RESIDENTIAL",
	ger: "RESIDENTIAL", house: "RESIDENTIAL", houseboat: "RESIDENTIAL", residential: "RESIDENTIAL",
	semidetached_house: "RESIDENTIAL", static_caravan: "RESIDENTIAL", stilt_house: "RESIDENTIAL",
	terrace: "RESIDENTIAL", tree_house: "RESIDENTIAL", trullo: "RESIDENTIAL",
	hotel: "COMMERCIAL",	// 위키는 주거군이지만 용도지역상 숙박은 상업이다
	// 상업 Commercial
	commercial: "COMMERCIAL", kiosk: "COMMERCIAL", office: "COMMERCIAL", retail: "COMMERCIAL",
	shop: "COMMERCIAL", supermarket: "COMMERCIAL",
	// 공업 (위키 Commercial 군의 industrial/warehouse 는 용도지역상 공업으로 뺀다)
	industrial: "INDUSTRIAL", warehouse: "INDUSTRIAL", factory: "INDUSTRIAL", manufacture: "INDUSTRIAL",
	// 종교 Religious
	religious: "RELIGIOUS", cathedral: "RELIGIOUS", chapel: "RELIGIOUS", church: "RELIGIOUS",
	kingdom_hall: "RELIGIOUS", monastery: "RELIGIOUS", mosque: "RELIGIOUS", presbytery: "RELIGIOUS",
	shrine: "RELIGIOUS", synagogue: "RELIGIOUS", temple: "RELIGIOUS",
	// 시민·공공 Civic/amenity
	bakehouse: "PUBLIC", civic: "PUBLIC", college: "PUBLIC", fire_station: "PUBLIC",
	government: "PUBLIC", gatehouse: "PUBLIC", kindergarten: "PUBLIC", museum: "PUBLIC",
	public: "PUBLIC", school: "PUBLIC", toilets: "PUBLIC", university: "PUBLIC", library: "PUBLIC",
	// 의료 (위키는 civic 군이지만 색을 따로 쓴다)
	hospital: "MEDICAL", clinic: "MEDICAL", doctors: "MEDICAL",
	// 교통 시설 Transport
	train_station: "TRANSPORT", transportation: "TRANSPORT", parking: "TRANSPORT",
	carport: "TRANSPORT", garage: "TRANSPORT", garages: "TRANSPORT", hangar: "TRANSPORT",
	// 농업 Agricultural/plant production
	barn: "AGRICULTURE", conservatory: "AGRICULTURE", cowshed: "AGRICULTURE",
	farm_auxiliary: "AGRICULTURE", greenhouse: "AGRICULTURE", slurry_tank: "AGRICULTURE",
	stable: "AGRICULTURE", sty: "AGRICULTURE", livestock: "AGRICULTURE",
	// 스포츠 Sports
	grandstand: "SPORTS", pavilion: "SPORTS", riding_hall: "SPORTS", sports_hall: "SPORTS",
	sports_centre: "SPORTS", stadium: "SPORTS",
	// 창고·저장 Storage
	allotment_house: "STORAGE", boathouse: "STORAGE", hut: "STORAGE", shed: "STORAGE",
	storage_tank: "STORAGE", silo: "STORAGE",
	// 기술·설비 Technical (창고형 저층과 성격이 비슷해 STORAGE 로 묶는다)
	digester: "STORAGE", service: "STORAGE", tech_cab: "STORAGE",
	transformer_tower: "STORAGE", water_tower: "STORAGE"
	// 나머지(bunker, castle, construction, roof, ruins, tent, tower, yes …)는 의도적으로 비워 둔다
};
// poi 레이어 → 카테고리. **subclass 우선**: OpenMapTiles 는 동네 의원·치과·한의원까지 전부
// class='hospital' 로 묶는다(subclass 로만 구분) — class 만 보면 한국 도심이 통째로 MEDICAL 이
// 된다(2026-08-11 실측: 화면 전부 빨강). 상가 안 의원/약국은 건물 성격이 아니므로 제외하고,
// **진짜 병원(subclass hospital)만** MEDICAL. 식당·카페도 같은 이유로 제외.
const BLD_POI_CAT = {
	school: "PUBLIC", college: "PUBLIC", university: "PUBLIC", kindergarten: "PUBLIC",
	library: "PUBLIC", town_hall: "PUBLIC", townhall: "PUBLIC", government: "PUBLIC",
	police: "PUBLIC", fire_station: "PUBLIC", post: "PUBLIC",
	hospital: "MEDICAL",
	lodging: "COMMERCIAL", hotel: "COMMERCIAL", grocery: "COMMERCIAL", supermarket: "COMMERCIAL",
	department_store: "COMMERCIAL", mall: "COMMERCIAL", shop: "COMMERCIAL", clothing_store: "COMMERCIAL",
	office: "COMMERCIAL",
	place_of_worship: "RELIGIOUS", christianity: "RELIGIOUS", buddhism: "RELIGIOUS", muslim: "RELIGIOUS"
};
// subclass 가 있으면 이 표가 우선한다 — class 표의 뭉뚱그림(hospital)을 세분으로 덮는 용도.
const BLD_POI_SUB_CAT = {
	hospital: "MEDICAL",							// 진짜 병원만
	clinic: null, doctors: null, dentist: null, pharmacy: null,	// 상가 입주 의원·약국 — 건물 성격 아님
	school: "PUBLIC", university: "PUBLIC", college: "PUBLIC", kindergarten: "PUBLIC", library: "PUBLIC"
};
function bldCatFromName(nm) {
	if (!nm) { return null; }
	// MEDICAL 을 PUBLIC 보다 먼저 — "○○대학교병원"은 병원이다(대학교가 먼저 매칭되면 PUBLIC 오분류).
	// '의원'은 넣지 않는다 — 상가 입주 동네 의원이 너무 흔해 도심이 통째로 MEDICAL 이 된다(실측).
	if (/병원|의료원|보건소/.test(nm)) { return "MEDICAL"; }
	if (/대학교|학교|도서관|시청|구청|군청|주민센터|우체국|경찰서|소방서/.test(nm)) { return "PUBLIC"; }
	if (/호텔|백화점|마트|쇼핑|프라자|플라자|상가/.test(nm)) { return "COMMERCIAL"; }
	if (/교회|성당|수도원|사찰|암자/.test(nm)) { return "RELIGIOUS"; }
	if (/아파트|빌라|맨션|주공/.test(nm)) { return "RESIDENTIAL"; }
	if (/공장|물류/.test(nm)) { return "INDUSTRIAL"; }
	return null;
}
// 타일 좌표 점-폴리곤 포함 (ray casting, ring = [{x,y}])
function pointInRing(px, py, ring) {
	let inside = false;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		let xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
		if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) { inside = !inside; }
	}
	return inside;
}
let bldPropsLogged = false;	// 건물 피처 속성 1회 진단 로그(타일에 어떤 태그가 실려 오는지 실측)

// 도로명에서 구조물 종류를 판별한다: "elevated"(고가) / "underpass"(지하차도) / "tunnel"(터널) / null.
// 패턴은 cfg(=overlay.js의 ROAD_STRUCT_PATTERNS)에서 오므로 정의는 한 곳에만 있다.
function roadStruct(name) {
	let pats = cfg.ROAD_STRUCT_PATTERNS;
	if (!pats || !name) { return null; }
	for (let p of pats) { if (p.re.test(name)) { return p.kind; } }
	return null;
}

// 건물 높이(m): render_height > height > (층수 × 층고) > 기본값. 층수는 building:levels / levels.
// 높이 우선순위(2026-08-13, 사용자 지정): ① 실제 높이 ② 층수 × 층고 ③ 주변 건물과 비슷한 높이.
//
// **`render_height` 를 무조건 믿으면 안 된다.** OpenMapTiles/planetiler 는 height 도 levels 도
// 없는 건물에 **기본값(약 3.66m = 1층)** 을 넣어 render_height 로 내보낸다. 그래서 실제 7층인
// 건물이 2층처럼 낮게 서는 일이 생긴다(실기 보고). 그 기본값 근처는 "정보 없음"으로 보고
// 다음 순위로 넘긴다 — 다만 진짜 1층 건물도 같은 값이라, 넘겨도 주변 중앙값이라 크게 틀리지 않는다.
const H_UNTRUSTED_MAX = 4.2;	// 이 이하의 render_height 는 "태그 없음"으로 본다(기본값 3.66 + 여유)
let tileMedianHeight = 0;		// processTile 이 타일마다 채운다(신뢰할 수 있는 높이들의 중앙값)

function buildingHeight(props) {
	// ① 실제 높이(height). 이 소스에는 없지만 태그가 살아 있는 타일이면 이게 최우선이다.
	let hh = parseFloat(props.height);
	if (isFinite(hh) && hh > 0) { return hh; }
	// ② 층수 × 층고
	let lv = props["building:levels"];
	if (lv == null) { lv = props.levels; }
	let ln = parseFloat(lv);
	if (isFinite(ln) && ln > 0) { return ln * cfg.BUILDING_FLOOR_HEIGHT; }
	// ①' 서버가 계산해 준 렌더 높이 — 기본값(1층)처럼 보이지 않을 때만 믿는다
	let hraw = parseFloat(props.render_height);
	if (isFinite(hraw) && hraw > H_UNTRUSTED_MAX) { return hraw; }
	// ③ 주변 건물과 비슷한 높이(같은 타일의 중앙값)
	if (tileMedianHeight > 0) { return tileMedianHeight; }
	return cfg.BUILDING_DEFAULT_HEIGHT;
}

// 타일의 "신뢰할 수 있는" 높이들로 중앙값을 구한다 — ③ 순위의 재료.
// 평균이 아니라 중앙값인 이유: 도심 한 타일에 160m 타워와 3m 창고가 섞여 있어 평균은 끌려간다.
// features: getLayerFeatures() 가 준 배열(캐시 공유 — layer.feature(i) 를 또 부르지 않는다).
function computeTileMedianHeight(features) {
	let hs = [];
	for (let i = 0; i < features.length; i++) {
		let p = features[i].properties;
		let h = parseFloat(p.height);
		if (!(isFinite(h) && h > 0)) {
			let lv = parseFloat(p["building:levels"] != null ? p["building:levels"] : p.levels);
			h = (isFinite(lv) && lv > 0) ? lv * cfg.BUILDING_FLOOR_HEIGHT : parseFloat(p.render_height);
		}
		if (isFinite(h) && h > H_UNTRUSTED_MAX) { hs.push(h); }
	}
	if (hs.length === 0) { return 0; }
	hs.sort(function (a, b) { return a - b; });
	return hs[hs.length >> 1];
}

// 두 경위도 간 지면거리(m) 근사(등거리 원통 투영). 도로 등급별 필터에 사용.
function groundDist(lon1, lat1, lon2, lat2) {
	let dLat = (lat2 - lat1) * 111320;
	let dLon = (lon2 - lon1) * 111320 * Math.cos(lat1 * Math.PI / 180);
	return Math.hypot(dLon, dLat);
}

// 메인의 tileLocalToLonLat와 동일
function tileLocalToLonLat(tileX, tileY, zoom, extent, localX, localY) {
	let size = extent * Math.pow(2, zoom);
	let x = localX + extent * tileX;
	let y = localY + extent * tileY;
	let lon = x * 360 / size - 180;
	// **경도를 -180~180 으로 되감는다.** 날짜변경선을 걸치는 피처는 타일에 **복제 점**이 실려 온다
	// (실측: 러시아 country 노드가 MultiPoint [97.73, -262.27] — 뒤엣것은 97.73 − 360).
	// 우리는 첫 점만 쓰므로 되감지 않으면 라벨이 지구 밖 좌표에 생기고, 정상 좌표를 가진 다른
	// 타일의 같은 피처는 **id 중복으로 버려져** 그 나라 이름이 화면에서 통째로 사라진다.
	if (lon > 180 || lon < -180) { lon = ((lon + 180) % 360 + 360) % 360 - 180; }
	let n = Math.PI - 2 * Math.PI * y / size;
	let lat = 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
	return [lon, lat];
}

// 긴 이름을 두 줄로 분할: 중앙에 가장 가까운 공백에서, 공백 없으면 글자수 중앙에서.
function splitTwoLines(text) {
	let mid = Math.floor(text.length / 2);
	let best = -1, bestDist = 1e9;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === ' ') { let d = Math.abs(i - mid); if (d < bestDist) { bestDist = d; best = i; } }
	}
	if (best > 0) { return [text.slice(0, best).trim(), text.slice(best + 1).trim()]; }
	return [text.slice(0, mid), text.slice(mid)];
}

// 지명 라벨 비트맵. 모든 등급이 같은 크기다(등급 구분은 far가 담당). 고정폭 초과 시 두 줄로 감쌈.
// sub 가 있으면 2행(병기)으로 굽는다. rgb 를 주면 그 색으로 — 지명 등급색(placeColorByClass).
// **sub2 는 3행째**다(산봉우리 병기: 이름 / 외국어 / 고도 — 사용자 지시). 지명·강은 넘기지 않아
// 종전과 완전히 같은 2행 동작이다. 행 수는 lines.length 로만 흐르므로 아래 계산은 그대로 성립한다.
function buildPlaceImage(text, style, sub, rgb, cls, sub2) {
	// 등급 배율(국가 1.4 … 동 1.0) × 사용자 크기 배율
	let grade = (cfg.PLACE_CLASS_SIZE && cfg.PLACE_CLASS_SIZE[cls]) || 1.0;
	// 등급별 절대 증분(나라·도시·구 +2px) — overlay.js PLACE_CLASS_SIZE_DELTA 주석 참고.
	// labelPx(밝은 모드 -1px) **뒤에** 더한다 — 앞에 더하면 하한 8 에 걸려 증분이 먹히지 않는다.
	let sizeDelta = (cfg.PLACE_CLASS_SIZE_DELTA && cfg.PLACE_CLASS_SIZE_DELTA[cls]) || 0;
	let fontPx = labelPx(cfg.PLACE_TEXT_SIZE * grade * sizeScale) + sizeDelta;
	let font = labelWeight() + " " + fontPx + 'px ' + cfg.LABEL_FONT_STACK;
	let padding = 4;
	let gap = 2;

	let measure = measureCtx();
	measure.font = font;
	// 병기(sub)가 우선 — 병기일 때는 1행이 길어도 쪼개지 않는다(3행이 되면 라벨이 뚱뚱해진다).
	let lines = sub ? (sub2 ? [text, sub, sub2] : [text, sub]) : [text];
	if (!sub && measure.measureText(text).width > cfg.PLACE_CANVAS_WIDTH - padding * 2) { lines = splitTwoLines(text); }

	// iyeti78_260921 **2행부터는 2px 작게, 줄간격도 좁게**(실기 "산은 높이값을 병기하는데 2번째
	// 줄에는 2포인트 작게 그리고 줄간격을 좀 줄여도 될 것 같다").
	// 산봉우리는 이름/외국어/고도 3행까지 가는데 전부 같은 크기·같은 간격이면 덩어리가 커서
	// 봉우리 위치를 가린다. 2행 이하를 줄이면 **1행이 먼저 읽히고** 라벨도 작아진다.
	// 지명·강도 같은 함수라 병기(dual) 모드에서 함께 적용된다 — 2행은 원래 종속 줄이라 의도한 동작이다.
	let subPx = Math.max(8, fontPx - 2);		// 하한 8 — 그 아래는 안티에일리어싱이 글자를 뭉갠다
	let lineSizes = lines.map((_, i) => (i === 0 ? fontPx : subPx));
	let lineFonts = lineSizes.map((px) => labelWeight() + " " + px + 'px ' + cfg.LABEL_FONT_STACK);
	gap = 0;			// 줄간격 축소(종전 2) — 행 이동량에 이미 +1 여유가 있다
	let contentW = 0;
	for (let i = 0; i < lines.length; i++) {
		measure.font = lineFonts[i];
		let w = measure.measureText(lines[i]).width;
		if (w > contentW) { contentW = w; }
	}
	let width = alignUp(Math.ceil(contentW) + padding * 2);	// tight-fit — 고정 폭 하한 제거(overlay.js PLACE_CANVAS_WIDTH 주석 참고) + 정렬
	// 행 이동량은 빡빡하게(그 행 크기 +1), 여유(받침·디센더·외곽선)는 **마지막 행에만** — POI 와 같은 규칙.
	// 모든 행에 여유를 더하면 행간이 벌어져 두 줄이 한 라벨로 안 읽힌다.
	let advances = lineSizes.map((px) => px + 1);
	let advSum = 0;
	for (let i = 0; i < advances.length - 1; i++) { advSum += advances[i] + gap; }
	let tail = Math.ceil(lineSizes[lineSizes.length - 1] * 1.3) + outlineWidth;
	let height = alignUp(advSum + tail + padding * 2);

	let ctx = drawCtx(width, height);
	ctx.font = lineFonts[0];
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	// 어두운 배경(위성/래스터): 밝은 글자 + 검정 외곽선 + 얇은 다크 그림자.
	// 벡터지도(outlineWidth 0): 외곽선/그림자 없이 진한 글자색만. 채움은 세로 음영 그라디언트.
	let placeRgb = rgb || (labelDark ? cfg.PLACE_TEXT_COLOR_DARK : cfg.PLACE_TEXT_COLOR);
	ctx.lineWidth = outlineWidth + 1;
	ctx.strokeStyle = labelOutlineColor();
	let cyAcc = padding + lineSizes[0] / 2;
	for (let i = 0; i < lines.length; i++) {
		if (i > 0) { cyAcc += (advances[i - 1] + gap) * 0.5 + (advances[i] + gap) * 0.5; }
		let cy = cyAcc;
		ctx.font = lineFonts[i];		// 행마다 크기가 다르다(위 subPx)
		ctx.lineWidth = outlineWidth + 1;
		if (outlineWidth > 0) {
			// 검정 그림자는 밝은 글자 모드에서만(흰 테두리와 겹치면 서로 상쇄된다).
			if (!labelDark) {
				ctx.shadowColor = cfg.LABEL_SHADOW_COLOR;
				ctx.shadowBlur = cfg.LABEL_SHADOW_BLUR * DPR();
				ctx.shadowOffsetX = 0;
				ctx.shadowOffsetY = cfg.LABEL_SHADOW_OFFSET_Y * DPR();
			}
			ctx.strokeText(lines[i], width / 2, cy);
			ctx.shadowColor = "rgba(0,0,0,0)";
			ctx.shadowBlur = 0;
			ctx.shadowOffsetY = 0;
		}
		ctx.fillStyle = labelFillStyle(ctx, placeRgb, cy - fontPx / 2, cy + fontPx / 2);
		// iyeti78_260921 POI 와 **같은 글로우**(실기 "산/강도 스타일 맞춰줘"). 이 함수는 지명·산·강이
		// 공유하므로 여기 한 곳이면 셋 다 맞는다 — 크기·굵기는 이미 같았고 글로우만 빠져 있었다.
		if (labelGlowOn(ctx)) { ctx.fillText(lines[i], width / 2, cy); labelGlowOff(ctx); }
		ctx.fillText(lines[i], width / 2, cy);
	}

	return ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
}

// POI 라벨 비트맵 = 원형 배지(아이콘) + 아래 텍스트
// sub 가 있으면 두 줄로 굽는다(1행 한국어/영어, 2행 현지어). 없으면 예전과 똑같은 한 줄.
// 건물번호(housenumber) 라벨 — 작은 텍스트 하나뿐이라 배지·아이콘 없이 그린다.
// 값에 "160, 팔레스빌딩 205호" 같은 긴 문자열이 섞여 있어(실측) 쉼표 앞까지·16자로 자른다.
function buildHouseImage(text) {
	let size = 10 * cfg.LABEL_DPR;
	let font = "400 " + size + "px " + cfg.LABEL_FONT_STACK;
	let c0 = new OffscreenCanvas(8, 8).getContext("2d");
	c0.font = font;
	let w = Math.ceil(c0.measureText(text).width) + 6;
	w = Math.ceil(w / (cfg.LABEL_W_ALIGN || 4)) * (cfg.LABEL_W_ALIGN || 4);
	let h = size + 6;
	let cv = new OffscreenCanvas(w, h);
	let ctx = cv.getContext("2d");
	ctx.font = font;
	ctx.textBaseline = "middle";
	ctx.textAlign = "center";
	// 회색 글자 + 배경 톤의 halo — 위성(밝은 글자 필요)에서는 labelDark 반대라 밝은 회색으로
	let dark = labelDark === true;
	ctx.lineWidth = 2;
	ctx.strokeStyle = dark ? "rgba(255,255,255,0.85)" : "rgba(0,0,0,0.7)";
	ctx.fillStyle = dark ? "rgb(90,96,104)" : "rgb(225,228,232)";
	ctx.strokeText(text, w / 2, h / 2);
	ctx.fillText(text, w / 2, h / 2);
	return ctx.getImageData(0, 0, w, h);
}

// 지하철 출입구 배지(2026-09-03, 실기 "지하철 출입구도 가까이 가면 poi로 표현하자").
// **타일 배지(drawSubwayExits)와 같은 모습으로 굽는다** — 남색 네모 + 흰 번호. 광역에서는
// 타일에 찍힌 것이 보이고 가까이 오면 이 POI 가 그 위에 서는데, 둘이 달라 보이면 다른 것으로
// 읽힌다. 번호가 없는 출구(유럽은 거리 이름으로 표시 — 마드리드 4% · 바르셀로나 2%)는
// 「출」 한 글자로 굽는다. **없는 번호를 지어내지 않는다.**
// buildPoiImage 를 쓰지 않는 이유: 그쪽은 배지가 스프라이트 아이콘에 딸려 있어(badgeD = 아이콘
// 있을 때만) 아이콘 없는 배지-only 라벨을 만들 수 없다.
function buildExitImage(ref, wc, col) {
	let text = ref || "출";
	let size = Math.round(11 * cfg.LABEL_DPR * sizeScale);
	let font = "700 " + size + "px " + cfg.LABEL_FONT_STACK;
	let m = new OffscreenCanvas(8, 8).getContext("2d");
	m.font = font;
	let tw = Math.ceil(m.measureText(text).width);
	let pad = Math.round(4 * cfg.LABEL_DPR);
	let box = Math.max(tw + pad * 2, size + pad * 2);		// 정사각에 가깝게 — 한 글자여도 안 납작해진다
	let mrg = Math.round(3 * cfg.LABEL_DPR);				// 그림자·테두리 여백
	let w = Math.ceil((box + mrg * 2) / (cfg.LABEL_W_ALIGN || 4)) * (cfg.LABEL_W_ALIGN || 4);
	let h = box + mrg * 2;
	let cv = new OffscreenCanvas(w, h);
	let ctx = cv.getContext("2d");
	let x = (w - box) / 2, y = mrg, r = Math.round(box * 0.28);
	ctx.beginPath();
	if (ctx.roundRect) { ctx.roundRect(x, y, box, box, r); }
	else { ctx.rect(x, y, box, box); }
	ctx.shadowColor = "rgba(0,0,0,0.55)";
	ctx.shadowBlur = 3 * cfg.LABEL_DPR;
	ctx.shadowOffsetY = 1 * cfg.LABEL_DPR;
	// **배경은 그 출구가 속한 노선색**(실기 "출입구 배경색도 지하철 라인이랑 같은색으로").
	// 색은 생성기가 파일에 넣어 준다(tools/color_exits.py) — 타일 배지와 같은 값을 써야
	// 광역(타일)에서 근거리(POI)로 넘어갈 때 같은 것으로 읽힌다. 없으면 지하철 표지 남색.
	let bg = col || "#1B3C7A";
	ctx.fillStyle = bg;
	ctx.fill();
	ctx.shadowColor = "rgba(0,0,0,0)";
	ctx.shadowBlur = 0;
	ctx.shadowOffsetY = 0;
	// 휠체어 접근 가능이면 테두리를 굵게 — 타일 배지와 같은 규칙. OSM 에서 출입구가 실제로 가진
	// 유일한 접근성 신호다(계단/에스컬레이터/엘리베이터 구분은 데이터에 없다 — CLAUDE.md).
	ctx.lineWidth = (wc === "y" ? 2.6 : 1.4) * cfg.LABEL_DPR;
	ctx.strokeStyle = "#FFFFFF";
	ctx.stroke();
	ctx.font = font;
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	// 노선색이 밝으면(9호선 금색·부산2 연두) 흰 글자가 안 읽힌다 — 그때만 검은 글자.
	ctx.fillStyle = lumOfHex(bg) > 0.55 ? "#12141A" : "#FFFFFF";
	ctx.fillText(text, w / 2, y + box / 2 + 0.5 * cfg.LABEL_DPR);
	return ctx.getImageData(0, 0, w, h);
}

// "#RRGGBB" 의 상대휘도(0~1) — 채운 배지 위 글자를 흰색/검은색 중 어느 쪽으로 둘지 가른다.
function lumOfHex(h) {
	let c = hexRgb(h);
	const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
	return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
}

// 밝은 지도 배경(#f2f2f4 근처) 위에서 **읽히는 만큼 어둡게 누른 색**.
// 색조(hue)는 유지하고 밝기만 낮춘다 — 노선색을 알아볼 수 있으면서 글자가 읽힌다.
function readableOn(rgb) {
	const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
	const lum = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
	// iyeti78_260921 **배경 휘도는 스타일마다 다르다 — 고정값이 틀린 입력이었다.**
	// 전에는 0.90 하드코딩이었는데, 스타일 10종의 실제 background-color 를 재 보니 0.72~0.955 였다.
	// 가정보다 어두운 스타일(그레이 0.815 / Klokantech 0.782 / Stamen Terrain 0.724 / Liberty 0.863
	// / Basic 0.867)에서는 이 수식이 만든 색이 **AA 4.5:1 에 미달**했다(3.66~4.34 실측 계산).
	// 이제 index.html 이 스타일 JSON 의 background-color 에서 휘도를 구해 넘긴다(labelBgLum).
	// **최악값(0.72)으로 일괄 적용하면 안 된다** — 이미 AA 를 넘는 밝은 스타일까지 불필요하게
	// 눌러 채도를 깎는다. 스타일마다 다른 값이어야 한다.
	let bgL = (cfg && typeof cfg.LABEL_BG_LUM === "number") ? cfg.LABEL_BG_LUM : 0.90;
	let want = (bgL + 0.05) / 4.5 - 0.05;	// 이 휘도 이하여야 대비 4.5:1
	let c = [rgb[0], rgb[1], rgb[2]];
	// 이분법으로 배율을 찾는다(색조 유지 — 채널을 같은 비율로 낮춘다)
	let lo = 0, hi = 1;
	for (let i = 0; i < 12; i++) {
		let m = (lo + hi) / 2;
		let t = [c[0] * m, c[1] * m, c[2] * m];
		if (lum(t) > want) { hi = m; } else { lo = m; }
	}
	let k = hi;
	if (lum(c) <= want) { k = 1; }		// 원색이 이미 충분히 어두우면 그대로
	return [Math.round(c[0] * k), Math.round(c[1] * k), Math.round(c[2] * k)];
}

function buildPoiImage(text, rgb, iconName, sub, emph, square) {
	// emph: 대중교통 스타일에서 지하철역을 키운다(실기 "역 poi 는 좀 더 강조하자").
	// 배율만 올리면 배지·아이콘·여백이 같이 커져 라벨 전체가 자연스럽게 커진다.
	// square: 배지를 **네모**로(실기 "지하철역은 네모 poi로 바꾸자") — 지하철 표지 관행이고,
	// 원형 POI 배지가 널린 화면에서 역이 한눈에 갈린다.
	let mainSize = labelPx(cfg.POI_TEXT_FONT_SIZE * sizeScale * (emph || 1));
	let font = labelWeight() + " " + mainSize + 'px ' + cfg.LABEL_FONT_STACK;
	let subSize = labelPx((cfg.POI_SUB_TEXT_SIZE || 10) * sizeScale);
	let subFont = labelWeight() + " " + subSize + 'px ' + cfg.LABEL_FONT_STACK;
	let subGap = 1;
	let padding = 6;	// 그림자 여백
	let icon = (sprite && iconName) ? sprite.meta[iconName] : null;
	// **병기(2행)일 때 배지와 글자 사이를 2px 더 띄운다.** 두 줄이면 라벨이 이미 빽빽해서
	// 첫 줄 외곽선이 배지 원과 부딪혀 글자가 깨져 보였다(실기 보고). 아이콘은 그대로 둔다.
	let subTopPad = sub ? 2 : 0;

	let measure = measureCtx();
	measure.font = font;
	let textWidth = measure.measureText(text).width;
	let subWidth = 0;
	if (sub) { measure.font = subFont; subWidth = measure.measureText(sub).width; }

	let badgeD = icon ? cfg.POI_BADGE_RADIUS * 2 : 0;
	// **배지와 글자 사이는 외곽선 두께만큼 더 띄운다.** 외곽선은 글자 경로 위로 절반이 삐져나오므로
	// 예전의 고정 2px 로는 3px 외곽선이 배지 원과 겹쳐 첫 줄이 깨져 보였다(실기 보고, 병기 모드에서
	// 특히 눈에 띈다 — 두 줄이라 라벨이 이미 빽빽하다). 두 줄 사이도 같은 이유로 벌린다.
	let badgeGap = icon ? (2 + outlineWidth) : 0;
	subGap = 1;		// 행 사이 추가 여백 — lineAdv 가 이미 간격을 품고 있어 더 벌리면 두 줄이 따로 논다
	let width = alignUp(Math.ceil(Math.max(textWidth, subWidth, badgeD)) + padding * 2);
	// **행 이동량과 "마지막 행 꼬리"는 다른 값이다.**
	//  - lineAdv : 1행 → 2행 이동량. 빡빡하게(폰트+2) 잡아야 두 줄이 한 라벨로 읽힌다.
	//  - tail    : 마지막 행이 실제로 차지하는 높이. 한글 받침·라틴 디센더(y, g)가 em 박스 아래로
	//              나가고 외곽선이 절반 더 삐져나오므로 여유가 필요하다(안 주면 아래가 깎인다).
	// 예전에 모든 행에 이 여유를 더했더니 **행간이 넓어졌다** — 여유는 맨 아래에만 필요하다.
	let lineAdv = mainSize + 2;
	let tail = Math.ceil((sub ? subSize : mainSize) * 1.3) + outlineWidth;
	let height = alignUp(badgeD + badgeGap + subTopPad
		+ (sub ? lineAdv + subGap + tail : tail) + padding * 2);

	let ctx = drawCtx(width, height);

	let bright = [
		Math.round(rgb[0] + (255 - rgb[0]) * 0.6),
		Math.round(rgb[1] + (255 - rgb[1]) * 0.6),
		Math.round(rgb[2] + (255 - rgb[2]) * 0.6)
	];
	let pastelColor = "rgb(" + bright[0] + "," + bright[1] + "," + bright[2] + ")";
	let textBright = [
		Math.round(rgb[0] + (255 - rgb[0]) * 0.85),
		Math.round(rgb[1] + (255 - rgb[1]) * 0.85),
		Math.round(rgb[2] + (255 - rgb[2]) * 0.85)
	];
	let textColor = "rgb(" + textBright[0] + "," + textBright[1] + "," + textBright[2] + ")";

	let applyShadow = () => {
		ctx.shadowColor = "rgba(0,0,0,0.7)";
		ctx.shadowBlur = 3 * DPR();
		ctx.shadowOffsetX = 0;
		ctx.shadowOffsetY = 1 * DPR();
	};
	let clearShadow = () => {
		ctx.shadowColor = "rgba(0,0,0,0)";
		ctx.shadowBlur = 0;
		ctx.shadowOffsetY = 0;
	};

	let y = padding + subTopPad;
	if (icon) {
		let cx = width / 2, cy = y + cfg.POI_BADGE_RADIUS;

		applyShadow();
		ctx.beginPath();
		if (square) {
			// 라운드 사각 — 지하철 표지 관행. 원과 같은 지름을 쓰되 모서리만 살짝 둥글린다.
			let r0 = cfg.POI_BADGE_RADIUS, rr = Math.max(2, r0 * 0.28);
			let x0 = cx - r0, y0 = cy - r0, w0 = r0 * 2, h0 = r0 * 2;
			ctx.moveTo(x0 + rr, y0);
			ctx.lineTo(x0 + w0 - rr, y0);
			ctx.quadraticCurveTo(x0 + w0, y0, x0 + w0, y0 + rr);
			ctx.lineTo(x0 + w0, y0 + h0 - rr);
			ctx.quadraticCurveTo(x0 + w0, y0 + h0, x0 + w0 - rr, y0 + h0);
			ctx.lineTo(x0 + rr, y0 + h0);
			ctx.quadraticCurveTo(x0, y0 + h0, x0, y0 + h0 - rr);
			ctx.lineTo(x0, y0 + rr);
			ctx.quadraticCurveTo(x0, y0, x0 + rr, y0);
			ctx.closePath();
		} else {
			ctx.arc(cx, cy, cfg.POI_BADGE_RADIUS, 0, Math.PI * 2);
		}
		// **대중교통 역 배지는 노선 원색으로 칠한다**(실기 "아이콘 바탕색을 지하철 노선 색으로").
		// 일반 POI 는 종전대로 파스텔(60% 밝게) — 그건 분류색이라 연해야 글자가 읽힌다.
		ctx.fillStyle = square ? ("rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")") : pastelColor;
		ctx.fill();
		clearShadow();
		// 배지 원 테두리도 글자와 같은 규칙 — 벡터지도(진한 글자)에서는 흰색, 위성/래스터에서는 검정.
		// 배지의 파스텔 채움은 어느 배경에서도 밝으므로, 테두리 색이 배경 대비를 만드는 축이 된다.
		// 원색 배지는 테두리를 흰색으로 조금 굵게 — 어느 배경에서도 배지 모양이 살아난다
		ctx.lineWidth = square ? 1.6 : 1.0;
		ctx.strokeStyle = square ? "rgba(255,255,255,0.95)" : labelOutlineColor();
		ctx.stroke();

		// 아이콘은 별도 스크래치 캔버스에서 검정으로 틴트 후 합성(배지에 구멍 안 나게)
		let iw = cfg.POI_BADGE_ICON_SIZE, ih = cfg.POI_BADGE_ICON_SIZE;
		let ix = cx - iw / 2, iy = cy - ih / 2;
		let sctx = iconCtx(Math.ceil(iw * DPR()), Math.ceil(ih * DPR()));
		sctx.setTransform(DPR(), 0, 0, DPR(), 0, 0);
		sctx.globalCompositeOperation = "source-over";
		sctx.drawImage(sprite.image, icon.x, icon.y, icon.width, icon.height, 0, 0, iw, ih);
		sctx.globalCompositeOperation = "source-in";
		// 노선 원색은 대개 어둡다(1호선 #0052A4 등) — 검정 아이콘은 안 읽힌다.
		// 바탕 휘도로 흰/검정을 고른다(파스텔 바탕은 항상 밝으므로 종전과 같은 검정).
		let lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
		sctx.fillStyle = (square && lum < 150) ? "rgb(255,255,255)" : "rgb(0,0,0)";
		sctx.fillRect(0, 0, iw, ih);
		ctx.drawImage(_iconCanvas, ix, iy, iw, ih);

		y += badgeD + badgeGap;
	}

	ctx.font = font;
	ctx.textAlign = "center";
	ctx.textBaseline = "top";
	// 벡터지도(outlineWidth 0)에서는 외곽선/그림자 없이 진한 글자색만. 그 외에는 얇은 다크 그림자 +
	// 검정 외곽선(배지 원은 위에서 더 진한 자체 그림자를 쓴다 — 텍스트가 아니라 겹침 문제가 없다).
	if (outlineWidth > 0) {
		if (!labelDark) {
			ctx.shadowColor = cfg.LABEL_SHADOW_COLOR;
			ctx.shadowBlur = cfg.LABEL_SHADOW_BLUR * DPR();
			ctx.shadowOffsetX = 0;
			ctx.shadowOffsetY = cfg.LABEL_SHADOW_OFFSET_Y * DPR();
		}
		ctx.lineWidth = outlineWidth;
		ctx.strokeStyle = labelOutlineColor();
		ctx.strokeText(text, width / 2, y);
		clearShadow();
	}
	// **역 이름 글자는 노선색을 따라가되 읽히는 만큼 누른다**(실기: 색만 따라가니 시인성이 떨어짐).
	// 노선색 원색은 밝은 지도 배경에서 대비가 모자란다(9호선 금색 #BDB092, 경의중앙 #77C4A3,
	// 대구3 #FFB100 …). 배경 대비 4.5:1(WCAG AA)이 나올 때까지 어둡게 눌러서 색조는 남기고
	// 읽히게 만든다. 위성처럼 어두운 배경(labelDark=false)에서는 종전의 밝은 톤을 쓴다.
	// iyeti78_260921 **밝은 OSM 에서는 POI 글자도 아이콘(카테고리) 색을 따라간다**(실기 "osm
	// 밝은 모드일 때 poi 색상을 아이콘에 따라가자, 진한 색으로"). 위 역 이름이 노선색을 쓰던
	// 규칙을 카테고리 색으로 넓힌 것이고, **누르는 방식도 같다** — 카테고리 원색은 밝은 배경에서
	// 대비가 모자라므로(식당 [217,72,43], 공원 [62,142,62] …) readableOn 이 배경 대비 4.5:1(WCAG AA)
	// 이 나올 때까지 채널을 같은 비율로 낮춘다. 색조는 남고 "진한 색"이 된다.
	// 어두운 배경(labelDark=false, 위성)은 종전의 밝은 톤 그대로 — 거기서 색을 누르면 배경에 녹는다.
	ctx.fillStyle = labelFillStyle(ctx, labelDark ? readableOn(rgb) : textBright, y, y + mainSize);
	if (labelGlowOn(ctx)) { ctx.fillText(text, width / 2, y); labelGlowOff(ctx); }
	ctx.fillText(text, width / 2, y);

	// 2행(현지어). 1행과 같은 외곽선/그림자 규칙을 쓰되 작고 살짝 옅게 — 1행이 먼저 읽히게.
	if (sub) {
		let sy = y + lineAdv + subGap;
		ctx.font = subFont;
		ctx.globalAlpha = (cfg.POI_SUB_ALPHA == null) ? 0.82 : cfg.POI_SUB_ALPHA;
		if (outlineWidth > 0) {
			if (!labelDark) {
				ctx.shadowColor = cfg.LABEL_SHADOW_COLOR;
				ctx.shadowBlur = cfg.LABEL_SHADOW_BLUR * DPR();
				ctx.shadowOffsetX = 0;
				ctx.shadowOffsetY = cfg.LABEL_SHADOW_OFFSET_Y * DPR();
			}
			ctx.lineWidth = outlineWidth;
			ctx.strokeStyle = labelOutlineColor();
			ctx.strokeText(sub, width / 2, sy);
			clearShadow();
		}
		ctx.fillStyle = labelFillStyle(ctx, labelDark ? cfg.POI_TEXT_COLOR_DARK : textBright, sy, sy + subSize);
		ctx.fillText(sub, width / 2, sy);
		ctx.globalAlpha = 1;
	}

	return ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
}

// 도로 라인에서 가장 긴 선의 중간점 tile-local 좌표 + 단위 진행방향(dx,dy) 반환. 없으면 null.
// 메인은 이 두 점(중간점 / 중간점+방향샘플)을 MapToScreenPointEX로 화면 투영해 픽셀 각도를 얻는다
// → heading/tilt/원근이 전부 자동 반영. 워커는 위치+방향만 넘김(비트맵은 메인이 굽는다).
function roadMidpoint(feature) {
	let best = null, bestLen = 0;
	for (let line of feature.loadGeometry()) {
		if (line.length < 2) { continue; }
		let len = 0;
		for (let j = 1; j < line.length; j++) { len += Math.hypot(line[j].x - line[j - 1].x, line[j].y - line[j - 1].y); }
		if (len > bestLen) { bestLen = len; best = line; }
	}
	if (!best || bestLen < feature.extent * cfg.ROADNAME_MIN_FRAC) { return null; }	// 너무 짧은 도막은 라벨 생략
	let half = bestLen / 2, acc = 0, mx = best[0].x, my = best[0].y, seg = [best[0], best[1]], t = 0;
	for (let j = 1; j < best.length; j++) {
		let d = Math.hypot(best[j].x - best[j - 1].x, best[j].y - best[j - 1].y);
		if (acc + d >= half) {
			t = d ? (half - acc) / d : 0;
			seg = [best[j - 1], best[j]];
			mx = seg[0].x + (seg[1].x - seg[0].x) * t;
			my = seg[0].y + (seg[1].y - seg[0].y) * t;
			break;
		}
		acc += d;
	}
	let vx = seg[1].x - seg[0].x, vy = seg[1].y - seg[0].y;
	let len = Math.hypot(vx, vy) || 1;
	return { x: mx, y: my, dx: vx / len, dy: vy / len };
}

// ── 산봉우리 ────────────────────────────────────────────────────────────────
// **표시거리는 고도가 정한다**(사용자 지시: "낮은 산들은 밑으로 내려가야 보이고, 높은 산들은 위에서도
// 보이도록"). 엔진 far 는 3D 직선거리라 **그 값이 곧 "그 봉우리가 보이는 최대 카메라 고도"**다 —
// 고도 사다리를 far 로 옮기면 내려갈수록 낮은 산이 차례로 나타난다:
//   ≥1500m 400km(대청봉·천왕봉급 — 아시아 뷰에서도) / ≥1000m 200km / ≥700m 100km /
//   ≥400m 50km / ≥200m 25km / 그 미만 12km(도심 언덕은 발밑까지 내려와야 보인다)
// rank(타일 생성기가 매긴 상대 중요도)는 **보정만** 한다 — 같은 고도대에서 주봉을 조금 먼저 보여 준다.
// 처음엔 rank 를 1차로 뒀는데(250/150/80/40km) 고도와 무관해져 남산(270m)과 설악산이 같은 사다리에
// 걸렸다 — 순서를 뒤집은 것이 이 함수의 요점이다.
const PEAK_ELE_FAR = [[1500, 400000], [1000, 200000], [700, 100000], [400, 50000], [200, 25000]];
const PEAK_FAR_LOW = 12000;			// 200m 미만
function peakFar(rank, ele) {
	let far = PEAK_FAR_LOW;
	for (let step of PEAK_ELE_FAR) { if (ele >= step[0]) { far = step[1]; break; } }
	let r = isFinite(rank) ? rank : 5;
	let mul = (r <= 1) ? 1.25 : (r <= 2) ? 1.1 : (r <= 3) ? 1.0 : 0.8;	// 같은 고도대 안에서만 갈린다
	return far * mul;
}
// 고도 표기 — 천 단위 콤마 + m. 라벨 2행에 들어간다("1,708m").
function eleText(ele) {
	return Math.round(ele).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "m";
}

// 타일 하나 처리 → 라벨 항목 배열 반환. poiFilter/placeFilter/roadFilter 밖의 라벨은 제외.
// 반환의 deferred = **일시적 사유(거리/점유/고도/예산)로 버린 피처 수**. 0 이면 이 타일은 더 볼 게
// 없으므로 호출자가 tileDone 에 넣는다. 0 이 아니면 카메라가 가까워졌을 때 다시 파싱해야 한다.
// span 초과·구멍·상업매장 제외처럼 **카메라와 무관한 사유는 여기 세지 않는다** — 세면 그 타일은
// 영원히 "미완"이 되어 매번 헛되이 재파싱된다.
// 짝수-홀수 규칙 점-내-다각형(경위도 [lon,lat] 배열용) — POI 지붕 판정(roofIdx).
// 기존 pointInRing(타일좌표 {x,y}용)과 별개다 — 모듈에서 함수 중복 선언은 SyntaxError 로 워커가 통째로 죽는다(실제로 겪음).
function pointInRingLL(x, y, r) {
	let inside = false;
	for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
		if ((r[i][1] > y) !== (r[j][1] > y)
			&& x < (r[j][0] - r[i][0]) * (y - r[i][1]) / (r[j][1] - r[i][1]) + r[i][0]) { inside = !inside; }
	}
	return inside;
}

// 압출 건물 렌더 — GBA(GlobalBuildingAtlas) 전용 job(2026-09-30). v3 pbf 의 옛 "building" kind
// 블록(processTile 안에 있었다)을 로직 그대로 옮겼다 — 바뀐 것은 다른 fetch(fetchBuildingTile,
// 다른 호스트·다른 타일셋)·다른 레이어명(복수 "buildings", v3 는 단수)·소스 라이선스 필터뿐이다.
// height 필드는 이미 m 단위 소수 1자리라 buildingHeight() 는 무수정(1순위 parseFloat 가 그대로 먹는다).
// **거리 필터는 바운딩 박스로**(경계에 걸친 건물이 몸통은 안쪽인데 탈락하는 것 방지, 계측 16~27개/area).
function processBuildingTile(buf, tileX, tileY, zoom, buildingFilter, src) {
	let deferred = 0;
	let budgetDeferred = 0;		// 예산 소진으로 보류한 수 — 카메라와 무관한 사유라 다음 요청에 바로 이어 받는다
	let items = [];
	let tile = new VectorTile(new Pbf(buf));
	let tileKey = src.ns + zoom + "/" + tileX + "/" + tileY;	// fetchBuildingTile/roofIdx 와 같은 네임스페이스
	let layer = tile.layers[src.layer];	// GBA 는 복수 "buildings", v3 는 단수 "building"(헷갈리지 말 것)
	if (layer == null) { return { items: items, deferred: 0 }; }
	let layerFeatures = getLayerFeatures(tileKey, src.layer, layer);
	// roofIdx 프리스캔(processTile)이 같은 타일을 먼저 봤으면 tileMedianHeight 는 그때 이미 채워졌다
	// (같은 재료 — 다시 구해도 값은 같다. 두 job 순서가 어느 쪽이 먼저여도 안전하도록 여기서도 구한다).
	try { tileMedianHeight = computeTileMedianHeight(layerFeatures); } catch (e) {}
	// 소스 라이선스 필터(배포 전 결정 대기, 2026-09-30 자리만) — ?bldgsrc=odbl 이면 osm/ms 만 남긴다.
	// v3 에는 source 속성이 없다 — OSM 소스에 걸면 전부 탈락하므로 GBA 에만 건다.
	let srcFilter = (src.name === "gba" && cfg.BUILDING_SRC_ODBL_ONLY) ? new Set(cfg.BUILDING_SRC_ODBL || []) : null;
	for (let i = 0; i < layerFeatures.length; i++) {
		let feature = layerFeatures[i];
		bldStat.tried++;
		if (buildingBudget <= 0) { bldStat.budget++; deferred++; budgetDeferred++; continue; }	// area 예산 소진
		let bProps = feature.properties;
		if (srcFilter != null && !srcFilter.has(bProps.source)) { bldStat.filter++; continue; }	// 카메라 무관 사유 — deferred 아님
		let g = feature.loadGeometry();
		if (!g || g.length === 0) { continue; }
		// iyeti78_260930 **GBA pbf 는 feature id 를 안 채운다** — TileJSON 설명문에 "no feature ids" 라고
		// 적혀 있다. `feature.id` 를 쓰면 전부 undefined 라 한 채가 seen 에 들어가는 순간 **그 뒤 모든 건물이** 
		// 중복으로 버려진다(실측: 전 세계에서 1채만 렌더). housenumber(아래)가 같은 사유로 이미 타일 좌표를 쓴다.
		// v3(OSM) 는 id 가 있다 — 그걸 써야 타일 경계에 걸친 같은 건물이 두 번 서지 않는다(옛 동작).
		let id = (feature.id != null) ? "bld_" + feature.id : "bld_" + zoom + "_" + tileX + "_" + tileY + "_" + i;
		if (seen.has(id)) { bldStat.dup++; continue; }
		// 외곽 링만(구멍은 반대 winding → 제외). 멀티폴리곤은 외곽이 여러 개 → 각각 별개 폴리곤으로.
		let sign0 = ringArea(g[0]) >= 0 ? 1 : -1;
		let rings = [];
		let fx0 = Infinity, fy0 = Infinity, fx1 = -Infinity, fy1 = -Infinity;	// 피처 전체 박스
		for (let ring of g) {
			if (ring.length < 3) { bldStat.small++; continue; }
			if ((ringArea(ring) >= 0 ? 1 : -1) !== sign0) { bldStat.hole++; continue; }	// 구멍 스킵
			let r = [];
			let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
			for (let p of ring) {
				let ll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, p.x, p.y);
				r.push([ll[0], ll[1]]);
				if (ll[0] < minLon) { minLon = ll[0]; } if (ll[0] > maxLon) { maxLon = ll[0]; }
				if (ll[1] < minLat) { minLat = ll[1]; } if (ll[1] > maxLat) { maxLat = ll[1]; }
			}
			// 비정상 초대형 footprint(자기교차/클립 아티팩트) 스킵
			let spanM = Math.max((maxLon - minLon) * 111320 * Math.cos(minLat * Math.PI / 180), (maxLat - minLat) * 111320);
			if (spanM > cfg.BUILDING_MAX_SPAN) { bldStat.span++; continue; }
			// winding 통일(경위도 기준 부호 양수=CCW) → 소스별 감김방향 차이로 압출 면방향이 뒤집히는 것 방지.
			let a2 = 0;
			for (let i2 = 0, j2 = r.length - 1; i2 < r.length; j2 = i2++) { a2 += r[j2][0] * r[i2][1] - r[i2][0] * r[j2][1]; }
			if (a2 < 0) { r.reverse(); }
			if (minLon < fx0) { fx0 = minLon; } if (maxLon > fx1) { fx1 = maxLon; }
			if (minLat < fy0) { fy0 = minLat; } if (maxLat > fy1) { fy1 = maxLat; }
			rings.push(r);
		}
		if (rings.length === 0) { continue; }
		if (buildingFilter != null
			&& (fx1 < buildingFilter.minx || fx0 > buildingFilter.maxx
				|| fy1 < buildingFilter.miny || fy0 > buildingFilter.maxy)) {
			bldStat.filter++; deferred++; continue;
		}
		seen.add(id);
		bldStat.added++;
		// 카테고리 — GBA 에는 class/type/building 태그가 없어 항상 null(OTHER). item.cat 은 이제
		// 색에 안 쓰이는 선택 추출용 메타(2026-09-18 규모색 전환, overlay.js 주석)라 회귀 없음.
		let cat = null;
		if (BLD_CATEGORY) {
			if (!bldPropsLogged) {
				bldPropsLogged = true;
				console.log("[poi] GBA building 피처 속성 예:", JSON.stringify(bProps));	// 필드 실측(1회) — height/source 확인용
			}
			cat = BLD_TAG_CAT[bProps.class || bProps.type || bProps.building] || null;
			if (cat != null) { bldStat.cat++; }
		}
		items.push({
			building: true, id: id, rings: rings, height: buildingHeight(bProps),
			cat: cat || undefined,
			colour: bProps.colour || undefined,	// GBA 필드에 없음 — 항상 undefined, 메인 기본(규모색)으로 폴백
			tile: zoom + "/" + tileX + "/" + tileY	// **prefix 없음** — tileCamView()/buildingBatchTiles 가 "z/x/y" 표준 슬리피 좌표를 기대(overlay.js)
		});
		buildingBudget--;
	}
	return { items: items, deferred: deferred, budgetDeferred: budgetDeferred };
}

// wantRoofIdx: 2026-09-07 POI 워커 분리 — 예전엔 "kinds 에 poi 와 building 이 둘 다 있으면"으로
// 안에서 판정했다(같은 워커가 poi/building/housenumber 를 전부 처리하던 시절엔 그걸로 충분했다).
// 워커를 갈라 hn_ 전용 워커가 "housenumber" 단일 kind 만 받는 지금은 그 조건이 항상 거짓이 되어
// 지붕 인덱스를 못 만든다 — 그래서 loadBuilding 여부를 **호출자가 직접** 넘긴다(handleArea 참고).
// bldBuf: 2026-09-30 GBA 전환 — 압출 건물이 v3(같은 pbf 의 "building" 레이어)에서 GlobalBuildingAtlas
// (다른 호스트·다른 타일셋, 레이어명 복수 "buildings")로 옮겨가며 **POI 지붕 인덱스의 재료도 같이
// 옮겨야 한다**(GBA fetch, handleArea 가 wantRoofIdx 인 job 에 한해 미리 받아 넘긴다). null 이면
// 아직 못 받았거나(재파싱 때 다시 옴) building 로딩이 꺼진 경우 — 지붕 없이(hroof=0) 그대로 둔다.
function processTile(buf, tileX, tileY, zoom, kinds, poiFilter, placeCenter, camAlt, roadCenter, buildingFilter, wantRoofIdx, bldBuf) {
	let deferred = 0;
	let tile = new VectorTile(new Pbf(buf));
	let tileKey = zoom + "/" + tileX + "/" + tileY;	// handleArea 의 tkey 와 동일 — 파싱 캐시 키
	let items = [];
	let transfer = [];
	let outside = (rect, ll) => rect != null && (ll[0] < rect.minx || ll[0] > rect.maxx || ll[1] < rect.miny || ll[1] > rect.maxy);

	// 건물 카테고리용 POI 프리스캔 — 같은 타일 pbf 의 poi 레이어(요청 kind 와 무관하게 존재)에서
	// 카테고리가 갈리는 POI 만 타일 좌표로 모아 둔다. 건물 footprint 포함 판정(공간조인)에 쓴다.
	let bldPois = null, bldPoisExtent = 4096;
	// 2026-08-12 "OSM 에 등록된 카테고리만" 지시 — POI 공간조인·이름 추론은 끄고 태그만 쓴다
	// (이미 false 라 죽어 있던 블록인데, 2026-09-30 GBA 분리로 `kinds.indexOf("building")` 조건까지
	// 항상 거짓이 된다 — kinds 는 이제 이 값을 절대 안 갖는다. 되살릴 일이 있으면 그 전에
	// bldPois 도 GBA 소스를 봐야 한다는 것부터 다시 설계할 것.)
	const BLD_POI_JOIN = false;
	if (BLD_POI_JOIN && BLD_CATEGORY && kinds.indexOf("building") !== -1 && tile.layers.poi != null) {
		bldPois = [];
		let pl = tile.layers.poi;
		bldPoisExtent = pl.extent || 4096;
		for (let i = 0; i < pl.length; i++) {
			let f = pl.feature(i);
			// subclass 가 있으면 우선(없으면 class) — hasOwnProperty 로 "표에 있는데 값이 null"
			// (의원·약국 = 명시적 제외)과 "표에 없음"(class 로 폴백)을 구분한다.
			let cat;
			let sub = f.properties.subclass;
			if (sub != null && Object.prototype.hasOwnProperty.call(BLD_POI_SUB_CAT, sub)) {
				cat = BLD_POI_SUB_CAT[sub];
			} else {
				cat = BLD_POI_CAT[f.properties.class]
					|| bldCatFromName(f.properties["name:ko"] || f.properties.name);
			}
			if (cat == null) { continue; }
			let p0 = f.loadGeometry()[0][0];
			bldPois.push({ x: p0.x, y: p0.y, cat: cat });
		}
	}

	// **POI 지붕 인덱스 (2026-08-28, 2026-09-30 GBA 로 소스 교체).** "POI 자리에 건물이 있으면
	// 상점이 아니면 건물 위에" — 건물 외곽 링을 lon/lat 로 풀어 bbox 와 함께 모아 두고, poi 분기가
	// 점-내-다각형으로 지붕 높이(roof)를 찾는다. **건물이 GBA(다른 호스트·다른 타일셋, 레이어명
	// 복수 "buildings")로 옮겨가며 이 타일(bldBuf)도 handleArea 가 별도로 fetch 해 넘긴 것** —
	// 같은 pbf 안의 "building" 레이어가 아니다(v3 는 더 이상 안 쓴다). bldBuf 가 아직 없으면
	// (네트워크 미도착) 지붕 없이 진행 — deferred 가 아니라 그냥 hroof=0, 다음 재파싱에 채워진다.
	let roofIdx = null;
	let roofSrc = bldSrc || buildingSourceFor("osm");
	let roofBuf = bldBuf || (roofSrc.name === "osm" ? buf : null);	// OSM = 같은 v3 타일의 "building"
	if (wantRoofIdx && roofBuf != null) {
		let bldTileKey = roofSrc.ns + zoom + "/" + tileX + "/" + tileY;	// fetchBuildingTile 과 같은 네임스페이스
		let btile = new VectorTile(new Pbf(roofBuf));
		let bl = btile.layers[roofSrc.layer];
		if (bl != null) {
			roofIdx = [];
			// building 레이어 디코드는 poi 요청에 "building" 이 kinds 에 없어도 필요하다(지붕 판정) —
			// 캐시 키는 tileKey(GBA 네임스페이스)+kind 이므로, 건물 렌더 job(processBuildingTile)이
			// 같은 타일을 나중에(또는 먼저) 처리해도 여기서 이미 만든 캐시를 그대로 재사용한다.
			let blFeatures = getLayerFeatures(bldTileKey, roofSrc.layer, bl);
			try { tileMedianHeight = computeTileMedianHeight(blFeatures); } catch (e) {}	// buildingHeight 폴백 재료
			for (let bi = 0; bi < blFeatures.length; bi++) {
				let f = blFeatures[bi];
				let g = f.loadGeometry();
				if (!g || g.length === 0) { continue; }
				let h = buildingHeight(f.properties);
				if (!(h > 0)) { continue; }
				let sign0 = ringArea(g[0]) >= 0 ? 1 : -1;
				for (let ring of g) {
					if (ring.length < 3) { continue; }
					if ((ringArea(ring) >= 0 ? 1 : -1) !== sign0) { continue; }	// 구멍 링 제외
					let r = [];
					let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
					for (let pt of ring) {
						let ll2 = tileLocalToLonLat(tileX, tileY, zoom, f.extent, pt.x, pt.y);
						r.push(ll2);
						if (ll2[0] < x0) { x0 = ll2[0]; } if (ll2[0] > x1) { x1 = ll2[0]; }
						if (ll2[1] < y0) { y0 = ll2[1]; } if (ll2[1] > y1) { y1 = ll2[1]; }
					}
					roofIdx.push({ r: r, x0: x0, y0: y0, x1: x1, y1: y1, h: h });
				}
			}
		}
	}

	// **건물번호(housenumber) — 완전히 내려갔을 때만(2026-08-31).** poi 로딩이 켜진 타일에서
	// 같은 pbf 의 housenumber 레이어를 함께 판다. 고도·거리는 카메라 종속(일시) 사유라 deferred 로
	// 남긴다 — 내려오거나 가까워지면 areaSignature 가 바뀌어 재파싱된다. far 가 짧아(HN_FAR)
	// 엔진 컬링이 화면 밀도를 잡고, 축출(evictFarLabels)도 같은 far 를 쓴다.
	// **게이트를 "poi" 에서 "housenumber" 로(2026-09-07)** — hn_ 전용 워커는 poi 를 아예 안 받으므로
	// (실제 poi 라벨은 안 만든다) "poi" 로 판정하면 워커 분리 후 hn_ 이 통째로 0 이 된다.
	// handleArea 가 loadHouse 일 때만 이 pseudo-kind 를 kindsByZoom 에 넣는다 — loadHouse 는
	// 지명 마스터(showPlace) AND 건물번호 칩(showHouse)이다(overlay.js houseActive 참고).
	if (kinds.indexOf("housenumber") !== -1 && tile.layers.housenumber != null && cfg.HN_FAR) {
		let hl = tile.layers.housenumber;
		hnStat.tiles++;
		if (camAlt && camAlt > (cfg.HN_MAX_ALT || 400)) { hnStat.high++; deferred++; }		// 아직 높다 — 통째로 보류(1건만 세면 충분)
		else {
			let hlFeatures = getLayerFeatures(tileKey, "housenumber", hl);
			for (let hi = 0; hi < hlFeatures.length; hi++) {
				let f = hlFeatures[hi];
				let t = f.properties.housenumber;
				if (!t) { continue; }
				t = String(t);
				let ci = t.indexOf(",");
				if (ci > 0) { t = t.slice(0, ci); }		// "160, 팔레스빌딩 205호" → "160"
				if (t.length > 16) { t = t.slice(0, 16); }
				t = t.trim();
				if (!t) { continue; }
				let id = "hn_" + zoom + "_" + tileX + "_" + tileY + "_" + hi;	// feature.id 가 없을 수 있어 타일 좌표로
				if (seen.has(id)) { continue; }
				hnStat.tried++;
				let g0 = f.loadGeometry()[0][0];
				let ll = tileLocalToLonLat(tileX, tileY, zoom, f.extent, g0.x, g0.y);
				if (roadCenter && groundDist(roadCenter.lon, roadCenter.lat, ll[0], ll[1]) > cfg.HN_FAR * 1.5) { hnStat.far++; deferred++; continue; }
				// 건물 위에 띄운다(사용자 지시) — POI 지붕과 같은 roofIdx 판정(건물 로딩이 켜져 있을 때만 존재)
				let hroof = 0;
				if (roofIdx != null && roofIdx.length > 0) {
					for (let ri3 = 0; ri3 < roofIdx.length; ri3++) {
						let B = roofIdx[ri3];
						if (ll[0] < B.x0 || ll[0] > B.x1 || ll[1] < B.y0 || ll[1] > B.y1) { continue; }
						if (B.h > hroof && pointInRingLL(ll[0], ll[1], B.r)) { hroof = B.h; }
					}
				}
				let img = buildHouseImage(t);
				seen.add(id);
				hnStat.made++;
				items.push({ id: id, lon: ll[0], lat: ll[1], near: 1, far: cfg.HN_FAR, roof: hroof > 0 ? Math.round(hroof * 10) / 10 : undefined, w: img.width, h: img.height, buf: img.data.buffer });
				transfer.push(img.data.buffer);
			}
		}
	}

	for (let kind of kinds) {
		// "housenumber" 는 위에서 이미 전용 블록으로 처리한 **pseudo-kind** 다(2026-09-07 워커 분리) —
		// 여기로 흘려보내면 `tile.layers.housenumber` 가 아래 else(일반 poi 취급) 로 떨어져 번지수
		// 피처를 POI 로 오인해 badge 를 굽는다(이름 없는 피처가 대부분이라 조용히 대부분 스킵되긴
		// 하지만, 남는 것들이 "poi_<id>" 네임스페이스를 오염시킨다 — 반드시 건너뛸 것).
		if (kind === "housenumber") { continue; }
		let layer = tile.layers[kind];
		if (layer == null) {
			continue;
		}
		// 이 레이어의 피처 디코드(속성+geometry) — 타일+kind 캐시.
		let layerFeatures = getLayerFeatures(tileKey, kind, layer);
		// kind 는 여기서 절대 "building" 이 아니다(2026-09-30 GBA 분리, 위 주석) — tileMedianHeight
		// 는 roofIdx 블록이 bldBuf 로부터 이미 채워 뒀으면 그 값을 그대로 두고 건드리지 않는다.

		// **poi 는 rank(중요도, 작을수록 중요) 순으로 순회한다(2026-09-01).** 밀집 제거(셀 점유)가
		// 선착순이라 파일 순서대로면 사소한 매장이 병원·학교 자리를 선점한다 — rank 가 우선권을 갖게.
		let order = null;
		if (kind === "poi" && layerFeatures.length > 1) {
			order = new Array(layerFeatures.length);
			let rk = new Array(layerFeatures.length);
			for (let oi = 0; oi < layerFeatures.length; oi++) {
				order[oi] = oi;
				let pr = layerFeatures[oi].properties;
				let rv = Number(pr.rank);
				rk[oi] = isFinite(rv) ? rv : 9999;
				// **대중교통 스타일에서는 역·출구가 먼저 자리를 잡는다.** 밀집 제거가 선착순이라
				// 그냥 두면 주변 매장이 출구 자리를 선점한다(실측: 타일에 출구 91개인데 화면 13개).
				// 역이 출구보다 먼저다 — 역 이름이 있어야 출구 번호가 뜻을 갖는다.
				// **rank 는 넉넉히 앞세운다**(실기 2회) — 타일 rank 는 1~9999 라 이 폭이면
				// 어떤 POI 보다도 먼저 순회한다.
				if (transitLabel && pr.class === "railway") { rk[oi] -= 1000000; }
				else if (transitLabel && pr.class === "entrance") { rk[oi] -= 500000; }
			}
			order.sort(function (a, b) { return rk[a] - rk[b]; });
		}
		for (let i = 0; i < layerFeatures.length; i++) {
			let feature = layerFeatures[order ? order[i] : i];

			// **건물(kind==="building")은 2026-09-30 이후 여기 안 온다** — GBA 로 소스가 옮겨가며
			// 별도 job(processBuildingTile, handleArea 가 GBA 타일로 직접 부른다)으로 완전히
			// 분리했다(같은 자리에 v3+GBA 발자국을 겹쳐 그리면 Z-파이팅). kindsByZoom 이 "building"을
			// 더 이상 push 하지 않으므로 이 kind 값 자체가 안 들어온다 — 아래는 그 근거만 남긴다.

			let name = feature.properties["name:ko"] || feature.properties.name;
			if (!name) {
				continue;
			}
			let cls = feature.properties.class;

			if (kind === "transportation_name") {
				let far = cfg.ROAD_CLASS_FAR[cls];
				if (far == null) { continue; }	// 대상 등급 아님
				// 「…길」은 등급과 무관하게 POI 거리로 자른다(overlay.js ROAD_GIL_FAR 주석 참고).
				// RegExp 는 구조화 복제로 그대로 넘어온다(ROAD_STRUCT_PATTERNS 와 같은 방식).
				if (cfg.ROAD_GIL_RE && cfg.ROAD_GIL_RE.test(name)) { far = Math.min(far, cfg.ROAD_GIL_FAR); }
				// 「…로」도 같은 규칙(대로는 제외 — /로$/ 가 "…대로"까지 잡는다). overlay.js ROAD_RO_FAR 주석 참고.
				else if (cfg.ROAD_RO_RE && cfg.ROAD_RO_RE.test(name)
					&& !(cfg.ROAD_DAERO_RE && cfg.ROAD_DAERO_RE.test(name))) { far = Math.min(far, cfg.ROAD_RO_FAR); }
				// **범례 칩 필터(2026-09-08)** — 도로명은 축이 둘이다: 등급(cls, 고속/국도/그 외)과
				// 구조물(struct, 이름 패턴 — 고가/지하/터널). brunnel 필드가 이 소스레이어에 없어(위
				// roadStruct 주석 참고) 이름으로 판별하는 것이라 등급과 축이 다르다 — 국도가 고가일 수도
				// 있다. **AND 판정**: 두 축 중 하나라도 꺼지면 이 도로는(번호 방패까지) 통째로 만들지
				// 않는다(overlay.js ROAD_CLASS_LEGEND_GROUPS/ROAD_STRUCT_LEGEND_GROUPS 주석 참고).
				let struct = roadStruct(name);
				if (excludeRoadClassSet.has(cls) || (struct && excludeRoadStructSet.has(struct))) { continue; }
				// ── 도로 번호 방패(2026-08-31 v2) — 이름 반복과 독립된 자체 시리즈 ──────────
				// 국도·고속도로 방패는 멀리서도 보여야 한다(실기 요구). v1(반복 자리 교대)은 대로일수록
				// 방패가 구조적으로 안 생겼다: 대로는 낮은 줌(z6~11) 도막이 이름 dedup 을 먼저 소비해
				// 반복 루프(z13+)에 못 들어간다(실측 종각 화면: 종로 반복 0 — 골목만 반복됨). 그래서
				// **이름 dedup 밖에서 모든 줌·모든 도막**을 돌고, dedup 은 노선키(network|ref) 격자로 한다.
				// far 는 등급이 아니라 노선 종류(cfg.SHIELD_FAR): 고속도로·AH 300km / 국도 120km / 그 외 30km.
				// 간격은 이름 반복과 같은 화면 종속(AGL×0.2)이되 상한만 SHIELD_GAP_MAX(50km).
				// 이름 라벨과의 자리 충돌은 양방향 격자로 막는다: 방패는 rd_ 격자를 검사하고, 선 자리에
				// rd_ 키도 등록해 이후 이름 반복이 그 셀 3×3 을 피하게 한다.
				let ref1 = feature.properties.route_1_ref;
				if (ref1 != null && String(ref1).length <= 6 && cfg.SHIELD_FAR && camAlt && roadCenter != null) {
					let net1 = String(feature.properties.route_1_network || "");
					let sk = net1 === "KR:expressway" ? "expressway"
						: net1.indexOf("KR:national") === 0 ? "national"
						: net1.indexOf("KR:local") === 0 ? "local"
						: net1.indexOf("AsianHighway") === 0 ? "ah" : "city";	// KR:11:expressway(도시고속) 포함 — 의도
					let sFar = cfg.SHIELD_FAR[sk];
					if (sFar && !(camAlt > sFar * 1.1)) {
						let sReach = Math.min(sFar, camAlt * 3);	// 생성·표시 반경 — 화면 규모(AGL×3)에 묶는다
						let sc = cfg.SHIELD_COLORS[sk];
						let shield = { ref: String(ref1), bg: feature.properties.route_1_colour || sc[0], fg: sc[1], sk: sk };
						let nk = sk + "|" + shield.ref;	// 모양|번호 단위 — network 문자열 변형(KR:expressway/KR:41:...)이 키를 갈라 같은 번호가 나란히 서는 것 방지
						// 최소 간격 = AGL×SHIELD_GAP_K(실거리 검사 — shieldPos 주석 참고), 클램프 [MIN, MAX].
						let gapS = Math.round(camAlt * (cfg.SHIELD_GAP_K || 1.5) / 50) * 50;
						gapS = Math.max(cfg.SHIELD_GAP_MIN || 2000, Math.min(cfg.SHIELD_GAP_MAX || 50000, gapS));
						let sArr = shieldPos.get(nk);
						if (sArr == null) { sArr = []; shieldPos.set(nk, sArr); }
						let gsRd = ((cfg.ROAD_REPEAT && cfg.ROAD_REPEAT.grid) || 150) / 111320;	// 이름 반복 격자(별도)
						// **타일당 노선 1개**(실기 "한 타일에 두 번 안 나오게") — 스페이싱 루프 대신 이 타일에서
						// 그 노선의 대표점(가장 긴 도막의 중간점) 하나만 시도한다. 같은 타일에 같은 ref 의
						// feature 가 여럿이면 첫 성공이 타일 키(shT_)를 점유한다(실패 도막은 점유하지 않는다 —
						// farcut 된 도막 뒤의 도막이 성공할 수 있다).
						// 대표점 = 도막 정점을 걸으며 "화면 반경(sReach) 안 + 격자 비점유"인 첫 지점, feature 당
						// 1개(성공 즉시 종료). 근접 중복은 노선키 격자(셀=간격/2, 3×3)가 막는다.
						// **타일 키(shT_)로 '타일당 1개'를 강제했다가 뺐다** — 전국 노선은 z6 광역 타일 하나에 다
						// 들어 있어, 서울에서 그 타일 방패를 소진하면 세종으로 이동해도 재처리가 tKey 에 막혀
						// 방패가 영영 안 생겼다(실측: 30km 직행 154 / 종각 경유 0). 격자 간격이 AGL 종속이라
						// "같은 번호 다닥다닥"은 격자만으로 이미 안 생긴다.
						let sPlaced = false, sFarCut = false;
						for (let sline of feature.loadGeometry()) {
							if (sPlaced) { break; }
							for (let sj = 0; sj < sline.length; sj++) {
								let sll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, sline[sj].x, sline[sj].y);
								if (groundDist(roadCenter.lon, roadCenter.lat, sll[0], sll[1]) > sReach * tiltFactor) { sFarCut = true; continue; }
								let staken = false;
								for (let k = 0; k < sArr.length; k++) {
									if (groundDist(sArr[k][0], sArr[k][1], sll[0], sll[1]) < gapS) { staken = true; break; }
								}
								let rcx = Math.round(sll[0] / gsRd), rcy = Math.round(sll[1] / gsRd);
								for (let sdi = -1; sdi <= 1 && !staken; sdi++) {
									for (let sdj = -1; sdj <= 1; sdj++) {
										if (seen.has("rdg_" + name + "@" + (rcx + sdi) + ":" + (rcy + sdj))) { staken = true; break; }
									}
								}
								if (staken) { continue; }
								if (sArr.length < 500) { sArr.push([sll[0], sll[1]]); }
								seen.add("rdg_" + name + "@" + rcx + ":" + rcy);	// 이름 반복이 이 150m 셀을 피하게
								items.push({ road: true, id: "sh_" + nk + "@" + sll[0].toFixed(4) + ":" + sll[1].toFixed(4), lon: sll[0], lat: sll[1],
									lon2: sll[0], lat2: sll[1], near: 1, far: sReach, roadName: shield.ref, shield: shield,
									cls: cls, struct: struct });	// 범례 칩 축출용(2026-09-08) — road_/rd_ 와 같은 규칙
								sPlaced = true; break;
							}
						}
						if (!sPlaced && sFarCut) { deferred++; }	// 반경 밖으로만 잘렸으면 조건 변화 때 재시도
					}
				}
				let id = "road_" + name;	// 이름으로 중복 제거(긴 도로가 여러 타일/줌에 걸쳐 있어도 1회)
				if (seen.has(id)) { continue; }
				let mid = roadMidpoint(feature);
				if (mid == null) { continue; }
				let ll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, mid.x, mid.y);
				// 등급별 지면거리 필터: 카메라 중심에서 far 안의 도로만(상위 등급일수록 멀리까지).
				// 눕히면(tiltFactor<1) 더 좁게 — 지평선 방향으로 수백 km 의 도로명을 만들지 않는다.
				// iyeti78_260803 고도 게이트 — far 가 고도에 못 미치면 3D 거리상 표시 불가(지명·POI 와 동일)
				if (camAlt && camAlt > far * 1.1) { deferred++; continue; }
				if (roadCenter != null && groundDist(roadCenter.lon, roadCenter.lat, ll[0], ll[1]) > far * tiltFactor) { deferred++; continue; }
				seen.add(id);
				// 중간점 + 방향샘플점(중간점에서 도로 방향으로 조금 이동)의 lon/lat 두 개 전송
				let eps = feature.extent * 0.02;
				let ll2 = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, mid.x + mid.dx * eps, mid.y + mid.dy * eps);
				// 고가/지하차도/터널은 등급색 대신 구조물색으로 칠해 구분한다(판별 근거는 overlay.js의
				// ROAD_STRUCT_PATTERNS 주석 참고 — 이 소스레이어엔 brunnel 필드가 없어 이름으로 본다).
				// (struct 는 위 범례 칩 필터에서 이미 계산해 뒀다 — 재계산하지 않는다.)
				// 벡터지도(labelDark)에서는 진한 짝 테이블을 쓴다 — 밝은 배경에서 밝은 색은 묻힌다.
				let structTable = labelDark ? cfg.ROAD_STRUCT_COLOR_DARK : cfg.ROAD_STRUCT_COLOR;
				let classTable = labelDark ? cfg.ROAD_CLASS_COLOR_DARK : cfg.ROAD_CLASS_COLOR;
				let fallback = labelDark ? cfg.ROAD_DEFAULT_COLOR_DARK : cfg.ROAD_DEFAULT_COLOR;
				let color = (struct && structTable[struct]) || classTable[cls] || fallback;
				// mono(고대비 흑백 스타일): 등급색이 배경에 전멸하므로 목탄 단일색으로 통일
				if (labelTheme === "mono") { color = cfg.ROAD_MONO_COLOR; }
				// 도로 라벨 비트맵은 메인 스레드가 굽는다(setLineAlign 과 함께) — 표기 모드 결과만 넘긴다.
				// id/구조물 판별은 **원래 이름(name)** 으로 한다: 모드가 바뀌어도 중복 제거와
				// 고가·터널 판정이 흔들리면 안 된다(패턴이 한국어라 외국어 표기에서는 안 잡힌다).
				let rn = pickName(feature.properties);
				items.push({ road: true, id: id, lon: ll[0], lat: ll[1], lon2: ll2[0], lat2: ll2[1], near: 1, far: far,
					roadName: rn.main || name, roadSub: rn.sub, color: color, struct: struct,
					cls: cls });	// 범례 칩 축출용(2026-09-08) — main 이 poiLive 에 저장해 두고 끌 때 대상 id를 고른다
				// **반복 표기(2026-08-31, 2026-09-02 재조정)** — z13/z14 소스에서만, 그리고
				// **마지막 레벨(AGL ≤ ROAD_REPEAT.maxAlt)에서만** 만든다. 그 위에서는 위의 중간점
				// 라벨 하나로 끝난다 — 광역에서 같은 이름이 줄지어 서면 화면이 조잡해진다(실기).
				// 간격은 화면 지상폭과 같은 자릿수(AGL × k)라 한 화면에 하나가 원칙이고, 옆으로
				// 옮겨 그것이 화면을 벗어날 즈음 양쪽에서 다음 라벨이 든다.
				let gapM = 0;
				if (zoom >= 13 && cfg.ROAD_REPEAT && camAlt &&
					camAlt <= (cfg.ROAD_REPEAT.maxAlt || Infinity)) {
					gapM = Math.round(camAlt * cfg.ROAD_REPEAT.k / 50) * 50;
					gapM = Math.max(cfg.ROAD_REPEAT.min, Math.min(cfg.ROAD_REPEAT.max, gapM));
				}
				// **중간점 라벨을 반복 격자에 등록한다(2026-08-31).** 중간점(road_)과 반복(rd_)이 별개면
				// 반 간격 위상의 반복이 중간점 양쪽에 대칭으로 서서 1·3·5개 홀수 뭉치 + 부등간격이 된다
				// (실기 "1개 3개 5개 이런 식"). 중간점이 선 칸을 반복이 건너뛰어 한 등간격 시리즈가 된다.
				if (gapM && cfg.ROAD_REPEAT.grid) {
					let gs0 = cfg.ROAD_REPEAT.grid / 111320;
					seen.add("rdg_" + name + "@" + Math.round(ll[0] / gs0) + ":" + Math.round(ll[1] / gs0));
					let rArr0 = roadPos.get(name);
					if (rArr0 == null) { rArr0 = []; roadPos.set(name, rArr0); }
					if (rArr0.length < 500) { rArr0.push([ll[0], ll[1]]); }
				}
				if (gapM && roadCenter != null) {
					let midLat0 = ll[1] * Math.PI / 180;
					let tileM = 360 / Math.pow(2, zoom) / feature.extent * 111320 * Math.cos(midLat0);	// 타일단위 1 = 몇 m
					let gapT = gapM / Math.max(1e-9, tileM);		// 간격(타일 단위)
					let gs = (cfg.ROAD_REPEAT.grid || 150) / 111320;	// 고정 격자(도 단위) — 간격과 분리
					let rPlaced = 0;	// 이 도막(feature)에 놓인 반복 라벨 수 — 아래 "도막당 최소 1개 보장"이 본다
					for (let line of feature.loadGeometry()) {
						if (line.length < 2) { continue; }
						// **반 간격에서 시작한다.** 시작점 기준 위상(next=gapT)이면 타일 절단으로 간격보다
						// 짧아진 도막에 라벨이 하나도 안 붙어, 도로의 한쪽 방향만 반복되는 것처럼 보인다
						// (실기: "+방향으로만 반복"). 반 간격 시작이면 길이 ≥ 간격/2 인 도막마다 최소 1개.
						let acc = 0, next = gapT / 2;
						for (let j = 1; j < line.length; j++) {
							let dx = line[j].x - line[j - 1].x, dy = line[j].y - line[j - 1].y;
							let d = Math.hypot(dx, dy);
							while (d > 0 && acc + d >= next) {
								let tt = (next - acc) / d;
								let px = line[j - 1].x + dx * tt, py = line[j - 1].y + dy * tt;
								next += gapT;
								let pll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, px, py);
								// **검사는 3×3 이웃, 등록은 자기 칸**(봉우리 dedup 과 같은 규칙). 자기 칸만 보면
								// 격자 경계 양쪽·상하행 분리 도막의 두 점이 이웃 칸으로 나란히 살아남아
								// "연속으로 2개"가 붙는다(실기 유엔평화로41번길). 최소 간격 = 격자(150m) 보장.
								let cx0 = Math.round(pll[0] / gs), cy0 = Math.round(pll[1] / gs);
								let nearTaken = false;
								// **실거리 검사(2026-09-01)** — 간격(gapM)은 AGL 종속인데 150m 고정 격자는 저고도에서
								// 깐 라벨을 고고도에서 못 거른다(방패 shieldPos 주석 참고). 격자는 150m 시각 하한만 맡는다.
								let rArr = roadPos.get(name);
								if (rArr) {
									for (let k = 0; k < rArr.length; k++) {
										if (groundDist(rArr[k][0], rArr[k][1], pll[0], pll[1]) < gapM) { nearTaken = true; break; }
									}
								}
								for (let di = -1; di <= 1 && !nearTaken; di++) {
									for (let dj = -1; dj <= 1; dj++) {
										if (seen.has("rdg_" + name + "@" + (cx0 + di) + ":" + (cy0 + dj))) { nearTaken = true; break; }
									}
								}
								if (nearTaken) { continue; }
								if (groundDist(roadCenter.lon, roadCenter.lat, pll[0], pll[1]) > cfg.ROAD_REPEAT_FAR * tiltFactor) { deferred++; continue; }
								let plen = Math.hypot(dx, dy) || 1;
								let pll2 = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, px + dx / plen * eps, py + dy / plen * eps);
								seen.add("rdg_" + name + "@" + cx0 + ":" + cy0);
								if (rArr == null) { rArr = []; roadPos.set(name, rArr); }
								if (rArr.length < 500) { rArr.push([pll[0], pll[1]]); }
								items.push({ road: true, id: "rd_" + name + "@" + pll[0].toFixed(4) + ":" + pll[1].toFixed(4), lon: pll[0], lat: pll[1], lon2: pll2[0], lat2: pll2[1], near: 1,
									far: Math.min(far, cfg.ROAD_REPEAT_FAR), roadName: rn.main || name, roadSub: rn.sub, color: color, struct: struct, cls: cls });
								rPlaced++;
							}
							acc += d;
						}
					}
					// **도막당 최소 1개 보장(2026-09-01)** — 반 간격 위상 스페이싱은 짧은 골목(길이 < 간격/2)에
					// 라벨을 하나도 못 놓는다. 화면에 스트리트 라인이 있는데 번호가 안 보이면 안 된다(실기,
					// OSM 정합): 이 도막이 하나도 못 받았으면 도막 중간점에 하나를 시도한다. 같은 이름이
					// 간격/2 안에 이미 있으면 그걸로 충분하니 놓지 않는다(150m 격자 하한도 그대로).
					if (rPlaced === 0) {
						let gm = roadMidpoint(feature);
						if (gm != null) {
							let gll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, gm.x, gm.y);
							if (groundDist(roadCenter.lon, roadCenter.lat, gll[0], gll[1]) <= cfg.ROAD_REPEAT_FAR * tiltFactor) {
								let taken = false;
								let rArrG = roadPos.get(name);
								if (rArrG) {
									for (let k = 0; k < rArrG.length; k++) {
										if (groundDist(rArrG[k][0], rArrG[k][1], gll[0], gll[1]) < gapM / 2) { taken = true; break; }
									}
								}
								let gcx = Math.round(gll[0] / gs), gcy = Math.round(gll[1] / gs);
								for (let di = -1; di <= 1 && !taken; di++) {
									for (let dj = -1; dj <= 1; dj++) {
										if (seen.has("rdg_" + name + "@" + (gcx + di) + ":" + (gcy + dj))) { taken = true; break; }
									}
								}
								if (!taken) {
									let gll2 = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, gm.x + gm.dx * eps, gm.y + gm.dy * eps);
									seen.add("rdg_" + name + "@" + gcx + ":" + gcy);
									if (rArrG == null) { rArrG = []; roadPos.set(name, rArrG); }
									if (rArrG.length < 500) { rArrG.push([gll[0], gll[1]]); }
									items.push({ road: true, id: "rd_" + name + "@" + gll[0].toFixed(4) + ":" + gll[1].toFixed(4), lon: gll[0], lat: gll[1], lon2: gll2[0], lat2: gll2[1], near: 1,
										far: Math.min(far, cfg.ROAD_REPEAT_FAR), roadName: rn.main || name, roadSub: rn.sub, color: color, struct: struct, cls: cls });
								}
							}
						}
					}
				}
			} else if (kind === "water_name") {
				// ── 호수·만 이름(2026-09-01) — 물색, 강과 같은 성격(이름 dedup) ──────────
				let wfar = cfg.WATERNAME_CLASS_FAR[cls];
				if (wfar == null) { continue; }
				let id = "water_" + name;
				if (seen.has(id)) { continue; }
				if (camAlt && camAlt > wfar * 1.1) { deferred++; continue; }
				let g0 = feature.loadGeometry()[0][0];
				let wll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, g0.x, g0.y);
				if (placeCenter != null && groundDist(placeCenter.lon, placeCenter.lat, wll[0], wll[1]) > wfar * tiltFactor) { deferred++; continue; }
				let wn = pickName(feature.properties);
				let wRgb = labelDark ? cfg.RIVER_COLOR_DARK : cfg.RIVER_COLOR;
				let wimg = buildPlaceImage(wn.main || name, cfg.PLACE_DEFAULT_STYLE, wn.sub, wRgb, "river");
				seen.add(id);
				items.push({ id: id, lon: wll[0], lat: wll[1], near: 1, far: wfar, w: wimg.width, h: wimg.height, buf: wimg.data.buffer });
				transfer.push(wimg.data.buffer);
			} else if (kind === "park") {
				// ── 공원·보호구역 이름(2026-09-01) — 지금까지 park 는 음영 마스크로만 쓰고 이름은 버렸다 ──
				let kfar = cfg.PARK_CLASS_FAR[cls];
				if (kfar == null) { continue; }
				let id = "parkn_" + name;
				if (seen.has(id)) { continue; }
				if (camAlt && camAlt > kfar * 1.1) { deferred++; continue; }
				let pmid = roadMidpoint(feature);	// 폴리곤이라도 가장 긴 링의 중간점이면 무게중심 근사로 충분
				if (pmid == null) { continue; }
				let kll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, pmid.x, pmid.y);
				if (placeCenter != null && groundDist(placeCenter.lon, placeCenter.lat, kll[0], kll[1]) > kfar * tiltFactor) { deferred++; continue; }
				let kn2 = pickName(feature.properties);
				let kRgb = labelDark ? cfg.PARK_COLOR_DARK : cfg.PARK_COLOR;
				let kimg = buildPlaceImage(kn2.main || name, cfg.PLACE_DEFAULT_STYLE, kn2.sub, kRgb, "park");
				seen.add(id);
				items.push({ id: id, lon: kll[0], lat: kll[1], near: 1, far: kfar, w: kimg.width, h: kimg.height, buf: kimg.data.buffer });
				transfer.push(kimg.data.buffer);
			} else if (kind === "aerodrome_label") {
				// ── 공항(2026-09-01) — name + IATA 코드 2행 ─────────────────────
				// iyeti78_260929 **군용 비행장은 라벨을 만들지 않는다**(실기 지시).
				// 이 소스레이어에만 military 가 있다 — poi 레이어에는 없고(실측 13,724건 중 0),
				// landuse 에 89건 있으나 라벨로도 색으로도 쓰지 않아 화면에 안 나온다.
				//
				// **이 필터는 완전하지 않다.** 실측(한반도 z11 전역, aerodrome_label 145종):
				// military 54 · other 90 · international 1. `other` 90 안에 북창공군기지·
				// 진해공군기지·미림비행장 같은 군 시설이 섞여 있다 — planetiler(openmaptiles
				// 프로파일)가 OSM 에 `military=airfield` 태그가 붙은 것만 military 로 넣기 때문이다.
				// 태그가 없으면 other 로 떨어진다. 전부 빼려면 타일 생성 단계에서 선별 규칙을
				// 정해야 한다(이름 패턴 또는 OSM 원본 태그) — 여기서는 분류로 거르는 데까지만 한다.
				if (cls === "military") { continue; }
				// IATA 코드가 없는 소형 비행장·활공장(실측 "G 420 Airport")은 가까이서만.
				let iata = feature.properties.iata ? String(feature.properties.iata) : null;
				let afar = iata ? (cfg.AERO_FAR || 150000) : 30000;
				let id = "aero_" + name;
				if (seen.has(id)) { continue; }
				if (camAlt && camAlt > afar * 1.1) { deferred++; continue; }
				let ag = feature.loadGeometry()[0][0];
				let all2 = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, ag.x, ag.y);
				if (placeCenter != null && groundDist(placeCenter.lon, placeCenter.lat, all2[0], all2[1]) > afar * tiltFactor) { deferred++; continue; }
				let an = pickName(feature.properties);
				let aimg = buildPlaceImage(an.main || name, cfg.PLACE_DEFAULT_STYLE, an.sub || iata, null, "aero");
				seen.add(id);
				items.push({ id: id, lon: all2[0], lat: all2[1], near: 1, far: afar, w: aimg.width, h: aimg.height, buf: aimg.data.buffer });
				transfer.push(aimg.data.buffer);
			} else if (kind === "waterway") {
				// ── 강 이름 ────────────────────────────────────────────────────
				// 등급(class)으로 표시거리를 나눈다: river 150km / canal 40km / stream 15km.
				// 등급 밖(ditch·drain 등 작은 물길)은 라벨을 만들지 않는다.
				let rfar = cfg.RIVER_CLASS_FAR[cls];
				if (rfar == null) { riverStat.cls++; continue; }
				// **중복 제거는 이름만으로** 한다 — 강은 여러 타일·여러 줌에 걸쳐 있어 도로명과 같은 성질이다
				// (봉우리처럼 격자를 쓰면 한 강에 라벨이 여러 개 붙는다).
				let id = "river_" + name;
				if (seen.has(id)) { riverStat.dup++; continue; }
				if (camAlt && camAlt > rfar * 1.1) { riverStat.far++; deferred++; continue; }
				// 위치는 **그 타일에서 가장 긴 선의 중간점** — 도로명과 같은 함수를 쓴다.
				let rmid = roadMidpoint(feature);
				if (rmid == null) { continue; }
				let rll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, rmid.x, rmid.y);
				if (placeCenter != null && groundDist(placeCenter.lon, placeCenter.lat, rll[0], rll[1]) > rfar * tiltFactor) {
					riverStat.far++; deferred++; continue;
				}
				let rn2 = pickName(feature.properties);
				let riverRgb = labelDark ? cfg.RIVER_COLOR_DARK : cfg.RIVER_COLOR;
				// 강은 고도가 없으니 2행은 이름 표기 모드의 외국어(병기 모드일 때)가 쓴다 — 지명과 같다.
				let rimg = buildPlaceImage(rn2.main || name, cfg.PLACE_DEFAULT_STYLE, rn2.sub, riverRgb, "river");
				seen.add(id);
				riverStat.added++;
				items.push({ id: id, lon: rll[0], lat: rll[1], near: 1, far: rfar, w: rimg.width, h: rimg.height, buf: rimg.data.buffer });
				transfer.push(rimg.data.buffer);
			} else if (kind === "mountain_peak") {
				// ── 산봉우리: 이름 + 해발고도(m) ──────────────────────────────────
				// **class=saddle(고개·안부)은 제외한다.** 실측에서 그 타일의 최고 고도가 하뱃재
				// (1725m, saddle)로 잡혀 "가장 높은 산"처럼 보였다 — 정점만 남기는 게 의미에 맞다.
				if (cls !== "peak") { peakStat.saddle++; continue; }
				let ele = Number(feature.properties.ele);
				if (!isFinite(ele)) { peakStat.noEle++; continue; }
				let far = peakFar(Number(feature.properties.rank), ele);
				// 고도 게이트 + 지면거리 게이트 — 지명·도로명과 같은 규칙(3D far 를 못 넘으면 안 만든다).
				if (camAlt && camAlt > far * 1.1) { peakStat.far++; deferred++; continue; }
				let g = feature.loadGeometry()[0][0];
				let ll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, g.x, g.y);
				if (placeCenter != null && groundDist(placeCenter.lon, placeCenter.lat, ll[0], ll[1]) > far * tiltFactor) {
					peakStat.far++; deferred++; continue;
				}
				// **중복 제거는 feature.id 가 아니라 이름 + 굵은 격자**다. 같은 봉우리가 z7·z10·z12 에
				// 다 들어 있고(줌마다 내용이 다르다) 줌별로 재생성된 id 는 일치를 보장하지 않는다.
				// 격자를 굵게(0.02° ≈ 2.2km) 잡는 이유: 좌표가 타일 extent 로 양자화돼 **줌 간에 최대
				// 수십 m 어긋난다**(z7 은 1 단위 ≈ 76m). 100m 격자로는 경계에 걸린 봉우리가 두 버킷으로
				// 갈려 라벨이 겹친다. 같은 이름의 다른 봉우리가 2km 안에 있는 경우는 실질적으로 없다.
				// 이름은 **원래 이름**을 쓴다 — 표기 모드를 바꿀 때 중복 제거가 흔들리면 안 된다(도로와 같은 규칙).
				// 격자만으로는 **경계에 걸린 봉우리가 두 칸으로 갈린다**(실측: 143개 중 1쌍 — 둥글봉이
				// 353m 떨어져 두 번). 그래서 넣을 때는 자기 칸 키를 쓰되, **검사는 이웃 8칸까지** 본다
				// (같은 이름이 인접 칸에 이미 있으면 같은 봉우리다). 9번 조회는 공짜다.
				let pg = cfg.PEAK_GRID || 0.02;
				let gx = Math.round(ll[0] / pg), gy = Math.round(ll[1] / pg);
				let id = "peak_" + name + "@" + gx + ":" + gy;
				let dupFound = false;
				for (let dx = -1; dx <= 1 && !dupFound; dx++) {
					for (let dy = -1; dy <= 1; dy++) {
						if (seen.has("peak_" + name + "@" + (gx + dx) + ":" + (gy + dy))) { dupFound = true; break; }
					}
				}
				if (dupFound) { peakStat.dup++; continue; }
				// 행 구성(사용자 지시): 병기 모드면 **3행 — 이름 / 외국어 / 고도**, 아니면 2행(이름 / 고도).
				// 한때 외국어를 1행에 가운뎃점으로 붙였는데(2행 유지) 가로로 길어져 산줄기를 덮었다.
				let kn = pickName(feature.properties);
				let peakRgb = labelDark ? cfg.PEAK_COLOR_DARK : cfg.PEAK_COLOR;
				let img = kn.sub
					? buildPlaceImage(kn.main || name, cfg.PLACE_DEFAULT_STYLE, kn.sub, peakRgb, "peak", eleText(ele))
					: buildPlaceImage(kn.main || name, cfg.PLACE_DEFAULT_STYLE, eleText(ele), peakRgb, "peak");
				seen.add(id);
				peakStat.added++;
				// 라벨 고도는 DEM 이 아니라 **데이터의 해발고도(ele)** 를 그대로 쓴다(실기 지시 2026-08-31)
				items.push({ id: id, lon: ll[0], lat: ll[1], near: 1, far: far, ele: ele, w: img.width, h: img.height, buf: img.data.buffer });
				transfer.push(img.data.buffer);
			} else if (kind === "place") {
				// **범례 칩 필터(2026-09-08)** — 국가/시도/시/읍면/동 등급 필터(overlay.js
				// PLACE_LEGEND_GROUPS). seen 에 넣기 전에 걸러 — 다시 켜면 retile 로 재파싱된다.
				if (excludePlaceSet.has(cls)) { continue; }
				let id = "place_" + feature.id;
				if (seen.has(id)) { continue; }
				let g = feature.loadGeometry()[0][0];
				let ll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, g.x, g.y);
				let style = cfg.PLACE_CLASS_STYLE[cls] || cfg.PLACE_DEFAULT_STYLE;
				// **도시 고도 사다리(2026-08-12)** — far(표시거리)를 OSM place rank(작을수록 큰 도시)로
				// 계단화한다. 기준: 실측 rank — 서울 2 / 부산·인천·광주·대전 5 / 대구·울산·수원·포항 6 /
				// 창원·청주·춘천 8 / 김해 13. class 고정값(250km) 하나로는 전국 뷰에서 도시가 통째로
				// 빠진다(실제 보고: "부산이 안 나온다").
				//   rank ≤2 (수도급)   → 2,000km  아시아 뷰에서도
				//   rank ≤6 (광역시급) → 1,200km  전국 뷰
				//   rank ≤8 (도청급)   →   600km  지방권 뷰
				//   그 외 (일반 시)    →   250km  기존 (PLACE_CLASS_STYLE.city)
				let far = style.far;
				if (cls === "city") {
					let rank = Number(feature.properties.rank);
					if (isFinite(rank)) {
						if (rank <= 2) { far = 2000000; }
						else if (rank <= 6) { far = 1200000; }
						else if (rank <= 8) { far = 600000; }
					}
				}
				// 등급별 LOD: 국가는 항상. 그 외는 고도가 far보다 높으면(줌아웃) 스킵 + 지면거리 far 밖 스킵.
				// (고도>far면 3D 거리도 far 초과라 어차피 안 보임 → 비트맵 생성 자체를 건너뛰어 부하↓)
				if (cls !== "country") {
					if (placeCenter != null && camAlt >= far) { deferred++; continue; }
					if (placeCenter != null && groundDist(placeCenter.lon, placeCenter.lat, ll[0], ll[1]) > far * tiltFactor) { deferred++; continue; }
				}
				// 지명 등급색 — 밝은 배경(labelDark)에서는 진한 짝 테이블. 도로 등급색과 같은 방식이다
				// (일괄로 어둡게 곱하면 시(흰색)가 회색이 되어 가장 중요한 등급이 제일 흐려진다).
				let placeRgb = placeColorByClass
					? ((labelDark ? cfg.PLACE_CLASS_COLOR_DARK : cfg.PLACE_CLASS_COLOR)[cls] || null)
					: null;
				// 밀도 격자: 같거나 큰 단위가 이미 그 자리를 차지했으면 만들지 않는다.
				// **deferred 로 남긴다** — 줌인해서 셀이 작아지면 그때 자리가 생겨 다시 후보가 된다.
				let prank = placeRankOf(cls);
				if (cfg.POI_DECLUTTER !== false && cls !== "country"
					&& placeCellTaken(ll[0], ll[1], prank, camAlt)) { deferred++; continue; }
				let pn = pickName(feature.properties);
				let img = buildPlaceImage(pn.main || name, style, pn.sub, placeRgb, cls);
				seen.add(id);
				if (cfg.POI_DECLUTTER !== false) {
					placeCellClaim(ll[0], ll[1], prank, camAlt);
					placePlaced.push([ll[0], ll[1], id, prank]);
				}
				items.push({ id: id, lon: ll[0], lat: ll[1], near: style.near || 1, far: far, cls: cls, w: img.width, h: img.height, buf: img.data.buffer });
				transfer.push(img.data.buffer);
			} else {
				poiStat.tried++;
				// **범례 칩 필터(2026-09-08)** — 요식/쇼핑/교통/의료/교육/공원/문화/공공(overlay.js
				// POI_LEGEND_GROUPS). 미용·금융은 이 표에 없어 항상 통과한다(범례에 칩이 없으므로).
				if (excludePoiSet.has(cls)) { poiStat.excl = (poiStat.excl || 0) + 1; continue; }
				// 상업 매장은 제외하지 않고 **근거리 전용**으로 — far 를 POI_SHOP_FAR(1km)로 줄여
				// 멀리서는 안 보이고 내려가면 나타난다(엔진 setVisibleRange 가 컬링).
				let bShop = (cfg.POI_COMMERCIAL.indexOf(cls) !== -1);
				if (bShop) { poiStat.shop++; }
				// iyeti78_260803 **고도 게이트.** 3D 거리는 카메라 고도보다 작을 수 없으므로 far 가
				// 고도에 못 미치면 절대 표시되지 않는다 — 그런데 기존 필터는 수평 거리만 봐서, 고도
				// 1.8km 에서 far 800m 짜리 매장 라벨 5,271개가 만들어져 있었다(실측 텍스처 지배자).
				// deferred 로 남겨 내려가면 그때 만든다.
				// 대중교통 모드에서는 역·출구를 더 멀리서부터 만든다(주인공이라 먼저 자리를 잡아야 한다)
				let effFar = bShop ? (cfg.POI_SHOP_FAR || 1000) : cfg.POI_TEXT_FAR;
				if (transitLabel) {
					if (cls === "railway") { effFar = cfg.POI_TRANSIT_FAR || 8000; }
					else if (cls === "entrance") {
						// **출입구 배지가 있으면 타일 entrance 라벨은 만들지 않는다**(2026-09-03).
						// 둘이 같은 자리에 서서 「5번출구」 글자가 배지 「5」 를 덮는다(실측 종각).
						// 배지는 권역 파일이 원본이라 4,448개 전부 있고, 타일 쪽은 `name` 이 있는
						// 4%(전국 39개)뿐이라 버려도 잃는 게 없다.
						if (transitExits.length > 0) { continue; }
						effFar = cfg.POI_ENTRANCE_FAR || 3000;
					}
				}
				if (camAlt && camAlt > effFar * 1.1) { poiStat.far++; deferred++; continue; }
				let g = feature.loadGeometry()[0][0];
				let ll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, g.x, g.y);
				if (outside(poiFilter, ll)) { poiStat.far++; deferred++; continue; }	// 가시거리 밖(가까워지면 다시 본다)
				let id = "poi_" + feature.id;
				if (seen.has(id)) { poiStat.dup++; continue; }
				// 밀집 제거: 이미 다른 POI가 차지한 그리드 셀이면 스킵(배지 겹침 방지).
				// POI_DECLUTTER 가 꺼져 있으면 범위 안을 전부 그린다(overlay.js 주석 참고).
				// **대중교통 모드의 역·출구는 셀 점유에 밀리지 않는다.** rank 우선권만으로는 부족했다 —
				// 같은 셀을 이미 매장이 잡았으면 순서와 무관하게 탈락한다(실측: 출구가 13개에서
				// 안 늘었다). 건물번호를 declutter 에서 뺀 것과 같은 처방이다. 자리는 그대로 잡아
				// 뒤따르는 매장이 겹치지 않게 한다.
				let transitPoi = transitLabel && (cls === "railway" || cls === "entrance");
				if (cfg.POI_DECLUTTER !== false) {
					let cellKey = poiCellKey(ll[0], ll[1], camAlt);
					// 역·출구는 **검사만 건너뛰고 자리는 잡는다** — 안 잡으면 뒤따르는 매장이 겹친다
					if (!transitPoi && poiOccupiedCells.has(cellKey)) { poiStat.cell++; deferred++; continue; }
					poiOccupiedCells.add(cellKey);
				}
				// 지붕 판정 — 상점(bShop)은 노면(1층 입간판이 자연스럽다), 그 외는 footprint 포함 시 건물 위
				let roof = 0;
				if (!bShop && roofIdx != null && roofIdx.length > 0) {
					for (let ri2 = 0; ri2 < roofIdx.length; ri2++) {
						let B = roofIdx[ri2];
						if (ll[0] < B.x0 || ll[0] > B.x1 || ll[1] < B.y0 || ll[1] > B.y1) { continue; }
						if (B.h > roof && pointInRingLL(ll[0], ll[1], B.r)) { roof = B.h; }
					}
				}
				// POI 분류색(배지) — 끄면 전부 기본 회색이라 분류 구분이 사라진다
				let rgb = poiColorByClass ? (cfg.POI_CLASS_COLORS[cls] || cfg.POI_DEFAULT_COLOR) : cfg.POI_DEFAULT_COLOR;
				let iconName = cfg.POI_CLASS_ICONS[cls];
				let dn = pickName(feature.properties);
				// 대중교통 스타일에서는 지하철역을 1.35배로 키우고 표지 남색으로 칠한다
				let emph = 1, rgbUse = rgb, mainText = dn.main || name;
				if (transitLabel && cls === "railway") {
					emph = 1;		// **키우지 않는다**(실기 "폰트를 확대할 필요는 없을꺼 같다")
					// **그 역의 노선색**으로 배지를 칠한다(없으면 지하철 표지 남색)
					let col = stationColourAt(ll[0], ll[1]);
					rgbUse = col ? hexRgb(col) : [27, 60, 122];
					mainText = stationLabel(mainText);		// 「강남」 → 「강남역」
				}
				let img = buildPoiImage(mainText, rgbUse, iconName, dn.sub, emph,
					transitLabel && cls === "railway");
				seen.add(id);
				poiStat.added++;
				// 점유 재구성용 기록 — 밀집 제거를 껐으면 쓰지 않으므로 쌓지 않는다. id도 같이 저장해야
				// 나중에 'evict' 메시지로 이 항목만 지울 수 있다(evictFarLabels 참고).
				if (cfg.POI_DECLUTTER !== false) { poiPlaced.push([ll[0], ll[1], id]); }		// 다음 area 요청에서 점유 그리드를 다시 만들 때 쓴다
				items.push({ id: id, lon: ll[0], lat: ll[1], near: 1, far: effFar, cls: cls, roof: roof > 0 ? Math.round(roof * 10) / 10 : undefined, w: img.width, h: img.height, buf: img.data.buffer });
				transfer.push(img.data.buffer);
			}
		}
	}
	// iyeti78_260917 **라벨마다 출처 줌을 찍는다.** 메인의 축출이 "상위타일(낮은 줌) 라벨은
	// 남긴다"를 판단하려면 그 라벨이 어느 줌 타일에서 나왔는지를 알아야 한다.
	// items.push 가 12곳이라 각각 고치면 하나만 빠뜨려도 그 종류가 조용히 축출된다 — 여기서 일괄로 찍는다.
	for (let it of items) { if (it.z === undefined) { it.z = zoom; } }
	return { items, transfer, deferred };
}

self.onmessage = async (e) => {
	let msg = e.data;

	if (msg.type === 'init') {
		cfg = msg.config;
		workerRole = (cfg && cfg.POI_WORKER_ROLE) || "single";	// "single"/"primary"/"secondary" — 위 선언부 주석 참고
		if (cfg && cfg.TRANSIT_LABEL !== undefined) { transitLabel = !!cfg.TRANSIT_LABEL; }
		pbfUseAlt = !!cfg.PBF_USE_ALT;	// 부팅 프로브가 워커 생성 전에 확정한 오리진(늦게 태어난 워커 대비)
		sprite = msg.sprite ? { image: msg.sprite, meta: msg.spriteMeta } : null;
		// 폰트 등록 (통짜 한글 woff2 ArrayBuffer)
		try {
			// 라벨 전체가 한 굵기를 공유한다(cfg.LABEL_FONT_WEIGHT). 메인이 그 굵기의 woff2만 보낸다.
			// 시스템 서체(msg.font == null)면 등록할 웹폰트가 없다 — OffscreenCanvas 가
			// 스택의 OS 서체를 그대로 쓴다.
			if (msg.font) {
				let face = new FontFace(cfg.LABEL_FONT_NAME, msg.font, { weight: String(cfg.LABEL_FONT_FILE_WEIGHT || cfg.LABEL_FONT_WEIGHT) });
				await face.load();
				self.fonts.add(face);
			}
			fontsReady = true;
		} catch (err) {
			// 폰트 실패해도 sans-serif 폴백으로 계속
			fontsReady = true;
		}
		// MVT 파서 로드
		let [pbfMod, vtMod] = await Promise.all([
			import("./vendor/pbf.js"),
			import("./vendor/vector-tile.js")
		]);
		Pbf = pbfMod.default;
		VectorTile = vtMod.VectorTile;
		self.postMessage({ type: 'ready' });
		return;
	}

	if (msg.type === 'clear') {
		if (msg.keepBuilding) {
			// 라벨만 재생성하는 clear(메인 clearPoi(keepBuildings)) — 건물(bld_)은 화면에 남아
			// 있으므로 dedupe 를 보존해 재전송(=중복 압출)을 막는다. 타일은 어차피 재처리된다.
			let keptBld = [];
			for (let k of seen) { if (typeof k === "string" && k.indexOf("bld_") === 0) { keptBld.push(k); } }
			seen.clear();
			for (let k of keptBld) { seen.add(k); }
		} else {
			seen.clear();
		}
		shieldPos.clear();
		roadPos.clear();
		cyclePos.clear();		// 종주길 이름 배치 좌표도 같이 — 안 비우면 재생성이 전부 "간격중복"으로 막힌다
		hikingPos.clear();		// 하이킹 노선도 같은 이유
		tileBuf.clear();
		tileDone.clear();
		tileMissing.clear();	// 전체 재생성은 종전과 같이 404 기억까지 버린다(오리진이 바뀌었을 수 있다)
		tileSig.clear();
		inflight.clear();
		parsedLayerCache.clear();	// tileBuf 와 같이 비운다(위 캐시 주석 참고)
		poiOccupiedCells = new Set();
		poiPlaced.length = 0;
		placePlaced.length = 0;
		cancelStaleFetches(new Set());	// 진행 중이던 fetch도 전부 취소(재생성 대비)
		return;
	}

	if (msg.type === 'outline') {	// 라벨 스타일: 외곽선 두께(0=없음) + 진한 색 모드 + 테마
		outlineWidth = msg.width;
		if (msg.dark !== undefined) { labelDark = !!msg.dark; }
		if (msg.theme !== undefined) { labelTheme = msg.theme; }
		// iyeti78_260921 스타일 배경 휘도(readableOn 입력) — cfg 에 얹어 둔다(cfg 는 area 마다 오지만
		// 테마 변경은 그 사이에도 일어나므로 여기서도 받아야 한다).
		if (typeof msg.bgLum === "number" && cfg) { cfg.LABEL_BG_LUM = msg.bgLum; }
		return;
	}

	// 라벨 옵션(이름 표기·지명 등급색·POI 분류색). 메인이 이 뒤에 clearPoi()+poi_map() 으로
	// 전체를 다시 만들므로 여기서는 값만 갱신하면 된다.
	if (msg.type === 'labelopt') {
		// 대중교통 스타일 우대(역·출구 far 확대) — cfg 로도 오지만 런타임 전환은 이쪽이다
		if (msg.transit !== undefined) { transitLabel = !!msg.transit; }
		if (msg.stationColours !== undefined) { stationColours = msg.stationColours || []; }
		if (msg.transitExits !== undefined) { transitExits = msg.transitExits || []; }
		if (msg.cycle !== undefined) { cycleLabel = !!msg.cycle; }
		if (msg.cycleRoutes !== undefined) { cycleRoutes = msg.cycleRoutes || []; }
		if (msg.hiking !== undefined) { hikingLabel = !!msg.hiking; }
		if (msg.hikingRoutes !== undefined) { hikingRoutes = msg.hikingRoutes || []; }
		if (msg.nameMode !== undefined) { nameMode = msg.nameMode; }
		if (msg.nameLang !== undefined) { nameLang = msg.nameLang; }
		if (msg.nameOrder !== undefined) { nameOrder = msg.nameOrder; }
		if (msg.sizeScale !== undefined) { sizeScale = msg.sizeScale; }
		if (msg.placeColorByClass !== undefined) { placeColorByClass = !!msg.placeColorByClass; }
		if (msg.poiColorByClass !== undefined) { poiColorByClass = !!msg.poiColorByClass; }
		// 수신 확인 — 옵션이 늦게 도착하면 첫 타일이 기본값으로 구워진다(서체 교체 시 실제로 겪음).
		// 메인은 POI_LOG 일 때만 찍는다.
		self.postMessage({ type: 'labelopt-ack', nameMode: nameMode, nameLang: nameLang });
		return;
	}

	// 메인(overlay.js)이 카메라 far 밖으로 멀어져 엔진에서 지운 라벨을 알려준다(evictFarLabels 참고).
	// seen에서 지워야 다시 가까워졌을 때 재생성되고, poiPlaced에서도 지워야 점유 그리드가
	// 이미 없는 라벨 자리를 계속 막고 있지 않는다.
	if (msg.type === '__stats') {	// 메모리 계측 — 캐시 실사용량 스냅샷
		let tb = 0;
		for (const b of tileBuf.values()) { tb += b.byteLength; }
		// parseCacheFeat 는 "세션 누적 디코드 수"(캐시가 놓친 횟수의 합 — hit 이 아니라 miss 때만 더한다)라
		// **지금 물고 있는 양**을 안 보여준다. 실제로 들고 있는 레코드 수는 그때그때 합산한다
		// (tileN·64개 상한에 묶여 있어 비싼 순회가 아니다).
		let resident = 0;
		for (const byKind of parsedLayerCache.values()) { for (const arr of byKind.values()) { resident += arr.length; } }
		self.postMessage({ type: '__stats-done', stats: { tileN: tileBuf.size, tileMB: Math.round(tb / 1048576 * 10) / 10,
			seen: seen.size, poiPlaced: poiPlaced.length, placePlaced: placePlaced.length, hn: hnStat, cycle: cycleStat, cycleN: cycleRoutes.length,
			hiking: hikingStat, hikingN: hikingRoutes.length,
			parseCache: { tiles: parsedLayerCache.size, resident: resident, decodedTotal: parseCacheFeat, hit: parseCacheHit, miss: parseCacheMiss, evict: parseCacheEvict } } });
		return;
	}

	if (msg.type === 'pbfOrigin') {	// 부팅 프로브(index.html)의 오리진 확정 방송
		pbfUseAlt = !!msg.alt;
		return;
	}

	// iyeti78_260921 **'rescan' — 타일 처리 기억만 비운다.**
	// 실기 "들어갔다가 나오면 poi 는 다시 호출하자".
	// areaSignature 는 카메라 조건만 보므로 **같은 자리로 돌아오면 서명이 글자 그대로 재현된다**
	// (이 파일 위쪽 areaSignature 주석 참고). 그래서 줌인했다 같은 자리로 돌아오면 워커가
	// "이미 처리한 타일"로 보고 통째로 건너뛰어, 그 사이 사라진 라벨이 영영 안 돌아온다.
	// 여태 회복 수단은 clearPoi + poi_map(전체 재생성)뿐이었는데 그건 살아 있는 라벨까지 다 버린다.
	//
	// **seen 은 비우지 않는다** — 메인이 아직 들고 있는 라벨을 중복 생성하면 안 된다.
	// 메인이 버린 라벨은 이미 'evict' 로 seen 에서 빠져 있으므로, 여기서는 "타일을 다시 보라"만
	// 열어 주면 빠진 것만 정확히 다시 나온다. 버퍼(tileBuf)는 남겨 재요청 네트워크를 아낀다.
	if (msg.type === 'rescan') {
		tileDone.clear();
		tileSig.clear();
		evictGen++;		// areaSignature 를 흔들어 '같은 자리' 서명 재현을 깬다
		// iyeti78_260921 **hard = 배치 기억까지 비운다(버퍼·네트워크는 그대로).**
		// 이동이 끝났을 때 메인이 부른다. seen 을 비워야 지금 화면의 모든 라벨이 다시 나오고,
		// 메인은 이미 살아 있는 id 를 poiSeenIds 로 건너뛰므로 **빠진 것만** 새로 생긴다
		// → 화면에서 라벨이 사라지는 순간이 없다(실기 "깜박이는 건 좀 처리해야 할 듯").
		// **tileBuf / tileMissing / parsedLayerCache 는 절대 비우지 않는다** — 그걸 비우면
		// pbf 를 전부 다시 받는다(실기 "계속 받는 거 같은데?" 가 그것이었다. pbf 는 캐시가 없다).
		if (msg.hard) {
			seen.clear();
			poiOccupiedCells = new Set();
			poiPlaced.length = 0;
			placePlaced.length = 0;
			shieldPos.clear();
			roadPos.clear();
			cyclePos.clear();
			hikingPos.clear();
		}
		return;
	}

	if (msg.type === 'evict') {
		let idSet = new Set(msg.ids);
		// **road_ 는 좌표가 id 에 없다** — "road_<이름>" 뿐이라 아래 sh_/rd_ 처럼 좌표로 한 항목만
		// 골라 뺄 수 없다. 그런데 중간점 라벨을 만들 때 워커는 점유를 **두 곳**에 남긴다:
		// `seen` 의 "rdg_<이름>@<격자셀>" 과 `roadPos[이름]` 의 좌표(위 1808~1812줄).
		// evict 가 그 둘을 안 지워서 **다시 켜면 옛 자리가 계속 "점유"로 남아 후보가 탈락**했다
		// (실측 2026-09-09: 범례 칩을 껐다 켜면 baseline 의 33~75% 에서 60초 뒤에도 정착).
		// 그래서 이름을 모아 두고 루프 뒤에 한 번에 정리한다.
		let roadNames = new Set();
		let nGone = 0;		// 실제로 seen 에서 빠진 수 — 0 이면 캐시를 흔들 이유가 없다
		for (let id of msg.ids) {
			if (seen.delete(id)) { nGone++; }
			if (id.indexOf("road_") === 0) { roadNames.add(id.slice(5)); }
			// "cy_<이름>@<lon>:<lat>" — 종주길 이름표의 배치 좌표 회수(도로명·방패와 같은 규칙)
			if (id.indexOf("cy_") === 0) {
				let at = id.lastIndexOf("@");
				let ca = cyclePos.get(id.slice(3, at));
				let cl = id.slice(at + 1).split(":");
				if (ca) {
					for (let k = ca.length - 1; k >= 0; k--) {
						if (Math.abs(ca[k][0] - (+cl[0])) < 2e-4 && Math.abs(ca[k][1] - (+cl[1])) < 2e-4) { ca.splice(k, 1); break; }
					}
				}
			}
			// "hk_<이름>@<lon>:<lat>" — 하이킹 노선 이름표(cy_ 와 같은 규칙)
			if (id.indexOf("hk_") === 0) {
				let at = id.lastIndexOf("@");
				let ha = hikingPos.get(id.slice(3, at));
				let hl = id.slice(at + 1).split(":");
				if (ha) {
					for (let k = ha.length - 1; k >= 0; k--) {
						if (Math.abs(ha[k][0] - (+hl[0])) < 2e-4 && Math.abs(ha[k][1] - (+hl[1])) < 2e-4) { ha.splice(k, 1); break; }
					}
				}
			}
			let pfx = (id.indexOf("sh_") === 0) ? 3 : (id.indexOf("rd_") === 0 ? -3 : 0);
			if (pfx !== 0) {	// "sh_<노선키>@<lon>:<lat>" / "rd_<이름>@<lon>:<lat>" — 배치 좌표 회수
				let at = id.lastIndexOf("@");
				let key = id.slice(3, at);
				let arr = (pfx === 3 ? shieldPos : roadPos).get(key);
				let ll = id.slice(at + 1).split(":");
				let elon = +ll[0], elat = +ll[1];
				if (arr && isFinite(elon)) {
					for (let k = arr.length - 1; k >= 0; k--) {
						if (Math.abs(arr[k][0] - elon) < 2e-4 && Math.abs(arr[k][1] - elat) < 2e-4) { arr.splice(k, 1); break; }
					}
				}
				if (pfx === -3 && cfg && isFinite(elon)) {	// 고정격자 점유도 되돌린다(셀은 좌표에서 재계산)
					let g0 = ((cfg.ROAD_REPEAT && cfg.ROAD_REPEAT.grid) || 150) / 111320;
					seen.delete("rdg_" + key + "@" + Math.round(elon / g0) + ":" + Math.round(elat / g0));
				}
			}
		}
		// road_ 점유 정리 — **seen 을 한 번만 훑는다**(이름마다 훑으면 O(seen×이름)이라 대량 퇴출에서 튄다).
		// roadPos[이름] 은 지우고 **살아남은 rd_ 반복 라벨의 좌표로 다시 채운다** — 통째로 비우면
		// 중간점만 퇴출되고 반복은 살아 있는 경우(거리 축출) 그 자리가 비어 같은 이름이 겹쳐 선다.
		// seen 은 살아 있는 id 집합이므로(위 루프에서 퇴출분을 이미 뺐다) 이게 정확한 복원이다.
		if (roadNames.size > 0) {
			for (let n of roadNames) { roadPos.set(n, []); }
			for (let k of Array.from(seen)) {
				if (k.indexOf("rdg_") === 0) {			// 고정격자 점유 — 퇴출된 이름 것만 뺀다
					let at = k.lastIndexOf("@");
					if (at > 4 && roadNames.has(k.slice(4, at))) { seen.delete(k); }
				} else if (k.indexOf("rd_") === 0) {	// 살아남은 반복 라벨의 좌표를 되살린다
					let at = k.lastIndexOf("@");
					if (at <= 3) { continue; }
					let nm = k.slice(3, at);
					if (!roadNames.has(nm)) { continue; }
					let ll = k.slice(at + 1).split(":");
					let lo = +ll[0], la = +ll[1];
					if (isFinite(lo) && isFinite(la)) { roadPos.get(nm).push([lo, la]); }
				}
			}
		}
		// splice 역루프는 O(n·k)라(퇴출 k개 × 배열 이동) 대량 퇴출 때 튄다 → filter 한 번으로.
		poiPlaced = poiPlaced.filter(function (p) { return !idSet.has(p[2]); });
		placePlaced = placePlaced.filter(function (p) { return !idSet.has(p[2]); });
		// **축출했으면 재파싱 게이트를 함께 연다(2026-09-17).** 위 evictGen 주석 참고.
		// - tileSig: 서명에 evictGen 이 들어가므로 세대만 올리면 전부 불일치 -> 재파싱.
		//   버퍼(tileBuf)와 디코드 캐시(parsedLayerCache)는 그대로라 재파싱은 싼 경로다.
		// - tileDone: 서명과 무관한 **무조건 skip** 이라 세대로는 못 연다. 비워야 한다.
		// 실제로 빠진 게 있을 때만 한다 — 빈 evict 나 이미 없는 id 로 매 틱 재파싱을 유발하면
		// 정지 상태에서도 파싱이 도는 회귀가 된다.
		if (nGone > 0) {
			evictGen++;
			tileDone.clear();		// **tileMissing 은 건드리지 않는다** — 404 는 축출과 무관하다(위 주석)
		}
		return;
	}

	// 건물을 다시 켤 때: z14 타일의 "다 봤음" 표시만 지워 재파싱을 허용한다(버퍼는 그대로 재사용).
	// **seen(bld_ id)은 지우지 않는다** — 이미 메인이 만들어 둔 건물은 그대로 두고 빠진 것만 새로 올린다
	// (지우면 압출↔없음 왕복마다 전체가 재생성된다).
	// 라벨 종류를 도중에 켠 경우: **tileDone 은 kind 를 구분하지 않는다** — 꺼진 동안 지나온 타일이
	// "다 봤음"으로 굳어 있으면 다시 켜도 그 타일의 라벨은 영영 안 나온다. 그 줌의 완료 표시만 지운다
	// (버퍼는 그대로 재사용, seen 도 유지 — 이미 만든 라벨은 두고 빠진 것만 채운다).
	if (msg.type === 'retile') {
		if (cfg == null) { return; }
		let zs = new Set((msg.zooms || []).map(String));
		for (let k of Array.from(tileDone)) { if (zs.has(k.split("/")[0])) { tileDone.delete(k); } }
		for (let k of Array.from(tileSig.keys())) { if (zs.has(k.split("/")[0])) { tileSig.delete(k); } }
		return;
	}

	if (msg.type === 'retileBoundary') {
		// 행정경계를 다시 뽑게 한다(켜기·등급 칩 켜기) — "bnd/" 완료 표시만 지운다(다른 종류는 그대로).
		for (let k of Array.from(tileDone)) { if (k.indexOf("bnd/") === 0) { tileDone.delete(k); } }
		return;
	}

	if (msg.type === 'refillBuildings') {
		if (cfg == null) { return; }	// init 전 도착 — 아직 본 타일이 없으니 지울 것도 없다
		// **2026-09-30 GBA 분리 이후 건물 타일 키는 "g/"+z14 (fetchBuildingTile 네임스페이스)다** —
		// v3 의 평범한 "z14/x/y" 는 이제 poi/place/road 몫이라 그걸 지우면 건물과 무관한 재파싱만
		// 유발하고, 정작 지워야 할 건물 완료표시는 그대로 남아 재요청이 안 나간다(실기 함정 그대로
		// 재발할 뻔했다 — GBA 로 옮기며 키 네임스페이스가 바뀐 걸 여기서 놓칠 뻔).
		// 2026-09-30 소스 선택 이후로는 "o/"(OSM z14)·"g/"(GBA z15, 지붕용 z14) 두 접두사다 — 줌은 가리지 않는다.
		let isBld = k => k.indexOf("o/") === 0 || k.indexOf("g/") === 0;
		for (let k of Array.from(tileDone)) { if (isBld(k)) { tileDone.delete(k); } }
		for (let k of Array.from(tileSig.keys())) { if (isBld(k)) { tileSig.delete(k); } }
		return;
	}

	if (msg.type === 'area') {
		if (Pbf == null) { return; }	// 아직 init 안 됨
		try {
			handleArea(msg.rect, msg.poiFilter, msg.placeCenter, msg.camAlt, msg.tilt, msg.roadCenter, msg.buildingFilter, msg.loadPlace, msg.loadPoi, msg.loadRoad, msg.loadBuilding, msg.loadPeak, msg.loadHouse,
				msg.excludePlaceClasses, msg.excludePoiClasses, msg.excludeRoadClasses, msg.excludeRoadStructs, msg.hidePeakKind, msg.hideRiverKind, msg.buildingSource, msg.loadBoundary, msg.boundaryRect);
		} catch (err) {
			self.postMessage({ type: 'error', message: String(err) });
		}
	}
};
