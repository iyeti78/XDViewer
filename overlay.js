// POI/지명 오버레이 관련 코드 (index.html에서 분리).
// 전역(classic script) 스코프 공유: GLOBAL/Module은 index.html에서, poi_map/clearPoi 등은 여기서 정의.

/*
 * POI 오버레이 — OSM 벡터타일(planet.mbtiles)을 직접 fetch·파싱해서 지명(place: 국가~읍면동)과
 * 거리 POI(poi)를 베이스맵 위에 그린다. Module.WMTS()는 완성된 래스터만 다루고 벡터 파싱 훅이
 * 없어서 여기서 직접 처리한다.
 *
 * 렌더링은 new Module.JSLayerList(true) + ELT_3DPOINT 레이어에 addObject()로 넣는다.
 * (type:23 레이어의 addTileInObject()는 이 엔진 버전에서 렌더링 안 됨 — 실측 확인.)
 *
 * 포인트 이미지는 캔버스 픽셀 크기가 곧 월드 미터라 멀리서는 안 보인다. setLayerStyle의
 * poi.scaleable(minPixel)로 화면상 크기를 카메라 거리와 무관하게 고정한다.
 * setVisibleRange(near, far)는 표시 여부만 제어(크기 아님).
 */
// 절대 URL — 로컬 서버로 앱을 띄우고 타일서버는 Caddy(deploy/)로 별도 서빙하는 현재 테스트
// 구성은 완전히 크로스 오리진이라 상대경로가 안 통한다(상대경로는 앱 자체도 같은 Caddy 오리진에서
// 서빙될 때만 유효 — 나중에 그렇게 배포하면 다시 상대경로로 되돌릴 것).
// 호스트는 **공인 주소**를 쓴다. 내부 192.168.1.172 는 외부/타 네트워크에서 안 잡힌다.
// 같은 호스트를 쓰는 곳이 셋: 여기, vector-tile-sw.js 의 PBF_URL, index.html 의 래스터 setWmts.
// iyeti78_260928 타일 데이터 버전(캐시버스터). **pbf-cache.js 의 TILE_DATA_VER 와 같은 값을 유지할 것** —
// 여기는 클래식 스크립트라 import 를 못 써서 거울로 둔다(오리진 상수도 같은 이유로 중복돼 있다).
const POI_PBF_QUERY = "?v=260928kr2";
// iyeti78_260930 **접속 주소로 타일서버를 고른다**(실기 "localhost 로 접속하면 218, 192 나 외부에서
// 접속하면 3dmap.egiscloud.com" → 주소 정정 "https://map.egisos.com/mbtiles/data/openmaptiles/…"). 판정식은 index.html · overlay.js · vector-tile-render.js 세 곳이
// **같아야 한다**(클래식 스크립트·모듈·워커라 서로 import 를 못 해 거울로 둔다 — 한 곳만 고치면 벡터지도와
// POI·압출이 서로 다른 서버를 본다). 원격은 https 정식 인증서라 218 의 http/https 폴백은 쓰지 않는다.
const POI_TILE_LOCAL = /^(localhost|127\.0\.0\.1|\[?::1\]?)$/.test(location.hostname);
// 원격 = map.egisos.com 의 tileserver-gl(/mbtiles 접두사 아래). 데이터 id 가 "v3" 가 아니라 "openmaptiles"다(스키마는 같은 OpenMapTiles 3.16.0, z0~14 — 2026-09-30 확인). 래스터 스타일은 basic-preview 가 없어 osm-basic.
// XDViewer: 타일 서버가 Origin 붙은 요청에 403을 주므로 앱의 로컬 서버(/__xdpbf__)로 중계한다
// (vector-tile-render.js 의 TILE_ORIGIN 과 같은 이유 — 셋이 같아야 한다는 위 주석의 그 자리).
const POI_PBF_URL = location.origin + "/__xdpbf__/data/v3/{z}/{x}/{y}.pbf";
const POI_PBF_URL_ALT = null;	// 중계 하나뿐이라 맞은편 오리진이 없다
let poiPbfUseAlt = false;
window.setPoiPbfAlt = function (alt) {	// 부팅 프로브(index.html)가 오리진 확정 시 호출 — 메인 폴백 + 워커에 전달
	poiPbfUseAlt = !!alt;
	try { for (const w of poiWorkerAll()) { w.postMessage({ type: "pbfOrigin", alt: !!alt }); } } catch (e) {}
};
// GlobalBuildingAtlas(TUM) 압출 건물 소스(2026-09-30) — v3 통합타일의 "building"(단수, 153건/타일)을
// **교체**한다(같은 자리에 두 소스를 겹쳐 그리면 Z-파이팅). 레이어명은 복수 **"buildings"**,
// 밀도 22배(같은 타일 153→3,369), height 필드는 이미 미터 소수 1자리라 buildingHeight() 는 무수정.
// 업스트림 실측: http://192.168.1.12:8080/data/world_buildings_h1/{z}/{x}/{y}.pbf
// (CORS Access-Control-Allow-Origin:* 확인됨 — 개발 http 는 직결도 가능하지만) **동일 오리진
// 상대경로 하나로 통일한다**(배포 진단 결과, coordinator 지시) — HTTPS 배포 페이지에서 그 http
// 를 직접 부르면 CORS 이전에 **혼합 콘텐츠**로 막힌다(POI_PBF_URL 의 location.protocol 분기는
// 두 오리진이 각각 자기 프로토콜을 갖는 경우에만 성립 — 고정 http 단일 업스트림엔 안 맞는다).
// dev(serve.py 정적+프록시)와 배포(Caddy → 같은 serve.py --proxy-only 사이드카)가 **같은 경로
// `/gba/{z}/{x}/{y}.pbf`** 를 그 업스트림으로 중계한다(serve.py 주석, Caddyfile 은 별도 담당자).
// **`/data/*` 는 쓰지 않는다** — 배포 Caddyfile 이 그 접두사를 이미 planet.mbtiles 타일서버에
// 물려 놨다(같은 이름을 쓰면 한쪽이 가려진다).
const GBA_PBF_URL = "/gba/{z}/{x}/{y}.pbf";
// iyeti78_260930 **교체가 아니라 고르기**(실기 "3D 건물에 버튼을 하나 추가해서 GBA 를 연결해서 볼 수 있게").
// "osm" = v3 "building"(z14, 「압출」 카드) / "gba" = 위 GBA(z15, 「GBA」 카드). 둘을 겹쳐 그리지는 않는다(Z-파이팅).
// GBA 는 z15 까지 있고 별도 레이어라 v3 의 z14 와 묶일 이유가 없다(실기 "15레벨이 가능한 이유는 어차피 다른 레이어").
const GBA_ZOOM = 15;
let bldMoreTimer = null;		// 워커 "bldMore"(예산 소진으로 보류) 디바운스 — 이어 받기 요청을 한 번으로 모은다
const GBA_MAX_TILES = 100;		// GBA 타일 상한 — 건물 시야 4,000m 반경을 z15 로 덮는 장수(워커 buildingSourceFor 주석)
let BUILDING_SOURCE = "osm";
function setBuildingSource(src) {
	src = (src === "gba") ? "gba" : "osm";
	if (src === BUILDING_SOURCE) { return; }
	BUILDING_SOURCE = src;
	// 이미 세운 건물은 다른 소스라 섞이면 안 된다 — 건물까지 전부 비우고 다시 만든다(clearPoi(false) 가
	// 워커의 dedupe·타일 완료표시도 비운다). **꺼져 있어도 비운다** — 「없음」은 레이어를 감추기만 해서
	// 압출 → 없음 → GBA 로 가면 감춰 둔 OSM 건물이 GBA 와 같이 다시 켜진다.
	if (GLOBAL.buildingLayer != null) { clearPoi(false); poi_map(); }
}
// 소스 라이선스 필터(배포 전 결정 대기, 자리만 만든다) — 기본은 끔(전부 표시). URL에 ?bldgsrc=odbl
// 이면 ODbL 소스(osm/ms)만 남기고 CC BY-NC(ours/ours2/clsm/google)는 뺀다.
const BUILDING_SRC_ODBL = ["osm", "ms"];
const buildingSrcOdblOnly = (new URLSearchParams(location.search).get("bldgsrc") === "odbl");
// 건물번호(housenumber) — 완전히 내려갔을 때만(2026-08-31 "완전히 내려갔을때 건물호수도").
// z14 벡터타일의 housenumber 레이어(강남 실측 984개/타일). AGL 이 HN_MAX_ALT 아래일 때만
// 생성하고(카메라 종속 사유 → 워커 deferred — 내려오면 재파싱), far 는 HN_FAR 로 짧게.
const HN_FAR = 900;	// 400 이면 틸트 뷰의 윗블록(600~800m)이 잘려 "짧은 번호만 안 나온다"로 오인됐다(실기 유엔로)
const HN_MAX_ALT = 400;
// 도로명 반복 표기(2026-08-31 "OSM 과 똑같이") — maplibre 의 symbol-spacing 기본 250px(화면 픽셀)을
// 3D 로 환산하면 지상 간격 ≈ AGL × 0.2 (지도 z17 화면 ≈ AGL 1.3km ↔ 244m 등으로 일관).
// 고정 m 간격(500/250 → 1000/500)을 두 번 오갔지만, OSM 체감은 화면 종속이라 동적이 정답.
// 중복 제거 격자는 150m 고정 — 고도가 바뀌어도(간격이 달라져도) 기존 라벨과 안 겹치고,
// 내려가면 사이가 더 채워질 뿐이다. 화면 과밀은 road 레이어의 엔진 declutter 가 정리한다.
// 거리명 반복 표기. **2026-09-02 전면 재조정(실기: "너무 만들어서 조잡해보여")** —
// 8/31~9/1 에는 간격을 좁히는 방향으로 두 번 갔다(k 0.2 / min 150→80 / grid 150→60).
// 그 결과 저고도에서 80m 마다 같은 이름이 서서 화면이 글자로 덮였다.
// 지금 규칙은 **"화면에 하나"** 다: 간격 = AGL × k 라 화면 지상폭과 같은 자릿수이고,
// 옆으로 옮겨 보던 것이 화면을 벗어날 즈음 양쪽에서 다음 라벨이 든다(실기 요구).
//   maxAlt — **반복은 마지막 레벨에서만**. 그 위에서는 도로당 중간점 1개만 그린다(종전과 동일).
//   grid   — 시각 하한(이 거리보다 가까이는 절대 안 선다). 방패(shield)와 자리 충돌도 이걸로 피한다.
//   k=2.0 는 "화면 지상폭 ≈ AGL×2"(틸트 60° 기준)에서 왔다 — 한 화면에 하나가 서고,
//   옆으로 옮겨 그것이 나갈 즈음 다음 것이 든다. 더 자주 보고 싶으면 k 를 낮춘다(0.2 는 8/31
//   설정으로, 저고도에서 80m 마다 서서 조잡했다). max 는 ROAD_REPEAT_FAR(3km)과 맞춰 둔다.
const ROAD_REPEAT = { k: 2.0, min: 600, max: 3000, grid: 150, maxAlt: 600 };
const ROAD_REPEAT_FAR = 3000;
// 도로 번호 방패(2026-08-31) — route_1_network 접두사 → [배경색, 글자색]. 한국 노선표지 근사:
// 고속도로 초록 / 국도 남색(타원 대신 라운드 사각) / 지방도 노랑(검정 글자) / 시도·도시고속 파랑 / 아시안하이웨이 회색.
// 타일의 route_1_colour 가 있으면 배경색만 그 값을 우선한다(국도 #29246C, 지방도 #F5BF41 실측).
const SHIELD_COLORS = { expressway: ["#2857a4", "#ffffff"], national: ["#29246C", "#ffffff"],
	local: ["#F5BF41", "#3a3a3a"], city: ["#3b6bbf", "#ffffff"], ah: ["#55555e", "#ffffff"] };
// 방패 표시거리(3D, m) — 등급 far 가 아니라 노선 종류로: 국도·고속도로는 멀리서도(실기 요구 2026-08-31).
const SHIELD_FAR = { expressway: 300000, ah: 300000, national: 120000, local: 30000, city: 30000 };
const SHIELD_GAP_MAX = 50000;	// 방패 간격 상한(m) — 이름 반복(1,200m)보다 크게, 고고도에서 성기게
const SHIELD_GAP_K = 1.5;		// 간격 = AGL×K — 실거리 검사(v4)라 실효 간격 = K×AGL. 화면 폭 ≈ 2×AGL 이므로 노선당 화면 ~1.3개(실기 "너무 밀집" 2026-09-01)
const SHIELD_GAP_MIN = 2000;	// 간격 하한(m) — 저고도에서도 같은 번호가 화면에 몰리지 않게
const POI_SPRITE_IMAGE_URL = "./style/egis-sprite@2x.png";
const POI_SPRITE_JSON_URL = "./style/egis-sprite@2x.json";
// 워커에서 라벨을 그릴 때 쓸 한글 폰트(통짜 woff2, 모든 현대 한글 커버). ArrayBuffer로 받아 FontFace 등록.
// 모든 라벨(지명/POI/도로명)이 이 굵기 하나를 공유한다 — 등급 구분은 글자 크기(국가 18px)와
// 표시 거리(far)가 담당하므로 굵기를 나눌 필요가 없다.
// 폰트는 한 종류(Noto Sans KR 400)만 쓴다 — fonts/에 noto-sans-kr-400.woff2 하나, index.html @font-face도 하나.
// 볼드(700) 제거 요청으로 400. 예전엔 400 + 2px 검정 외곽선 조합이 획을 파고들어 뭉갰지만,
// 기본지도 외곽선을 1px로 줄여둔 상태라 다시 흐려지면 그쪽(setLabelMode의 outline)부터 의심할 것.
// **500 이다(2026-08-13).** 400 + 얇은 외곽선 조합은 위성 영상 위에서 글자가 배경에 녹아
// 시인성이 떨어졌다 — 튜토리얼 플레이그라운드(500 + 3px 검정 외곽선 + 단색 채움)와 나란히 놓고
// 비교해 그 레시피로 맞췄다. 되돌리려면 이 두 줄과 아래 LABEL_SOLID_FILL, setLabelMode 의 outline.
// (2026-08-19 에 400 으로 내렸다가 모바일 라벨 문제로 그날 작업을 함께 원복했다.)
// **400 이다(2026-08-27, 실기 지시 "웬만하면 bold 체 쓰지 말자").** 폰의 시스템 서체는 500 면이 없어
// 굵은 쪽으로 떨어지거나(삼성 서체는 Medium 이 이미 두껍다) 캔버스가 합성 굵기를 만들어 라벨이
// 볼드로 보였다. 위성 위 시인성은 굵기가 아니라 외곽선·단색 채움(LABEL_SOLID_FILL, setLabelMode 의
// outline)이 담당한다 — 흐려지면 그쪽을 조절할 것, 굵기를 올리지 말 것.
// iyeti78_260922 **저사양 프로파일**(`?lowspec=1`). index.html 의 SANDBOX_LOW_SPEC 과 같은
// 스위치지만 로드 순서에 기대지 않으려고 여기서 직접 읽는다(overlay.js 가 먼저 평가될 수 있다).
// 여기서 바꾸는 값은 전부 **화면을 깎는 거래**다 — 대가가 없는 것은 Phase 1 에서 이미 했다.
const SANDBOX_LOW_SPEC = (function () {
	try { return new URLSearchParams(location.search).get("lowspec") === "1"; } catch (e) { return false; }
})();

const LABEL_FONT_WEIGHT = 400;
const LABEL_FONT_WEIGHT_DARK = 400;
// 실제로 쓸 굵기 — labelDark에 따라 갈린다. 폰트 문자열을 만드는 모든 곳이 이 함수를 쓴다.
function labelWeight() { return labelDark ? LABEL_FONT_WEIGHT_DARK : LABEL_FONT_WEIGHT; }
// 모든 라벨(지명/POI/도로명)이 공유하는 서체. **한 곳에서만 정한다** — 도로명만 다른 서체로 바꾸면
// 지명/POI와 섞여 지도가 지저분해진다. overlay.js·overlay-worker.js의 폰트 문자열과 워커 FontFace 등록이
// 모두 이 값을 따르고, index.html의 @font-face 이름도 같아야 한다.
// **기본은 시스템 서체다**(웹폰트 미사용). 웹폰트는 첫 라벨이 나오기까지 woff2 다운로드를
// 기다리게 하고, OS 기본 한글 서체만으로도 라벨 품질이 충분하다(튜토리얼 샘플이 그 증거).
// 「라벨 서체」 드롭다운으로 Noto Sans KR 를 고르면 그때 woff2 를 받아 워커에 등록한다.
const LABEL_FONTS = {
	// **generic sans-serif 하나만 준다.** system-ui 를 앞에 두면 윈도우에서 Segoe UI 가 잡히고
	// 한글은 글자마다 Malgun Gothic 으로 폴백해 라틴/한글 획 굵기가 어긋난다 — 튜토리얼
	// 플레이그라운드가 쓰는 것과 같은 값(sans-serif)이 실측으로 가장 깔끔했다.
	system: { name: "시스템 기본", stack: 'sans-serif', slug: null },
	// fileWeight = **실제로 있는 woff2 파일의 굵기**. 렌더 굵기(LABEL_FONT_WEIGHT=500)와 다를 수 있다
	// — fonts/ 에는 400 만 있고 500 은 브라우저가 합성한다. 둘을 같은 값으로 보면 없는 파일을
	// 요청해 404 가 난다(실제로 겪음).
	"noto-sans-kr": { name: "Noto Sans KR", stack: '"Noto Sans KR", sans-serif', slug: "noto-sans-kr", fileWeight: 400 }
};
let labelFontKind = "system";
// 폰트 문자열을 만드는 **모든 곳**이 이 스택을 쓴다(메인·워커 공통). 도로명만 다른 서체를 쓰면
// 지명/POI 와 섞여 지도가 지저분해지므로 한 곳에서만 정한다.
function labelFontStack() { return (LABEL_FONTS[labelFontKind] || LABEL_FONTS.system).stack; }
function labelFontUrl(kind) {
	let f = LABEL_FONTS[kind];
	return (f && f.slug) ? ("./fonts/" + f.slug + "-" + (f.fileWeight || LABEL_FONT_WEIGHT) + ".woff2") : null;
}
// **도로명 글자 모양은 지명과 동일하다 — 전용 상수를 두지 않는다.**
// 서체/굵기(LABEL_FONT_FAMILY, LABEL_FONT_WEIGHT), 크기(PLACE_TEXT_SIZE), 외곽선(labelOutlineWidth + 1),
// 그림자 없음까지 buildPlaceImage와 같은 값을 쓰고 **채움색만 등급/구조물색**이다(buildRoadImage 참고).
// 예전에는 ROAD_FONT_WEIGHT / ROAD_TEXT_SIZE / ROAD_OUTLINE_WIDTH / ROAD_SHADOW_* 를 따로 두고
// 조절했는데(400굵기·12px·외곽선 1~2·그림자 0~3회·블러 3~8) 아래 실측을 오가며 결국 지명 레시피로 통일했다.
// 다시 도로명만 따로 튜닝하려는 사람을 위해 그때 측정한 값을 남긴다
// (밝은 벡터지도 배경 / 대비비 = 채움색과 바로 밖 2px 링의 WCAG 비, 권장선 4.5 / 검정면적 = 글자영역 near-black 비율):
//   외곽선1 그림자없음        = 미달, "흐리다"
//   외곽선1 ×1회 blur4       = 4.04 / 17.7%   ← 미달
//   외곽선1 ×1회 blur8       = 3.79 / 15.4%   ← 블러만 넓히면 더 흐려진다(같은 잉크가 넓게 퍼짐)
//   외곽선1 ×2회 blur3~8     = 5.3~5.5 / 26~30%  ← PASSES가 시인성을 정하고 BLUR는 번짐 인상만 정한다
//   외곽선2 ×1회 blur4       = 6.41 / 35.2%   ← 대비는 높지만 검정 면적이 두 배, "거의 까맣다"
// 외곽선을 2로 올리면 안 되는 이유: strokeText는 획 경로를 중심으로 그려서 **안쪽으로도** 번지고,
// 작은 한글은 획 사이 간격이 1~2px이라 그 간격이 검정으로 메워진다.
//
// **고DPI 라벨 (모바일 글자 깨짐 대응).** 엔진은 라벨 텍스처를 CSS 픽셀 기준으로 매핑하므로
// 1배로 구우면 모바일(DPR 2~3)에서 2~3배 확대되어 깨진다(지명/POI는 NEAREST라 계단, 도로명은 흐림).
// 그래서 비트맵을 LABEL_DPR 배로 굽고 **point.imageScale(=1/LABEL_DPR)로 화면 크기를 되돌린다** —
// 크기는 CSS 픽셀 그대로, 텍셀 밀도만 DPR배. (예전 "치수에 DPR을 곱하지 말 것" 메모는 imageScale
// 보정이 없던 시절 — 그땐 라벨이 그냥 커졌다.) 캔버스는 ctx.scale(DPR)로 통일하되, canvas 2D의
// shadow*는 transform 미적용이라 굽는 쪽에서 직접 DPR을 곱는다. imageScale은 setImage보다 먼저
// 설정할 것 — 엔진이 setImage 시점에 imageScale != 1 이면 LINEAR 필터를 고른다.
// 글자를 "키우려면" 여전히 PLACE_TEXT_SIZE 를 올린다(LABEL_DPR은 크기가 아니라 선명도 축이다).
// iyeti78_260803 상한 3 → 2: 라벨 텍스처 픽셀이 DPR² 로 늘어 DPR3 폰에서 라벨당 9배였다 —
// 저고도(매장 라벨 1만+ 생성)에서는 라벨 텍스처만 수백 MB 가 된다.
//
// iyeti78_260803 상한 3 → 2: 라벨 텍스처 픽셀이 DPR² 로 늘어 DPR3 폰에서 라벨당 9배였다 —
// 저고도(매장 라벨 1만+ 생성)에서는 라벨 텍스처만 수백 MB 가 된다. 2로 낮추면 메모리 2.25배
// 절감이고 선명도는 1x 대비 여전히 크게 개선(2배 해상도). 화질이 아쉬우면 3으로 되돌릴 것.
//
// **2026-08-19: 1 로 바꿨다가 되돌렸다.** 데스크톱 배율 125%(DPR 1.25)에서 0.8 배 축소가 획을
// 찌그러뜨려 1 로 고정해 봤지만, **실기 모바일에서 지명·POI 글자가 가로줄로 찢어졌다**
// (imageScale = 1 이면 엔진이 NEAREST 를 고르는데, 엔진이 라벨 쿼드를 조금이라도 스케일하면
// 텍셀을 건너뛴다 — JSPoint.cpp 의 필터 선택 주석과 같은 현상). 모바일이 우선이라 원복.
// ── URL 스위치 ─────────────────────────────────────────────────────────
//   ?labelsize=0.8   글자 크기 배율(메뉴 「라벨 크기」와 같은 값을 URL 로)
const LABEL_QUERY = (function () {
	try { return new URLSearchParams(location.search); } catch (e) { return null; }
})();
function labelQueryNum(key, lo, hi) {
	if (LABEL_QUERY == null) { return NaN; }
	let v = parseFloat(LABEL_QUERY.get(key));
	return (isFinite(v) && v >= lo && v <= hi) ? v : NaN;
}
// iyeti78_260922 **도로명은 엔진 라벨(POI 방식)로만 그린다.** 2026-09-21 에 타일에 직접 그리는
// 경로를 넣었다가 같은 날 실기가 기각했고("원래대로 돌리자, 지금 너무 이상하다"), 그 뒤 기본
// 꺼짐으로만 남아 있었다 — 죽은 분기가 캐시 키 성분과 SW·워커 핸드셰이크를 계속 끌고 다녀서
// 걷어냈다(실기 "타일에 그리는 건 빼야지"). 되살리려면 git 이력의 `drawRoadNames` 를 찾을 것.
// **라벨 비트맵 배율은 1 고정 — 축소(리샘플)를 하지 않는다(2026-08-19).** 실기 증거 세 가지가
// 한 방향을 가리킨다: 데스크톱 100%(imageScale 1) 정상 / 125%(0.8) 찌그러짐 / 모바일 DPR 2.6(0.5)
// 찢어짐 — **배율이 1 에서 멀어질수록 심해진다.** 그래서 굽는 크기 그대로 1:1 로 그린다.
// (2026-08 모바일 라벨 찢어짐 조사에서 ?labeldpr / ?label1to1 / ?hidpi / ?labelpot / ?labelpad /
//  ?labelpat / ?labelwoff / ?labelwsweep / ?labeldiag 진단 스위치를 달았다가 조사 종료로 걷어냈다
//  (2026-08-27) — 경위와 복원은 git 이력의 "라벨" 커밋들을 볼 것.)
const LABEL_DPR = 1;
// 라벨 비트맵 폭·높이를 4의 배수로 — 폭이 4의 배수가 아닌 RGBA 텍스처에서 드라이버 행 정렬(stride)이
// 어긋나는 사례가 있어 방어적으로 맞춘다. 남는 자리는 투명이고 글자는 가운데 정렬이라 화면상 차이 없음.
const LABEL_W_ALIGN = 4;
function labelAlignUp(v) {
	let a = LABEL_W_ALIGN; return (a <= 1) ? v : Math.ceil(v / a) * a;
}
// **모든 텍스트 라벨(지명/POI/도로명) 공통의 얇은 다크 그림자.**
// 검정 외곽선(labelOutlineWidth + 1)만으로는 밝은 벡터지도 배경에서 대비가 부족했다 —
// 밝은 배경 실측(대비비 / 글자영역 near-black 비율):
//   도로명(주황) 그림자없음 = 3.23 / 32.6%   →  a0.45 blur3 = 4.28 / 40.6%   →  a0.6 = 4.47 (현재)
//   지명(흰색)  그림자없음 = 4.81 / 28.8%   →  a0.45 blur3 = 6.32 / 36.8%
// 알파를 0.3~0.6으로 바꿔도 near-black 면적은 40.1~40.8%로 거의 같다(경계 밖만 옅게 변함)
// → 대비는 알파로 올리고 "까맣게 보이는" 정도는 거의 그대로 유지된다. 더 필요하면 0.6까지(대비 4.47).
// **흰색 그림자는 쓰지 말 것**: 글자가 흰색/밝은 등급색이라 헤일로가 글자와 밝기가 같아져 분리가 안 되고,
// 위성영상 배경에서는 글자 식별 대비가 오히려 떨어진다(7.77 → 6.24). 헤일로는 글자와 반대 밝기여야 한다.
// 외곽선을 더 두껍게 하는 방향도 막혀 있다 — strokeText는 안쪽으로도 번져 획 사이를 검정으로 메운다.
// 투명도 없이 불투명 검정 — 알파를 섞으면 배경이 비쳐 흐려 보인다.
// 라벨 테두리(외곽선) 색 — **글자와 반대 밝기여야 분리 역할을 한다.**
//   밝은 글자(위성/래스터) → 검정 테두리 + 검정 그림자
//   진한 글자(벡터지도)     → **흰색 테두리**, 그림자는 없음(검정 그림자를 얹으면 흰 테두리와 싸운다)
const LABEL_OUTLINE_COLOR = "rgba(0,0,0,1.0)";
const LABEL_OUTLINE_COLOR_DARK = "rgba(255,255,255,1.0)";
function labelOutlineColor() { return labelDark ? LABEL_OUTLINE_COLOR_DARK : LABEL_OUTLINE_COLOR; }
// iyeti78_260921 **밝은 OSM 에서는 흰 글로우를 깐다**(실기 "shadow 효과를 넣으면 글자가 잘
// 보이겠지?"). 같은 날 흰 테두리(3px)를 뺐는데, 그 뒤 진한 글자가 복잡한 배경(도로·건물·녹지)
// 위에서 묻히는 구간이 남는다. **검정 그림자는 답이 아니다** — 밝은 배경 + 진한 글자에서는
// 대비를 거의 안 올리고 글자만 굵고 흐릿해 보인다. 지도 관행은 **밝은 헤일로**다.
// 하드 스트로크(걷어낸 것)와 다른 점: blur 로 부드럽게 번지므로 **글자 획을 두껍게 만들지 않고**
// 획 사이를 메우지도 않는다(3px 테두리를 뺀 이유가 그것이었다).
// `?labelglow=0` 이면 끈다.
const LABEL_GLOW_COLOR = "rgba(255,255,255,0.95)";
const LABEL_GLOW_BLUR = 3;			// px(DPR 배). 3 이면 획 주변 1~2px 이 밝아진다
let LABEL_GLOW = true;
try { if (new URLSearchParams(location.search).get("labelglow") === "0") { LABEL_GLOW = false; } } catch (e) {}
// 글자 채움 직전에 글로우를 건다. 채움 뒤에는 반드시 지운다(다음 그리기로 새면 배지까지 번진다).
function labelGlowOn(ctx) {
	if (!LABEL_GLOW || !labelDark) { return false; }
	ctx.shadowColor = LABEL_GLOW_COLOR;
	ctx.shadowBlur = LABEL_GLOW_BLUR * LABEL_DPR;
	ctx.shadowOffsetX = 0;
	ctx.shadowOffsetY = 0;
	return true;
}
function labelGlowOff(ctx) {
	ctx.shadowColor = "rgba(0,0,0,0)";
	ctx.shadowBlur = 0;
	ctx.shadowOffsetY = 0;
}
const LABEL_SHADOW_COLOR = "rgb(0,0,0)";
const LABEL_SHADOW_BLUR = 3;
const LABEL_SHADOW_OFFSET_Y = 1;

// ---- 베이스맵별 라벨 스타일 --------------------------------------------------------------
// 위성영상/래스터(어두운 배경): 밝은 글자 + 검정 테두리.
// 벡터지도(밝은 베이지 배경): **테두리 없이 진한 색**. 밝은 배경에서는 검정 테두리가 오히려
// 글자를 뭉개고 지저분해 보이므로, 실제 지도들처럼 어두운 글자색으로 대비를 만든다.
// labelDark가 true면 아래 *_DARK 색과 외곽선 0을 쓴다(setLabelMode가 베이스맵에 따라 설정).
let labelDark = false;
// 라벨 테마 — 베이스맵/벡터 스타일에 따라 라벨 렌더링을 바꾼다(시인성).
//  "light" 기본지도(위성): 밝은 글자 + 검정 테두리 1px (현행)
//  "dark"  밝은 벡터 스타일: 진한 색 짝 + 테두리 2px (현행)
//  "night" 어두운 벡터 스타일(Dark Matter, Fiord): 밝은 글자/원색 도로색 + 테두리 2px
//  "mono"  고대비 흑백 스타일(Toner): 흰 글자 + 검정 테두리(도로명도 흰색 통일) — 흑/백 어디서든 읽힘
let labelTheme = "light";
// mono 테마의 도로명 글자색. 검정 테두리와 짝인 흰색 — Toner는 도로가 전부 검은 선이라
// 어두운 글자는 테두리를 둘러도 묻힌다(실화면 확인). 흰 글자+검정 테두리는 흑/백 모두에서 읽힌다.
const ROAD_MONO_COLOR = [255, 255, 255];
const PLACE_TEXT_COLOR = [255, 255, 255];
const PLACE_TEXT_COLOR_DARK = [33, 33, 40];
const POI_TEXT_COLOR_DARK = [45, 45, 54];
// 등급/구조물 진한 색 — 밝은 색의 어두운 짝. 계산하지 않고 직접 지정한다.
const ROAD_CLASS_COLOR_DARK = {
	motorway:      [150, 72, 8],	motorway_link: [150, 72, 8],
	trunk:         [132, 92, 8],	primary:       [132, 92, 8],	trunk_link: [132, 92, 8],
	secondary:     [110, 96, 30],	tertiary:      [110, 96, 30]
};
const ROAD_DEFAULT_COLOR_DARK = [110, 96, 30];
const ROAD_STRUCT_COLOR_DARK = {
	elevated:  [18, 82, 130],	// 고가 — 진한 파랑
	underpass: [12, 100, 84],	// 지하차도 — 진한 청록
	tunnel:    [78, 56, 142]	// 터널 — 진한 보라
};

// **글자 내부 음영.** 채움을 단색이 아니라 세로 그라디언트로 준다:
//   위쪽 = 기본색을 흰색 쪽으로 LIFT만큼 밝게, 아래쪽 = 기본색을 DROP만큼 어둡게.
// 위가 들리고 아래가 가라앉아 글자 안쪽에 그림자가 깔린 것처럼 보인다(평평한 단색보다 또렷하고 입체적).
// 밝은 글자(위성영상용)와 진한 글자(벡터지도용) 양쪽에 같은 규칙으로 적용된다.
// LIFT/DROP 둘 다 0이면 단색과 동일. 각각 0.3/0.25 정도가 자연스럽고, 키우면 위가 하얗게 뜨거나
// 아래가 검게 뭉친다.
// **음영 방향은 배경에 따라 갈라야 한다(계산으로 확인).** 병목은 글자에서 배경과 대비가 가장 약한 끝이다:
//   어두운 배경 + 밝은 글자(위성영상): 위를 밝히면 위끝 대비 4.27→5.04로 이득이고 병목은 그대로.
//     반대로 아래를 어둡게 하면 아래끝이 4.27→2.24로 떨어져 그게 병목이 된다 → DROP은 작게.
//   밝은 배경 + 진한 글자(벡터지도): 정반대. 아래를 어둡게 하면 아래끝 4.98→7.55로 이득이고 병목 유지.
//     위를 밝히면 위끝이 4.98→2.50으로 떨어진다 → LIFT는 작게.
// 한동안 두 모드에 같은 값(0.32/0.28)을 썼는데 그건 양쪽 모두 병목을 깎는 설정이었다.
// **글자 채움은 단색이다(2026-08-13).** 세로 음영은 글자 아래쪽을 어둡게 만들어 위성 영상
// 위에서 획이 배경에 묻혔다 — 플레이그라운드(단색)와 비교해 확인. 아래 SHADE_* 는 그라디언트를
// 되살릴 때를 위해 값만 남겨 둔다(LABEL_SOLID_FILL=false 로 켜진다).
const LABEL_SOLID_FILL = true;
const LABEL_SHADE_LIFT = 0.32;		// 밝은 글자(위성/래스터): 위를 밝게
const LABEL_SHADE_DROP = 0.10;		//                        아래는 살짝만
const LABEL_SHADE_LIFT_DARK = 0.08;	// 진한 글자(벡터지도): 위는 살짝만
const LABEL_SHADE_DROP_DARK = 0.32;	//                     아래를 어둡게(내부 그림자)
function labelFillStyle(ctx, rgb, yTop, yBottom) {
	if (LABEL_SOLID_FILL) { return "rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")"; }
	let lift = labelDark ? LABEL_SHADE_LIFT_DARK : LABEL_SHADE_LIFT;
	let drop = labelDark ? LABEL_SHADE_DROP_DARK : LABEL_SHADE_DROP;
	if (lift <= 0 && drop <= 0) { return "rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")"; }
	let up = (c) => Math.round(c + (255 - c) * lift);
	let down = (c) => Math.round(c * (1 - drop));
	let g = ctx.createLinearGradient(0, yTop, 0, yBottom);
	g.addColorStop(0, "rgb(" + up(rgb[0]) + "," + up(rgb[1]) + "," + up(rgb[2]) + ")");
	g.addColorStop(0.55, "rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")");
	g.addColorStop(1, "rgb(" + down(rgb[0]) + "," + down(rgb[1]) + "," + down(rgb[2]) + ")");
	return g;
}

// 라벨 글자 한 줄을 그린다 — 지명/도로명이 공유한다(POI는 배지 배치가 있어 따로).
// labelOutlineWidth > 0 이면 검정 외곽선 + 얇은 다크 그림자를 먼저 깔고(그림자는 외곽선에만 걸어
// 글자 안쪽이 어두워지지 않게 채움 전에 지운다), 0이면 둘 다 생략하고 채움만 한다(벡터지도).
function drawLabelText(ctx, text, cx, cy, rgb, canvasH) {
	if (labelOutlineWidth > 0) {
		ctx.lineWidth = labelOutlineWidth + 1;
		ctx.strokeStyle = labelOutlineColor();
		// 그림자는 검정이라 밝은 글자 모드에서만 쓴다(흰 테두리 위에 얹으면 서로 상쇄돼 지저분해진다).
		if (!labelDark) {
			ctx.shadowColor = LABEL_SHADOW_COLOR;
			ctx.shadowBlur = LABEL_SHADOW_BLUR * LABEL_DPR;
			ctx.shadowOffsetX = 0;
			ctx.shadowOffsetY = LABEL_SHADOW_OFFSET_Y * LABEL_DPR;
		}
		ctx.strokeText(text, cx, cy);
		ctx.shadowColor = "rgba(0,0,0,0)";
		ctx.shadowBlur = 0;
		ctx.shadowOffsetY = 0;
	}
	ctx.fillStyle = labelFillStyle(ctx, rgb, 0, canvasH);
	// 글로우는 **두 번 그려** 진하게 만든다 — 한 번이면 밝은 배경에서 거의 안 보인다.
// iyeti78_260921 **겹쳐 그리기를 1회로 줄였다**(실기 "poi 볼드체 해제하자").
// 글로우를 진하게 하려고 같은 글자를 2번 겹쳐 그렸는데, 그러면 안티에일리어싱 가장자리에
// 커버리지가 쌓여 **글자가 굵어 보인다**. 폰트 굵기는 원래 400 이고 파일도 400 한 종류뿐이라
// 진짜 볼드가 아니었다 — 원인은 이 중첩이었다. 글로우가 약해지면 blur 를 올릴 것(alpha 가 아니라).
	if (labelGlowOn(ctx)) { ctx.fillText(text, cx, cy); labelGlowOff(ctx); }
	ctx.fillText(text, cx, cy);
}

// **place 는 줌마다 다른 것이 들어 있다 — 상위 집합이 아니다.** 실측(도쿄 상공 한 컬럼, 타일당 개수):
//   z0~1 country/continent 만 | z2 state 959·province 140·country 129 | z6 city 45·province 41
//   z13 8개뿐 | **z14 는 neighbourhood 186 + quarter 44 로 국가·시도가 아예 없다.**
// 그래서 낮은 줌을 빼면 세계 뷰에서 국가명이 안 나온다. 예전엔 6부터라 z2 타일 하나(country 129개)를
// 못 받고 z6(country 1개) 타일을 수백 장 받아야 했는데 MAX_TILES_PER_ZOOM 에 걸려 통째로 스킵됐다.
// 낮은 줌은 화면 전체가 타일 1~2장이라 비용이 거의 없다.
const PLACE_FETCH_ZOOMS = [4,5,6,7,8,9,10,11,12,13,14];	// place fetch 줌 (z14가 행정동까지 커버)
// poi 소스레이어는 z11~14 에만 있다(서버 TileJSON). **z13 이 z14 의 부분집합이 아니다** —
// 실측으로 z13 타일 하나에 z14 자식 4장에 없는 poi 가 33개 있었다. 그래서 여러 줌을 함께 받는다.
const POI_FETCH_ZOOMS = [10,11,12,13,14];
// ── 산봉우리(mountain_peak) ───────────────────────────────────────────────
// **z7~z12 에만 있다**(서버 실측 2026-08-24: z6 이하·z14 는 레이어 자체가 없음). 줌마다 내용이 달라
// (z7 64개 / z9 90개 / z12 10개, 상위 줌의 부분집합이 아니다) 세 줌만 골랐다 — z7 광역 개괄 /
// z10 산군 상세 / z12 근거리. z8·z9 는 z7·z10 과 겹치면서 개수만 늘어 중복 제거 비용만 커진다.
const PEAK_FETCH_ZOOMS = [7, 10, 12];
// 산 라벨 색. 지명 등급색(금·주황·흰·하늘)과 섞이지 않게 **갈색 계열**로 갈랐다.
// 위성/야간(밝은 글자) = 연한 흙색, 밝은 벡터지도(진한 글자) = 진한 갈색 — 지명·도로명과 같은 짝 규칙.
// ── 강 이름(waterway) — 산과 같은 칩(「자연」), 같은 레이어 ───────────────
// 실측(2026-08-24, 한강 하구·낙동강 중류 컬럼): **줌마다 나오는 강이 다르다.**
//   z4  river 9개인데 **이름이 전부 없음** → 쓸 수 없다
//   z6  압록강·낙동강·대동강(큰 강만)   z8  북한강      z9  지천까지 25~30개(왕숙천·양재천·금호강)
//   z10 8~9개                          z12 한강 + canal 21(경인아라뱃길·동부간선수로)   z14 stream 2(계양천)
// 그래서 [6,9,12] 를 쓴다 — 큰 강 / 지천 / 도심 하천·운하. 산(z7·10·12)과 겹치는 줌은 z12 뿐이라
// 세 줌 모두 place·road 가 이미 받는 타일이므로 **추가 fetch 는 없다**(같은 pbf 에서 레이어 하나 더 읽기).
const RIVER_FETCH_ZOOMS = [6, 9, 12];
// 등급별 표시거리(m). 강 이름은 선 위 한 점에 놓으므로 도로명과 같은 성격이다.
const RIVER_CLASS_FAR = { river: 150000, canal: 40000, stream: 15000 };
// 강 라벨 색 — 물색 계열(지명 하늘색보다 진하게, 산 갈색과 대비).
const RIVER_COLOR = [150, 205, 235];
const RIVER_COLOR_DARK = [22, 84, 130];
// 중복 제거 격자(도). 굵게 잡는 이유는 overlay-worker.js 의 id 생성 주석 참고(줌 간 좌표 양자화 오차).
const PEAK_GRID = 0.02;			// ≈ 2.2km
// iyeti78_260928 **바다 이름의 외국어 표기 override**(실기 "日本海 / 동해라고 되어 있는데
// 한자로도 東海로 바꾸자"). 병기(2행) 모드에서 2행에 원본 `name:ja`/`name:zh` 가 그대로 나오는데,
// 동해는 OSM 원본이 「日本海」다. 우리 지도의 표기 정책은 한국 관례를 따른다.
// **원본 데이터를 고치는 것이 아니라 표시만 바꾼다** — 키는 `name:ko`(1행에 쓰는 값)다.
// 여기 없는 이름은 종전대로 원본을 그대로 쓴다.
const WATER_NAME_FOREIGN = {
	"동해": { ja: "東海", zh: "東海" },
};

// ── 자연지물 이름 확장(2026-09-01): 호수·만(water_name) + 공원·보호구역(park 의 name) ──
// 같은 칩(「자연」)이 켠다. 줌은 실측 census(z8·11·14 존재) — z14 는 이미 받는 타일이라 추가 fetch 최소.
// iyeti78_260928 **바다 이름을 추가한다**(실기 "지명에 바다 이름도 나와야 하는 거 아닐까").
// 종전에는 표에 lake/bay 만 있었고, water_name 핸들러가 `far == null` 이면 그냥 건너뛰어
// **sea 가 통째로 버려지고 있었다** — 데이터가 없어서가 아니다.
// 실측(타일서버 /data/v3, 한반도 주변 + 전세계 표본): class 분포는
//   sea 122건(z0~11) · lake 100(z4~8) · bay 83(z1~6) · strait 16(z4~9)
// 한반도 3면이 모두 있다(name:ko 포함):
//   동해   z2~10  @134.49,39.74    황해 z2~10 @123.99,36.00
//   남해   z8~11  @128.06,34.13    동중국해 z2~7 @125.00,29.00
// **줌을 하나 내렸다**: 동해·황해는 z8 에 있지만 남해는 z8~11, 대양(북태평양·지중해 등)은 z2~4 에만
// 있다. z4 를 더해 지구본 화면에서도 바다 이름이 뜨게 한다(place 도 z4 부터 받으므로 새 줌이 아니다).
const WATERNAME_FETCH_ZOOMS = [4, 8, 11];
// far: 바다는 지명으로 치면 대륙(4,000,000)과 광역권(1,500,000) 사이 규모다. 2,000,000 이면
// 지구본에서 보이고 도시 줌에서는 사라진다. strait(해협)은 실측 대부분이 일본 연안의 아주 작은
// 물목(「牛窓瀬戸」류 16건)이라 가까이서만 — 그래서 bay 보다도 짧게 준다.
const WATERNAME_CLASS_FAR = { sea: 2000000, lake: 40000, bay: 30000, strait: 20000 };	// 물색(RIVER_COLOR)을 그대로 쓴다
const PARK_FETCH_ZOOMS = [8, 11];
const PARK_CLASS_FAR = { national_park: 150000, nature_reserve: 40000, protected_area: 40000 };
const PARK_COLOR = [170, 216, 170];		// 위성(밝은 글자) — 연녹
const PARK_COLOR_DARK = [40, 108, 52];	// 밝은 벡터지도 — 진녹
// 공항(aerodrome_label) — 지명 칩이 켠다. name + IATA 코드(2행). z8·11 에만 있다(실측).
const AERO_FETCH_ZOOMS = [8, 11];
const AERO_FAR = 150000;
const PEAK_COLOR = [222, 196, 160];
const PEAK_COLOR_DARK = [104, 66, 30];
// building 은 z13~14 에만 있고 압출 비용이 커서 최상세 한 줄만 쓴다. refillBuildings 도 이 값을 본다.
const POI_FETCH_ZOOM = 14;

// 콜백당 fetch 타일 수 상한 (넓은 범위 요청 시 브라우저 커넥션 고갈 방지)
const MAX_TILES_PER_ZOOM = 14;

// place.class -> 표시 거리(near~far). 굵기는 LABEL_FONT_WEIGHT(400) 하나로 통일, 크기는 등급 배율.
// 등급 구분은 far(표시 거리)만이 담당한다 — 크기와 굵기는 모든 등급이 동일하다.
// far는 지구 반지름보다 훨씬 작게(수평선 볼 때 반대편이 비쳐 보이는 것 방지), 작은 등급일수록 짧게(밀집 방지).
// near는 기본 없음(가까이 가면 사라지는 문제 방지). 단 국가는 도시가 보이면(city far=800,000) 숨기려고 near를 둠.
const PLACE_CLASS_STYLE = {
	continent:     { far: 4000000 },
	country:       { near: 800000, far: 100000000 },	// 도시 나오면 국가명 숨김(near). 멀리선 항상 보임(far 무제한)
	region:        { far: 1500000 },	// 광역권. country(near 800000)와 state 사이를 메운다
	// 한국의 도(경기도/강원도…)는 OSM에서 province다. 빠져 있으면 PLACE_DEFAULT_STYLE(far 60000)로
	// 떨어져 국가가 사라진 뒤 한참 줌인해야 나타난다 → 시도 단계가 통째로 비어 LOD가 끊긴다.
	// near: 도시(far 250000)가 나오면 시도명은 숨긴다. country가 near 800000으로 사라지는 것과 같은 방식.
	// 250000보다 조금 낮게 둬서 200000~250000 구간은 둘 다 보이게(전환 순간 비지 않도록).
	// iyeti78_260921 **시도는 줌인해도 숨기지 않는다**(실기 "시도 구군 행정동은 항상 나와야
	// 할 거 같다"). 전에는 near 200000 이 걸려 있어 20만m 안으로 들어가면 시도명이 사라졌다 —
	// 국가명이 도시가 나오면 숨는 것과 같은 LOD 규칙이었는데, 시내에서 "여기가 어느 도인지"가
	// 통째로 비는 결과가 됐다. country 의 near(800km)는 그대로 둔다(그건 실제로 겹쳐 보인다).
	province:      { far: 900000 },	// 시도 (state와 동급)
	state:         { far: 900000 },
	city:          { far: 250000 },	// 시: 고속도로(far 180000)보다 먼저 나오도록 크게
	island:        { far: 250000 },
	town:          { far: 60000 },	// 읍/면
	village:       { far: 30000 },
	// 구/군·행정동은 표시 거리를 두 배로 — 15~30km 는 "도시를 보는 고도"에서 이미 사라져
	// 행정 단위 계층이 끊겼다(실기 "rank 가 높은데 안 보인다").
	suburb:        { far: 60000 },	// 구/군
	hamlet:        { far: 18000 },	// 작은 마을 — village(30km)보다 뒤에 나와야 계층이 안 뒤집힌다
	neighbourhood: { far: 30000 },	// 행정동
	quarter:       { far: 30000 }
};
// **지명 등급 순위**(작을수록 큰 단위). 아래 밀도 격자가 "누가 자리를 이기는가"를 이걸로 정한다.
const PLACE_RANK = {
	continent: 0, country: 1, region: 2, province: 3, state: 3,
	city: 4, island: 4, town: 5, village: 6, suburb: 6,
	hamlet: 7, neighbourhood: 7, quarter: 7
};
const PLACE_RANK_DEFAULT = 7;
// **지명 밀도 격자(2026-08-26).** 지명은 far(표시거리) 안이면 전부 라벨이 됐다 — 도심에서 동 이름
// 수십 개가 한꺼번에 나오고, 그 뒤를 엔진 declutter 가 "가까운 것부터" 임의로 쳐내니 등급이 뒤섞여
// 보인다(실측 서울 30km: 후보 351 중 291 탈락, 남은 건 시·구·동이 섞인 상태). 그래서 **만들기 전에**
// 등급 인지 격자로 고른다 — 큰 단위일수록 넓은 자리를 차지하고, 그 자리에는 같거나 작은 단위가 못 들어온다.
// 셀은 고도에 비례한다(POI 격자와 같은 방식) → 줌아웃해도 **화면상 간격이 대체로 일정**하다.
const PLACE_CELL_ALT_RATIO = 0.055;	// 셀(m) = 고도 × 이 값 × 등급배율
const PLACE_CELL_MIN = 250;			// 하한(m) — 근접 줌에서 동네 이름이 통째로 사라지지 않게
const PLACE_CELL_MAX = 120000;		// 상한(m) — 전국 뷰에서 도시가 한두 개만 남지 않게
// 등급배율: 시/도는 넓게 벌리고 동네는 촘촘하게. 이 비율이 곧 "한 화면에 몇 단계가 섞이는가"를 정한다.
const PLACE_RANK_SPAN = [3.0, 3.0, 2.4, 2.0, 1.6, 1.2, 1.0, 0.8];
const PLACE_DEFAULT_STYLE = { far: 60000 };
// iyeti78_260921 **모든 라벨이 한 크기·한 스타일이다**(실기 "색상과 방향을 제외하고 모든 글자의
// 크기와 스타일을 맞추자"). 종류별로 기준 크기가 갈려 있었다 — 지명 14 / POI 12 / 방패 11.
// 이제 **구분은 색과 표시 거리(far)만** 한다. 방향(도로명은 선을 따라 눕는다)도 그대로다.
// 등급별 크기 배율(PLACE_CLASS_SIZE)은 이미 전부 1.0 이라 이 통일로 마지막 크기 차가 사라진다.
// 되돌리려면 아래 상수를 다시 갈라 놓으면 된다(예전 값: 지명 14 / POI 12 / 방패 기준-3 / 2행 10).
const LABEL_TEXT_SIZE = 14;			// **모든 라벨의 단일 기준 크기**
// iyeti78_260921 **지명은 기준보다 2px 크게**(실기 지시). 지명은 화면에서 위치를 잡아 주는
// 기준점이라 먼저 읽혀야 한다 — 도로명·방패는 LABEL_TEXT_SIZE 그대로다.
// 산·강도 이 값을 쓴다(buildPlaceImage 공유) — 지명과 같은 성격이라 의도한 동작이다.
const PLACE_TEXT_SIZE = LABEL_TEXT_SIZE + 2;	// 지명·산·강 = 16
// **등급별 크기 배율.** 예전엔 국가도 동네도 같은 14px 라 세계 뷰에서 국가명이 배경에 묻혔다
// (실기: "지명이 잘 안 보인다"). 큰 단위일수록 크게 — 지도에서 위계는 색보다 크기가 먼저 읽힌다.
// **전부 1.0 — 등급별 크기 차이를 뺐다(2026-08-27, 실기 지시 "최초 로딩 크기로 다 맞추자").**
// 최초 로딩은 워커 준비 전이라 메인 폴백(등급 배율 없음, 14px)으로 굽는데, 베이스맵을 바꾸면
// 워커가 국가 1.4배(20px)로 다시 구워 "누를 때마다 글자 크기가 다른" 증상이 났다. 폰에서는
// 1.4배가 특히 커 보인다. 등급 구분은 색(placeColorByClass)과 표시 거리(far)가 담당한다.
// 되살리려면 예전 값: continent 1.45 / country 1.4 / region 1.2 / state·province 1.15 / city 1.05.
const PLACE_CLASS_SIZE = {
	continent: 1.0, country: 1.0,
	region: 1.0, state: 1.0, province: 1.0,
	city: 1.0, island: 1.0
};
// iyeti78_260921 **나라·도시·구만 2px 크게**(실기 지시). 나머지는 전부 LABEL_TEXT_SIZE 그대로다.
// **배율이 아니라 절대 px** 이다 — 배율로 주면 사용자 크기 배율(labelSizeScale)이나 밝은 모드
// -1px 과 곱해져 단계마다 다른 폭이 깎인다(같은 이유로 labelPx 도 절대값이다).
// 위 PLACE_CLASS_SIZE(배율)는 전부 1.0 이라 사실상 이 표가 유일한 크기 차다 — 되돌리려면 비우면 된다.
const PLACE_CLASS_SIZE_DELTA = {
	country: 2,		// 나라   = PLACE_TEXT_SIZE + 2 = 18
	city: 2,		// 도시(시) = 18
	suburb: 2		// 구/군   = 18
};
// iyeti78_260921 **POI 는 10px 고정**(실기 지시). 크기를 전부 통일한 뒤의 미세 조정이다 —
// POI 는 배지(아이콘 원)가 글자 위에 얹혀 라벨 덩어리가 이미 크고, 개수도 가장 많아 같은
// 크기로는 화면을 지배한다. **기준값에서 파생시키지 않고 절대값**으로 둔다 — 기준을 올릴 때
// POI 까지 같이 커지면 이 조정의 의도가 사라진다.
// 실기에서 12 -> 10 -> 11 -> 12 로 오갔다. 밝은 OSM 에서는 labelPx 가 -1 을 더 깎으므로
// 화면에 뜨는 값은 여기서 1 작다(12 -> 11px). 10 까지 내렸을 때 9px 이 되어 하한(8) 바로 위였다.
const POI_TEXT_FONT_SIZE = 12;		// 소스 캔버스 폰트 크기 (화면 크기는 minPixel로 고정)

// ── 이름 표기 모드 (2026-08-13) — 지명·POI·도로명 공통 ────────────────────────
//   'ko'      한글만   : name:ko → name (국내는 name 자체가 한글)
//   'foreign' 외국어만 : 선택 언어 → 영어 → 로마자 폴백(한글로는 안 내려간다)
//   'dual'    병기     : 1행 한글, 2행 선택 언어. **2행은 폴백하지 않는다** — 그 언어가 없으면
//                        한 줄로 남는다. 커버리지가 곧 데이터 현실이라 억지로 채우면
//                        "번역이 다 있는 것처럼" 보인다.
// 언어 커버리지 실측(서울 z14 한 장, 이름 있는 poi 6,030개): en 18% / ja 9% / zh 4% / latin 100%.
// **영어(name:en)와 로마자(name:latin)는 별개 선택지다** — 앞은 사람이 쓴 영문명
// (서울시청 → Seoul City Hall), 뒤는 자동 음역(→ Seoulsicheong)이다. 섞어 폴백하면 화면의
// 어느 쪽인지 알 수 없어 갈랐다. 한자 문화권에서 로마자는 믿을 수 없다(일본 한자에 중국어 병음).
let nameMode = "ko";				// 'ko' | 'foreign' | 'dual'
let nameOrder = "ko";				// 병기 순서: 'ko'(한글 먼저) | 'foreign'(외국어 먼저)
let labelSizeScale = (function () {		// 라벨 글자 크기 배율(메뉴에서 선택) — 굽는 크기를 바꾸므로 재생성 필요
	let q = labelQueryNum("labelsize", 0.5, 2.0);	// 진단 스위치(위 LABEL_QUERY 주석)
	if (isFinite(q)) { return q; }
	// 고DPI(모바일·레티나) 보정은 **1.0 — 뺐다(2026-08-27, 실기 결정 "모바일에서는 글자를 줄여도 된다").**
	// 예전엔 1.3 배로 구웠다: 비트맵을 축소하지 않는 대신(LABEL_DPR = 1) 화면이 DPR 배로 확대돼 글자가
	// 흐려 보이는 것을 크기로 보충하려던 것이다. 그런데 폰 화면은 CSS 폭이 400px 안팎이라 14px 기준
	// 라벨이 1.3 배면 화면의 1/8 을 차지해 지명이 지도를 덮었다(실기 스크린샷: 국가명이 대륙 크기).
	// 흐림은 크기로 메울 일이 아니라 1:1 로 풀 일이고(그건 엔진 입력 좌표 문제로 보류), 크기는 데스크톱과
	// 같은 1.0 이 지도 대비 비율로 자연스럽다. 메뉴의 라벨 크기 선택으로 언제든 바꿀 수 있다.
	return 1.0;
})();
let nameLang = "en";				// 'en'(사람이 쓴 영문명) | 'latin'(로마자 음역) | 'ja' | 'zh'
const POI_SUB_TEXT_SIZE = 10;		// 2행(외국어) 크기. 1행보다 작게 둬 주종을 구분한다
const POI_SUB_ALPHA = 0.82;			// 2행 투명도 — 1행이 먼저 읽히게

// 지명 등급색 — 등급이 높을수록 따뜻한 색(국가 금 → 시도 주황 → 시 흰 → 읍면 연하늘 → 동 하늘).
// 끄면 예전처럼 등급 구분 없이 테마 기본색이다.
// **밝은 배경(벡터지도)에는 진한 짝 테이블을 쓴다** — 도로 등급색(ROAD_CLASS_COLOR/_DARK)과 같은
// 이유이자 같은 방식이다. 밝은 색을 흰 테두리 위에 얹으면 글자가 배경에 묻히고, 그렇다고
// 일괄로 어둡게 곱하면 시(흰색)가 회색이 되어 **가장 중요한 등급이 제일 흐려진다**(실측).
const PLACE_CLASS_COLOR = {
	continent: [255, 255, 255], country: [255, 255, 255],	// 흰색 — 금색은 위성 위에서 튀어 보였다(실기)
	region: [255, 171, 102], state: [255, 171, 102], province: [255, 171, 102],
	city: [255, 255, 255], island: [255, 255, 255],
	town: [191, 224, 255], village: [191, 224, 255], suburb: [191, 224, 255], hamlet: [191, 224, 255],
	neighbourhood: [143, 208, 255], quarter: [143, 208, 255]
};
const PLACE_CLASS_COLOR_DARK = {
	continent: [33, 33, 40], country: [33, 33, 40],		// 흰색의 밝은-배경 짝 = 기본 진한 글자색
	// (국가는 색이 아니라 **크기**로 구분한다 — PLACE_CLASS_SIZE 에서 ×1.4)
	region: [168, 86, 16], state: [168, 86, 16], province: [168, 86, 16],
	city: [33, 33, 40], island: [33, 33, 40],			// 기본 진한 글자색 — 시가 가장 또렷해야 한다
	town: [40, 78, 120], village: [40, 78, 120], suburb: [40, 78, 120], hamlet: [40, 78, 120],
	neighbourhood: [28, 96, 150], quarter: [28, 96, 150]
};
let placeColorByClass = true;		// 지명 등급색 on/off
let poiColorByClass = true;			// POI 분류색(배지 색) on/off — 끄면 전부 기본 회색
// 거리(street) POI 표시 거리. **엔진의 far 는 3D 직선거리다** — 지면거리가 아니다.
// 그래서 이 값이 곧 "POI 가 보이는 최대 고도"이기도 하다: 고도가 far 를 넘으면 바로 발밑 POI 도
// 컬링된다. far=1800 기준 고도 300m 면 지면 반경 1,775m, 1,000m 면 1,497m, **1,800m 면 0m** 다.
// **"POI 가 왜 안 보이지"의 첫 번째 용의자는 거의 항상 이 값이다** — 필터·밀집 그리드보다 먼저 볼 것.
// 워커가 만든 개수([poi] 추가=N)와 화면에 보이는 개수가 다른 이유이기도 하다.
// 올리면 더 높은 고도까지 보이지만 라벨이 많아진다 — 밀도는 POI_CELL_MIN 으로 따로 잡는다.
// poiFilterRect(생성 필터)는 이 값의 1.5배로 따라 움직인다.
const POI_TEXT_FAR = 2000;			// 거리(street) POI 표시 거리 — 가까이서만 보임
const POI_SHOP_FAR = 800;			// 상업 매장(음식/소매/미용/숙박) 전용 표시 거리 — 완전 제외 대신 근거리에서만 노출
// **대중교통 스타일 전용 우대**(2026-09-03, 실기 "역사·출구가 좀더 상위에 나와야").
// 지하철 역·출구는 그 지도의 주인공인데 식당과 같은 2km 규칙에 묶여 있어 조금만 올라가면
// 통째로 사라졌다. far 를 늘리고(아래) 밀집 제거에서 **먼저 자리를 잡게** 한다.
const POI_TRANSIT_FAR = 60000;		// 역(railway) — 수도권 전체가 한 화면인 높이에서도 남는다(실기 2회 "좀더 멀리서")
const POI_ENTRANCE_FAR = 3000;		// 출구(entrance) — 역보다는 가까이서
// **지하철 출입구 POI**(2026-09-03, 실기 "지하철 출입구도 가까이 가면 poi로 표현하자").
// 타일 poi 의 entrance 로는 13개에서 멈춘다(`ref` 필드가 없고 `name` 이 4% 뿐) → 권역 파일
// (data/subway/*.json 의 exits, 전국 4,448개)이 원본이다. 광역에서는 타일에 찍힌 배지가
// 담당하고 여기서는 **가까이 왔을 때만** 세운다 — 역 하나에 출구가 8~12개라 조금만 올라가도
// 화면이 배지로 덮인다.
const POI_EXIT_FAR = 1500;			// 출입구 배지 표시거리(m)
// **자전거 종주길 이름표**(2026-09-04, 실기 "자전거 종주길은 도로명처럼 표현해 줘야지 /
// 벡터타일에 글자를 박으니 안보여"). 타일에 구운 글자는 256색 BMP 로 눌려 얇은 획이 뭉갠다 —
// 도로명과 같은 **엔진 라벨 + setLineAlign**(선을 따라 눕고, 카메라를 돌려도 매끄럽게 따라온다).
const CYCLE_NAME_FAR = 800000;		// 종주길 이름 — 전국 뷰(고도 400km)에서도 남아야 한다.
// **엔진 far 는 3D 직선거리**라 고도 400km 에서 100km 떨어진 라벨까지 거리가 412km 다 —
// far 를 400km 로 두면 화면 가장자리가 통째로 잘린다(실측: 만든 17개 중 화면 0개).
const POI_EXIT_MAX_ALT = 1000;		// 이 상대고도(AGL) 아래에서만 만든다
const POI_TRANSIT_CLASSES = ["railway", "entrance"];
// **앱 데이터는 `/data/` 밑에 두면 안 된다.** 배포 Caddy 가 `@tiles path /data/* /styles/*`
// 로 그 네임스페이스를 통째로 tileserver-gl 에 프록시한다 — 우리 파일은 서버에 있어도
// **404**(tileserver 의 Express 가 "Cannot GET" 을 준다)가 되고, 로컬 serve.py 에는 그
// 프록시가 없어 **로컬에서만 되고 배포에서만 안 되는** 증상이 된다(실기: 대중교통·자전거
// 둘 다 안 나옴, 2026-09-04). 렌더러(vector-tile-render.js)의 makeRegionSet 경로도 같은 값.
const SUBWAY_DIR = "./appdata/subway/";
const CYCLE_DIR = "./appdata/cycle/";
// **하이킹 노선 이름표**(2026-09-11, 자전거 종주길과 같은 구조) — 타일에는 굽지 않고
// 엔진 라벨 + setLineAlign 이 세운다(overlay-worker.js emitHikingNames). far 는 자전거와 같은
// 값을 쓴다 — 백두대간(667km)도 전국 뷰에서 남아야 한다.
const HIKING_DIR = "./appdata/hiking/";
const HIKING_NAME_FAR = 800000;
let transitLabelMode = false;		// 대중교통 스타일일 때만 켠다
let stationColourTable = null;	// [lon, lat, '#RRGGBB', …] — 역 좌표 → 노선색

// index.html 의 스타일 전환이 부른다.
window.setTransitLabelMode = function (on) {
	on = !!on;
	if (on === transitLabelMode) { return; }
	transitLabelMode = on;
	// 노선색 표를 같이 넘긴다 — 역 배지를 그 역의 노선색으로 칠한다(실기 "노선 색상에 맞게").
	// **타일에는 역이 어느 노선인지가 없다**(class=railway 뿐) → 권역 파일의 노선 좌표에서
	// 표를 만들어 **가장 가까운 노선의 색**을 쓴다. 세계 권역이 15개(1.1MB)라 통째로 들지 않고
	// **카메라가 든 권역만** 받는다(렌더러와 같은 index.json).
	if (on) { loadTransitColours(); }

	// 워커에 알리고 **다시 굽는다** — far 가 라벨에 박혀 있어 재생성해야 반영된다.
	// **retile 이 반드시 필요하다**: tileDone 이 "다 봤음"으로 굳어 있으면 우선권을 줘도
	// 그 타일을 다시 안 판다(자연 칩과 같은 함정 — 실측: 출구가 13개 그대로였다).
	try {
		// **두 워커 모두에 방송한다** — transit(대중교통 우대)는 primary 의 poi_ 역 배지(emph·색)와
		// secondary 의 ex_(출입구)/emitTransitExits 게이트가 같이 본다. 하나만 받으면 역 배지는
		// 커졌는데 출구는 그대로인 식으로 어긋난다.
		for (const w of poiWorkerAll()) {
			w.postMessage({ type: "labelopt", transit: on });
			// 끌 때는 출입구 표도 비운다 — 남겨 두면 다른 스타일에서 남색 배지가 떠 있다.
			// **같이 권역 래치를 풀어야 한다** — loadTransitColours 는 "같은 권역이면 리턴"이라
			// 풀지 않으면 다시 켤 때 표를 영영 안 넘긴다(노선색도 같이 죽는다).
			if (!on) { w.postMessage({ type: "labelopt", transitExits: [] }); }
			w.postMessage({ type: "retile", zooms: POI_FETCH_ZOOMS });
		}
		if (!on) { transitColourRegion = null; }
	} catch (e) {}
	try { clearPoi(); poi_map(); } catch (e) {}
};

// 계측 훅 — 살아 있는 라벨을 far 값별로 센다. 대중교통 우대가 실제로 걸렸는지
// (역 8000 / 출구 3000 이 생겼는지) 화면 없이 가릴 수 있다.
window.POI_FAR_STATS = function () {
	let c = {};
	for (let v of poiLive.values()) { let k = String(v.far); c[k] = (c[k] || 0) + 1; }
	return { transit: transitLabelMode, live: poiLive.size, byFar: c };
};

// 카메라가 든 권역의 노선 좌표 → [lon, lat, '#RRGGBB', …]. 워커가 역 배지 색에 쓴다.
// 좌표는 4점마다 하나만 골라 표를 가볍게 한다(가장 가까운 노선만 알면 되므로 촘촘할 필요가 없다).
let transitColourRegion = null;		// 이미 표를 만든 권역 id
let transitIndex = null;

async function loadTransitColours() {
	try {
		if (transitIndex == null) {
			let r = await fetch(SUBWAY_DIR + "index.json");
			transitIndex = r.ok ? (await r.json()).regions || [] : [];
		}
		let cam = Module.getViewCamera().getLocation();
		let hit = transitIndex.find(x => {
			let [s0, w0, n0, e0] = x.bbox;
			return cam.latitude >= s0 && cam.latitude <= n0 && cam.longitude >= w0 && cam.longitude <= e0;
		});
		if (!hit || hit.id === transitColourRegion) { return; }
		let rr = await fetch(SUBWAY_DIR + hit.file);
		if (!rr.ok) { return; }
		let j = await rr.json();
		// **선분**으로 담는다: [lon1, lat1, lon2, lat2, '#RRGGBB', …].
		// 예전에는 정점을 4개마다 하나씩 담고 "가장 가까운 정점"으로 색을 골랐는데, 노선 좌표는
		// Douglas-Peucker 로 줄여 놔서 직선 구간의 정점이 드물다 — 실측 부산은 전 노선 좌표가
		// **538개뿐**이고 정점 간격이 중앙 157m · 90% 679m · **최대 2,224m** 다. 거기에 4점
		// 샘플링까지 하면 역이 300m 안에서 아무것도 못 찾아 남색으로 떨어진다
		// (실기: "부산 1호선은 오렌지색인데 왜 남색으로 그려지나"). 선분 거리는 밀도와 무관하다.
		let t = [];
		for (let ln of (j.lines || [])) {
			for (let path of (ln.paths || [])) {
				for (let i = 1; i < path.length; i++) {
					t.push(path[i - 1][0], path[i - 1][1], path[i][0], path[i][1], ln.colour);
				}
			}
		}
		// **출입구도 같은 파일에서 온다** — 노선색 표를 받으러 이미 이 파일을 열므로 따로 받지
		// 않는다(실기 "지하철 출입구도 가까이 가면 poi로 표현하자"). 워커가 카메라 근처만 굽는다.
		// [lon, lat, ref, wc, col] — col 은 생성기가 붙인 그 출구의 노선색(tools/color_exits.py).
		// **런타임에 다시 재지 않는다** — 타일 배지와 POI 배지가 같은 값을 써야 같은 것으로 읽힌다.
		let ex = [];
		for (let e of (j.exits || [])) {
			if (e && isFinite(e.lon) && isFinite(e.lat)) { ex.push(e.lon, e.lat, e.ref || "", e.wc || "", e.col || ""); }
		}
		transitColourRegion = hit.id;
		stationColourTable = t;
		// stationColours 는 primary(poi_ 역 배지 색), transitExits 는 secondary(ex_ 출입구 배지)가
		// 쓴다 — 안 쓰는 쪽엔 그냥 죽은 데이터라 방송해도 무해하다(둘 다 보내는 편이 안전).
		for (const w of poiWorkerAll()) { w.postMessage({ type: "labelopt", stationColours: t, transitExits: ex }); }
		// 계측 훅 — 권역을 실제로 넘겼는지 화면 없이 가른다(POI_LOG 는 워커 전용 상수다)
		window.POI_EXIT_STATS = { region: hit.id, exits: ex.length / 4 };
		clearPoi(); poi_map();
	} catch (e) {}
}

// ── 자전거 종주길 이름표 ─────────────────────────────────────────────
// 대중교통의 loadTransitColours 와 같은 구조: 카메라가 든 권역만 받아 워커에 넘기고,
// 워커가 화면 반경 안의 노선마다 대표점 하나씩 라벨을 만든다(도로 방패와 같은 규칙).
let cycleLabelMode = false;
let cycleIndex = null;
let cycleRegionLoaded = null;

window.setCycleLabelMode = function (on) {
	on = !!on;
	if (on === cycleLabelMode) { return; }
	cycleLabelMode = on;
	if (on) { loadCycleRoutes(); }
	try {
		// cy_ 는 secondary 전담이지만(overlay-worker.js emitCycleNames, workerRole!=="primary"),
		// primary 에도 그냥 방송한다 — 안 쓰는 워커엔 죽은 데이터일 뿐이고 조건부 배선을 늘리지 않는다.
		for (const w of poiWorkerAll()) {
			w.postMessage({ type: "labelopt", cycle: on });
			// 끄면 표를 비우고 권역 래치도 푼다 — 안 풀면 다시 켤 때 영영 안 넘긴다(대중교통과 같은 함정)
			if (!on) { w.postMessage({ type: "labelopt", cycleRoutes: [] }); }
		}
		if (!on) { cycleRegionLoaded = null; }
	} catch (e) {}
	try { clearPoi(); poi_map(); } catch (e) {}
};

async function loadCycleRoutes() {
	try {
		if (cycleIndex == null) {
			let r = await fetch(CYCLE_DIR + "index.json");
			cycleIndex = r.ok ? (await r.json()).regions || [] : [];
		}
		let cam = Module.getViewCamera().getLocation();
		let hit = cycleIndex.find(x => {
			let [s0, w0, n0, e0] = x.bbox;
			return cam.latitude >= s0 && cam.latitude <= n0 && cam.longitude >= w0 && cam.longitude <= e0;
		});
		if (!hit || hit.id === cycleRegionLoaded) { return; }
		let rr = await fetch(CYCLE_DIR + hit.file);
		if (!rr.ok) { return; }
		let j = await rr.json();
		// **이어진 폴리라인으로 넘긴다** — 워커가 길이를 누적하며 간격마다 라벨을 놓아야 하므로
		// (도로명 반복과 같은 규칙) 표본이 끊겨 있으면 안 된다. 정점 2개마다 하나로 반씩 줄인다.
		let out = [];
		for (let rt of (j.routes || [])) {
			let paths = [];
			for (let path of (rt.paths || [])) {
				let f = [];
				for (let i = 0; i < path.length; i += 2) { f.push(path[i][0], path[i][1]); }
				let last = path[path.length - 1];
				if (f[f.length - 2] !== last[0] || f[f.length - 1] !== last[1]) { f.push(last[0], last[1]); }
				if (f.length >= 4) { paths.push(f); }
			}
			if (paths.length) { out.push({ name: rt.name || "", colour: rt.colour || "#0B6FC4", paths: paths }); }
		}
		cycleRegionLoaded = hit.id;
		for (const w of poiWorkerAll()) { w.postMessage({ type: "labelopt", cycleRoutes: out }); }
		window.POI_CYCLE_STATS = { region: hit.id, routes: out.length };
		clearPoi(); poi_map();
	} catch (e) {}
}

// ── 하이킹 노선 이름표 ─────────────────────────────────────────────────
// 자전거 종주길과 같은 구조(loadCycleRoutes 참고) — 카메라가 든 권역만 받아 워커에 넘긴다.
// **colour 가 데이터에 없다**(생성기 tools/make_hiking.py) — 여기서 카테고리 4단 색을 직접
// 붙여 보낸다. 이 판별 규칙은 **vector-tile-render.js 의 hikingCategory 와 반드시 같아야 한다**
// (렌더 워커는 타일 색, 여긴 라벨 색 — 워커 번들이 달라 함수를 공유 import 할 수 없다. 규칙을
// 바꾸면 양쪽 다 고칠 것). network=nwn 이 백두대간·정맥(kr.json 실측 10개 = 백두대간 1 + 정맥 8
// + 예외 1), network=iwn 이 해외 유명 트레일(국제 도보망 태그 — kr.json 은 0건), 그 외 전부가
// 둘레길·올레(기본값).
const HIKING_CAT_COLOR = {
	baekdu: "#C92931", jeongmaek: "#1D747E", intl: "#B62E9B", dulle: "#834EC4",
};
function hikingColourFor(name, network) {
	if (name === "백두대간") { return HIKING_CAT_COLOR.baekdu; }
	if (network === "nwn") { return HIKING_CAT_COLOR.jeongmaek; }
	if (network === "iwn") { return HIKING_CAT_COLOR.intl; }
	return HIKING_CAT_COLOR.dulle;
}
let hikingLabelMode = false;
let hikingIndex = null;
let hikingRegionLoaded = null;

window.setHikingLabelMode = function (on) {
	on = !!on;
	if (on === hikingLabelMode) { return; }
	hikingLabelMode = on;
	if (on) { loadHikingRoutes(); }
	try {
		for (const w of poiWorkerAll()) {
			w.postMessage({ type: "labelopt", hiking: on });
			// 끄면 표를 비우고 권역 래치도 푼다 — 안 풀면 다시 켤 때 영영 안 넘긴다(자전거와 같은 함정)
			if (!on) { w.postMessage({ type: "labelopt", hikingRoutes: [] }); }
		}
		if (!on) { hikingRegionLoaded = null; }
	} catch (e) {}
	try { clearPoi(); poi_map(); } catch (e) {}
};

async function loadHikingRoutes() {
	try {
		if (hikingIndex == null) {
			let r = await fetch(HIKING_DIR + "index.json");
			hikingIndex = r.ok ? (await r.json()).regions || [] : [];
		}
		let cam = Module.getViewCamera().getLocation();
		let hit = hikingIndex.find(x => {
			let [s0, w0, n0, e0] = x.bbox;
			return cam.latitude >= s0 && cam.latitude <= n0 && cam.longitude >= w0 && cam.longitude <= e0;
		});
		if (!hit || hit.id === hikingRegionLoaded) { return; }
		let rr = await fetch(HIKING_DIR + hit.file);
		if (!rr.ok) { return; }
		let j = await rr.json();
		// **이어진 폴리라인으로 넘긴다**(자전거와 같은 이유 — 워커가 길이를 누적하며 라벨을 놓는다).
		let out = [];
		for (let rt of (j.routes || [])) {
			let paths = [];
			for (let path of (rt.paths || [])) {
				let f = [];
				for (let i = 0; i < path.length; i += 2) { f.push(path[i][0], path[i][1]); }
				let last = path[path.length - 1];
				if (f[f.length - 2] !== last[0] || f[f.length - 1] !== last[1]) { f.push(last[0], last[1]); }
				if (f.length >= 4) { paths.push(f); }
			}
			if (paths.length) { out.push({ name: rt.name || "", colour: hikingColourFor(rt.name, rt.network), paths: paths }); }
		}
		hikingRegionLoaded = hit.id;
		for (const w of poiWorkerAll()) { w.postMessage({ type: "labelopt", hikingRoutes: out }); }
		window.POI_HIKING_STATS = { region: hit.id, routes: out.length };
		clearPoi(); poi_map();
	} catch (e) {}
}

// 이 클래스의 표시거리(대중교통 모드에서만 늘어난다).
function poiFarFor(cls, bShop) {
	if (transitLabelMode) {
		if (cls === "railway") { return POI_TRANSIT_FAR; }
		if (cls === "entrance") { return POI_ENTRANCE_FAR; }
	}
	return bShop ? POI_SHOP_FAR : POI_TEXT_FAR;
}

// POI 밀집 제거(디클러터링) 그리드. 셀 하나당 POI 하나만 통과시킨다. 셀 크기는 카메라 고도에
// 비례하되 아래 최소/최대로 자른다. **값을 줄이면 POI가 더 많이(더 촘촘히) 그려진다.**
// 계측 근거: 시부야 z14 타일 하나에서 셀 25m 기준 1,053개가 이 그리드에 걸려 버려지고 있었다
// (거리 필터가 아니라 전부 여기였다 — z14 타일 폭이 2km 라 3km 거리 필터 안에 이미 다 들어온다).
// 그래서 셀 하한을 25m → 10m 로 낮췄다(통과 밀도 약 6배). 더 필요하면 이 세 값만 낮추면 된다.
// **밀집 제거를 끄면 범위 안 POI 를 전부 그린다.** 셀 값은 켰을 때만 의미가 있다.
// 끄면 배지가 서로 겹치고 개수가 크게 는다 — 시부야 밀도(약 2,250개/km²)에 far 1,800m 면
// 반경 안이 2만 개를 넘길 수 있다. 느려지면 다시 true 로 돌리고 POI_CELL_MIN 으로 조절할 것.
const POI_DECLUTTER = false;
// 엔진 declutter 의 **공간 해시 셀 크기(px)** — poi/place/road/peak 네 레이어가 공유한다.
// iyeti78_260923 **이 값은 라벨 밀도를 바꾸지 못한다. 성능 손잡이일 뿐이다.**
// 종전 주석은 "엔진 기본 64 가 성겨서 44 로 좁혔다(밀도 약 2.1배)" 였는데 **사실이 아니다.**
// declutterClaim 은 셀에서 후보를 추린 뒤 **정확한 사각형 교차**로 판정하므로, 셀을 잘게 나누든
// 크게 나누든 답이 같다. 실측(강남 z14 틸트55, 셀만 바꿔 5프레임 평균, getLayerStyle 로 적용 확인):
//   셀 16 / 32 / 44 / 120 / 160  ->  거부 **전부 동일**(후보 64 중 29, 다른 주행에서도 99 중 54)
// **간격을 실제로 정하는 것은 라벨 사각형의 크기**다. 두 군데서 커진다:
//   · 여기 캔버스의 padding(6px/변, 글로우·그림자 자리 — 비트맵에 구워진다)
//   · 엔진 m_declutterPadPx(기본 2px/변, setLayerStyle 의 `declutter.padding` 으로 조절)
// 실측(여백만 바꿈): 0 -> 거부 48 / 2 -> 49 / 4 -> 51 / 8 -> 57 / 16 -> 65 / 32 -> 76.
// **더 겹치게 하려면 여백을 음수로 줄 수 있어야 하는데 엔진이 0 에서 자른다**(JSLayer.cpp).
// 캔버스 padding 6 은 글로우 자리라 JS 로는 못 줄인다 — 하려면 엔진 수정이 필요하다(보류, 2026-09-23).
// 참고: XDEGetPoiDeclutterStats() 의 `drawn` 은 **어디서도 증가하지 않아 항상 0** 이다(믿지 말 것).
const DECLUTTER_CELL_PX = 44;
const POI_CELL_MIN = 10;			// 셀 크기 하한(m). 가까이서 얼마나 촘촘히 허용할지 — 이게 제일 영향이 크다
const POI_CELL_ALT_RATIO = 0.005;	// 셀 크기 = 고도 × 이 값
const POI_CELL_MAX = 2000;			// 셀 크기 상한(m). 아주 높은 고도에서 너무 성겨지지 않게
const POI_CLOSE_RANGE_ALT = 2500;	// 이 고도 미만이면 street 레벨로 보고 place를 근거리만 표시
const PLACE_CLOSE_MAX_DISTANCE = 30000;	// 그때 place 표시 거리 상한

// 도로명 빌보드(모든 지도 모드에서 표시). 등급별 LOD: 상위 등급일수록 멀리서(낮은 줌부터) 보인다.
// far = 표시 거리(3D visibleRange) + 지면거리 필터(m). 고속도로는 도시명급, 국도는 그다음, 그 아래는 POI 직전.
// color = 글자 채움색. 고속도로=오렌지, 국도/주요=노랑, 그 외=이전 스타일(연노랑).
const ROAD_CLASS_STYLE = {
	// 색은 계산(밝기 보정 등)하지 않고 여기 값을 그대로 쓴다 — 고치려면 이 숫자만 직접 바꿀 것.
	motorway:      { far: 180000, color: [255, 186, 110] },	// 고속도로(밝은 오렌지) — 도시명(far 250000) 다음에 나오도록
	motorway_link: { far: 150000, color: [255, 186, 110] },
	trunk:         { far: 150000, color: [255, 232, 130] },	// 국도(주간선, 밝은 노랑)
	primary:       { far: 120000, color: [255, 232, 130] },	// 주요 도로(밝은 노랑)
	trunk_link:    { far: 80000,  color: [255, 232, 130] },
	secondary:     { far: 30000,  color: [255, 248, 190] },	// 그 외(밝은 연노랑)
	tertiary:      { far: 10000,  color: [255, 248, 190] },	// POI 나오기 직전
	// 주택가 이면도로(OpenMapTiles: residential/unclassified/living_street → class=minor, 골목 → service).
	// 데이터가 조밀해 far 를 작게 둔다 — 가까이 내려갔을 때만 뜨게(줌아웃 도배 방지, POI 와 비슷한 거리).
	minor:         { far: 3000,   color: [255, 248, 190] },
	service:       { far: 1500,   color: [255, 248, 190] }
	// **「…길」은 등급과 무관하게 POI 거리로 자른다** — 아래 ROAD_GIL_FAR 참고.
};
// transportation_name을 여러 줌에서 fetch(상위 등급은 낮은 줌에 있음 → 높은 고도에서도 로드).
const ROAD_FETCH_ZOOMS = [4,5,6,7,8,9,10,11,12,13,14];
// 모바일은 화면이 작아 줌아웃 시 도로명이 겹침 → far를 줄여 더 가까울 때만 뜨게(밀집 완화).
const POI_IS_MOBILE = /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const ROAD_FAR_MOBILE_SCALE = 0.5;
const ROAD_FAR_SCALE = POI_IS_MOBILE ? ROAD_FAR_MOBILE_SCALE : 1;
const ROAD_CLASS_FAR = {};			// {class: far(스케일 적용)} — 워커로 전달(단일 소스)
const ROAD_CLASS_COLOR = {};		// {class: [r,g,b]}
for (let _k in ROAD_CLASS_STYLE) { ROAD_CLASS_FAR[_k] = Math.round(ROAD_CLASS_STYLE[_k].far * ROAD_FAR_SCALE); ROAD_CLASS_COLOR[_k] = ROAD_CLASS_STYLE[_k].color; }
const ROAD_FAR_MAX = Math.max.apply(null, Object.keys(ROAD_CLASS_FAR).map(k => ROAD_CLASS_FAR[k]));

// **「…길」로 끝나는 도로는 POI 와 같은 거리에서만 보인다**(2026-09-10 실기 지시
// "xxx길은 poi와 같은 레벨로 들어갔을때 보이도록").
// 한국 도로명 체계는 대로 > 로 > 길 순이고 **길이 최소 단위**(학동로18길)라, 이름 접미사가
// 등급보다 정확하다 — 같은 「길」이 데이터에 따라 minor(3,000) 로도 tertiary(10,000) 로도
// 분류돼 있어 등급으로 자르면 어떤 골목은 10km 밖에서 뜬다.
// **Math.min 으로 건다**(대입이 아니다): service(1,500) 처럼 이미 더 가까운 것은 그대로 둔다 —
// "POI 레벨에서 보인다"는 요구는 상한이지 하한이 아니다.
// 판별은 **원래 이름(name)** 으로 한다(표기 모드가 바뀌어도 흔들리면 안 된다 — roadStruct 와 같은 규칙).
const ROAD_GIL_FAR = POI_TEXT_FAR;		// 2,000m. 따로 조절하려면 이 값만 바꾼다
const ROAD_GIL_RE = /길$/;				// "…길" / "…안길" / "…12길" 전부 매치

// iyeti78_260921 **「…로」도 같은 규칙을 받는다**(실기 "○○로 도로명도 밑으로 내려가면 나오도록").
// 증상은 「…길」때와 같다 — 등급(그 외 30km)으로 자르니 높은 고도에서도 생활도로 이름이 깔린다.
// 한국 도로명 체계가 **대로 > 로 > 길** 이므로 거리도 그 순서로 벌린다:
//   대로  등급 그대로(멀리서도)  /  로 6,000m  /  길 2,000m(POI 와 같은 레벨)
// **「대로」는 제외해야 한다** — /로$/ 는 "센텀남대로" 같은 대로도 잡는다. 접미사가 등급보다
// 정확하다는 근거는 위 ROAD_GIL_RE 주석과 같다(같은 「로」가 데이터마다 다른 등급으로 들어온다).
// Math.min 으로 건다(대입이 아니다) — service 처럼 이미 더 가까운 것은 그대로 둔다.
const ROAD_RO_FAR = 6000;				// 「…로」 표시 거리(m). 길(2,000)과 대로 사이
const ROAD_RO_RE = /로$/;				// "…로" — 단 대로는 아래 패턴으로 되돌린다
const ROAD_DAERO_RE = /대로$/;			// "…대로" 는 등급 거리 유지(제외 패턴)

// 도로 구조물(고가/지하차도/터널) 구분.
//
// **판별은 이름 문자열로 한다.** 이 planetiler 산출물의 `transportation_name` 소스레이어에는
// `brunnel`(bridge/tunnel/ford) 필드가 **아예 없다**(z14 121타일 1,400여 피처 전수 확인 — 전부 없음).
// `brunnel`은 이름이 없는 지오메트리 레이어 `transportation`에만 있어서(bridge 2563 / tunnel 1256),
// 라벨과 엮으려면 기하 조인이 필요하고 그건 취약하다. 반면 한국 OSM은 이름 자체에 종류가 들어 있어
// ("현저고가도로", "서빙고고가차도", "율곡 터널", "○○지하차도") 문자열 판별이 실용적이다.
// 같은 조사에서 라벨로 그리는 등급 한정 매칭 수: 지하차도 58, 터널 23, 고가 22.
//
// `지하도`는 일부러 안 잡는다 — "을지로지하상가"/"지하도상가" 같은 보행 시설과 섞인다.
// "지하도로"(예: 신월여의지하도로)는 명시적으로 포함한다.
const ROAD_STRUCT_PATTERNS = [
	{ kind: "elevated",  re: /고가/ },			// 고가도로 / 고가차도 / 고가교
	{ kind: "underpass", re: /지하차도|지하도로/ },
	{ kind: "tunnel",    re: /터널/ }
];
// 구조물 라벨 색 — 계산하지 않고 이 값을 그대로 쓴다. 등급색(오렌지/노랑 계열)과 색상이 겹치지 않게
// 골라서, 도로명만 보고도 고가/지하/터널이 구분되게 한다. 등급 정보는 표시거리(far)가 계속 담당한다.
const ROAD_STRUCT_COLOR = {
	elevated:  [170, 225, 255],		// 고가 — 밝은 하늘색(위로 지나감)
	underpass: [165, 250, 210],		// 지하차도 — 밝은 민트(아래로 지나감)
	tunnel:    [205, 195, 255]		// 터널 — 밝은 보라(관통)
};
// 메인 스레드(폴백 drawTile) 판별. 워커의 roadStruct와 같은 규칙 — 패턴 정의는 위 한 곳뿐이다.
function roadStructMain(name) {
	if (!name) { return null; }
	for (let p of ROAD_STRUCT_PATTERNS) { if (p.re.test(name)) { return p.kind; } }
	return null;
}
const ROAD_DEFAULT_COLOR = [255, 248, 190];	// 등급 미상 — secondary/tertiary와 같은 밝은 연노랑
// 회전은 엔진이 setLineAlign으로 심볼 쿼드에 건다 → 비트맵은 가로로 반듯하게 한 번만 굽는다.
// 라벨의 화면 크기가 소스 캔버스 픽셀 크기를 따라가므로(지명 라벨과 같은 이유) 폭을 고정해
// 이름 길이와 무관하게 크기를 맞춘다. 이보다 긴 이름은 캔버스가 늘어나 그 라벨만 약간 작아진다.
// 도로 라벨 캔버스. 라벨은 1:1로 그려지므로 캔버스 픽셀 = 화면 픽셀이다.
// 높이 64는 14px 글자에 과했다(회전 여유는 폭 방향이 담당) → 32로. 폭도 고정 하한 대신
// 글자 실측에 맞춘다 — 라벨당 RGBA 64KB → 절반 이하(메모리 최적화, place와 같은 근거).
const ROAD_CANVAS_MIN_WIDTH = 64;	// 아주 짧은 이름도 회전 시 어색하지 않을 최소 폭
const ROAD_CANVAS_HEIGHT = 32;
const ROADNAME_MIN_FRAC = 0.12;		// 도로선이 타일 extent의 이 비율보다 짧으면 라벨 생략(도막 억제)

// 3D 건물: planet.mbtiles building 레이어 footprint를 render_height로 압출(createPolygon+setHeight).
// 엔진 폴리곤(ELT_POLYHEDRON)이라 모든 베이스맵 모드에서 지형 위에 뜬다. 근거리에서만 로드(밀집 z14 폭주 방지).
const BUILDING_FLOOR_HEIGHT = 3;	// 높이값 없을 때 층수 × 이 값(m)로 추정
const BUILDING_DEFAULT_HEIGHT = 6;	// 높이·층수 둘 다 없을 때 최종 기본 높이(m)
// GBA 전환(2026-09-30) 실측: 광화문·강남권 z14 타일 15장(3×5) 합계 **40,809 건물**(타일당 평균
// 2,721, 최다 6,368) — v3 대비 22배. 1000 그대로면 밀집 구역 하나에서 예산이 바닥나 화면 절반이
// 빈다. MAX_TILES_PER_ZOOM(14장) 전부가 최다 밀집 타일이면 이론상 9만에 달하지만, 실측 도심
// 평균(2,721/타일) 기준 3~4장 분량(약 1만)이면 화면을 채우고, 그 이상은 Impostor LOD(임포스터
// 페이지당 10,130채, 데스크톱 4페이지 = 40,520)가 원거리를 흡수하므로 메시 예산은 근경 위주로만
// 넉넉하면 된다. **8000 으로 올린다**(1000→8000, 8배) — 드로우콜·정점은 그만큼 늘므로, 저사양
// 실기에서 버벅이면 이 값부터 낮출 것(임포스터 흡수율은 XD_ImpostorStats 로 확인).
// **소스별로 둔다**(2026-09-30 소스 선택) — v3(OSM) 는 옛 값 1000 그대로, GBA 만 8000.
const BUILDING_MAX = 1000;			// area 요청당 건물 수 상한 — OSM(v3). 대량 생성/드로우콜 억제
const BUILDING_MAX_GBA = 8000;		// 같은 상한 — GBA(밀도 22배, 위 실측)
const BUILDING_MAX_SPAN = 600;		// footprint 한 변이 이보다 크면 스킵(비정상 초대형 폴리곤 아티팩트 제거, m)
const BUILDING_SINK = 10;			// 바닥을 최저 지형고도에서 이만큼 더 내려 묻는다(DEM 오차로 떠보이는 것 방지). 높이는 그만큼 더 올림.
// **경사면 대응.** 바닥을 footprint **중심 한 점**으로 잡던 시절, 비탈의 건물은 산 쪽 벽이 지형에
// 묻히고 지붕만 남아 **벽 없는 회색 판**으로 보였다(실기 보고: "지형 음영이 회색으로 나온다" —
// 실제로는 건물이었다. 건물 레이어만 숨기면 사라지는 것으로 확인). 그래서 윤곽선 몇 점의 지형고도를
// 같이 재서 **최저점에 바닥을 놓고 기복만큼 높이를 더한다** → 지붕은 여전히 `최고지면 + 높이`.
const BUILDING_TERR_SAMPLES = 6;	// footprint 둘레에서 지형고도를 재는 점 수(중심 제외). 0 이면 옛 동작
const BUILDING_MAX_RELIEF = 40;		// 기복 보정 상한(m) — DEM 이 튀어도 건물이 탑이 되지 않게

// 건물 시야 거리 — **POI 와 분리한다.** 예전에는 POI_TEXT_FAR(2000) 를 그대로 썼는데,
// 그러면 (a) 건물을 멀리 보려면 POI 라벨까지 같이 쏟아지고, (b) setMaxDistance 는 3D 직선거리라
// 카메라 고도가 2000m 만 넘어도 발밑 건물까지 전부 사라진다. Impostor LOD 가 담당할
// "원거리 건물" 영역이 아예 생길 수 없는 구조였다.
// 런타임에 setBuildingFar() 로 바꾼다(샌드박스 슬라이더) — 임포스터 전/후를 같은 거리에서
// 비교해야 효과를 숫자로 증명할 수 있기 때문이다.
// iyeti78_260921 **4000 그대로 둔다 — 8000 으로 올렸다가 되돌렸다(실기 "시야가 너무 넓게 잡혔다").**
// "더 멀리서도 보였으면" 요구는 시야(m)를 키우는 게 아니라 **요청 범위를 실제 렌더되는 지형에
// 맞추는 것**으로 풀었다(아래 buildingFilterRect — rect ∩ 상한). 시야까지 같이 키우니 화면에
// 건물이 과하게 깔렸다. 이제 이 값은 **상한**으로만 쓰이므로 4000 이 적당하다.
let BUILDING_FAR = 4000;			// 건물 레이어 3D 컬 거리(m). 곧 임포스터 전환 거리의 바깥 경계가 된다
const BUILDING_FILTER_MUL = 1.5;	// 지면 로드 반경 = BUILDING_FAR × 이 값(POI 와 같은 관례)

// 건물 시야 거리 변경. 다음 updatePoiViewport 주기(2초)에 반영된다.
// **건물 수는 반경의 제곱에 비례한다** — 2000 → 4000 이면 대략 4배다. BUILDING_MAX 상한에
// 걸리기 전까지는 드로우콜도 같은 비율로 는다.
// 이미 만들어 둔 건물은 지우지 않는다. 늘리면 다음 area 주기에 바깥쪽이 채워지고,
// 줄이면 setMaxDistance 가 알아서 컬한다. clearPoi() 로 전부 날리면 재구축 비용만 크다.
function setBuildingFar(_m) {
	BUILDING_FAR = Math.max(500, Math.min(4000, _m | 0));	// 상한 4000(성능: 그 이상은 건물 수 폭증)
	if (GLOBAL.buildingLayer != null) { GLOBAL.buildingLayer.setMaxDistance(BUILDING_FAR); }
	return BUILDING_FAR;
}

// poi.class -> [r,g,b] + 스프라이트 아이콘명 (egis 스타일 기준)
const POI_CLASS_COLORS = {
	restaurant: [217,72,43], cafe: [217,72,43], fast_food: [217,72,43], bar: [217,72,43], beer: [217,72,43], ice_cream: [217,72,43], bakery: [217,72,43], food_court: [217,72,43], pub: [217,72,43],
	shop: [142,79,192], grocery: [142,79,192], clothing_store: [142,79,192], alcohol_shop: [142,79,192], butcher: [142,79,192], supermarket: [142,79,192], mall: [142,79,192], convenience: [142,79,192], books: [142,79,192],
	hairdresser: [200,90,138], laundry: [200,90,138], beauty: [200,90,138],
	bus: [46,119,190], railway: [46,119,190], parking: [46,119,190], fuel: [46,119,190], bicycle_rental: [46,119,190], bicycle_parking: [46,119,190], bicycle: [46,119,190], car: [46,119,190], harbor: [46,119,190], ferry_terminal: [46,119,190], airport: [46,119,190], aerodrome: [46,119,190],
	hospital: [192,57,43], pharmacy: [192,57,43], doctors: [192,57,43], dentist: [192,57,43], veterinary: [192,57,43],
	school: [74,111,191], college: [74,111,191], university: [74,111,191], library: [74,111,191], kindergarten: [74,111,191],
	pitch: [62,142,62], playground: [62,142,62], park: [62,142,62], garden: [62,142,62], sports_centre: [62,142,62], stadium: [62,142,62], swimming_pool: [62,142,62], golf: [62,142,62], running: [62,142,62], gymnastics: [62,142,62], dog_park: [62,142,62],
	museum: [192,122,16], art_gallery: [192,122,16], theatre: [192,122,16], cinema: [192,122,16], attraction: [192,122,16], monument: [192,122,16], castle: [192,122,16], information: [192,122,16], zoo: [192,122,16], aquarium: [192,122,16], amusement_park: [192,122,16], shelter: [192,122,16], viewpoint: [192,122,16],
	bank: [30,142,130], atm: [30,142,130],
	police: [92,103,125], fire_station: [92,103,125], post: [92,103,125], town_hall: [92,103,125], place_of_worship: [92,103,125], office: [92,103,125], cemetery: [92,103,125], prison: [92,103,125], embassy: [92,103,125]
};
const POI_DEFAULT_COLOR = [107,112,117];

// 상업 매장(음식/소매/미용/숙박)은 **제외가 아니라 근거리 전용**(far=POI_SHOP_FAR, 1km) — 멀리서는
// 교통/의료/공공 등 랜드마크만 보이고, 내려가면 매장들이 나타난다. 교통/의료/교육/공원/문화/공공은 상시.
// 예전엔 "상점(소매점)만" 뺐다(실측 도쿄 시부야 z14, 8,421개 중 1,222개=14%만 제외 — 음식점 1,379/
// 맥주 523/카페 473/바 397/패스트푸드 282 등 대다수가 그대로 남아 POI 개수·메모리 부담이 컸다).
// 지금은 그 랜드마크 취급을 그만두고 **음식/소매/미용/숙박을 전부 제외**한다 — 남는 건 교통/의료/
// 교육/공원·문화·관광/공공/금융/편의시설 정도다.
const POI_SHOP_CLASSES = new Set([
	// 소매 (편의점은 제외하지 않고 노출 — convenience 빠짐)
	"shop", "grocery", "clothing_store", "alcohol_shop", "butcher",
	"supermarket", "mall", "books",
	// 음식/음료
	"restaurant", "cafe", "fast_food", "bar", "beer", "ice_cream", "bakery",
	// 미용/세탁, 숙박
	"hairdresser", "laundry", "lodging"
]);

const POI_CLASS_ICONS = {
	restaurant: "restaurant_11", cafe: "cafe_11", fast_food: "fast_food_11", bar: "bar_11", beer: "beer_11", ice_cream: "ice_cream_11", bakery: "bakery_11",
	shop: "shop_11", grocery: "grocery_11", clothing_store: "clothing_store_11", alcohol_shop: "alcohol_shop_11", butcher: "grocery_11",
	hairdresser: "shop_11", laundry: "laundry_11",
	bus: "bus_11", railway: "railway_11", parking: "car_11", fuel: "fuel_11", bicycle_rental: "bicycle_rental_11", bicycle_parking: "bicycle_11", bicycle: "bicycle_11", car: "car_11", harbor: "harbor_11", ferry_terminal: "ferry_terminal_11",
	hospital: "hospital_11", pharmacy: "pharmacy_11", doctors: "doctor_11", dentist: "dentist_11", veterinary: "veterinary_11",
	school: "school_11", college: "college_11", library: "library_11",
	pitch: "pitch_11", playground: "playground_11", park: "park_11", garden: "garden_11", sports_centre: "pitch_11", stadium: "stadium_11", swimming_pool: "swimming_11", golf: "golf_11",
	museum: "museum_11", art_gallery: "art_gallery_11", theatre: "theatre_11", cinema: "cinema_11", attraction: "attraction_11", monument: "monument_11", castle: "castle_11", information: "information_11",
	// 하이킹: mountain_11 은 봉우리 텍스트 라벨과 혼동돼 기각 — 쓰지 않는다.
	shelter: "campsite_11", viewpoint: "circle_stroked_11",
	bank: "bank_11", atm: "bank_11",
	police: "police_11", fire_station: "fire_station_11", post: "post_11", town_hall: "town_hall_11", place_of_worship: "place_of_worship_11", cemetery: "cemetery_11", office: "suitcase_11",
	lodging: "lodging_11", toilets: "toilet_11", drinking_water: "drinking_water_11", entrance: "entrance_11"
};

// ── 범례 칩 토글(2026-09-08, 실기 "글자를 클릭하면 취소선으로 비활성화") ──────────────────
// 앞의 체크박스(cbPlace/cbPoi/cbRoad/cbPeak)는 그 종류 전체의 생성 on/off(기존 그대로).
// 범례의 <em> 칩은 그 안의 **분류만** 골라 끈다 — 화면에서 숨기는 게 아니라 워커의 생성
// 자체를 막는다(건물번호 분리, 커밋 93e21dce8 과 같은 방식: "안 만들기"). 그룹 정의는 여기
// 한 곳뿐이다 — 색표(PLACE_CLASS_COLOR/POI_CLASS_COLORS/ROAD_CLASS_STYLE+STRUCT)가 이미 같은
// 색으로 묶어 둔 것을 그대로 펼친 것이라 두 표가 갈라질 일이 없다. **워커에는 이 표 자체를
// 보내지 않는다** — 꺼진 그룹을 여기서 실제 class 문자열 배열로 펼쳐(expandExcluded) area
// 메시지에 실어 보내고, 워커는 Set 조회만 한다(단일 진실은 이 파일 — overlay-worker.js
// excludePlaceSet 등 주석 참고).
const PLACE_LEGEND_GROUPS = {
	country: ["continent", "country"],
	region: ["region", "state", "province"],
	city: ["city", "island"],
	town: ["town", "village", "suburb", "hamlet"],
	neighbourhood: ["neighbourhood", "quarter"]
};
// **건물번호는 class 필터가 아니라 별도 kind(housenumber pseudo-kind)다** — showHouse/houseActive()가
// 따로 게이트한다(아래). 이 표에는 안 들어간다.
const POI_LEGEND_GROUPS = {
	food: ["restaurant", "cafe", "fast_food", "bar", "beer", "ice_cream", "bakery", "food_court", "pub"],
	// 미용(hairdresser/beauty/laundry)은 **쇼핑에 흡수**한다(2026-09-10 실기 지시). 색은 여전히
	// 분홍 [200,90,138] 로 따로라 화면에서는 구분되지만 스위치는 쇼핑을 따른다 — 칩을 9개로 늘리면
	// 범례 한 줄이 넘친다. 쇼핑이 기본 꺼짐이므로 **미용도 기본으로 안 나온다**.
	shop: ["shop", "grocery", "clothing_store", "alcohol_shop", "butcher", "supermarket", "mall", "convenience", "books",
		"hairdresser", "beauty", "laundry"],
	transport: ["bus", "railway", "parking", "fuel", "bicycle_rental", "bicycle_parking", "bicycle", "car", "harbor", "ferry_terminal", "airport", "aerodrome"],
	medical: ["hospital", "pharmacy", "doctors", "dentist", "veterinary"],
	education: ["school", "college", "university", "library", "kindergarten"],
	leisure: ["pitch", "playground", "park", "garden", "sports_centre", "stadium", "swimming_pool", "golf", "running", "gymnastics", "dog_park"],
	culture: ["museum", "art_gallery", "theatre", "cinema", "attraction", "monument", "castle", "information", "zoo", "aquarium", "amusement_park", "shelter", "viewpoint"],
	// 금융(bank/atm)은 **공공에 흡수**한다(2026-09-10 실기 지시). 공공은 기본 켜짐이라 표시는 그대로다.
	public: ["police", "fire_station", "post", "town_hall", "place_of_worship", "office", "cemetery", "prison", "embassy",
		"bank", "atm"]
	// **칩이 없는 분류를 이 표에 넣으면 안 된다** — 이 표는 "칩 → 이 class 들" 매핑이라, 칩 없는
	// 분류를 넣으면 끌 방법이 없는 채로 제외 목록에만 들어간다. 미용·금융은 그래서 예전에 빠져
	// 있었고, 지금은 **기존 칩(쇼핑·공공)에 흡수**해 그 사고 없이 스위치가 생겼다.
};
// 도로명은 **축이 둘**이다(코드로 확인 — overlay-worker.js kind==="transportation_name" 블록).
// ① 등급(feature.properties.class, ROAD_CLASS_STYLE 키) — 고속/국도/그 외.
// ② 구조물(roadStruct(name), 이름 패턴 ROAD_STRUCT_PATTERNS) — 고가/지하/터널. **brunnel 필드가
// 이 소스레이어(transportation_name)에 없어(주석 참고) 이름으로 판별하는 것이라 등급과 축이
// 다르다** — 국도가 고가일 수도, 이면도로가 고가일 수도 있다(실제로 둘 다 존재). **AND 판정**으로
// 정한다: 두 축 중 하나라도 꺼져 있으면 그 도로는 만들지 않는다 — OR(어느 한쪽만 꺼져도 안 지워짐)
// 라면 사용자가 "고가"를 껐는데 고속도로 고가가 안 지워지는 것으로 보여 기대와 어긋난다.
// **스트리트 수준 도로명은 POI 와 같은 크기로 굽는다**(2026-09-09 실기 지시 — 스크린샷의
// 「학동로18길」이 「논현1동 주민센터」보다 커서 골목 이름이 시설명보다 앞서 보였다).
// minor = OSM residential/unclassified/living_street 묶음, service = 이면도로·주차장 통로.
// secondary/tertiary(학동로 같은 간선)는 그대로 PLACE_TEXT_SIZE 를 쓴다 — 등급 차이를 크기로도
// 보이게 두는 쪽이 맞다. **색으로는 갈 수 없다**: ROAD_CLASS_COLOR 가 secondary/tertiary 와
// minor/service 에 같은 색([110,96,30])을 주므로 색은 등급을 식별하지 못한다(캐시 키 주의).
const ROAD_STREET_CLASSES = new Set(["minor", "service"]);
const ROAD_CLASS_LEGEND_GROUPS = {
	expressway: ["motorway", "motorway_link"],
	national: ["trunk", "primary", "trunk_link"],
	other: ["secondary", "tertiary", "minor", "service"]
};
const ROAD_STRUCT_LEGEND_GROUPS = { elevated: ["elevated"], underpass: ["underpass"], tunnel: ["tunnel"] };

// 켜짐/꺼짐 상태 — 그룹 키 집합(꺼진 것만 담는다). 기본은 전부 켜짐(빈 Set) — **단, POI 의
// 요식·쇼핑은 기본 비활성**(2026-09-08 실기 지시 "요식 쇼핑만 비활성화 하자"). 도심에서 POI 중
// 압도적으로 넓은 두 그룹(POI_CLASS_COLORS 의 restaurant/cafe/... 와 shop/supermarket/... 계열)이라
// 부팅부터 만들지 않는 쪽이 초기 부하를 가장 크게 줄인다 — **첫 area() 요청부터** poiChipOff 에
// 들어 있어야 "UI 는 꺼졌는데 라벨은 나온다"(건물번호에서 겪은 함정)가 안 생긴다.
let placeChipOff = new Set();
let poiChipOff = new Set(["food", "shop"]);
let roadClassChipOff = new Set();
let roadStructChipOff = new Set();
// 자연은 class 필터가 아니라 **kind 자체**를 끈다(mountain_peak/waterway 는 class 축이 없어 이쪽이
// 더 단순하다). river 는 waterway(강)+water_name(호수·만) 둘 다 묶는다 — 둘 다 RIVER_COLOR 를
// 그대로 쓰는 "물 이름"이라서다(overlay-worker.js "물색(RIVER_COLOR)을 그대로 쓴다" 주석 참고).
// park(공원 이름, PARK_COLOR)는 범례에 칩이 없어 자연 마스터에만 종속 — 여기 안 넣는다.
let peakGroupOff = { peak: false, river: false };

// 그룹 표 + 꺼진 키 집합 → 실제 class 문자열 배열(워커로 보낼 것). 단일 진실은 위 그룹 표들.
function expandExcluded(table, offSet) {
	let out = [];
	for (let k in table) { if (offSet.has(k)) { out = out.concat(table[k]); } }
	return out;
}

const poiSeenIds = new Set();
// 지형 전환 창(GLOBAL.terrainTransition) 동안 addBuiltLabel 이 만들지 못하고 미루는 라벨 큐.
// 워커(overlay-worker.js)는 한 번 보낸 id 를 다시 보내지 않으므로(seen), 창 동안 조용히 버리면
// 창이 닫힌 뒤 requestPoiOnce() 로 재스캔해도 그 라벨은 영영 안 온다 — 버리지 않고 큐에 쌓아
// 창이 닫힐 때 flushPendingPoi() 로 처리한다(index.html beginTerrainTransition).
// **2026-09-07: 이동 중 라벨 생성 억제도 같은 큐/함수를 재사용한다**(아래 POI_MOVE_* 참고) —
// point.setImage 는 GPU 텍스처 업로드라 JS 벽시계에 안 잡히고(실기에서만 정지가 보인다), 이동
// 중 계속 생성되는 라벨이 그 업로드를 프레임마다 쌓아 실기 버벅임의 원인이었다(2026-09-07 실기 확정).
const poiPendingQueue = new Map();	// id -> item, Map 은 삽입 순서를 보존한다
// 무한정 자라지 않도록 상한(넘치면 가장 오래된 것부터 버림).
// **4000 은 이동 억제에서 부족하다는 것이 실측됐다** — 지형 전환 창(3초)만 대상이던 시절엔
// 충분했지만 이동 억제는 "카메라가 멈출 때까지"가 창이라 연속 드래그가 길면 그보다 오래
// 쌓인다. 도산공원 45스텝×150ms(6.75초) 실측에서 4000 은 **1,413개 드롭**, 8000 은 드롭 0.
// 그럼에도 **실기 지시로 4000 을 쓴다**(2026-09-08). 메모리를 묶는 쪽을 택한 것이고,
// **대가는 라벨 유실**이다 — 버린 라벨은 워커 `seen` 에 이미 있어 다시 안 오므로
// clearPoi(새로고침·베이스맵 전환) 전까지 영영 안 나온다. 유실이 눈에 띄면 8000 으로.
// (유실 없이 4000 을 지키려면 워커에 "이 id 들을 seen 에서 지워라" 메시지가 필요하다 — 미구현)
const POI_PENDING_MAX = 4000;
let poiPendingDropped = 0;	// 상한 초과로 버린 개수 — 조용히 버리지 않기 위해 flush 시 한 번 경고
// 상한 초과로 버린 id — 워커 seen 에서 빼 주려고 모아 둔다(위 드롭 지점 주석 참고).
// 매 건 postMessage 하면 이동 중 수천 번이 되므로 flush/틱에서 한 번에 보낸다.
let poiPendingDropIds = [];

// 모아 둔 드롭 id 를 워커 seen 에서 빼 준다. 두 워커 모두에 보낸다 — 어느 워커가 만든
// 라벨인지 메인은 기록하지 않고, 각 워커 핸들러는 prefix 로 자기 것만 반응한다(없는 id 는 no-op).
function poiFlushDropIds() {
	if (poiPendingDropIds.length === 0) { return; }
	// iyeti78_260917 **보내기 전에 비우면 안 된다.** 워커가 아직 안 만들어졌거나(지연 로딩)
	// postMessage 가 실패하면 그 id 들은 배열에서만 사라지고 워커 seen 에는 그대로 남는다 —
	// 워커는 "이미 보냈다"고 기억하니 그 라벨은 clearPoi 전까지 **영영 다시 안 온다.**
	// "메모리에서 내렸으면 필요할 때 다시 올라와야 한다"는 이 파이프라인의 전제를 깨는 자리다.
	// 그래서 실제로 한 곳 이상에 보낸 뒤에만 비우고, 못 보냈으면 다음 틱에 다시 시도한다.
	const ws = poiWorkerAll();
	if (ws.length === 0) {
		// 워커가 생기기 전에 무한정 쌓이지는 않게 상한을 둔다(오래된 것부터 버린다 —
		// 워커가 없으면 그 id 로 만들어진 라벨도 없어 seen 불일치가 생기지 않는다).
		if (poiPendingDropIds.length > POI_PENDING_MAX) { poiPendingDropIds.splice(0, poiPendingDropIds.length - POI_PENDING_MAX); }
		return;
	}
	const ids = poiPendingDropIds;
	let sent = 0;
	for (const w of ws) {
		try { w.postMessage({ type: "evict", ids: ids }); sent++; } catch (e) {}
	}
	if (sent > 0) { poiPendingDropIds = []; }
}

// iyeti78_260922 **"이동 중 라벨 생성 억제"는 걷어냈다(2026-09-07 도입 → 09-22 제거).**
// 이 장치는 "라벨을 끄면 렉이 하나도 없다"는 인상 위에 세워졌는데 **계측 두 번이 그 전제를 부정**했다:
//   · 헤드리스                          : POI 켬 >100ms 프레임 3/3/3 vs 끔 3/4/8 — 끄면 오히려 더 튄다
//   · 실제 GPU(RTX 5070, D3D11, headed) : 켬 7/6/4 vs 끔 4/8/6 — 조건 간 차이가 런간 변동보다 작다
//   · JS 함수 중 1회 100ms 를 넘는 것이 하나도 없다(최대 워커 메시지 45.4ms)
//   · 스톨은 POI on/off 와 무관하게 늘 같은 두 시점(초기 로딩, 카메라 이동 직후 = 지형/타일 전환)
// 즉 억제가 막고 있던 것은 렉이 아니라 **라벨 자체**였고, 대가로 "이동 중에는 라벨이 안 나온다"와
// "긴 이동에는 영영 안 나온다"는 실기 신고를 만들었다. 기본 꺼짐으로 뒤집어 두었다가(09-21)
// 죽은 분기가 남아 흐름을 읽기 어렵게 해서 지웠다.
// 되살리려면 git 이력에서 POI_MOVE_SUPPRESS / POI_MOVE_TRICKLE / `?poimove` 를 찾을 것 —
// **위 수치부터 반박해야 한다.**
//
// **이동 "판정" 자체는 남는다**(poiIsMoving) — 화면 밖 스윕 건너뛰기와 POI_REFRESH_ON_MOVE
// (이동이 끝나면 다시 쿼리)가 쓴다. 지운 것은 판정이 아니라 **생성을 막던 부분**이다.
//
// 아래는 "정지 판정" 지연(ms). 포즈가 이 시간 동안 안 바뀌면 멈춘 것으로 본다.
// POI_REFRESH_ON_MOVE 가 켜져 있으면 POI_REFRESH_SETTLE_MS 를 대신 쓰고, `?poirefresh=0`
// (종전 증분 방식)일 때만 이 값이 쓰인다.
let POI_MOVE_STOP_DELAY_MS = 400;
// iyeti78_260921 **움직이면 버리고 다시 쿼리한다**(실기 "움직이면 날리고 다시 쿼리해야 할 거 같음").
// 증분 유지(seen/evict/보류큐/스트라이크/타일 처리 기억)가 층층이 쌓여 "안 나오는" 경로가 여러
// 갈래가 됐다 — 실기 지적 "계산하는 게 너무 꼬이는 것 같은데". 그래서 이동이 끝나면 라벨을 통째로
// 버리고 새로 받는다. **이 경로(clearPoi+poi_map)는 이 저장소에서 유일하게 완전 회복이 확인된
// 경로다** — 워커의 tileDone/tileSig/seen 까지 같이 비우기 때문(overlay-worker.js areaSignature 주석).
// 압출 건물은 보존한다(clearPoi(true)).
// 비용이 예전만큼 크지 않다: 라벨 아틀라스로 업로드가 14~21배 빨라졌고, 계측상 POI 는 프레임
// 스톨의 원인이 아니었다(POI on/off 로 >100ms 프레임 수가 안 변함 — 헤드리스·실GPU 두 번).
// 대가는 이동 직후 한 번 라벨이 사라졌다 차오르는 것이다. `?poirefresh=0` 이면 종전 증분 방식.
let POI_REFRESH_ON_MOVE = true;
let POI_REFRESH_SETTLE_MS = 250;		// 이동이 이만큼 멈추면 재쿼리 — 실기 "최대한 빨리 나오게"
try {
	if (new URLSearchParams(location.search).get("poirefresh") === "0") { POI_REFRESH_ON_MOVE = false; }
	let qs = parseInt(new URLSearchParams(location.search).get("poirefreshsettle"), 10);
	if (!isNaN(qs) && qs >= 0) { POI_REFRESH_SETTLE_MS = qs; }
} catch (e) {}
// **회전(방위각) 판정 임계(2026-09-07 실기 신고: 제자리 회전 렉)** — 기존 이동 판정(lon/lat/alt/tilt)
// 에 방위각이 없어 제자리 회전(카메라 위치·고도·틸트 불변)은 poiIsMoving 을 못 켰다. 회전은 화면
// bbox 모양을 바꿔 새 타일 진입으로 라벨이 실제로 새로 생기는데, 그 생성 폭주에 트리클 억제가 전혀
// 안 걸린 것 — 평행이동과 같은 렉의 원인이 회전에도 그대로 있었다. 틸트와 같은 절대각 기준(1°)을
// 기본값으로 쓴다(각도 스케일이 비슷해 대칭이 맞다) — `?poimoveheadingdeg=N` 으로 실측 비교.
let POI_MOVE_HEADING_DEG = 1;
try {
	let qsp = new URLSearchParams(location.search);
	let qDelay = parseInt(qsp.get("poimovedelay"), 10);
	if (!isNaN(qDelay) && qDelay >= 0) { POI_MOVE_STOP_DELAY_MS = qDelay; }
	let qHead = parseFloat(qsp.get("poimoveheadingdeg"));
	if (!isNaN(qHead) && qHead >= 0) { POI_MOVE_HEADING_DEG = qHead; }
} catch (e) {}
// 방위각은 순환(359°↔1°)이라 부호 있는 최소차로 재야 한다 — 정규화 없이 그냥 빼면 그 경계에서
// 매 틱 "움직였다"로 오판한다(예: 359.5 vs 0.5 는 실제로 1° 차이인데 그냥 빼면 359 가 나온다).
function poiHeadingDiffAbs(a, b) {
	let d = (a - b) % 360;
	if (d > 180) { d -= 360; }
	if (d < -180) { d += 360; }
	return Math.abs(d);
}

// **화면 밖 라벨 생성 게이트(2026-09-09)** — getRenderedTerrainBbox()(가장 깊은 줌 지형 타일들의
// 축정렬 bbox)와 poiFilterRect(거리 기준)는 둘 다 "화면에 실제로 보이는가"를 보지 않는다 — 카메라가
// 회전·틸트되면 진짜 화면 footprint(기울어진 사다리꼴)의 모서리·카메라 뒤쪽까지 통과한다. 그 결과
// 화면 밖 라벨이 만들어졌다가 나중에 evictFarLabels 로 축출돼 생성 비용과 메모리를 둘 다 낸다.
// 여기서는 **만들기 전에** 엔진의 화면 판정(CCamera::getScreenPoint — behindCamera||뷰포트 밖이면
// (0,0) 기본값)을 그대로 재사용해 거른다. `?poiscreengate=0` 으로 끌 수 있다(검증용, 소스 불변).
let POI_SCREEN_GATE = true;
try {
	if (new URLSearchParams(location.search).get("poiscreengate") === "0") { POI_SCREEN_GATE = false; }
} catch (e) {}
// 화면 밖으로 판정해 만들지 않은 id 는 이 시간(ms) 동안 재평가 없이 조용히 넘긴다 — 경계에 걸친
// 라벨이 매 틱 "드롭→재전송→드롭"으로 도는 스래싱을 막는다(임포스터 셀 재배정 선례: 320채 자리에
// 7채만 완성). `?poiscreengatecooldown=N` 으로 검증 시 덮어쓸 수 있다.
let POI_SCREEN_DROP_COOLDOWN_MS = 3000;
try {
	let qCd = parseInt(new URLSearchParams(location.search).get("poiscreengatecooldown"), 10);
	if (!isNaN(qCd) && qCd >= 0) { POI_SCREEN_DROP_COOLDOWN_MS = qCd; }
} catch (e) {}
const poiScreenDropCooldown = new Map();	// id -> 드롭 시각(ms, performance.now()). moved(위 poiMoveCheckPose)
											// 판정에서 카메라가 크게 움직이면 즉시 비운다(재평가가 맞다).
// 계측 훅(POI_LOG 은 워커 전용이라 여기서 못 씀) — window.POI_SCREEN_GATE_STATS 로 노출.
window.POI_SCREEN_GATE_STATS = { checked: 0, droppedNew: 0, droppedCooldown: 0, passed: 0 };

// id/lon/lat/height 가 화면(또는 카메라 앞)에 있는지 판정 — false 면 호출부는 만들지 않고 그대로
// return 해야 한다. 실패(엔진 미준비 등)는 **통과**시킨다(있던 기능을 이 게이트가 깨면 안 된다).
// **embind 객체는 반드시 delete() 한다** — 라벨마다 JSVector3D/CJSVector2D 를 새로 만들고 안 지우면
// 메모리를 아끼려는 게이트가 오히려 메모리를 새게 만든다(2026-09-09 실기 지시 사유).
function poiScreenGatePass(id, lon, lat, height) {
	if (!POI_SCREEN_GATE) { return true; }
	window.POI_SCREEN_GATE_STATS.checked++;
	let droppedAt = poiScreenDropCooldown.get(id);
	if (droppedAt != null) {
		if (performance.now() - droppedAt < POI_SCREEN_DROP_COOLDOWN_MS) {
			window.POI_SCREEN_GATE_STATS.droppedCooldown++;
			return false;	// 쿨다운 중 — evict 재전송하지 않는다(무한 왕복 방지)
		}
		poiScreenDropCooldown.delete(id);
	}
	let v3 = null, v2 = null;
	try {
		v3 = new Module.JSVector3D(lon, lat, height);
		// **mapToScreenPoint(EX 없는 쪽)는 실측으로 항상 고장난 것으로 확인됐다(2026-09-09) —
		// JSMap.cpp:706 MapToScreenPoint 는 camera.m_refViewAt(부동소수 원점 오프셋) 을 빼지 않고
		// 절대 카르테시안 좌표(지구반경 스케일, ~6.37e6m)를 그대로 getScreenPoint 에 넘긴다.
		// getScreenPoint 를 부르는 다른 내부 호출부(TileMap.cpp, point3d.cpp 등 20여 곳)는 전부
		// `vec - camera.m_refViewAt` 로 뺀 뒤 넘긴다 — 그 관례를 안 지킨 게 이 API 하나뿐이다.
		// 실측(오산 20,000m/tilt 90, 화면 정중앙이어야 할 카메라 발밑 좌표로 확인): mapToScreenPoint
		// 는 tilt 0/45/60/90 전부 (0,0)(항상 화면 밖 판정 — 라벨이 통째로 0개가 됐다), **mapToScreenPointEX**
		// 는 tilt 90 에서 그 좌표를 (640,360)(1280x720 화면 정중앙)으로 정확히 준다. EX 는
		// `v3 - m_refViewAt` 를 실제로 빼고(JSMap.cpp:1069), SphericalToCartesianD(latitude, longitude,
		// radius) 실제 시그니처(PlanetMath.h:21)와도 EX 쪽 인자 순서(dLat, dLon)가 맞다 — 순서가
		// 뒤집힌 쪽은 오히려 MapToScreenPoint 였다. MEMORY.md 의 "EX 는 쓰지 마라" 권고는 이
		// 확인 전 추정이었다 — 여기서는 실측으로 뒤집는다(EX 도 같은 bool 게이트라 우리가 쓰는
		// "(0,0)=화면 밖" 신호는 동일하게 유효하고, 실제로 동작하는 쪽은 이쪽뿐이다).
		v2 = Module.getMap().mapToScreenPointEX(v3);
		// (0,0) == 화면 밖 또는 카메라 뒤(getScreenPoint 가 false 면 기본값을 그대로 반환).
		// 정확히 픽셀(0,0)에 있는 라벨만 오탐인데 무시해도 된다.
		if (v2.x === 0 && v2.y === 0) {
			poiScreenDropCooldown.set(id, performance.now());
			poiPendingDropIds.push(id);	// 워커 seen 에서 빼 다음 area 요청에서 다시 오게 한다
			window.POI_SCREEN_GATE_STATS.droppedNew++;
			return false;
		}
		window.POI_SCREEN_GATE_STATS.passed++;
		return true;
	} catch (e) {
		return true;
	} finally {
		try { if (v3) v3.delete(); } catch (e) {}
		try { if (v2) v2.delete(); } catch (e) {}
	}
}

let poiIsMoving = false;			// 지금 이동 중인가(움직임 가드에서만 갱신)
let poiRefreshPose = null;		// iyeti78_260921 마지막으로 전체 재쿼리한 포즈(자기유발 루프 방지)
let poiMoveCheckPose = null;		// 이동 판정 전용 포즈 캐시 — poiLastPose 는 옵션 토글 등으로도
									// null 이 되므로(재스캔 트리거) 그대로 재사용하면 "이동 안 했는데
									// 이동 중"으로 오판한다. 비교 epsilon 식만 poseSame 과 동일하게 재사용.
let poiMoveStopTimer = null;		// 정지 판정 디바운스(index.html beginTerrainTransition 과 같은 패턴)
// 계측 훅(POI_LOG 은 워커 전용이라 여기서 못 씀) — window.POI_MOVE_STATS 로 노출
window.POI_MOVE_STATS = { queued: 0, allowed: 0, flushes: 0, isMoving: false, dropped: 0, createTimes: [] };
// 접두별 살아있는 라벨 수(hn_/poi_/place_/peak_/…) — POI_FAR_STATS 와 같은 방식(poiLive 기준).
// 검증(verify)이 "정지 후 라벨 수렴"을 옛 동작과 비교할 때 쓴다.
window.POI_MOVE_LABEL_COUNTS = function () {
	let c = {};
	for (let id of poiLive.keys()) {
		let p = id.split("_")[0] + "_";
		c[p] = (c[p] || 0) + 1;
	}
	return c;
};
// 범례 칩(2026-09-08) 검증용 — **분류별** 살아있는 라벨 수(cls/struct 기준). POI_LOG 는 워커 전용
// 상수라 메인에서 못 쓰므로(overlay.js 에서 참조하면 ReferenceError), 계측은 이 훅으로 노출한다.
// verify 가 "그 분류만 0, 다른 분류는 불변"을 픽셀이 아니라 카운터로 확인할 때 쓴다.
// iyeti78_260929 살아 있는 공항 라벨 목록 — 군용 비행장 제외(overlay-worker.js aerodrome_label
// 블록)가 실제로 먹는지 재려면 이름을 봐야 한다. LEGEND_CHIP_STATS 는 aero_ 를 세지 않는다.
window.AERO_STATS = function () {
	let names = [];
	for (let [id] of poiLive) { if (id.startsWith("aero_")) { names.push(id.slice(5)); } }
	return names.sort();
};
window.LEGEND_CHIP_STATS = function () {
	let c = { place: {}, poi: {}, roadCls: {}, roadStruct: {}, peak: 0, river: 0, water: 0, hn: 0 };
	for (let [id, e] of poiLive) {
		if (id.startsWith("place_")) { c.place[e.cls] = (c.place[e.cls] || 0) + 1; }
		else if (id.startsWith("poi_")) { c.poi[e.cls] = (c.poi[e.cls] || 0) + 1; }
		else if (id.startsWith("road_") || id.startsWith("rd_") || id.startsWith("sh_")) {
			c.roadCls[e.cls] = (c.roadCls[e.cls] || 0) + 1;
			if (e.struct) { c.roadStruct[e.struct] = (c.roadStruct[e.struct] || 0) + 1; }
		}
		else if (id.startsWith("peak_")) { c.peak++; }
		else if (id.startsWith("river_")) { c.river++; }
		else if (id.startsWith("water_")) { c.water++; }
		else if (id.startsWith("hn_")) { c.hn++; }
	}
	return c;
};
// 살아있는 place/poi/road 라벨의 위치+far. 한 번 만든 라벨은 지금까지 clearPoi()(전체 초기화) 전까지
// 절대 안 없어져서, 지도를 오래 돌아다니면 텍스처가 무한정 쌓였다(메모리 문제). 카메라가 각 라벨의
// far보다 훨씬 멀어지면 evictFarLabels가 엔진에서 완전히 제거한다 — far 기준이라 "국가"처럼
// far가 사실상 무제한인 라벨은 자연히 안 지워진다(evictFarLabels 참고).
const poiLive = new Map();		// id -> { lon, lat, far }
// **도로 라벨 전용 레지스트리** (2026-09-09) — id → { cls, struct, lon, lat, h }.
// 도로 라벨(road_/rd_/sh_)은 `addRoadFromItem` 이 만들고 **poiLive 에 등록하지 않는다**(poiLive.set 은
// addBuiltLabel 한 곳뿐이다). 그래서 범례 칩의 "끌 때 이미 있는 것 지우기" 분기가 poiLive 만 순회해
// **도로 칩 6개가 화면의 라벨을 하나도 못 지웠다**(실측: 끄기 전후 259개·방패 113개·픽셀 13개 전부 불변,
// 6개 칩 재현). 생성 차단(워커 exclude*Set)만 동작해 "지도를 옮기면 사라지는데 지금 것은 남는" 상태였다.
// **poiLive 에 그냥 넣지 않는 이유**: poiLive 는 evictFarLabels 와 총량 상한(POI_LIVE_MAX)의 순회 대상이라,
// 도로를 넣으면 도로 라벨의 축출 동작이 같이 바뀐다(지금 도로는 상한 축출을 안 받는다). 칩 판정에 필요한
// 것은 cls/struct 뿐이므로 별도 경량 Map 으로 둔다.
// lon/lat/h 는 poiOffscreenSweep(화면 밖 회수 스윕, 2026-09-09) 투영용으로 추가 — 도로는 poiLive 밖이라
// 좌표가 없으면 화면 판정을 못 한다(실기 지시: "안 보이는 poi 도 회수" — 도로도 55.6% 화면 밖이라 제외 불가).
const roadChipLive = new Map();
const fetchedTileKeys = new Set();
let poiVectorTileModule = null;
let poiSpritePromise = null;

function loadPoiVectorTileModule() {
	if (poiVectorTileModule == null) {
		poiVectorTileModule = Promise.all([
			import("./vendor/pbf.js"),
			import("./vendor/vector-tile.js")
		]).then(([pbfModule, vtModule]) => ({
			Pbf: pbfModule.default,
			VectorTile: vtModule.VectorTile
		}));
	}
	return poiVectorTileModule;
}

function loadPoiSprite() {
	if (poiSpritePromise == null) {
		// 스프라이트 로드 실패 시 null로 폴백(아이콘 없이 텍스트만) — 전체 렌더링을 막지 않도록
		poiSpritePromise = fetch(POI_SPRITE_JSON_URL)
			.then(res => res.ok ? res.json() : Promise.reject(new Error('sprite.json ' + res.status)))
			.then(meta => new Promise((resolve) => {
				let img = new Image();
				img.crossOrigin = "anonymous";
				img.onload = () => resolve({ image: img, meta: meta });
				img.onerror = () => resolve(null);
				img.src = POI_SPRITE_IMAGE_URL;
			}))
			.catch(err => {
				console.error('[POI] sprite load failed, falling back to text-only labels:', err);
				return null;
			});
	}
	return poiSpritePromise;
}

// 라벨을 굽기 전에 폰트가 실제로 로드돼 있어야 한다(안 그러면 첫 라벨들이 폴백 sans-serif로 구워진다).
// 지명·POI·도로명이 같은 서체/굵기를 쓰므로 하나만 기다리면 된다.
function fontsReady() {
	// **파일에 있는 굵기 하나만 기다린다.** 렌더 굵기(500)는 브라우저가 400 파일로 합성하므로
	// 500 을 기다리면 영영 오지 않는다(그 상태로 첫 라벨이 폴백 폰트로 구워진다).
	let f = LABEL_FONTS[labelFontKind];
	if (f == null || f.slug == null) { return Promise.resolve(); }	// 시스템 서체 — 기다릴 웹폰트가 없다
	return document.fonts.load((f.fileWeight || LABEL_FONT_WEIGHT) + ' 16px "' + f.name + '"');
}

function lonLatToTile(lon, lat, z) {
	// Web Mercator는 극점에서 정의 안 됨 — 위도/타일 인덱스를 클램프해 유효 범위 밖 요청 방지
	let n = Math.pow(2, z);
	let clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
	let x = Math.floor((lon + 180) / 360 * n);
	let latRad = clampedLat * Math.PI / 180;
	let y = Math.floor((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n);
	x = Math.max(0, Math.min(n - 1, x));
	y = Math.max(0, Math.min(n - 1, y));
	return { x: x, y: y };
}

function tileLocalToLonLat(tileX, tileY, zoom, extent, localX, localY) {
	let size = extent * Math.pow(2, zoom);
	let x = localX + extent * tileX;
	let y = localY + extent * tileY;
	let lon = x * 360 / size - 180;
	let n = Math.PI - 2 * Math.PI * y / size;
	let lat = 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
	return [lon, lat];
}

// **메인 폴백 전용**(Worker/OffscreenCanvas 미지원 시에만 탄다). 여기는 여전히 "타일당 한 번"이라,
// 처음 읽을 때 거리 필터에 걸린 POI 는 다시 안 나온다. 워커 쪽은 tileBuf/tileDone 으로 이 문제를
// 고쳤지만(overlay-worker.js 상단 주석), 폴백까지 복제하면 두 경로가 어긋날 위험이 더 크다고 판단했다.
function fetchTileOnce(zoom, tx, ty) {
	let key = zoom + "/" + tx + "/" + ty;
	if (fetchedTileKeys.has(key)) {
		return Promise.resolve(null);
	}
	fetchedTileKeys.add(key);
	// iyeti78_260928 데이터 버전 캐시버스터. **overlay.js 는 클래식 스크립트라 pbf-cache.js 를
	// import 할 수 없어 값을 거울로 둔다** — 바꿀 때 pbf-cache.js 의 TILE_DATA_VER 와 **같이** 고칠 것
	// (오리진 상수를 vector-tile-render.js 와 중복해 두는 것과 같은 규칙).
	let sub = u => u.replace("{z}", zoom).replace("{x}", tx).replace("{y}", ty) + POI_PBF_QUERY;
	// ALT 는 218(로컬 접속)에만 있다 — 3dmap(원격 접속)이면 null 이라 재시도 없이 끝낸다(iyeti78_260930).
	return fetch(sub((poiPbfUseAlt && POI_PBF_URL_ALT) ? POI_PBF_URL_ALT : POI_PBF_URL))
		.then(res => res.ok ? res.arrayBuffer() : null)
		.catch(() => POI_PBF_URL_ALT == null ? null : fetch(sub(poiPbfUseAlt ? POI_PBF_URL : POI_PBF_URL_ALT))	// 맞은편 오리진 재시도(성공하면 래치)
			.then(res => { if (res.ok) { poiPbfUseAlt = !poiPbfUseAlt; return res.arrayBuffer(); } return null; })
			.catch(() => null))
		.then(buf => {
			if (buf == null) {
				fetchedTileKeys.delete(key);	// 실패한 fetch는 캐시에서 제거해 다음에 재시도
			}
			return buf;
		});
}

// (예전 근거였던 "캔버스가 넓어지면 폰트가 작아짐"은 1:1 스케일(LABEL_NO_SHRINK) 도입으로 무효 —
//  이제 캔버스 폭은 화면 크기에 영향이 없다. 그래서 고정 폭 하한을 버리고 글자에 딱 맞게 자른다:
//  지명 하나당 380×30 RGBA ≈ 45KB였던 것이 실측 폭 기준 ~10KB로 줄고, 엔진 GPU 사본도 같이 준다.
//  이 상수는 이제 **두 줄로 나눌지 판단하는 임계값**으로만 쓴다.)
const PLACE_CANVAS_WIDTH = (function () {
	let q = labelQueryNum("labelwrap", 60, 800);	// 진단 스위치 — 낮추면 긴 지명이 두 줄로 접혀 폭이 줄어든다
	return isFinite(q) ? q : 380;
})();

// 지명 라벨 비트맵 (국가/시도/시군구/읍면동)
function buildPlaceImage(text, style) {
	let font = labelWeight() + " " + PLACE_TEXT_SIZE + 'px ' + labelFontStack();
	let padding = 4;

	let measureCtx = document.createElement('canvas').getContext('2d');
	measureCtx.font = font;
	let width = labelAlignUp(Math.ceil(measureCtx.measureText(text).width) + padding * 2);	// tight-fit(위 주석) + 정렬
	let height = labelAlignUp(PLACE_TEXT_SIZE + padding * 2);

	let canvas = document.createElement('canvas');
	canvas.width = Math.ceil(width * LABEL_DPR);
	canvas.height = Math.ceil(height * LABEL_DPR);
	let ctx = canvas.getContext('2d');
	ctx.scale(LABEL_DPR, LABEL_DPR);	// 이후 그리기는 전부 CSS 단위 그대로
	ctx.font = font;
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	// 외곽선 + 얇은 다크 그림자는 어두운 배경(위성/래스터)에서만. 벡터지도에서는 둘 다 생략하고
	// 진한 글자색으로 대비를 만든다(labelOutlineWidth = 0). 도로명도 같은 규칙 — 색만 다르다.
	drawLabelText(ctx, text, width / 2, height / 2,
		labelDark ? PLACE_TEXT_COLOR_DARK : PLACE_TEXT_COLOR, height);

	return { data: ctx.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width, height: canvas.height };
}

// 원본 스프라이트 아이콘(17px)을 크게 확대하면 뭉개져서, 벡터로 그린 원형 배지 안에
// 아이콘을 작게 그린다(확대해도 선명).
const POI_BADGE_RADIUS = 8;
const POI_BADGE_ICON_SIZE = 12;	// 배지 안 아이콘 크기 (원본 17px 아님)

// POI 라벨 비트맵 = 원형 배지(아이콘) + 아래 텍스트
function buildPoiImage(text, rgb, iconName, sprite) {
	let font = labelWeight() + " " + POI_TEXT_FONT_SIZE + 'px ' + labelFontStack();
	let padding = 2;	// 그림자 여백
	let icon = (sprite && iconName) ? sprite.meta[iconName] : null;

	let measureCtx = document.createElement('canvas').getContext('2d');
	measureCtx.font = font;
	let textWidth = measureCtx.measureText(text).width;

	let badgeD = icon ? POI_BADGE_RADIUS * 2 : 0;
	let width = labelAlignUp(Math.ceil(Math.max(textWidth, badgeD)) + padding * 2);
	let height = labelAlignUp(badgeD + (icon ? 2 : 0) + POI_TEXT_FONT_SIZE + padding * 2);

	let canvas = document.createElement('canvas');
	canvas.width = Math.ceil(width * LABEL_DPR);
	canvas.height = Math.ceil(height * LABEL_DPR);
	let ctx = canvas.getContext('2d');
	ctx.scale(LABEL_DPR, LABEL_DPR);

	// 배지 채움색: 카테고리 색을 흰색 쪽으로 60% 블렌드(밝게)
	let bright = [
		Math.round(rgb[0] + (255 - rgb[0]) * 0.6),
		Math.round(rgb[1] + (255 - rgb[1]) * 0.6),
		Math.round(rgb[2] + (255 - rgb[2]) * 0.6)
	];
	let pastelColor = "rgb(" + bright[0] + "," + bright[1] + "," + bright[2] + ")";
	// 텍스트색: 더 밝게(85%) — 위성영상 위에서 잘 보이도록
	let textBright = [
		Math.round(rgb[0] + (255 - rgb[0]) * 0.85),
		Math.round(rgb[1] + (255 - rgb[1]) * 0.85),
		Math.round(rgb[2] + (255 - rgb[2]) * 0.85)
	];
	let textColor = "rgb(" + textBright[0] + "," + textBright[1] + "," + textBright[2] + ")";

	// 그림자 — 라벨당 1회 빌드 시점에만 그림(매 프레임 아님)이라 부담 없음.
	// 배지(원)용은 원래 농도(0.7), **글자용은 그 절반(0.35)** — 글자는 검정 외곽선이 이미 있어서
	// 같은 농도면 외곽선과 겹쳐 주변이 지저분해 보인다(그래서 한 번 아예 없앴다가, 너무 흐려서 절반으로).
	let applyShadow = () => {
		ctx.shadowColor = "rgba(0,0,0,0.7)";
		ctx.shadowBlur = 3 * LABEL_DPR;
		ctx.shadowOffsetX = 0;
		ctx.shadowOffsetY = 1 * LABEL_DPR;
	};
	// 글자용은 공통 상수(LABEL_SHADOW_*) — 지명/도로명과 같은 농도로 맞춘다.
	let applyTextShadow = () => {
		ctx.shadowColor = LABEL_SHADOW_COLOR;
		ctx.shadowBlur = LABEL_SHADOW_BLUR * LABEL_DPR;
		ctx.shadowOffsetX = 0;
		ctx.shadowOffsetY = LABEL_SHADOW_OFFSET_Y * LABEL_DPR;
	};
	let clearShadow = () => {
		ctx.shadowColor = "rgba(0,0,0,0)";
		ctx.shadowBlur = 0;
		ctx.shadowOffsetY = 0;
	};

	let y = padding;
	if (icon) {
		let cx = width / 2, cy = y + POI_BADGE_RADIUS;

		applyShadow();
		ctx.beginPath();
		ctx.arc(cx, cy, POI_BADGE_RADIUS, 0, Math.PI * 2);
		ctx.fillStyle = pastelColor;
		ctx.fill();
		clearShadow();
		// 배지 원 테두리도 글자와 같은 규칙 — 벡터지도(진한 글자)에서는 흰색, 위성/래스터에서는 검정.
		// 배지의 파스텔 채움은 어느 배경에서도 밝으므로, 테두리 색이 배경 대비를 만드는 축이 된다.
		ctx.lineWidth = 1;
		ctx.strokeStyle = labelOutlineColor();
		ctx.stroke();

		// 아이콘은 별도 스크래치 캔버스에서 검정으로 틴트 후 합성(배지에 구멍 안 나게)
		let iw = POI_BADGE_ICON_SIZE, ih = POI_BADGE_ICON_SIZE;
		let ix = cx - iw / 2, iy = cy - ih / 2;
		let scratch = document.createElement('canvas');
		scratch.width = Math.ceil(iw * LABEL_DPR);
		scratch.height = Math.ceil(ih * LABEL_DPR);
		let sctx = scratch.getContext('2d');
		sctx.scale(LABEL_DPR, LABEL_DPR);
		sctx.drawImage(sprite.image, icon.x, icon.y, icon.width, icon.height, 0, 0, iw, ih);
		sctx.globalCompositeOperation = "source-in";
		sctx.fillStyle = "rgb(0,0,0)";
		sctx.fillRect(0, 0, iw, ih);
		ctx.drawImage(scratch, ix, iy, iw, ih);

		y += badgeD + 2;
	}

	ctx.font = font;
	ctx.textAlign = "center";
	ctx.textBaseline = "top";
	// 테두리 색은 모드별(진한 글자엔 흰 테두리). 검정 그림자는 밝은 글자 모드에서만.
	if (labelOutlineWidth > 0) {
		if (!labelDark) { applyTextShadow(); }
		ctx.lineWidth = 1;
		ctx.strokeStyle = labelOutlineColor();
		ctx.strokeText(text, width / 2, y);
		clearShadow();
	}
	ctx.fillStyle = labelFillStyle(ctx, labelDark ? POI_TEXT_COLOR_DARK : textBright, y, y + POI_TEXT_FONT_SIZE);
	ctx.fillText(text, width / 2, y);

	return { data: ctx.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width, height: canvas.height };
}

function addPlaceLabel(feature, tileX, tileY, zoom) {
	let name = feature.properties["name:ko"] || feature.properties.name;
	if (!name) {
		return;
	}
	let id = "place_" + feature.id;
	if (poiSeenIds.has(id)) {
		return;
	}
	// clearPoi 가 레이어를 비우는 순간과 "이미 발행된 place 타일의 지연 drawTile 콜백"이 겹치면
	// GLOBAL.placeLayer 가 null 인 채로 여기 들어온다(레이스 — 실측 콜드 로드+광역 뷰 진입 시
	// 430~1,548건). 지형 재생성(XDEPlanetRefresh) 빈도가 늘수록 더 자주 겹친다 — 조용히 건너뛴다
	// (에러를 삼키는 게 아니라, 애초에 처리할 레이어가 없는 정상적인 경합이라 로그를 안 남긴다).
	if (!GLOBAL.placeLayer) {
		return;
	}
	// iyeti78_260917 **seen 등록은 레이어 검사 뒤에 한다.** 전에는 이 위에 있어서, 레이어가
	// 없는 순간에 들어온 지명은 "본 것"으로만 기록되고 만들어지지는 않았다 — 그 id 는
	// 다시는 만들어지지 않는다(실측 orphan 430~1,548건, 위 주석의 그 수치가 이것이다).
	// 뒤로 옮기면 최악의 경우 다음 area 요청까지 기다릴 뿐 **영구 소실은 사라진다.**
	poiSeenIds.add(id);

	let style = PLACE_CLASS_STYLE[feature.properties.class] || PLACE_DEFAULT_STYLE;
	let localPoint = feature.loadGeometry()[0][0];
	let [lon, lat] = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, localPoint.x, localPoint.y);
	let height = terrHeight(lon, lat);

	try {
		let point = Module.createPoint(id);
		point.setPosition(new Module.JSVector3D(lon, lat, height));
		point.setVisibleRange(true, style.near || 1, style.far);

		let image = buildPlaceImage(name, style);
		point.imageScale = 1;	// 라벨은 1:1(축소 없음 — 위 LABEL_DPR 주석)
		point.setImage(image.data, image.width, image.height);

		// addObject 직전에도 한 번 더 확인 — buildPlaceImage 중 clearPoi 가 끼어들 수 있다.
		if (!GLOBAL.placeLayer) { return; }
		GLOBAL.placeLayer.addObject(point, 0);
	} catch (err) {
		console.error('[POI] place FAILED:', name, err);
	}
}

// lon/lat은 drawTile에서 가시영역 필터링 시 이미 계산하므로 인자로 받는다
function addPoiLabel(feature, lon, lat, sprite) {
	let name = feature.properties["name:ko"] || feature.properties.name;
	if (!name) {
		return;
	}
	let bShopPoi = POI_SHOP_CLASSES.has(feature.properties.class);	// 근거리 전용(far 축소)
	let id = "poi_" + feature.id;
	if (poiSeenIds.has(id)) {
		return;
	}
	poiSeenIds.add(id);

	let cls = feature.properties.class;
	let rgb = POI_CLASS_COLORS[cls] || POI_DEFAULT_COLOR;
	let iconName = POI_CLASS_ICONS[cls];

	let height = terrHeight(lon, lat);

	try {
		let point = Module.createPoint(id);
		point.setPosition(new Module.JSVector3D(lon, lat, height));
		point.setVisibleRange(true, 1, poiFarFor(cls, bShopPoi));

		let image = buildPoiImage(name, rgb, iconName, sprite);
		point.imageScale = 1;	// 라벨은 1:1(축소 없음 — 위 LABEL_DPR 주석)
		point.setImage(image.data, image.width, image.height);

		GLOBAL.poiLayer.addObject(point, 0);
	} catch (err) {
		console.error('[POI] poi FAILED:', name, err);
	}
}

// 도로명 라벨 비트맵.
// **글자 모양은 지명 라벨(buildPlaceImage)과 완전히 같고, 다른 것은 채움색뿐이다** —
// 서체·굵기(LABEL_FONT_WEIGHT)·크기(PLACE_TEXT_SIZE)·외곽선(labelOutlineWidth + 1)·그림자 없음까지
// 지명과 동일한 값을 쓴다. 도로명 전용 굵기/크기/외곽선/그림자 상수를 따로 두고 조절해 봤지만
// (400굵기·12px·외곽선1~2·그림자 0~3회 조합) "흐리다 / 까맣다 / 번짐이 과하다" 사이를 오갔고,
// 지명과 같은 레시피가 가장 안정적이었다. 등급·구조물 구분은 색이 담당한다.
// 캔버스 크기만 도로 전용이다(ROAD_CANVAS_*) — 엔진 setLineAlign이 이 비트맵을 회전시키므로
// 회전 여유 공간이 필요하고, 폭이 고정이어야 이름 길이에 따라 크기가 달라지지 않는다.
// 가로로 반듯하게 굽는다. 도로 방향 회전은 엔진이 처리한다(여기서 회전시키지 않는다).
// sub 가 있으면 2행(병기)으로 굽는다 — 캔버스 높이만 늘리면 되고, setLineAlign 회전은 그대로다.
function buildRoadImage(text, color, sub, street) {
	let rgb = color || ROAD_DEFAULT_COLOR;
	// street(minor/service)면 POI 와 같은 크기. 캔버스 높이(ROAD_CANVAS_HEIGHT)는 고정이라
	// 회전 여유는 그대로고 글자만 작아진다 — 폭은 줄어 비트맵 바이트도 함께 줄어든다.
	// iyeti78_260921 밝은 OSM 에서는 1px 줄인다(워커의 labelPx 와 같은 규칙 — 두 경로가 갈리면 안 된다).
	let mainSize = Math.max(8, Math.round((street ? POI_TEXT_FONT_SIZE : PLACE_TEXT_SIZE) * labelSizeScale) - (labelDark ? 1 : 0));
	let font = labelWeight() + " " + mainSize + 'px ' + labelFontStack();
	let subSize = Math.max(8, Math.round(POI_SUB_TEXT_SIZE * labelSizeScale) - (labelDark ? 1 : 0));
	let subFont = labelWeight() + " " + subSize + 'px ' + labelFontStack();
	let padding = 6;

	let measureCtx = document.createElement('canvas').getContext('2d');
	measureCtx.font = font;
	// 폭 고정(최소값). 지명 라벨과 같은 방식 — 긴 이름만 캔버스가 늘어나 약간 작게 렌더된다.
	let textW = Math.ceil(measureCtx.measureText(text).width);
	if (sub) { measureCtx.font = subFont; textW = Math.max(textW, Math.ceil(measureCtx.measureText(sub).width)); }
	let width = labelAlignUp(Math.max(ROAD_CANVAS_MIN_WIDTH, textW + padding * 2));
	let height = labelAlignUp(sub ? (ROAD_CANVAS_HEIGHT + subSize + 2) : ROAD_CANVAS_HEIGHT);

	let canvas = document.createElement('canvas');
	canvas.width = Math.ceil(width * LABEL_DPR);
	canvas.height = Math.ceil(height * LABEL_DPR);
	let ctx = canvas.getContext('2d');
	ctx.scale(LABEL_DPR, LABEL_DPR);
	ctx.font = font;
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	// 지명과 동일한 레시피 — 채움색만 등급/구조물색이다.
	if (sub) {
		let y1 = height / 2 - (subSize + 2) / 2;
		drawLabelText(ctx, text, width / 2, y1, rgb, height);
		ctx.font = subFont;
		ctx.globalAlpha = POI_SUB_ALPHA;
		drawLabelText(ctx, sub, width / 2, y1 + (mainSize + subSize) / 2 + 2, rgb, height);
		ctx.globalAlpha = 1;
	} else {
		drawLabelText(ctx, text, width / 2, height / 2, rgb, height);
	}

	return { data: ctx.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width, height: canvas.height };
}

// (도로 라벨의 화면각 계산·재굽기 코드는 제거했다. 엔진 setLineAlign이 매 프레임 대신 해준다 —
//  roadLabels / foldRoadAngle / roadScreenAngle / roadHeadingTick 모두 불필요해졌다.)

// 지형고도 캐시 — **같은 지점은 항상 같은 고도를 쓴다.**
// 지도(베이스맵)를 바꾸면 XDEPlanetRefresh로 DEM 타일이 버려지고, 그 직후 라벨을 다시 굽는 과정에서
// DEM을 재샘플링하면 아직 안 실린 낮은 LOD 값이나 0이 나와 **같은 POI의 높이가 달라진다**(실제 보고된 증상).
// 그래서 한 번 얻은 값을 좌표별로 기억해 재사용한다. **clearPoi에서도 지우지 않는다** — 지우면 다시 굽는
// 순간 같은 문제가 재발한다. 지형은 세션 중에 변하지 않으므로 무효화할 이유도 없다.
// 0은 캐시하지 않는다(DEM 미로드일 수 있어 fixHeights가 나중에 보정하고, 그때 캐시에 넣는다).
const terrHeightCache = new Map();
const TERR_CACHE_MAX = 40000;		// 라벨 수천~수만 개 상한(문자열 키 + 숫자라 메모리 부담은 작다)
function terrKey(lon, lat) { return lon.toFixed(6) + "," + lat.toFixed(6); }
function terrHeightCacheSet(lon, lat, h) {
	if (!h || terrHeightCache.size >= TERR_CACHE_MAX) { return; }
	terrHeightCache.set(terrKey(lon, lat), h);
}
// DEM 지형고도(캐시 → 정확 getTerrHeight → 빠른 함수 폴백). 전부 0이면 호출부가 재조회 큐에 등록.
function terrHeight(lon, lat) {
	let cached = terrHeightCache.get(terrKey(lon, lat));
	if (cached !== undefined) { return cached; }
	let m = Module.getMap();
	let h = m.getTerrHeight(lon, lat);
	if (!h) { h = m.getTerrHeightFast(lon, lat); }
	h = h || 0;
	terrHeightCacheSet(lon, lat, h);
	return h;
}

// footprint 의 최저/최고 지형고도. 중심은 정확한 경로(terrHeight, 캐시)로, 둘레 표본은 **빠른 함수**로
// 잰다 — min/max 만 필요하고 표본 수가 건물당 6점이라 정확도보다 비용이 중요하다.
function footprintTerrain(ring, cx, cy) {
	let c = terrHeight(cx, cy);
	if (!isFinite(c)) { c = 0; }
	let mn = c, mx = c;
	if (BUILDING_TERR_SAMPLES > 0 && ring.length > 2) {
		let m = Module.getMap();
		let step = Math.max(1, Math.floor(ring.length / BUILDING_TERR_SAMPLES));
		for (let k = 0; k < ring.length; k += step) {
			let h = m.getTerrHeightFast(ring[k][0], ring[k][1]);
			if (!h || !isFinite(h)) { continue; }		// DEM 미로드 — 무시(0 으로 끌어내리지 않는다)
			if (h < mn) { mn = h; }
			if (h > mx) { mx = h; }
		}
	}
	let relief = mx - mn;
	if (relief > BUILDING_MAX_RELIEF) { relief = BUILDING_MAX_RELIEF; mn = mx - relief; }
	return { base: mn, relief: relief };
}

// 생성 시 DEM 미로드로 고도 0이던 포인트 — 이후 틱(fixHeights)에서 재조회해 setPosition 보정. tries 초과 시 포기(실제 해수면일 수 있음).
const heightFixList = [];
function queueHeightFix(point, lon, lat) { if (heightFixList.length < 5000) { heightFixList.push({ point: point, lon: lon, lat: lat, tries: 0 }); } }
function fixHeights() {
	if (heightFixList.length === 0) { return; }
	let m = Module.getMap();
	let keep = [];
	for (let e of heightFixList) {
		let h = m.getTerrHeight(e.lon, e.lat);
		if (h) {
			terrHeightCacheSet(e.lon, e.lat, h);	// 보정값을 캐시에 넣어 다시 구울 때도 같은 고도를 쓰게 한다
			try { e.point.setPosition(new Module.JSVector3D(e.lon, e.lat, h)); } catch (err) {}
		}
		else if (++e.tries < 6) { keep.push(e); }
	}
	heightFixList.length = 0;
	for (let e of keep) { heightFixList.push(e); }
}

// 워커/폴백이 준 도로 메타(item)로 빌보드 생성. 비트맵은 가로로 한 번만 굽고, 도로 방향 정렬은
// setLineAlign에 두 점을 넘겨 엔진에 맡긴다 → 카메라가 움직여도 JS가 할 일이 없다.
// 도로 번호 방패 비트맵. 고속도로는 실제 노선 표지 모양(상단 빨간 띠 + 파란 방패 + 흰 테두리,
// 실기 제시 이미지), 국도는 타원, 나머지는 라운드 사각. 배경을 칠하므로 halo 불필요, 화면 정렬.
function buildShieldImage(ref, bg, fg, kind) {
	// iyeti78_260921 방패 글자도 다른 라벨과 같은 크기·굵기로(위 LABEL_TEXT_SIZE 주석).
	let size = Math.max(8, Math.round(LABEL_TEXT_SIZE * labelSizeScale) - (labelDark ? 1 : 0));
	let font = labelWeight() + " " + size + "px " + labelFontStack();
	let measureCtx = document.createElement('canvas').getContext('2d');
	measureCtx.font = font;
	let textW = Math.ceil(measureCtx.measureText(ref).width);
	let isShield = (kind === "expressway");
	let isOval = (kind === "national");
	let height = labelAlignUp(size + (isShield ? 13 : 9));
	let width = labelAlignUp(Math.max(height, textW + (isOval ? 14 : 10)));
	let canvas = document.createElement('canvas');
	canvas.width = Math.ceil(width * LABEL_DPR);
	canvas.height = Math.ceil(height * LABEL_DPR);
	let ctx = canvas.getContext('2d');
	ctx.scale(LABEL_DPR, LABEL_DPR);
	let w = width, h = height;
	let textY = h / 2 + 0.5;
	if (isShield) {
		let band = Math.max(4, Math.round(h * 0.26));	// 상단 빨간 띠
		let path = function () {
			ctx.beginPath();
			ctx.moveTo(1, 4);
			ctx.quadraticCurveTo(1, 1, 4, 1);
			ctx.lineTo(w - 4, 1);
			ctx.quadraticCurveTo(w - 1, 1, w - 1, 4);
			ctx.lineTo(w - 1, h * 0.55);
			ctx.quadraticCurveTo(w - 1, h - 2, w / 2, h - 1);	// 아래로 좁아지는 방패 곡선
			ctx.quadraticCurveTo(1, h - 2, 1, h * 0.55);
			ctx.closePath();
		};
		path(); ctx.fillStyle = bg; ctx.fill();
		ctx.save(); path(); ctx.clip();
		ctx.fillStyle = "#c8202f"; ctx.fillRect(0, 0, w, band + 1);
		ctx.restore();
		path(); ctx.lineWidth = 1.5; ctx.strokeStyle = "rgba(255,255,255,0.95)"; ctx.stroke();
		textY = band + (h - 1 - band) / 2 + 0.5;	// 번호는 띠 아래 몸통 중앙
	} else if (isOval) {
		ctx.beginPath();
		ctx.ellipse(w / 2, h / 2, w / 2 - 1.5, h / 2 - 1.5, 0, 0, Math.PI * 2);
		ctx.fillStyle = bg; ctx.fill();
		ctx.lineWidth = 1.5; ctx.strokeStyle = "rgba(255,255,255,0.95)"; ctx.stroke();
	} else {
		ctx.beginPath();
		if (ctx.roundRect) { ctx.roundRect(1, 1, w - 2, h - 2, 4); }
		else { ctx.rect(1, 1, w - 2, h - 2); }
		ctx.fillStyle = bg; ctx.fill();
		ctx.lineWidth = 1.5; ctx.strokeStyle = "rgba(255,255,255,0.92)"; ctx.stroke();
	}
	ctx.font = font;
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	ctx.fillStyle = fg;
	ctx.fillText(ref, w / 2, textY);
	return { data: ctx.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width, height: canvas.height };
}

const roadImgCache = new Map();	// name|color|sub → 비트맵(반복 라벨이 같은 텍스트를 수십 번 굽는 것 방지)
function addRoadFromItem(item) {
	if (GLOBAL.roadLayer == null || poiSeenIds.has(item.id)) { return; }
	// **화면 밖 생성 게이트** — poiSeenIds 등록 전에 걸러야 드롭한 id 가 다음 area 요청에서 다시
	// 온다(위 poiScreenGatePass 주석 참고). 실패해도 기존 try/catch 로 안전.
	let gateHeight = 0;
	try { gateHeight = terrHeight(item.lon, item.lat); } catch (e) {}
	if (!poiScreenGatePass(item.id, item.lon, item.lat, gateHeight)) { return; }
	poiSeenIds.add(item.id);
	try {
		let height = gateHeight;
		let point = Module.createPoint(item.id);
		point.setPosition(new Module.JSVector3D(item.lon, item.lat, height));
		point.setVisibleRange(true, item.near, item.far);
		// setLineAlign을 setImage보다 먼저 호출해야 한다 — 엔진이 심볼 텍스처를 회전(라인 정렬) 상태로
		// 업로드해 LINEAR 필터를 적용한다(NEAREST면 회전각에서 외곽선이 계단처럼 깨짐). 순서를 바꾸면 안 됨.
		// 중간점 → 방향샘플점. 두 점 모두 같은 고도로 줘야 기준선이 화면에서 기울지 않는다.
		if (!item.shield) {	// 방패는 화면 정렬(회전 없음 — OSM 관행), 도로명만 라인 정렬
			point.setLineAlign(new Module.JSVector3D(item.lon, item.lat, height),
							   new Module.JSVector3D(item.lon2, item.lat2, height));
		}
		// **캐시 키에 street 를 넣어야 한다.** ROAD_CLASS_COLOR 는 secondary/tertiary 와
		// minor/service 에 같은 색을 주므로 이름·색만으로는 두 크기가 구분되지 않아,
		// 먼저 구운 크기가 다른 등급에도 그대로 쓰인다.
		let street = ROAD_STREET_CLASSES.has(item.cls);
		let ck = item.shield ? ("sh|" + (item.shield.sk || "") + "|" + item.shield.ref + "|" + item.shield.bg)
			: (item.roadName + "|" + item.color + "|" + (item.roadSub || "") + (street ? "|s" : ""));
		let image = roadImgCache.get(ck);
		if (image == null) {
			image = item.shield ? buildShieldImage(item.shield.ref, item.shield.bg, item.shield.fg, item.shield.sk)
				: buildRoadImage(item.roadName, item.color, item.roadSub, street);
			if (roadImgCache.size < 512) { roadImgCache.set(ck, image); }
		}
		point.imageScale = 1;	// 라벨은 1:1(축소 없음 — 위 LABEL_DPR 주석)
		point.setImage(image.data, image.width, image.height);
		((item.id.startsWith("rd_") || item.id.startsWith("sh_") || item.id.startsWith("cy_")) && GLOBAL.rdrLayer ? GLOBAL.rdrLayer : GLOBAL.roadLayer).addObject(point, 0);
		// lon/lat/h 추가(2026-09-09) — 화면 밖 회수 스윕(poiOffscreenSweep)이 도로 라벨도 투영해야 한다.
		roadChipLive.set(item.id, { cls: item.cls, struct: item.struct, lon: item.lon, lat: item.lat, h: height });	// 범례 칩 축출용(위 roadChipLive 주석)
		if (height === 0) { queueHeightFix(point, item.lon, item.lat); }	// DEM 미로드였으면 이후 보정
	} catch (err) {
		console.error('[POI] road FAILED:', item.roadName, err);
	}
}

// 워커/폴백이 준 건물 메타(footprint 경위도 링 + 높이)로 압출 폴리곤(ELT_POLYHEDRON) 생성.
let buildingStyle = null;	// poi_map에서 1회 생성해 공유 (미분류 OTHER 색)
// 규모(발자국 면적)별 압출 스타일 — buildingStyle 과 같은 설정에 채움색만 규모 단계색. 지연 생성해 공유.
// (2026-09-18 용도색 → 규모색 전환. git 이력에 카테고리판 buildingStyleFor 가 남아 있다.)
const buildingCatStyles = new Map();
function buildingStyleFor() {
	let key = buildingSizeBucket();
	let st = buildingCatStyles.get(key);
	if (st == null) {
		try {
			let c = BUILDING_SIZE_STEPS[key].fill;
			st = new Module.JSPolygonStyle();
			st.setFill(true);
			st.setFillColor(new Module.JSColor(c[0], c[1], c[2]));
			st.setOutLine(false);
			buildingCatStyles.set(key, st);
		} catch (e) { return buildingStyle; }
	}
	return st;
}

// ── 배치 공유 부품 (인스턴싱 시절 유래 — 2026-08-12 OBB 인스턴싱 JS 는 제거, git 이력 참조) ──
// iyeti78_260921 **건물은 전부 단색이다. 명암·밝기를 계산하지 않는다(실기 지시 "단순하게 가자").**
// 여기까지 온 경로를 남긴다 — 되살리기 전에 왜 걷어냈는지 알아야 한다.
//   ① OSM 용도 카테고리 11색  -> 실기 "카테고리는 무시하고 규모에 따라"
//   ② building:colour 실측색  -> 실기 "몇 개밖에 없어서 그냥 적용 안 하는 게 낫다"
//   ③ 규모 5단계 회색 램프     -> 실기 "전부 단색으로. 명암 밝기 이런거 계산하지마"
// 규모 램프의 실측(서울 z14 링 단위 n=9,711, p20=75 / p50=161 / p80=379 / p95=1012 m²)과
// 경계값 근거는 git 이력에 남아 있다 — 되살리려면 BUILDING_SIZE_STEPS 를 찾을 것.
//
// **색을 정하는 입력은 없다(건물마다 다르지 않다). 단계가 하나뿐이라 타일당 배치 객체도 하나**가
// 된다(종전 최대 5개). 드로우콜이 주는 건 덤이고, 의도는 화면의 단순함이다.
//
// iyeti78_260921 다만 **면에 따라서는 다르다**(실기 "심플모드처럼 흰색에 그라데이션을 넣고
// 엣지는 꺼보자"). 그건 건물별 색이 아니라 **한 건물 안의 면별 음영**이라 여기(JSPolygonStyle,
// 채움색 하나)에서는 못 한다 — 엔진 셰이더가 한다:
//   · 벽 = **세로 그라데이션 × 면 방향 음영**. XDESetExtrudeGradient(true) 로 켠다.
//     바닥 밝기 XDESetExtrudeGradientFloor(0.88), 등진 면 밝기 XDESetExtrudeFaceShade(0.92)
//   · 지붕 흰색      = 같은 셰이더가 위를 보는 면을 따로 칠한다
// 그래서 여기 채움색은 **그라데이션의 꼭대기 값**이다 — 흰색(255)이면 벽이 128(바닥)~255(꼭대기)
// 로 깔린다. 형태를 읽히게 하는 것이 외곽선에서 **그 명암 자체로** 옮겨 간 것이라, 외곽선을
// 끄는 것과 그라데이션을 켜는 것은 **한 몸이다** — 그라데이션 없이 엣지만 끄면 흰 덩어리가 된다
// (`?bldggrad=0` 으로 끄면 그 상태를 볼 수 있다).
// line 값은 외곽선을 되살릴 때를 위해 남겨 둔다(지금은 setOutLine(false) 라 안 쓰인다).
const BUILDING_FLAT = { fill: [255, 255, 255], line: [120, 120, 120] };
const BUILDING_SIZE_STEPS = [BUILDING_FLAT];	// 단계 하나 — 호출부(버킷 기계)는 그대로 둔다
function buildingSizeBucket() {
	return 0;	// 단색 — 면적을 보지 않는다
}
const buildingInstMeta = new Map();	// osmId → { rings, height, cat, tile } (선택 추출용 원본)
// 타일 중심의 카메라 기준 정보: **거리 기준만** 판정(방위 필터는 getDirect 규약 리스크로 제거했다).
function tileCamView(tileKey) {
	let loc;
	try { loc = Module.getViewCamera().getLocation(); }
	catch (e) { return { dist: 0, inView: true }; }	// 카메라를 못 읽으면 통과(기능 보존 우선)
	let p = tileKey.split("/");
	let z = +p[0], x = +p[1], y = +p[2], n = Math.pow(2, z);
	let lon = (x + 0.5) / n * 360 - 180;
	let latN = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI;
	let latS = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 1) / n))) * 180 / Math.PI;
	let lat = (latN + latS) / 2;
	let kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 111320;
	let tileRad = Math.max((360 / n) * kx, (latN - latS) * ky) * 0.71;	// 반대각 근사
	let dE = (lon - loc.longitude) * kx, dN = (lat - loc.latitude) * ky;
	let dist = Math.hypot(dE, dN);
	return { dist: dist, inView: dist <= BUILDING_FAR + tileRad };
}

// ── 건물 병합 배치 (2026-08-11) ─────────────────────────────────────────────
// **원본 정점 그대로** 타일 안 모든 건물을 폴리곤 하나(단일 페이스 = 드로우콜 1회)로 압출한다.
// 엔진 신설 API: poly.setPartCoordinates(전 건물 링 연결, 파트) + poly.setBatchHeights(파트당 높이)
// → SPolyhedron::CreateHalfPrismBatch (윗면 파트별 삼각분할 — 예전 JS 다중파트의 대각 슬라브 없음).
// 모양 손실 0 — 상자 근사(OBB) 폐기("사용하지 말 것" 지시)의 대체물.
// 선택(2026-08-12 재도입, 간결판 — "기존 레이어처럼 선택되게"): 클릭점(screenToMapPointEX) →
// footprint 포함 판정 → 그 건물만 배치에서 빼고 원본 링 폴리곤을 **선택색(청록)으로 직접** 세운다.
// 엔진 선택(setSelectObject)은 안 쓴다 — 폴리곤 타입은 엔진 선택 표시가 비어 있고, 선택 상태가
// 배치 객체에 얽히면 타일 전체가 선택색으로 칠해진다(m_selected 렌더). 체감은 기존 레이어와 동일:
// 건물 클릭 = 그 건물만 하이라이트 + 배지, 땅 클릭 = 해제.
let BUILDING_BATCH = true;			// false = 건물별 개별 폴리곤(즉시 폴백)
const BUILDING_BATCH_FLUSH_MS = 400;	// 타일 items 가 rAF 청크로 나뉘어 오므로 모아서 재빌드
const buildingBatchTiles = new Map();	// tile("z/x/y") → { list:[{id,rings,height}], obj, timer, admitted }
function scheduleBatchRebuild(tileKey, t) {
	if (t.timer != null) { return; }
	t.timer = setTimeout(function () { t.timer = null; rebuildTileBatch(tileKey, t); }, BUILDING_BATCH_FLUSH_MS);
}
// 배치 버킷/스타일 키 = **이 건물(링) 하나의 발자국 면적** 규모 단계. 그것뿐이다.
// **건물(피처) 단위가 아니라 링 단위로 판정해야 한다** — 실측: 한 벡터타일 피처가 최대 94개
// 외곽 링(=별개 건물)을 한 아이템에 묶어 오므로, b(피처) 단위로 면적을 합산하면 저층주택 94채가
// 초대형 건물 하나로 오분류된다(위 BUILDING_SIZE_STEPS 주석 실측 참고).
// **키가 같아야 한 객체로 묶인다.**
//
// iyeti78_260921 색을 정하는 입력이 **하나도 없다**(단색). 키는 항상 0 이라 타일당 배치 객체가
// 하나로 모인다. 되살릴 때의 분기(용도 카테고리 / building:colour / 규모)는 git 이력 참조.
function buildingRingBucketKey() {
	return 0;
}
function buildingBucketColors(key) {
	return BUILDING_SIZE_STEPS[key];	// { fill, line } — 단계가 하나뿐이라 key 는 언제나 0
}

// 배치용 스타일 — 지연 생성 공유.
// iyeti78_260921 **외곽선은 끈다(실기 "엣지는 꺼보자").** 2026-08-12 에 켰던 이유는
// "엔진이 면별 음영을 안 줘서 3D 가 안 읽힌다" 였는데, 이제 셰이더가 벽 그라데이션 + 지붕
// 흰색으로 면을 갈라 주므로 그 근거가 사라졌다. 외곽선 지오메트리(CreatePrismLineObj)와
// 드로우콜도 같이 사라진다. 되살리려면 아래 setOutLine(false) 를 true 로 (색·굵기는 그대로 있다).
const buildingBatchCatStyles = new Map();
function buildingBatchStyleFor(key) {
	let st = buildingBatchCatStyles.get(key);
	if (st == null) {
		let c = buildingBucketColors(key);
		st = new Module.JSPolygonStyle();
		st.setFill(true);
		st.setFillColor(new Module.JSColor(c.fill[0], c.fill[1], c.fill[2]));
		st.setOutLine(false);
		buildingBatchCatStyles.set(key, st);
	}
	return st;
}

// 타일 배치 재빌드 — **버킷별 객체로 분리**(2026-09-18 규모색). setBatchHeights 가 객체당
// 채움색 하나를 굽기 때문에, 색을 나누려면 (타일 × 버킷) 단위로 객체를 나눠야 한다.
// 규모 단계 5개라 dc 는 타일당 최대 +4 — 카테고리 7개 시절보다 적다.
// **버킷은 링(=개별 건물) 단위로 정한다** — 한 아이템 b 가 여러 링을 갖는 것은 진짜 멀티폴리곤
// 건물(구멍 포함)일 수도 있지만, 실측상 대부분은 벡터타일이 저층주택 수십~94채를 한 피처에
// 몰아 묶은 것이다(위 BUILDING_SIZE_STEPS 주석). b 단위로 면적을 합산해 버킷을 정하면 그 94채가
// 전부 초대형 건물 색으로 오분류된다.
function rebuildTileBatch(tileKey, t) {
	if (GLOBAL.buildingLayer == null) { return; }
	if (t.objs == null) { t.objs = new Map(); }	// bucketKey → 엔진 폴리곤 객체
	let removeAllObjs = function () {
		for (let [cat, o] of t.objs) { try { GLOBAL.buildingLayer.removeAtObject(o); } catch (e) {} }
		t.objs.clear();
	};
	// 시야 밖/빈 타일 — 객체 제거
	if (!t.admitted || t.list.length === 0) { removeAllObjs(); return; }
	try {
		// 버킷별 수집(규모 단계 0~4)
		let buckets = new Map();	// bucketKey → { verts, parts, heights, temps }
		let bucketFor = function (key) {
			let b2 = buckets.get(key);
			if (b2 == null) {
				b2 = { verts: new Module.JSVec3Array(), parts: new Module.Collection(), heights: [], temps: [] };
				buckets.set(key, b2);
			}
			return b2;
		};
		for (let b of t.list) {
			for (let ri = 0; ri < b.rings.length; ri++) {
				let ring = b.rings[ri];
				// 선택(추출) 중인 링만 제외 — 피처 단위로 빼면 병합 피처(수천 링)가 통째로 빠진다
				if (extractedBld != null && extractedBld.id === b.id && extractedBld.ring === ri) { continue; }
				if (ring.length < 3) { continue; }
				// winding 정규화 — **CW(음수 넓이)로 통일**. 배치 진입점(setBatchCoordinates)은 저장만
				// 하므로 CreateHalfPrism 옆면 식이 바깥을 보는 방향(CW)을 직접 줘야 한다.
				let area = 0;
				for (let j2 = 0, k2 = ring.length - 1; j2 < ring.length; k2 = j2++) {
					area += ring[k2][0] * ring[j2][1] - ring[j2][0] * ring[k2][1];
				}
				let r = (area > 0) ? ring.slice().reverse() : ring;
				let cx = 0, cy = 0;
				for (let c of r) { cx += c[0]; cy += c[1]; }
				cx /= r.length; cy /= r.length;
				let bk = bucketFor(buildingRingBucketKey());	// 단색 — 링마다 돌던 m² 환산은 걷어냈다
				let terr = footprintTerrain(r, cx, cy);		// 경사면 대응 — 개별 경로와 같은 규칙
				let base = terr.base - BUILDING_SINK;
				for (let c of r) { let v = new Module.JSVector3D(c[0], c[1], base); bk.temps.push(v); bk.verts.push(v); }
				bk.parts.add(r.length);
				bk.heights.push(b.height + terr.relief + BUILDING_SINK);
			}
		}
		// 버킷별 객체 생성/재사용 — **객체 재사용**(재생성은 키 충돌로 타일 통째 누락)
		for (let [cat, bk] of buckets) {
			if (bk.heights.length === 0) { continue; }
			let obj = t.objs.get(cat);
			let created = false;
			if (obj == null) {
				obj = Module.createPolygon("bldgbatch_" + tileKey.replace(/\//g, "_") + "_" + cat);
				// 객체 단위 selectable 차단 — 픽은 객체 플래그를 본다(안 하면 클릭 시 타일 전체 선택색)
				try { obj.setSelectable(false); } catch (e) {}
				t.objs.set(cat, obj);
				created = true;
			}
			let st = buildingBatchStyleFor(cat);
			// setStyle 을 setBatchHeights 보다 먼저(빌드 시점 채움색) + 빌드 후 한 번 더(최종 방어선)
			if (st != null) { obj.setStyle(st); }
			obj.setBatchCoordinates(bk.verts, bk.parts);
			obj.setBatchHeights(bk.heights);
			if (st != null) { obj.setStyle(st); }
			if (created) { GLOBAL.buildingLayer.addObject(obj, 0); }
		}
		// 이번 재빌드에 없는 버킷 객체는 제거(예: 추출로 해당 버킷이 비었을 때)
		for (let [cat, o] of Array.from(t.objs)) {
			if (!buckets.has(cat) || buckets.get(cat).heights.length === 0) {
				try { GLOBAL.buildingLayer.removeAtObject(o); } catch (e) {}
				t.objs.delete(cat);
			}
		}
		for (let [cat, bk] of buckets) {
			for (let v of bk.temps) { try { v.delete(); } catch (e) {} }
			try { bk.verts.delete(); bk.parts.delete(); } catch (e) {}
		}
	} catch (e) {
		console.error('[POI] building batch FAILED:', tileKey, e);
	}
}
// ── 건물 선택 (2026-08-12 간결판) ──────────────────────────────────────────
let extractedBld = null;	// { id, keys:[], meta }
let buildingSelStyle = null;
function buildingSelectStyle() {
	if (buildingSelStyle == null) {
		buildingSelStyle = new Module.JSPolygonStyle();
		buildingSelStyle.setFill(true);
		buildingSelStyle.setFillColor(new Module.JSColor(110, 227, 247));	// 엔진 표준 선택색(청록)
		buildingSelStyle.setOutLine(false);
	}
	return buildingSelStyle;
}
// 지점(lon/lat[,alt])으로 전 배치 타일에서 건물 식별 — **footprint 포함일 때만**(땅 클릭 = 해제).
// **링 단위로 반환한다**: z14 타일은 수천 채가 하나의 멀티폴리곤 피처(bld_ id 하나)로 합쳐져
// 오기도 한다(실측: 링 11,088개짜리 피처). 피처 단위로 선택하면 도시 전체가 선택색이 된다.
// alt 를 주면 건물 높이 검사까지(광선 샘플용): base ≤ alt ≤ 지붕+여유.
function findBatchBuildingNear(lon, lat, alt) {
	for (let [key, t] of buildingBatchTiles) {
		for (let b of t.list) {
			for (let ri = 0; ri < b.rings.length; ri++) {
				let ring = b.rings[ri];
				if (ring.length < 3) { continue; }
				let inside = false;
				for (let i2 = 0, j2 = ring.length - 1; i2 < ring.length; j2 = i2++) {
					let xi = ring[i2][0], yi = ring[i2][1], xj = ring[j2][0], yj = ring[j2][1];
					if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) { inside = !inside; }
				}
				if (!inside) { continue; }
				if (alt != null) {
					let cx = 0, cy = 0;
					for (let c of ring) { cx += c[0]; cy += c[1]; }
					cx /= ring.length; cy /= ring.length;
					let base = terrHeight(cx, cy);
					if (!isFinite(base)) { base = 0; }
					if (alt < base - BUILDING_SINK || alt > base + b.height + 3) { continue; }	// 높이 밖(위/아래 통과)
				}
				return { id: b.id, ring: ri };
			}
		}
	}
	return null;
}

// 화면 클릭 → 건물 픽. screenToMapPointEX 는 **지형** 교점이라 벽을 클릭하면 광선이 건물 뒤
// 땅에 떨어져 footprint 밖이 된다(실제 보고: 벽 클릭은 선택 안 되고 바닥 근처만 됨).
// → 지형 교점에서 **카메라 쪽으로 광선을 되짚으며**(고도 보간, 2.5m 간격·최대 400m) footprint
// 안이면서 그 고도가 건물 몸통(base~지붕)에 드는 첫 건물(카메라에 가까운 쪽 우선)을 잡는다.
function pickBuildingAtScreen(px, py) {
	let mp = null;
	try {
		let v2 = new Module.JSVector2D(Math.round(px), Math.round(py));
		mp = Module.getMap().screenToMapPointEX(v2);
		try { v2.delete(); } catch (e) {}
	} catch (e) { return null; }
	if (!mp) { return null; }
	let loc;
	try { loc = Module.getViewCamera().getLocation(); } catch (e) { loc = null; }
	if (loc != null) {
		let kx = 111320 * Math.cos(mp.latitude * Math.PI / 180), ky = 111320;
		let L = Math.hypot((loc.longitude - mp.longitude) * kx, (loc.latitude - mp.latitude) * ky);
		if (L > 1) {
			let span = Math.min(400, L);
			let steps = Math.max(1, Math.ceil(span / 2.5));
			for (let i = 0; i <= steps; i++) {
				let f = (span - i * (span / steps)) / L;	// 카메라 쪽(멀리)부터 지형 교점까지
				let lon = mp.longitude + (loc.longitude - mp.longitude) * f;
				let lat = mp.latitude + (loc.latitude - mp.latitude) * f;
				let alt = mp.altitude + (loc.altitude - mp.altitude) * f;
				let hit = findBatchBuildingNear(lon, lat, alt);
				if (hit != null) { return hit; }
			}
		}
	}
	return findBatchBuildingNear(mp.longitude, mp.latitude, null);	// 지붕/바닥 직격(기존 동작)
}
// 선택 = 그 **링(건물 한 채)**만 배치에서 빼고 선택색 폴리곤으로. 해제/교체 시 복귀.
function extractBatchBuilding(id, ringIdx) {
	if (extractedBld != null && extractedBld.id === id && extractedBld.ring === ringIdx) { return; }	// 같은 건물 재클릭
	restoreExtractedBuilding();
	let m = buildingInstMeta.get(id);
	if (m == null || m.rings[ringIdx] == null || GLOBAL.buildingLayer == null) { return; }
	extractedBld = { id: id, ring: ringIdx, keys: [], meta: m };
	let t = buildingBatchTiles.get(m.tile);
	if (t != null) { rebuildTileBatch(m.tile, t); }	// 추출 링이 빠진 배치로 즉시 재빌드
	try {
		let polys = buildBuildingPolygons("selbld_" + id + "_" + ringIdx, [m.rings[ringIdx]], m.height, m.cat, buildingSelectStyle());
		extractedBld.keys = polys.map(function (e) { return e.key; });
	} catch (e) {}
}
function restoreExtractedBuilding() {
	if (extractedBld == null) { return; }
	// removeAtObject(객체 전달)는 파생 래퍼에서 조용히 실패한다 — 키 기반으로 지운다
	for (let k of extractedBld.keys) { try { GLOBAL.buildingLayer.removeAtKey(k); } catch (e) {} }
	let m = extractedBld.meta;
	extractedBld = null;	// 재빌드의 제외 판정보다 먼저 비운다
	let t = buildingBatchTiles.get(m.tile);
	if (t != null) { rebuildTileBatch(m.tile, t); }
}

// iyeti78_260922 **아주 멀어진 타일은 링 원본까지 버린다.**
// 종전에는 FAR×2 밖으로 나가면 `admitted=false` 로 **엔진 객체만** 내리고 `t.list`(링 좌표 원본)는
// 계속 들고 있었다. buildingBatchTiles 에는 엔트리 수 상한도, 개별 delete 도 없어서 — 오래
// 돌아다니면 JS 힙이 조용히 자란다(지나온 모든 타일의 발자국 좌표가 남는다).
// **지워도 잃는 것이 없다**: 워커가 그 타일을 다시 보내 주고(area 요청), 원본 pbf 는 이제
// 영속 캐시에 있어(pbf-cache.js) 네트워크도 안 탄다. 다시 가까워지면 그때 만들면 된다.
// 경계를 **회수(FAR×2)보다 더 멀리** 둔 이유: 같은 거리에 두면 경계를 넘나들 때마다 버렸다
// 받았다를 반복한다(이 저장소의 라벨 축출에서 같은 이유로 POI_EVICT_MARGIN 배수를 둔다).
const BUILDING_DROP_MUL = 4;		// FAR × 이 배수 밖이면 링 원본까지 버린다(회수는 ×2)
function recheckPendingBatches() {
	if (!BUILDING_BATCH || buildingBatchTiles.size === 0) { return; }
	for (let [key, t] of buildingBatchTiles) {
		let v = tileCamView(key);
		if (!t.admitted && v.inView && t.list.length > 0) { t.admitted = true; scheduleBatchRebuild(key, t); }
		else if (t.admitted && v.dist > BUILDING_FAR * 2) { t.admitted = false; scheduleBatchRebuild(key, t); }
		else if (t.admitted && t.list.length > 0 && (t.objs == null || t.objs.size === 0) && t.timer == null) { scheduleBatchRebuild(key, t); }	// 자가 치유
		// 엔진 객체를 이미 내린(admitted=false) 타일만 대상 — 화면에 그려지는 것은 절대 안 건드린다.
		if (!t.admitted && t.timer == null && v.dist > BUILDING_FAR * BUILDING_DROP_MUL) {
			// iyeti78_260922 **버릴 때는 "만들었다"는 기록도 같이 지운다.**
			// 안 그러면 줌아웃했다 돌아왔을 때 건물이 영영 안 나온다(실기 신고) — 워커가 다시
			// 보내도 addBuildingFromItem 의 `poiSeenIds.has(item.id)` 가 버리고, 타일 엔트리는
			// 이미 지웠으니 재빌드할 것도 없다. 라벨 축출이 쓰는 것과 **같은 handshake** 다:
			// 메인의 poiSeenIds 에서 빼고, 워커 seen 에서도 빼도록 드롭 id 로 알린다.
			// 이게 이 파이프라인의 전제다 — "메모리에서 내렸으면 필요할 때 다시 올라와야 한다".
			for (let b of t.list) {
				buildingInstMeta.delete(b.id);	// 선택 추출용 사본도 같이(같은 수명)
				poiSeenIds.delete(b.id);
				poiPendingDropIds.push(b.id);	// 다음 틱의 poiFlushDropIds 가 워커에 보낸다
			}
			buildingBatchTiles.delete(key);
		}
	}
}
// 링 배열 → 링별 압출 폴리곤 생성(공용: 일반 경로 + 선택 추출 경로). 생성한 폴리곤 배열을 돌려준다.
// 각 외곽 링을 별개 폴리곤으로 압출(다중 파트 폴리곤은 멀티폴리곤에서 깨짐 → 링별 단순 폴리곤).
function buildBuildingPolygons(keyBase, rings, height, cat, styleOverride) {
	let polys = [];	// [{ poly, key }] — key 는 removeAtKey 용(객체 전달 제거는 타입 불일치로 조용히 실패했다)
	for (let i = 0; i < rings.length; i++) {
		let ring = rings[i];
		if (ring.length < 3) { continue; }
		// 링 방향(winding) 정규화 — 데이터에 반대로 감긴 외곽 링이 섞여 있다(워커는 구멍 판정만
		// 하고 방향은 정규화하지 않는다). 엔진 압출(setHeight→CreateHalfPrism)은 링 방향으로
		// 면 인덱스/노멀을 만들기 때문에 뒤집힌 링은 옆면이 안쪽을 보는 프리즘이 된다(실제 보고).
		// MVT 규약(외곽=CW, y↓)을 경위도(y↑)로 바꾸면 반시계=양수 넓이 → 전부 양수로 통일한다.
		let area = 0;
		for (let j = 0, k = ring.length - 1; j < ring.length; k = j++) {
			area += ring[k][0] * ring[j][1] - ring[j][0] * ring[k][1];
		}
		if (area < 0) { ring = ring.slice().reverse(); }
		// 바닥 = footprint **최저** 지형고도 − SINK(경사면 대응, 상수 주석 참고). SINK 로 DEM 오차를 흡수한다.
		let cx = 0, cy = 0;
		for (let c of ring) { cx += c[0]; cy += c[1]; }
		cx /= ring.length; cy /= ring.length;
		let terr = footprintTerrain(ring, cx, cy);
		let base = terr.base - BUILDING_SINK;
		let poly = Module.createPolygon(keyBase + "_" + i);
		let vertex = new Module.JSVec3Array();
		for (let c of ring) { vertex.push(new Module.JSVector3D(c[0], c[1], base)); }
		let part = new Module.Collection();
		part.add(ring.length);
		poly.setPartCoordinates(vertex, part);
		// 밑면 없는 압출(2026-09-01) — setHeight 는 공개 API 라 밑면 포함으로 원복됐다(공식 데모 회귀).
		// 옛 엔진 산출물엔 setHeightOpen 이 없으므로 폴백(그 경우 밑면이 하나 더 생길 뿐 동작 동일).
		(poly.setHeightOpen || poly.setHeight).call(poly, height + terr.relief + BUILDING_SINK);	// 묻은 만큼 + 기복만큼 더 올린다(지붕 = 최고지면 + 높이)
		let st = styleOverride || buildingStyleFor();	// 오버라이드(선택색) 우선, 아니면 단색
		if (st != null) { poly.setStyle(st); }
		GLOBAL.buildingLayer.addObject(poly, 0);
		polys.push({ poly: poly, key: keyBase + "_" + i });
	}
	return polys;
}

function addBuildingFromItem(item) {
	if (GLOBAL.buildingLayer == null || poiSeenIds.has(item.id)) { return; }
	poiSeenIds.add(item.id);
	// 병합 배치 분기(기본): 원본 링 그대로 타일 배치에 누적 — 타일당 드로우콜 1회.
	if (BUILDING_BATCH && item.tile != null) {
		let t = buildingBatchTiles.get(item.tile);
		if (t == null) { t = { list: [], obj: null, timer: null, admitted: false }; buildingBatchTiles.set(item.tile, t); }
		// colour 를 빠뜨리면 배치 버킷이 전부 OTHER 로 떨어진다 — 필드를 골라 복사하는 자리라
		// 워커에 새 정보를 실을 때마다 여기도 함께 고쳐야 한다(실제로 한 번 놓쳤다).
		t.list.push({ id: item.id, rings: item.rings, height: item.height, cat: item.cat, colour: item.colour });
		buildingInstMeta.set(item.id, { rings: item.rings, height: item.height, cat: item.cat, tile: item.tile });	// 선택 추출용
		if (!t.admitted && tileCamView(item.tile).inView) { t.admitted = true; }
		if (t.admitted) { scheduleBatchRebuild(item.tile, t); }
		return;
	}
	let ringsForPoly = item.rings;	// (배치 꺼짐 폴백) 전 링을 개별 폴리곤으로
	try {
		buildBuildingPolygons(item.id, ringsForPoly, item.height, item.cat);
	} catch (err) {
		console.error('[POI] building FAILED:', item.id, err);
	}
}

// 도로 라인에서 가장 긴 선의 중간점 tile-local 좌표 + 단위 진행방향(dx,dy). 너무 짧으면 null. (메인 폴백용)
function roadMidpointMain(feature) {
	let best = null, bestLen = 0;
	for (let line of feature.loadGeometry()) {
		if (line.length < 2) { continue; }
		let len = 0;
		for (let j = 1; j < line.length; j++) { len += Math.hypot(line[j].x - line[j - 1].x, line[j].y - line[j - 1].y); }
		if (len > bestLen) { bestLen = len; best = line; }
	}
	if (!best || bestLen < feature.extent * ROADNAME_MIN_FRAC) { return null; }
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

// 라벨/건물 큐잉·프레임분할·유휴시간 스케줄링은 두지 않는다 — 언제/어떤 순서로 그릴지는 엔진의 몫이고,
// JS는 필터링(뷰포트/디클러터링)으로 "무엇을 만들지"만 정해서 즉시 addObject한다(addBuiltLabel 등 참고).

// 마지막으로 처리한 카메라 위치 — 정지 상태면 매 틱 작업 건너뜀
let poiLastPose = null;
// iyeti78_260921 **"들어갔다가 나오면 다시 호출"**(실기 지시).
// 줌인하면 멀어진 라벨이 축출되는데, 다시 줌아웃해 **같은 자리로 돌아오면** 워커의
// areaSignature 가 글자 그대로 재현돼 "이미 처리한 타일"로 건너뛴다 — 사라진 라벨이 영영
// 안 돌아온다(overlay-worker.js 의 areaSignature 주석에 같은 사실이 적혀 있다).
// 그래서 **바닥을 찍고 다시 올라온 것**을 감지해 워커에 'rescan' 을 보낸다(타일 기억만 비움).
// 배수를 두는 이유: 임계 없이 고도 증가마다 쏘면 흔들림에도 매번 재파싱한다.
const POI_REENTER_RATIO = 1.8;	// 최저 고도 대비 이 배수 이상 올라오면 '나왔다'로 본다
let poiAltLow = Infinity;		// 마지막 rescan 이후 본 최저 고도
function poiCheckReenter(alt) {
	if (!isFinite(alt) || alt <= 0) { return; }
	if (alt < poiAltLow) { poiAltLow = alt; return; }
	if (alt < poiAltLow * POI_REENTER_RATIO) { return; }
	poiAltLow = alt;		// 기준을 올려 연속 발사를 막는다
	try { for (const w of poiWorkerAll()) { w.postMessage({ type: "rescan" }); } } catch (e) {}
	poiLastPose = null;		// 이번 틱에 area 요청이 실제로 나가게 한다
}
// 마지막으로 스캔에 쓴 지형 bbox. 포즈만 가드하면 안 되는 이유: 베이스맵 전환/새로고침 직후
// 첫 스캔은 지형이 아직 0레벨(전세계 bbox)일 때 실행되는데, 그때 포즈를 찍어 버리면 이후
// 지형이 세분화돼도(카메라 정지) 가드에 막혀 재스캔이 없다 → "움직여야 POI가 나오는" 증상.
// 지형 bbox가 달라지면 카메라가 그대로여도 재스캔한다.
let poiLastRect = null;
// iyeti78_260922 **"지형을 기다리지 말고 카메라 범위로 먼저 요청" 은 계측이 반박해 걷어냈다.**
// 착상: 첫 화면에서 getRenderedTerrainBbox 를 기다리느라 area 요청이 늦으니 먼저 내보내자.
// 실측(지구본 OSM, 첫 라벨까지 ms, 각 3회): 지형 대기 4215/4389/4543 vs 카메라 선요청
// 5205/5240/5301 — **더 느리다.** 60초 라벨 수는 1548 -> 2564 로 늘었다. 카메라 반경
// (placeRadius)이 지형 화면범위보다 훨씬 넓어 **타일을 과하게 요청**했고 그 부하가 첫 라벨을
// 오히려 밀어냈다. 반경을 좁혀(화면 프러스텀 근사) 다시 시도할 여지는 있으나 지금 값으로는 손해다.
// 되살리려면 git 이력에서 POI_EARLY_RECT / `?poiearly` 를 찾을 것 — 위 수치부터 반박해야 한다.

// 카메라 중심 + 수평(지면)거리 박스. 이 밖의 라벨은 아예 생성 안 함. updatePoiViewport에서 설정.
// poi는 좁게(가까운 것만), place는 넓게(고도 비례)+틸트 시 축소 → 눕혔을 때 수평선 지명 벽 방지.
let poiFilterRect = null;
let placeFilterRect = null;
let roadFilterRect = null;
let buildingFilterRect = null;

// place/poi/road/building 표시 여부(체크박스). 끄면 레이어 숨김 + 로딩 생략, 켜면 재로드.
let showPlace = true;
let showPoi = true;
let showRoad = true;
let showBuilding = false;	// 시작 시 압출 로드 방지(건물 기본 모드는 index.html이 setBuildingMode로 지정)
let showPeak = true;		// 산봉우리 라벨(이름 + 해발고도)
// 건물번호(hn_) — POI 중 라벨 밀도가 가장 높다(강남 실측 984개/타일). **지명 줄의 범례 칩**이다
// (2026-09-08 실기 지시로 별도 체크박스에서 이동 — "건물번호는 지명에 들어가야 할 것 같다").
// **기본 비활성**(회색+취소선) — 부팅 시 kinds 에 "housenumber" 가 안 실려야 한다.
// showHouse 는 칩 자체의 on/off 이고, 실제 생성 여부는 houseActive()(지명 마스터 AND 칩)로 판정한다.
let showHouse = false;
function houseActive() { return showPlace && showHouse; }
// 건물번호 활성 상태 전환 — 지명 마스터(showPlace)든 칩(showHouse)이든 **어느 쪽이 바꿔도 같은
// 경로를 탄다**(setPlaceVisible/toggleHouseChip 둘 다 이걸 부른다). 대칭이라야 "마스터 off도
// 안 만들기가 되게"(실기 지시)와 "칩이 evict/retile 을 정확히 해야 한다"가 동시에 성립한다.
function applyHouseActive(nowActive) {
	if (GLOBAL.hnLayer != null) { GLOBAL.hnLayer.setVisible(nowActive); }
	if (nowActive) {
		// **tileDone 은 kind 를 구분하지 않는다**(건물번호·도로반복 선례) — 꺼진 동안 지나온
		// z14 타일이 "다 봤음"으로 굳어 있으면 다시 켜도 그 타일의 hn_ 은 영영 안 나온다.
		// 그 줌의 완료 표시만 지워 재파싱을 허용한다(다른 종류는 seen 유지 그대로라 무해).
		for (const w of poiWorkerAll()) { w.postMessage({ type: "retile", zooms: [POI_FETCH_ZOOM] }); }
		poiLastPose = null;
		updatePoiViewport();
	} else {
		// 이미 있는 hn_ 라벨을 전부 제거하고, 워커 seen 에서도 빼 다음에 켰을 때 다시 나오게 한다.
		let ids = [];
		for (let id of poiLive.keys()) { if (id.startsWith("hn_")) { ids.push(id); } }
		for (let id of ids) { removeLiveLabel(id); }
		if (ids.length > 0) {
			try { for (const w of poiWorkerAll()) { w.postMessage({ type: "evict", ids: ids }); } } catch (e) {}
		}
	}
}
// 라벨 텍스트 외곽선 두께: 베이스맵과 무관하게 2로 고정(예전엔 벡터지도만 1이었다).
// (색/외곽선은 비트맵에 구워지므로 베이스맵이 바뀌면 라벨을 다시 굽는다 — setLabelMode)
let labelOutlineWidth = 2;
// iyeti78_260921 현재 벡터 스타일의 배경 상대휘도(WCAG). POI 글자색을 배경 대비 4.5:1 로 누르는
// readableOn 의 입력이다 — 고정값이면 어두운 스타일에서 대비가 미달한다(워커 readableOn 주석).
// index.html 의 applyVectorLabelTheme 이 스타일 JSON 을 읽어 넣는다. 못 읽으면 종전 기본값.
let labelBgLum = 0.90;
function setLabelBgLum(v) {
	if (typeof v !== "number" || !isFinite(v) || v < 0 || v > 1) { return; }
	if (Math.abs(v - labelBgLum) < 0.002) { return; }	// 변화 없으면 재생성 안 함(라벨을 다시 굽는 비용)
	labelBgLum = v;
	for (const w of poiWorkerAll()) { w.postMessage({ type: "outline", width: labelOutlineWidth, dark: labelDark, theme: labelTheme, bgLum: labelBgLum }); }
	if (GLOBAL.placeLayer != null || GLOBAL.poiLayer != null) { clearPoi(true); poi_map(); }	// 색이 바뀌므로 다시 굽는다
}
function setPlaceVisible(v) {
	// 건물번호는 지명 줄의 칩이라 **마스터에 종속**된다 — 지명을 끄면 칩 상태(showHouse)는 그대로
	// 두되(다시 켰을 때 복원돼야 하므로) 생성/표시는 houseActive()가 false 로 떨어져 같이 꺼진다.
	let wasHouseActive = houseActive();
	showPlace = v;
	if (GLOBAL.placeLayer != null) { GLOBAL.placeLayer.setVisible(v); }
	let nowHouseActive = houseActive();
	if (wasHouseActive !== nowHouseActive) { applyHouseActive(nowHouseActive); }
	if (v) { poiLastPose = null; updatePoiViewport(); }
}
function setPoiVisible(v) {
	showPoi = v;
	if (GLOBAL.poiLayer != null) { GLOBAL.poiLayer.setVisible(v); }
	if (GLOBAL.exLayer != null) { GLOBAL.exLayer.setVisible(v); }	// 지하철 출입구도 POI 칩에 종속
	if (v) { poiLastPose = null; updatePoiViewport(); }
}
function setRoadVisible(v) {
	showRoad = v;
	if (GLOBAL.roadLayer != null) { GLOBAL.roadLayer.setVisible(v); }
	if (GLOBAL.rdrLayer != null) { GLOBAL.rdrLayer.setVisible(v); }
	if (v) { poiLastPose = null; updatePoiViewport(); }
}
function setPeakVisible(v) {
	showPeak = v;
	if (GLOBAL.peakLayer != null) { GLOBAL.peakLayer.setVisible(v); }
	if (v) {
		// **꺼진 동안 지나온 타일은 "다 봤음"으로 굳어 있다**(tileDone 은 라벨 종류를 구분하지 않는다)
		// → 그 줌의 완료 표시만 지워 재파싱을 허용한다. 없으면 다시 켜도 그 자리에서는 0개가 된다.
		for (const w of poiWorkerAll()) {
			w.postMessage({ type: "retile", zooms: PEAK_FETCH_ZOOMS.concat(RIVER_FETCH_ZOOMS).concat(WATERNAME_FETCH_ZOOMS) });
		}
		poiLastPose = null;
		updatePoiViewport();
	}
}

// ── 행정경계선 (iyeti78_260930) ─────────────────────────────────────────────────────────
// 실기 "osm 에 행정경계구역이 있는데 라인으로 처리해서 뿌려줄 수 있을까? 체크박스를 둬서". 워커가 v3 pbf 의
// boundary 레이어를 등급별 선 묶음으로 보내고(overlay-worker.js processBoundaryTile), 여기서 **타일×등급마다
// 선 객체 하나(멀티파트)**로 만든다. 기본은 꺼짐.
//
// **지형에 붙이는 방법 — 꼭짓점마다 지형 높이 + 띄움.** 세 가지를 같은 화면(부산 양산 9km·틸트 40°)에서 비교했다:
//   ① setUnionMode(true)(지형 결합)   — live-earth.js ③ 주석: 객체마다 매 프레임 wasm↔JS 왕복으로 버벅였다
//   ② setRenderToTexture(true)만     — 평지 일부만 나오고 산지에서 사라졌다
//   ③ RTT + setInstancedRender(true) — 멀티파트 사이를 엉뚱한 직선으로 이었다(지면 밀착 배치가 파트 구분 없음)
//   ④ **지금**: 일반 선 + getTerrHeightFast + 띄움 — 능선을 따라 끊김 없이 그려졌다.
// 띄움은 고도에 비례한다(가까이선 몇 m, 우주에선 수 km) — 지형 LOD 가 거칠 때 선이 산 속으로 파묻히지 않게.
// 높이는 **만들 때 한 번** 잰다. 고도를 크게 바꾸면 경계 줌이 바뀌어 다시 만들어지므로 그때 갱신된다.
let showBoundary = false;
const boundaryLevelOff = new Set();		// 칩으로 끈 등급(2/4/6/7/8/10)
const BOUNDARY_STYLE = {				// 칩 색 = 지명 칩 색(index.html 행정경계 범례, 실기 "지명이랑 똑같이")
	2: { w: 3.0, c: [255, 255, 255, 255] },		// 국가 — 지명 국가색(#ffffff)
	4: { w: 2.4, c: [255, 255, 171, 102] },		// 시도 — #ffab66
	6: { w: 1.8, c: [255, 255, 255, 255] },		// 시(시군구) — #ffffff
	7: { w: 1.5, c: [255, 255, 255, 255] },		// 시(일반구, 수원 장안구 등) — 같은 칩
	8: { w: 1.4, c: [255, 191, 224, 255] },		// 읍면(읍·면·동이 한 등급) — #bfe0ff
	10: { w: 1.1, c: [255, 143, 208, 255] },	// 동(법정동·리, 일부 지역) — #8fd0ff
};
const boundaryObjs = new Map();			// "z/x/y|level" → { obj, zoom }
const BOUNDARY_OBJ_MAX = 320;			// 넘치면 오래된 것부터 걷는다(타일×등급 단위)
let boundaryZoomNow = -1, boundaryZoomTimer = null;
// 띄움(고도 비례·최소 m)·굵기 배율. **최소 3m 로는 저고도에서 선이 지형 속에 묻혔다**(실기 "안 보이는데" —
// 남천삼익비치 307m: 선 24개를 만들었는데 화면엔 1개). 잰 높이(getTerrHeightFast)와 실제 렌더된 지형 면이 몇 m
// 어긋난다. 15m 로 올리니 읍면동선이 화면을 가로질러 나왔다. 굵기·불투명도도 도심 위성영상 위에서 약해 올렸다.
let BOUNDARY_LIFT_K = 0.003, BOUNDARY_LIFT_MIN = 15, BOUNDARY_WIDTH_MUL = 1.6;
function ensureBoundaryLayer() {
	if (GLOBAL.boundaryLayer != null) { return GLOBAL.boundaryLayer; }
	try {
		let ll = new Module.JSLayerList(true);
		let l = null;
		try { l = ll.createLayer("bnd_layer", Module.ELT_3DLINE); } catch (e) {}
		if (l == null) { l = ll.nameAtLayer("bnd_layer"); }
		try { l.setMaxDistance(20000000); } catch (e) {}	// 국경은 우주에서도 — 줌 선택이 밀도를 조절한다
		try { l.setSelectable(false); } catch (e) {}
		GLOBAL.boundaryLayer = l;
	} catch (e) { console.warn("[boundary] 레이어 생성 실패", e); }
	return GLOBAL.boundaryLayer;
}
function removeBoundaryKey(k) {
	let r = boundaryObjs.get(k);
	if (r == null) { return; }
	try { GLOBAL.boundaryLayer.removeAtObject(r.obj); } catch (e) {}
	boundaryObjs.delete(k);
}
function clearBoundary(pred) {
	for (let [k, r] of Array.from(boundaryObjs)) { if (!pred || pred(k, r)) { removeBoundaryKey(k); } }
}
function addBoundaryFromItem(it) {
	if (!showBoundary || boundaryLevelOff.has(it.level)) { return; }
	let layer = ensureBoundaryLayer();
	if (layer == null) { return; }
	let key = it.tile + "|" + it.level;
	removeBoundaryKey(key);		// 같은 타일이 다시 오면(clear 뒤 재전송) 교체 — 중복선 방지
	let alt = 1000;
	try { alt = Module.getViewCamera().getLocation().altitude; } catch (e) {}
	let lift = Math.max(BOUNDARY_LIFT_MIN, Math.min(3000, alt * BOUNDARY_LIFT_K));
	let st = BOUNDARY_STYLE[it.level] || BOUNDARY_STYLE[8];
	try {
		let map = Module.getMap();
		let arr = new Module.JSVec3Array();
		let pc = new Module.Collection();
		let c = it.coords, j = 0;
		for (let n of it.parts) {
			for (let i = 0; i < n; i++, j += 2) {
				let h = 0;
				try { h = map.getTerrHeightFast(c[j], c[j + 1]); } catch (e) {}
				if (!isFinite(h)) { h = 0; }
				arr.push(new Module.JSVector3D(c[j], c[j + 1], h + lift));
			}
			pc.add(n);
		}
		let line = Module.createLineString("bnd_" + key.replace(/[\/|]/g, "_"));
		line.setPartCoordinates(arr, pc);
		let ls = new Module.JSPolyLineStyle();
		ls.setWidth(st.w * BOUNDARY_WIDTH_MUL);
		ls.setColor(new Module.JSColor(st.c[0], st.c[1], st.c[2], st.c[3]));
		line.setStyle(ls);
		try { line.setUnionMode(false); } catch (e) {}
		try { line.setSelectable(false); } catch (e) {}
		layer.addObject(line, 0);
		boundaryObjs.set(key, { obj: line, zoom: it.zoom });
		while (boundaryObjs.size > BOUNDARY_OBJ_MAX) { removeBoundaryKey(boundaryObjs.keys().next().value); }
	} catch (e) { console.warn("[boundary] 선 생성 실패", key, e); }
}
// 워커가 고른 줌이 바뀌면 다른 줌의 선을 걷는다 — 새 줌 선이 도착할 틈(대개 캐시라 수백 ms)을 두고 걷어 깜박임을 줄인다.
function onBoundaryZoom(z) {
	if (z === boundaryZoomNow) { return; }
	boundaryZoomNow = z;
	clearTimeout(boundaryZoomTimer);
	boundaryZoomTimer = setTimeout(function () { clearBoundary(function (k, r) { return r.zoom !== boundaryZoomNow; }); }, 700);
}
function retileBoundary() {
	for (const w of poiWorkerAll()) { w.postMessage({ type: "retileBoundary" }); }
	poiLastPose = null;
	updatePoiViewport();
}
function setBoundaryVisible(v) {
	showBoundary = !!v;
	if (GLOBAL.boundaryLayer != null) { try { GLOBAL.boundaryLayer.setVisible(showBoundary); } catch (e) {} }
	if (showBoundary) { retileBoundary(); }
}
// 범례 칩 — 칩이 묶은 등급(data-lv="6,7")을 한꺼번에 끄고 켠다. 끌 때는 그 등급 선만 걷고, 켤 때는 워커에 다시 뽑게 한다.
function toggleBoundaryChip(el) {
	let lvs = String((el && el.dataset.lv) || "").split(",").filter(Boolean).map(Number);
	if (lvs.length === 0) { return; }
	let off = !boundaryLevelOff.has(lvs[0]);
	for (let lv of lvs) { if (off) { boundaryLevelOff.add(lv); } else { boundaryLevelOff.delete(lv); } }
	if (el) {
		if (el.dataset.onColor == null) { el.dataset.onColor = el.style.color; }
		el.style.color = off ? LEGEND_OFF_COLOR : el.dataset.onColor;
		el.classList.toggle("lgOff", off);
	}
	if (off) { clearBoundary(function (k) { return lvs.indexOf(+k.split("|")[1]) >= 0; }); }
	else if (showBoundary) { retileBoundary(); }
}
function boundaryLevelsOffList() { return Array.from(boundaryLevelOff).sort().join(","); }

// ── 범례 칩 클릭 핸들러(2026-09-08) ──────────────────────────────────────────────────────
// 비활성 표시: 회색(기존 마스터 체크박스 비활성 글자와 같은 톤, index.html #interface .legend
// .lgToggle input:not(:checked)+b { color:#666d7a } 재사용 — 이미 이 패널에서 검증된 값이라
// 새 색을 고르지 않았다) + 취소선. 인라인 style="color:#.."가 클래스보다 우선하므로 색은 JS 가
// el.style.color 를 직접 갈아끼운다(!important 로 억지로 이기지 않는다) — 원색은 최초 클릭 때
// dataset.onColor 에 보관해 뒀다가 복원한다.
const LEGEND_OFF_COLOR = "#666d7a";
function setChipStyle(el, isOn) {
	if (el.dataset.onColor == null) { el.dataset.onColor = el.style.color; }
	el.classList.toggle("lgOff", !isOn);
	el.style.color = isOn ? el.dataset.onColor : LEGEND_OFF_COLOR;
}
const LEGEND_TABLES = { place: PLACE_LEGEND_GROUPS, poi: POI_LEGEND_GROUPS, roadClass: ROAD_CLASS_LEGEND_GROUPS, roadStruct: ROAD_STRUCT_LEGEND_GROUPS };
function legendOffSet(group) {
	if (group === "place") return placeChipOff;
	if (group === "poi") return poiChipOff;
	if (group === "roadClass") return roadClassChipOff;
	if (group === "roadStruct") return roadStructChipOff;
	return null;
}
// class 축 그룹(지명/POI/도로명) 켜고 끄기 — 생성 자체를 막는다(화면에서 숨기는 게 아니다).
// prefix/field: 살아 있는 라벨(poiLive) 중 이 그룹에 속하는 것만 골라 지우기 위한 열쇠.
//   place_ + cls(국가/시도/…) / poi_ + cls(요식/쇼핑/…) / road_·rd_·sh_ + cls 또는 struct(도로명 두 축).
const LEGEND_PREFIX = { place: ["place_"], poi: ["poi_"], roadClass: ["road_", "rd_", "sh_"], roadStruct: ["road_", "rd_", "sh_"] };
const LEGEND_FIELD = { place: "cls", poi: "cls", roadClass: "cls", roadStruct: "struct" };
function toggleLegendChip(el, group, key) {
	let off = legendOffSet(group);
	if (off == null) { return; }
	if (off.has(key)) { off.delete(key); } else { off.add(key); }
	let nowOff = off.has(key);
	setChipStyle(el, !nowOff);
	if (nowOff) {
		// 이미 화면에 있는 라벨 중 이 그룹에 속한 것만 골라 지운다(다른 분류는 그대로).
		let classes = new Set(LEGEND_TABLES[group][key] || []);
		let prefixes = LEGEND_PREFIX[group];
		let field = LEGEND_FIELD[group];
		let ids = [];
		// 도로 두 축은 poiLive 가 아니라 roadChipLive 를 본다(위 roadChipLive 주석 — 도로 라벨은
		// poiLive 에 없어서 여기서 항상 빈 배열이 됐다).
		let live = (group === "roadClass" || group === "roadStruct") ? roadChipLive : poiLive;
		for (let [id, e] of live) {
			let hit = false;
			for (let p of prefixes) { if (id.startsWith(p)) { hit = true; break; } }
			if (!hit) { continue; }
			if (classes.has(e[field])) { ids.push(id); }
		}
		for (let id of ids) { removeLiveLabel(id); }
		if (ids.length > 0) {
			try { for (const w of poiWorkerAll()) { w.postMessage({ type: "evict", ids: ids }); } } catch (e) {}
		}
	} else {
		// 다시 켤 때: **tileDone 은 kind 를 구분하지 않는다**(선례) — 그 kind 가 쓰는 줌만 지워
		// 재파싱을 허용한다. 워커의 excludePlaceSet 등은 다음 area 메시지에서 이미 갱신되므로
		// (updatePoiViewport 가 매번 새로 계산해 보낸다) retile 만 하면 그 자리에서 다시 채워진다.
		let zooms = (group === "place") ? PLACE_FETCH_ZOOMS
			: (group === "poi") ? (POI_FETCH_ZOOMS || [POI_FETCH_ZOOM])
			: ROAD_FETCH_ZOOMS;	// roadClass/roadStruct 둘 다 transportation_name 소스
		for (const w of poiWorkerAll()) { w.postMessage({ type: "retile", zooms: zooms }); }
	}
	poiLastPose = null;
	updatePoiViewport();
}
// 자연 — class 축이 없는 **kind 단위** 토글(위 PLACE_LEGEND_GROUPS 주석 참고).
function togglePeakChip(el, key) {	// key: "peak" | "river"
	peakGroupOff[key] = !peakGroupOff[key];
	setChipStyle(el, !peakGroupOff[key]);
	if (peakGroupOff[key]) {
		let prefixes = (key === "peak") ? ["peak_"] : ["river_", "water_"];	// river 칩은 waterway+water_name 둘 다(위 주석)
		let ids = [];
		for (let id of poiLive.keys()) { for (let p of prefixes) { if (id.startsWith(p)) { ids.push(id); break; } } }
		for (let id of ids) { removeLiveLabel(id); }
		if (ids.length > 0) {
			try { for (const w of poiWorkerAll()) { w.postMessage({ type: "evict", ids: ids }); } } catch (e) {}
		}
	} else {
		let zooms = (key === "peak") ? PEAK_FETCH_ZOOMS : RIVER_FETCH_ZOOMS.concat(WATERNAME_FETCH_ZOOMS);
		for (const w of poiWorkerAll()) { w.postMessage({ type: "retile", zooms: zooms }); }
	}
	poiLastPose = null;
	updatePoiViewport();
}
// 건물번호 칩(지명 줄) — 클릭 시 showHouse 만 갈아끼우고 실제 전환은 houseActive() 로 판정한다
// (지명 마스터가 꺼져 있으면 칩을 켜도 화면엔 안 나오지만, 마스터가 돌아오면 그 상태로 복원된다).
function toggleHouseChip(el) {
	let was = houseActive();
	showHouse = !showHouse;
	setChipStyle(el, showHouse);
	let now = houseActive();
	if (was !== now) { applyHouseActive(now); }
}
// 라벨 정리(화면공간 declutter) 토글. 레이어 스타일이라 살아 있는 세 레이어에 다시 걸면 된다.
function setLabelDeclutter(v) {
	const style = { poi: { declutter: { activate: !!v, cellPixel: DECLUTTER_CELL_PX } } };
	for (const ly of [GLOBAL.placeLayer, GLOBAL.poiLayer, GLOBAL.roadLayer, GLOBAL.peakLayer]) {
		if (ly != null) { try { ly.setLayerStyle(style); } catch (e) { console.warn("[declutter] setLayerStyle 실패(엔진 재빌드 필요):", e); return; } }
	}
}
function setBuildingVisible(v) {
	showBuilding = v;
	// 끌 때는 **레이어만 감춘다** — 만들어 둔 압출 객체를 버리지 않으므로 다시 켜면 즉시 나타난다.
	if (GLOBAL.buildingLayer != null) { GLOBAL.buildingLayer.setVisible(v); }
	// 켤 때는 기존 건물을 그대로 두고 현재 뷰에서 빠진 것만 채운다.
	// 예전에는 resetBuildings()로 레이어와 dedup을 전부 비우고 다시 만들었다 — 압출↔없음을 왕복하면
	// 매번 통째로 재생성돼 "건물 모드만 바꿨는데 다시 받는" 원인이 됐다.
	if (v) { refillBuildings(); poiLastPose = null; updatePoiViewport(); }
}
// 베이스맵에 맞춘 라벨 스타일 전환. dark=true(벡터지도)면 **테두리 없이 진한 색**, false면 밝은 색 + 검정 테두리.
// 색과 외곽선은 모두 비트맵에 구워지므로 바뀌면 라벨을 전부 다시 굽는다(clearPoi + poi_map).
// index.html의 setBaseMap이 호출한다.
// mode: 하위호환 boolean(true=벡터 dark / false=기본지도 light) 또는 테마 문자열(labelTheme 주석 참고).
// 벡터 스타일 드롭다운이 스타일마다 어울리는 테마를 넘긴다(index.html VECTOR_STYLES.label).
// XDViewer: 지금 라벨 테마를 콘솔에서 확인하는 수단(위성·어두운 지도 = 밝은 글자+테두리,
// 밝은 지도 = 진한 글자+테두리 없음 — 어느 쪽이 적용됐는지 눈으로 구분하기 어려워 노출해 둔다).
window.getLabelTheme = function () { return { theme: labelTheme, dark: labelDark, outline: labelOutlineWidth }; };
function setLabelMode(mode) {
	let theme = (mode === true) ? "dark" : (mode === false) ? "light" : mode;
	if (theme !== "light" && theme !== "dark" && theme !== "night" && theme !== "mono") { theme = "dark"; }
	// dark 플래그는 "진한 글자색 짝 + 흰 테두리를 쓸지"를 뜻한다 — 밝은 단색 배경(dark)에서만.
	// night(어두운 배경)와 mono(고대비 흑백)와 light(위성)는 밝은 글자 + 검정 테두리 계열:
	// 흰 글자+검정 테두리는 배경이 밝든 어둡든 읽히는 조합이라 예측 불가능한 배경에 안전하다.
	let dark = (theme === "dark");
	// iyeti78_260921 **밝은 OSM(dark 테마 = 진한 글자)에서는 테두리를 아예 뺀다**(실기 "osm 밝은
	// 모드일 때 흰색 테두리만 없애보자"). 이건 이 파일 위쪽 「베이스맵별 라벨 스타일」 주석의
	// **원래 의도로 되돌리는 것**이다 — 거기에는 "벡터지도(밝은 베이지 배경)는 테두리 없이 진한
	// 색. 밝은 배경에서는 테두리가 오히려 글자를 뭉개고 지저분해 보인다"고 적혀 있는데, 나중에
	// 굵기를 3px 로 통일하면서 밝은 모드까지 같이 걸렸다.
	// 흰 글자를 쓰는 테마(light/night/mono)는 **테두리가 유일한 대비 수단**이라 그대로 둔다 —
	// 위성·어두운 배경에서 테두리를 빼면 글자가 배경에 녹는다.
	let outline = dark ? 0 : 2;	// 실제 두께는 +1 = 3px(밝은 글자 계열만)
	if (theme === labelTheme && dark === labelDark && outline === labelOutlineWidth) { return; }	// 변화 없으면 재생성 안 함
	labelTheme = theme;
	labelDark = dark;
	labelOutlineWidth = outline;
	// 워커도 같은 기준으로 그려야 한다(place/poi 비트맵 + 도로 등급색 선택) — hn_/ex_ 도 같은
	// outline/theme 규칙을 쓰므로 secondary 에도 방송한다.
	for (const w of poiWorkerAll()) { w.postMessage({ type: "outline", width: outline, dark: dark, theme: theme, bgLum: labelBgLum }); }
	if (GLOBAL.placeLayer != null || GLOBAL.poiLayer != null) { clearPoi(true); poi_map(); }	// 라벨만 재생성 — 압출 건물 보존
	// 태양 위젯 색도 같은 테마를 따른다(index.html sunTheme) — 지도 스타일을 바꾸면 함께 다시 그린다.
	if (typeof sunPanelSync === "function") { try { sunPanelSync(); } catch (e) {} }
}

// ── 라벨 옵션(이름 표기 · 등급색 · 분류색) 런타임 변경 ─────────────────────────
// **라벨은 워커가 구운 비트맵이다** — 옵션이 바뀌면 글자·색이 이미 픽셀에 박혀 있으므로
// 다시 굽는 수밖에 없다. setLabelMode 와 같은 방식으로 워커에 옵션을 보내고 전체를 재생성한다.
// 세터가 프로그램적으로 불릴 수도 있으므로(콘솔·스크립트) 드롭다운/체크박스를 값에 맞춘다 —
// UI 와 실제 표기가 어긋나면 "왜 안 바뀌지"로 오진하게 된다.
function syncLabelOptionUi() {
	let set = function (id, prop, val) {
		let el = document.getElementById(id);
		if (el != null) { el[prop] = val; }
	};
	try {
		set("selNameMode", "value", nameMode);
		set("selNameLang", "value", nameLang);
		set("selLabelFont", "value", labelFontKind);
		set("cbPlaceColor", "checked", placeColorByClass);
		set("cbPoiColor", "checked", poiColorByClass);
		set("selNameOrder", "value", nameOrder);
		set("selLabelSize", "value", String(labelSizeScale));
	} catch (e) {}
}
function applyLabelOptions() {
	syncLabelOptionUi();
	for (const w of poiWorkerAll()) {
		w.postMessage({
			type: "labelopt", nameMode: nameMode, nameLang: nameLang, nameOrder: nameOrder,
			sizeScale: labelSizeScale,
			placeColorByClass: placeColorByClass, poiColorByClass: poiColorByClass
		});
	}
	if (GLOBAL.placeLayer != null || GLOBAL.poiLayer != null) { clearPoi(true); poi_map(); }	// 라벨만 재생성 — 압출 건물 보존
}
function setNameMode(_mode) {
	let m = (_mode === "foreign" || _mode === "dual") ? _mode : "ko";
	if (m === nameMode) { return; }
	nameMode = m;
	applyLabelOptions();
}
function setNameLang(_lang) {
	let l = (_lang === "ja" || _lang === "zh" || _lang === "latin") ? _lang : "en";
	if (l === nameLang) { return; }
	nameLang = l;
	if (nameMode === "ko") { return; }	// 한글만 모드에서는 언어 선택이 화면에 영향을 주지 않는다
	applyLabelOptions();
}
function setPlaceColorByClass(_on) {
	let v = (_on === true);
	if (v === placeColorByClass) { return; }
	placeColorByClass = v;
	applyLabelOptions();
}
function setNameOrder(_order) {
	let o = (_order === "foreign") ? "foreign" : "ko";
	if (o === nameOrder) { return; }
	nameOrder = o;
	applyLabelOptions();
}
// 라벨 글자 크기 배율. 비트맵을 그 크기로 다시 구워야 하므로(확대하면 뭉개진다) 전체 재생성이다.
function setLabelSize(_scale) {
	let v = parseFloat(_scale);
	if (!isFinite(v)) { v = 1.0; }
	v = Math.max(0.8, Math.min(1.6, v));
	if (Math.abs(v - labelSizeScale) < 0.001) { return; }
	labelSizeScale = v;
	applyLabelOptions();
}
function setPoiColorByClass(_on) {
	let v = (_on === true);
	if (v === poiColorByClass) { return; }
	poiColorByClass = v;
	applyLabelOptions();
}
// 라벨 서체 교체. 워커는 FontFace 를 init 에서만 등록하므로 **워커를 새로 띄운다** —
// 이미 구운 비트맵도 전부 무효라 어차피 전체 재생성이다(clearPoi + poi_map).
function setLabelFont(_kind) {
	let kind = (LABEL_FONTS[_kind] != null) ? _kind : "system";
	if (kind === labelFontKind) { return; }
	labelFontKind = kind;
	syncLabelOptionUi();
	if (poiWorker != null) { poiWorker.terminate(); poiWorker = null; poiWorkerReady = false; }
	if (poiWorker2 != null) { poiWorker2.terminate(); poiWorker2 = null; poiWorker2Ready = false; }
	clearPoi(true);	// 서체도 라벨 비트맵만의 문제 — 압출 건물 보존
	poi_map();
}

// **이름 표기 기본값은 시스템 언어를 따른다.** 한국어 브라우저면 한글만, 일본어/중국어면 그 언어,
// 그 외(영어 등)는 영어. 사용자가 드롭다운으로 바꾸면 그 선택이 이긴다.
(function initNameModeFromLocale() {
	let lang = String((navigator.languages && navigator.languages[0]) || navigator.language || "en").toLowerCase();
	if (lang.startsWith("ko")) { nameMode = "ko"; nameLang = "en"; }
	else if (lang.startsWith("ja")) { nameMode = "foreign"; nameLang = "ja"; }
	else if (lang.startsWith("zh")) { nameMode = "foreign"; nameLang = "zh"; }
	else { nameMode = "foreign"; nameLang = "en"; }
})();

// 건물이 꺼져 있는 동안 fetch된 z14 타일은 건물을 뽑지 않고 소비됐다(loadBuilding=false). 워커는 타일 키로
// fetch를 중복 제거하므로 그 키만 비워 다시 파싱할 수 있게 한다 — **이미 만든 건물(레이어 객체와 bld_ dedup)은
// 건드리지 않으므로 재생성이 아니라 '빠진 것만 채우기'가 된다.**
// 타일 재요청은 실제 다운로드가 아니다: 타일서버가 ETag/Last-Modified를 주므로 브라우저 캐시 히트 또는
// 304(0바이트)로 끝난다(측정 확인). 남는 비용은 MVT 재파싱뿐이고 그건 워커 스레드에서 처리된다.
function refillBuildings() {
	// secondary 도 같은 z14 타일을 본다(hn_ 의 roofIdx 지붕 배치) — 건물을 다시 켤 때 hn_ 도
	// 지붕 위로 다시 붙어야 하므로 같이 방송한다.
	for (const w of poiWorkerAll()) { w.postMessage({ type: "refillBuildings" }); }
}

// 라벨 생성 워커 — MVT 파싱 + 비트맵 생성을 메인 스레드에서 덜어냄.
// (엔진 addObject/setImage와 지형고도는 WASM이라 메인에만 있음 → 워커가 만든 ImageData를 받아서 넣음)
//
// **워커 2개 분리(2026-09-07, 사용자 지시 "POI 라벨도 워커를 2개 돌려야 할 것 같아").**
// 계측 근거(scratchpad/poi_worker_vs_main.js) — area→첫 응답 p95 668~928ms · max 987~1,413ms.
// 메인 스레드는 병목이 아니다(createPoint+setImage 는 창의 0.6%) — 병목은 워커의 PBF 파싱 +
// OffscreenCanvas 비트맵 굽기다. 선례(vector-tile-worker 풀)를 따라 **같은 파일을 역할만 바꿔
// 두 벌** 띄운다(overlay-worker.js 의 workerRole — "single"/"primary"/"secondary").
//
// **분담은 엔진 레이어의 declutter 여부로 갈랐다**(overlay-worker.js·overlay.js 를 직접 읽고 확인 —
// 워커 지시의 예상표를 그대로 믿지 않았다):
//   primary   — place_/poi_/road_(+반복 rd_·방패 sh_)/peak_·river_·water_·parkn_·aero_/building_
//               (엔진 setLabelDeclutter 가 공유하는 화면공간 그리드: place_layer/poi_layer/
//               road_layer/peak_layer)
//   secondary — hn_(건물번호)·ex_(지하철 출입구)·cy_(종주길 이름) — declutter 없는 전용 레이어
//               (hn_layer/ex_layer/rdr_layer). ex_/cy_ 는 타일을 전혀 안 쓰고(권역 파일 원본이라
//               zero 오버랩) hn_ 은 z14 poi 타일을 공유하지만 **비싼 부분(수백~천 개 캔버스 굽기)만
//               분리 워커로 옮기고, 지붕 배치(roofIdx)에 필요한 building 레이어 파싱만 중복**한다
//               (overlay-worker.js processTile 의 wantRoofIdx 주석 참고 — 네트워크·파싱 중복은
//               ~3% 예산 수준, 실제 병목인 비트맵 굽기는 중복되지 않는다).
// **rd_/sh_ 를 못 가른 이유**(원래 지시엔 없던 예외, 코드로 확인) — road_/rd_/sh_ 는 같은
// transportation_name feature 순회 안에서 `seen`/`roadPos`/`shieldPos` 로 서로의 점유 자리를
// 확인한다(자리 겹침 방지). 워커를 가르면 각자 별도의 seen/roadPos/shieldPos 를 가져 상대의
// 점유를 못 봐 **라벨이 겹친다**(overlay-worker.js:1545 부근 transportation_name 블록 참고) —
// 그래서 셋 다 primary 에 남겼다.
// **되돌리려면 `POI_WORKER_SPLIT = false`** 한 줄 — poiWorker2 가 생성되지 않고 poiWorker(role
// "single")가 예전처럼 hn_/ex_/cy_ 까지 혼자 다 만든다(overlay-worker.js 도 "single" 이면 옛 동작과
// 100% 동일하도록 분기했다).
// 저사양에서는 **워커 1개**로 간다. 코어가 적으면 분할이 병렬화가 아니라 경합만 만든다.
// false 는 옛 동작과 100% 동일한 경로라(주석 참고) 회귀 위험이 없다.
const POI_WORKER_SPLIT = !SANDBOX_LOW_SPEC;
let poiWorker = null;			// role: POI_WORKER_SPLIT ? "primary" : "single"
let poiWorkerReady = false;
let poiWorker2 = null;			// role: "secondary" — POI_WORKER_SPLIT 일 때만 생성
let poiWorker2Ready = false;

// 제어 메시지 방송 — 살아 있는 워커 전부(1개 또는 2개)에 같은 메시지를 보낸다. **`area` 하나만**
// 워커마다 다른 페이로드가 필요해 개별 처리한다(updatePoiViewport). 나머지는 전부 이걸로 브로드캐스트
// 해야 한다 — 하나라도 빠지면 그 워커만 낡은 설정으로 돌아 잘못된 라벨이 캐시된다(작업 지시 규약).
function poiWorkerAll() {
	let out = [];
	if (poiWorker != null) { out.push(poiWorker); }
	if (poiWorker2 != null) { out.push(poiWorker2); }
	return out;
}

function initPoiWorker() {
	if (poiWorker != null) { return; }
	if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") { return; }	// 미지원 시 메인 폴백
	spawnPoiWorker(POI_WORKER_SPLIT ? "primary" : "single");
	if (POI_WORKER_SPLIT) { spawnPoiWorker("secondary"); }
}

// 폰트/스프라이트는 **한 번만** 받는다 — 두 워커가 각자 fetch 하면 네트워크가 두 배가 된다.
// ImageBitmap/폰트 ArrayBuffer 는 트랜스퍼러블이라 워커에 한 번 넘기면 원본이 detach 되므로,
// 워커마다 별도로 만든다(ImageBitmap 은 재생성, 버퍼는 slice(0) 복사 — 둘 다 폰트 파일 하나 크기라
// 무시할 비용).
let poiFontBufPromise = null;
function loadPoiFontBuf() {
	if (poiFontBufPromise == null) {
		poiFontBufPromise = labelFontUrl(labelFontKind)
			? fetch(labelFontUrl(labelFontKind)).then(r => r.arrayBuffer())
			: Promise.resolve(null);
	}
	return poiFontBufPromise;
}

// role: "single"(워커 1개 — 옛 initPoiWorker 와 완전히 동일) / "primary" / "secondary".
function spawnPoiWorker(role) {
	let w;
	try {
		w = new Worker("./overlay-worker.js", { type: "module" });
	} catch (e) {
		return;
	}
	if (role === "secondary") { poiWorker2 = w; } else { poiWorker = w; }
	let setReady = function (v) { if (role === "secondary") { poiWorker2Ready = v; } else { poiWorkerReady = v; } };
	// **워커를 만들자마자 라벨 옵션을 큐에 넣는다 — ready 를 기다리면 늦다.**
	// postMessage 는 순서가 보장되므로 워커는 이걸 먼저 처리하고(모듈 변수만 세팅, cfg 불필요)
	// 그다음 init·area 를 본다. ready 뒤에 보냈더니 그 사이에 나간 첫 area 요청이 기본값으로
	// 구워져서 **서체를 바꾸면 병기가 한글만으로 돌아가는** 증상이 났다(실기 보고).
	w.postMessage({ type: "outline", width: labelOutlineWidth, dark: labelDark, theme: labelTheme });
	w.postMessage({
		type: "labelopt", nameMode: nameMode, nameLang: nameLang, nameOrder: nameOrder,
		sizeScale: labelSizeScale,
		placeColorByClass: placeColorByClass, poiColorByClass: poiColorByClass
	});
	w.onmessage = (e) => {
		let msg = e.data;
		if (msg.type === "ready") {
			setReady(true);
			w.postMessage({ type: "outline", width: labelOutlineWidth, dark: labelDark });	// 현재 라벨 모드 동기화
			// 오리진 래치 재동기화 — 부팅 프로브 방송이 워커 생성보다 먼저 지나갔으면 init cfg 의
			// PBF_USE_ALT 가 이미 담고 있지만, 프로브가 늦게 끝난 경우까지 여기서 한 번 더 맞춘다.
			// (안 하면 워커 첫 타일 버스트가 죽은 8080 을 두드려 CORS 에러가 주르륵 찍힌다 — 실기 신고)
			w.postMessage({ type: "pbfOrigin", alt: poiPbfUseAlt });
			// 라벨 옵션(이름 표기·등급색·분류색)도 워커가 새로 뜰 때마다 다시 알려야 한다
			w.postMessage({
				type: "labelopt", nameMode: nameMode, nameLang: nameLang, nameOrder: nameOrder,
				sizeScale: labelSizeScale,
				placeColorByClass: placeColorByClass, poiColorByClass: poiColorByClass
			});
		} else if (msg.type === "labels") {
			// 개별 항목은 큐잉 없이 즉시 만든다 — 언제/어떤 순서로 그릴지는 엔진에 맡기고 JS는
			// "무엇을 만들지"만 정한다. 단, 타일 하나의 배치가 유난히 크면(건물이 수백 개인 밀집 지역)
			// 그 배치 전체를 한 프레임에 동기 처리하다 프레임이 크게 멈추므로, 그 배치만 몇 프레임에
			// 나눠 만든다 — 타일 간 우선순위/큐는 두지 않는다(오직 "너무 큰 배치 하나"만 쪼갬).
			createLabelItems(msg.items);
		} else if (msg.type === "boundaryZoom") {
			onBoundaryZoom(msg.zoom);
		} else if (msg.type === "bldMore") {
			// iyeti78_260930 워커가 건물 예산을 다 써서 남은 타일을 보류했다 — 카메라가 멈춰 있어도 다음 area 를
			// 한 번 더 보낸다(포즈 게이트를 풀어서). 타일마다 오므로 짧게 모아 한 번만 부른다.
			clearTimeout(bldMoreTimer);
			bldMoreTimer = setTimeout(function () { poiLastPose = null; updatePoiViewport(); }, 600);
		} else if (msg.type === "labelopt-ack") {
			// 워커가 라벨 옵션을 실제로 받았다는 확인(디버그용). 값 자체는 여기서 쓰지 않는다 —
			// 옵션이 늦게 도착하면 첫 타일이 기본값으로 구워지는 사고가 있어 남겨 둔 신호다.
			// (POI_LOG 은 워커 전용 상수라 여기서 참조하면 ReferenceError 다 — 실제로 겪음)
		} else if (msg.type === "error") {
			console.error("[POI worker:" + role + "]", msg.message);
		}
	};
	// init 페이로드: 폰트 ArrayBuffer + 스프라이트 ImageBitmap + 스타일/색상 설정(단일 소스) + 역할
	Promise.all([loadPoiFontBuf(), loadPoiSprite()]).then(async ([fontBuf0, spr]) => {
		let bitmap = spr ? await createImageBitmap(spr.image) : null;	// 워커마다 새 ImageBitmap(공유 캐시된 <img> 에서 재생성 — 트랜스퍼러블은 공유 불가)
		let fontBuf = fontBuf0 ? fontBuf0.slice(0) : null;				// 워커마다 새 버퍼 복사(트랜스퍼하면 원본이 detach 된다)
		let config = {
			POI_WORKER_ROLE: role,		// overlay-worker.js workerRole — "single"/"primary"/"secondary"
			PLACE_CLASS_SIZE_DELTA,	// iyeti78_260921 나라·도시·구 +2px
			PLACE_CLASS_STYLE, PLACE_DEFAULT_STYLE, PLACE_TEXT_SIZE, PLACE_CANVAS_WIDTH,
			POI_TEXT_FONT_SIZE, POI_TEXT_FAR,
			POI_SUB_TEXT_SIZE, POI_SUB_ALPHA, PLACE_CLASS_COLOR, PLACE_CLASS_COLOR_DARK, PLACE_CLASS_SIZE,
			POI_DECLUTTER, POI_CELL_MIN, POI_CELL_ALT_RATIO, POI_CELL_MAX,
			POI_CLASS_COLORS, POI_DEFAULT_COLOR, POI_CLASS_ICONS,
			POI_COMMERCIAL: Array.from(POI_SHOP_CLASSES),
			POI_SHOP_FAR: POI_SHOP_FAR,
			POI_TRANSIT_FAR: POI_TRANSIT_FAR,
			POI_ENTRANCE_FAR: POI_ENTRANCE_FAR,
			POI_EXIT_FAR: POI_EXIT_FAR, POI_EXIT_MAX_ALT: POI_EXIT_MAX_ALT,
			CYCLE_NAME_FAR: CYCLE_NAME_FAR,
			HIKING_NAME_FAR: HIKING_NAME_FAR,
			POI_TRANSIT_CLASSES: POI_TRANSIT_CLASSES,
			TRANSIT_LABEL: transitLabelMode,
			POI_BADGE_RADIUS, POI_BADGE_ICON_SIZE, LABEL_FONT_WEIGHT, LABEL_FONT_WEIGHT_DARK, LABEL_DPR,
			LABEL_FONT_STACK: labelFontStack(),		// 폰트 문자열은 메인·워커가 같은 스택을 쓴다
			LABEL_FONT_NAME: (LABEL_FONTS[labelFontKind] || LABEL_FONTS.system).name,
			LABEL_FONT_FILE_WEIGHT: (LABEL_FONTS[labelFontKind] || {}).fileWeight || LABEL_FONT_WEIGHT,
			LABEL_SHADOW_COLOR, LABEL_SHADOW_BLUR, LABEL_SHADOW_OFFSET_Y, LABEL_W_ALIGN,
			LABEL_OUTLINE_COLOR, LABEL_OUTLINE_COLOR_DARK,
			LABEL_GLOW, LABEL_GLOW_COLOR, LABEL_GLOW_BLUR,	// iyeti78_260921 밝은 OSM 글자 글로우(shadowBlur)
			LABEL_BG_LUM: labelBgLum,	// iyeti78_260921 스타일 배경 휘도(readableOn 입력)
			PLACE_TEXT_COLOR, PLACE_TEXT_COLOR_DARK, POI_TEXT_COLOR_DARK, LABEL_SOLID_FILL, LABEL_SHADE_LIFT, LABEL_SHADE_DROP, LABEL_SHADE_LIFT_DARK, LABEL_SHADE_DROP_DARK,
			PLACE_RANK, PLACE_RANK_DEFAULT, PLACE_CELL_ALT_RATIO, PLACE_CELL_MIN, PLACE_CELL_MAX, PLACE_RANK_SPAN,
			PEAK_FETCH_ZOOMS, PEAK_COLOR, PEAK_COLOR_DARK, PEAK_GRID,
			WATERNAME_FETCH_ZOOMS, WATERNAME_CLASS_FAR, WATER_NAME_FOREIGN, PARK_FETCH_ZOOMS, PARK_CLASS_FAR, PARK_COLOR, PARK_COLOR_DARK, AERO_FETCH_ZOOMS, AERO_FAR,
			RIVER_FETCH_ZOOMS, RIVER_CLASS_FAR, RIVER_COLOR, RIVER_COLOR_DARK,
			ROADNAME_MIN_FRAC,	// 도로 비트맵은 메인에서 굽는다 → 도로 글자 크기 상수는 워커가 안 씀
				ROAD_FETCH_ZOOMS, ROAD_CLASS_FAR, ROAD_CLASS_COLOR, ROAD_DEFAULT_COLOR, ROAD_GIL_FAR, ROAD_GIL_RE,
				ROAD_RO_FAR, ROAD_RO_RE, ROAD_DAERO_RE,
				// RegExp는 구조화 복제 대상이라 그대로 워커로 넘어간다(패턴 정의를 여기 한 곳에 유지).
				ROAD_STRUCT_PATTERNS, ROAD_STRUCT_COLOR,
				ROAD_CLASS_COLOR_DARK, ROAD_STRUCT_COLOR_DARK, ROAD_DEFAULT_COLOR_DARK, ROAD_MONO_COLOR,
				BUILDING_FLOOR_HEIGHT, BUILDING_DEFAULT_HEIGHT, BUILDING_MAX, BUILDING_MAX_GBA, BUILDING_MAX_SPAN,
				GBA_PBF_URL, GBA_ZOOM, GBA_MAX_TILES, BUILDING_SRC_ODBL, BUILDING_SRC_ODBL_ONLY: buildingSrcOdblOnly,	// GBA 건물 소스(2026-09-30, 위 주석)
				POI_PBF_URL, POI_PBF_URL_ALT, PBF_USE_ALT: poiPbfUseAlt, HN_FAR, HN_MAX_ALT, ROAD_REPEAT, ROAD_REPEAT_FAR, SHIELD_COLORS, SHIELD_FAR, SHIELD_GAP_MAX, SHIELD_GAP_K, SHIELD_GAP_MIN, PLACE_FETCH_ZOOMS, POI_FETCH_ZOOM, POI_FETCH_ZOOMS, MAX_TILES_PER_ZOOM	// 타일 fetch/선택도 워커에서
		};
		let transfer = fontBuf ? [fontBuf] : [];	// 시스템 서체면 넘길 버퍼가 없다
		if (bitmap) { transfer.push(bitmap); }
		w.postMessage({ type: "init", font: fontBuf, sprite: bitmap, spriteMeta: spr ? spr.meta : null, config: config }, transfer);
	}).catch(err => console.error("[POI worker:" + role + "] init 실패", err));
}

// 타일 배치 하나가 유난히 크면(건물 밀집 지역 등) 한 프레임에 다 만들다 프레임이 크게 멈추므로,
// 이 크기를 넘는 배치만 몇 프레임에 나눠 만든다. 타일 간 우선순위/큐는 없다 — 오직 "너무 큰 배치
// 하나"가 프레임을 통째로 막는 것만 막는다(엔진 호출은 WASM이라 메인스레드에서만 가능 — 진짜
// 멀티스레드 병렬화는 안 됨. 워커는 이미 fetch/파싱/비트맵 생성까지만 담당).
// 저사양은 40 — 이 값 바로 아래 주석이 "이동 중 버벅이면 40으로 낮출 것"이라 적어 둔 그 값이다.
const LABEL_CHUNK_SIZE = SANDBOX_LOW_SPEC ? 40 : 150;	// 프레임당 라벨 업로드 수. 30 -> 60 -> 150(2026-09-21 "최대한 빨리").
// 아틀라스로 장당 업로드가 사라져 한 장을 한 번에 올리므로, 이 값은 이제 **엔진 객체 생성**
// 개수다(createPoint+setImageAtlas+addObject+지형고도). 실측 1회 최대 0.6ms/건이라 150 이면
// 프레임당 1ms 안쪽이다. 원래 근거(2026-08-12
								// "POI 가 늦게 나온다") — 건물이 배치로 넘어가 항목당 비용이 줄어
								// 프레임 여유가 생겼다. 이동 중 버벅이면 40 으로 낮출 것.
function createLabelItem(it) {
	if (it.boundary) { addBoundaryFromItem(it); return; }	// 행정경계선(워커 processBoundaryTile)
	if (it.road) { addRoadFromItem(it); }			// 도로명(워커/폴백 공통)
	else if (it.building) { addBuildingFromItem(it); }	// 3D 건물(압출 폴리곤) — 항목당 비용이 가장 큼
	else { addBuiltLabel(it); }				// 워커 경로(place/poi, 비트맵 완성 상태)
}
function createLabelItems(items, offset) {
	offset = offset || 0;
	if (offset === 0 && items.length <= LABEL_CHUNK_SIZE) {
		for (let it of items) { createLabelItem(it); }
		return;
	}
	let end = Math.min(items.length, offset + LABEL_CHUNK_SIZE);
	for (let i = offset; i < end; i++) { createLabelItem(items[i]); }
	if (end < items.length) {
		requestAnimationFrame(() => createLabelItems(items, end));
	}
}

// class 가 꺼진 그룹(들) 중 하나에 속하는지 — legendChipBlocks 의 place/poi/도로명 판정에 쓴다.
function classInOffGroups(table, offSet, cls) {
	if (cls == null || offSet.size === 0) { return false; }
	for (let k in table) { if (offSet.has(k) && table[k].indexOf(cls) !== -1) { return true; } }
	return false;
}
// **경합 가드(2026-09-08, 건물번호 선례와 같은 사유)** — 칩을 끈 직후에도 evict 이전에 이미
// 발신된 워커 메시지(place_/poi_/road_/rd_/sh_/peak_/river_/water_/hn_)가 도착할 수 있다.
// addBuiltLabel 에서 현재 칩 상태를 한 번 더 봐서 걸러낸다 — 안 그러면 "껐는데 몇 개가 다시
// 생긴다"가 재현된다(건물번호 실측 11개 누수와 같은 경합).
function legendChipBlocks(item) {
	let id = item.id;
	if (id.startsWith("hn_")) { return !houseActive(); }
	if (id.startsWith("place_")) { return classInOffGroups(PLACE_LEGEND_GROUPS, placeChipOff, item.cls); }
	if (id.startsWith("poi_")) { return classInOffGroups(POI_LEGEND_GROUPS, poiChipOff, item.cls); }
	if (id.startsWith("road_") || id.startsWith("rd_") || id.startsWith("sh_")) {
		return classInOffGroups(ROAD_CLASS_LEGEND_GROUPS, roadClassChipOff, item.cls)
			|| (item.struct != null && classInOffGroups(ROAD_STRUCT_LEGEND_GROUPS, roadStructChipOff, item.struct));
	}
	if (id.startsWith("peak_")) { return peakGroupOff.peak; }
	if (id.startsWith("river_") || id.startsWith("water_")) { return peakGroupOff.river; }
	return false;
}

// 라벨 id 접두사 → 레이어. addBuiltLabel 과 createLabelPoint 가 같은 판정을 써야 한다.
function pickLabelLayer(item) {
	if (item.id.startsWith("road_")) { return GLOBAL.roadLayer; }
	if (item.id.startsWith("hn_")) { return GLOBAL.hnLayer || GLOBAL.poiLayer; }	// 전용 레이어(declutter 제외)
	if (item.id.startsWith("ex_")) { return GLOBAL.exLayer || GLOBAL.poiLayer; }	// 지하철 출입구 — 같은 이유로 전용
	if (item.id.startsWith("poi_")) { return GLOBAL.poiLayer; }
	if (item.id.startsWith("peak_") || item.id.startsWith("river_")) { return GLOBAL.peakLayer; }	// 자연 공용 레이어
	return GLOBAL.placeLayer;
}

// ── iyeti78_260917 **라벨 텍스처 아틀라스** ────────────────────────────────
// 계측: 라벨 1,771 개를 넣는 데 1,441.3ms 가 걸렸고 그 중 setImage 가 1,423.5ms(98.8%,
// 장당 0.804ms)였다. addObject 는 2.1ms 라 객체 생성은 문제가 아니다 — 비용은 **장당 GL
// 텍스처 생성 + 업로드**다. 여러 장을 한 텍스처에 모아 한 번만 올리면 그 호출 수가 1/N 이 된다.
//
// "한 번에 다" 는 안 한다 — 한 프레임에 수천 장을 모으면 이번엔 그 프레임이 끊기고, 아틀라스가
// 커져 실패 시 통째로 날아간다. LABEL_ATLAS_BATCH 개씩 끊어 굽는다.
// `?atlas=0` 이면 종전 setImage 경로로 돌아간다(A/B 비교용).
const LABEL_ATLAS_ON = (new URLSearchParams(location.search).get("atlas") !== "0");
const LABEL_ATLAS_BATCH = 256;		// 한 장에 담을 라벨 수
const LABEL_ATLAS_MAX = 2048;		// 아틀라스 한 변 상한(GL 안전선)
const LABEL_ATLAS_PAD = 1;			// 칸 사이 여백 — NEAREST 라도 경계 텍셀이 새지 않게
// iyeti78_260921 **프레임 분할.** 아틀라스는 업로드 "총량"을 14~21배 줄였지만, 버벅임을 만드는 건
// 총량이 아니라 **1회 최대**다. 종전 코드는 굽기(패킹 + 수 MB 버퍼 조립 + GL 업로드)와 포인트
// 생성 256회를 전부 한 프레임에 넣었고, 대기열이 남아 있으면 while 로 여러 장을 같은 프레임에
// 구웠다 — 라벨 생성 자체는 LABEL_CHUNK_SIZE(60)/프레임으로 잘게 나눠 놨는데 굽기만 그 분할
// 밖에 있었다. 실기 신고 "poi 만 켜면 버벅인다"의 구조적 원인이 여기다.
// 이제 **한 번에 한 장만 굽고**, 그 장의 포인트 생성도 LABEL_ATLAS_POINT_CHUNK 개씩 나눈다.
// `?atlasfr=0` 이면 종전(한 프레임에 전부)으로 돌아간다 — A/B 계측용.
const LABEL_ATLAS_FRAME_SPLIT = (new URLSearchParams(location.search).get("atlasfr") !== "0");
const LABEL_ATLAS_POINT_CHUNK = LABEL_CHUNK_SIZE;	// 프레임당 포인트 생성 수(LABEL_CHUNK_SIZE 와 같은 값으로 맞춘다)
let labelAtlasPend = [];			// 구울 준비가 끝난 item 들
let labelAtlasTimer = 0;
let labelAtlasBusy = false;			// 포인트 생성이 프레임에 걸쳐 진행 중 — 그동안 새로 굽지 않는다
let labelAtlasGen = 0;				// clearPoi 세대 — 진행 중이던 청크를 무효화한다
window.LABEL_ATLAS_STATS = { atlases: 0, labels: 0, fallback: 0, packMs: 0, uploadMs: 0,
	pointMs: 0, maxBakeMs: 0, maxChunkMs: 0 };

// iyeti78_260918 **아틀라스에서 PAL8(1B/px)을 얻으려는 시도는 수치로 반박당했다 — 다시 하기 전에 읽을 것.**
// 엔진은 아틀라스의 고유색이 256 이하일 때만 PAL8 을 쓰고 넘으면 4444(2B/px)로 간다.
// 서울 도심 실측: 아틀라스 32장 중 **PAL8 성공 0장**, 전량 4444 — 라벨 텍스처가 아틀라스 도입 전
// (개별 라벨 PAL8 약 12.4MiB)의 2배가 된다.
// 원인은 "색이 다양해서"가 아니다. **라벨 한 장이 혼자서 이미 고유색 중앙값 248·평균 274.9색**을
// 쓴다(2,522장 실측, 256 이하는 55%). 글자 안티에일리어싱이 경계마다 다른 알파를 만들기 때문이다
// (세로 그라디언트는 이미 꺼져 있다 — LABEL_SOLID_FILL). 그래서 **같은 색끼리 모아도** 글자가
// 다르면 AA 값이 겹치지 않아 합집합이 두 장째에 바로 256을 넘는다(같은 색 버킷 512장에서 PAL8 1장).
// 실제로 해 본 것과 결과:
//   · 색 키(ck)별 버킷팅       -> 22.1MiB -> 21.0MiB (~5%). 런 간 변동(16.8~26.2MiB)에 묻힌다.
//   · 합집합 256 직전까지 담기 -> 대부분 한 장에 라벨 1개가 되어 26.8~49.7MiB 로 **더 나빠졌다**.
//   · 배치 크기 8/256/512 스윕 -> 256 이 최선. PAL8 성공률이 배치 크기에 반응하지 않으니
//                                 아틀라스 장수를 줄이는 큰 배치가 항상 이긴다.
// 결론: **아틀라스는 메모리를 내주고 업로드 속도(17~21배)를 사는 거래다.** 4444 로 받아들였다
// (2026-09-18 실기 결정). 남은 레버는 라벨 렌더링의 AA 알파 단계를 줄이는 것뿐인데 글자 품질
// 문제라 별건이다. 되살리려면 위 수치부터 반박할 것.
// 선반(shelf) 패킹 — 라벨은 높이가 고만고만해서 행으로 쌓으면 낭비가 적다.
// 상한을 넘기면 담은 데까지만 반환한다(나머지는 다음 아틀라스로 간다).
// iyeti78_260918 **폭을 항상 256에서 시작하지 않는다.** 묶음이 작을 때 40px 짜리 라벨 몇 장이
// 256×(2의 거듭제곱 높이)를 통째로 먹어 패딩이 실제 내용보다 커진다. 총 내용 면적의 제곱근을
// 목표 폭으로 잡아 **내용에 맞춰 작게도, 크게도** 간다(최소 폭은 가장 넓은 라벨 + 여백).
function packLabelAtlas(items) {
	let maxW = 0, totalArea = 0;
	for (const it of items) {
		if (it.w > maxW) { maxW = it.w; }
		totalArea += (it.w + LABEL_ATLAS_PAD) * (it.h + LABEL_ATLAS_PAD);
	}
	let minW = maxW + LABEL_ATLAS_PAD * 2;
	let target = Math.ceil(Math.sqrt(totalArea));
	let W = 1;
	while (W < minW || W < target) { W *= 2; }
	if (W > LABEL_ATLAS_MAX) { W = LABEL_ATLAS_MAX; }
	if (minW > W) { return null; }	// 한 장에도 안 들어가는 라벨
	const slots = [];
	let x = LABEL_ATLAS_PAD, y = LABEL_ATLAS_PAD, rowH = 0, n = 0;
	for (const it of items) {
		if (x + it.w + LABEL_ATLAS_PAD > W) { x = LABEL_ATLAS_PAD; y += rowH + LABEL_ATLAS_PAD; rowH = 0; }
		if (y + it.h + LABEL_ATLAS_PAD > LABEL_ATLAS_MAX) { break; }
		slots.push({ x: x, y: y });
		x += it.w + LABEL_ATLAS_PAD;
		if (it.h > rowH) { rowH = it.h; }
		n++;
	}
	if (n === 0) { return null; }
	let H = 1;
	while (H < y + rowH + LABEL_ATLAS_PAD) { H *= 2; }
	return { w: W, h: H, slots: slots, count: n };
}

// 모아 둔 라벨을 한 장으로 구워 엔진에 올리고, 각 포인트는 그 칸을 참조만 한다.
function flushLabelAtlas() {
	// 예약은 rAF 일 수도 setTimeout 일 수도 있다(scheduleLabelAtlasFlush 주석) — 둘 다 취소한다.
	if (labelAtlasTimer) { cancelAnimationFrame(labelAtlasTimer); clearTimeout(labelAtlasTimer); labelAtlasTimer = 0; }
	// **전환창을 여기서 다시 본다(2026-09-17).** addBuiltLabel 의 게이트는 "큐에 넣기 직전"에
	// 보는데, 아틀라스는 그 뒤로 최대 1 rAF 를 더 기다렸다가 엔진을 부른다 — 그 사이에 지형
	// 전환이 시작되면 게이트를 통과한 적이 있다는 이유로 createPoint/setImageAtlas 가 그대로
	// 불린다. 그건 sandbox/CLAUDE.md 에 기록된 `memory access out of bounds` 트랩 조건 그대로다
	// (한 번 트랩하면 다음 프레임 렌더 루프에서 안 잡히는 pageerror 로 다시 터진다).
	// 걸리면 보류 큐로 되돌린다 — 버리지 않으므로 전환이 끝나면 flushPendingPoi 가 다시 만든다.
	if (GLOBAL.terrainTransition) {
		for (const it of labelAtlasPend) { poiPendingQueue.set(it.id, it); poiSeenIds.delete(it.id); }
		labelAtlasPend.length = 0;
		return;
	}
	// 포인트 생성이 아직 프레임에 걸쳐 돌고 있으면 새로 굽지 않는다 — 겹치면 프레임 부하가 합쳐진다.
	if (labelAtlasBusy) { scheduleLabelAtlasFlush(); return; }
	const tBake = performance.now();
	do { bakeOneLabelAtlas(); }
	while (!LABEL_ATLAS_FRAME_SPLIT && labelAtlasPend.length > 0);
	const bakeMs = performance.now() - tBake;
	if (bakeMs > window.LABEL_ATLAS_STATS.maxBakeMs) { window.LABEL_ATLAS_STATS.maxBakeMs = bakeMs; }
	// 남은 대기열은 다음 프레임으로 — 이것이 while 을 대신한다.
	if (labelAtlasPend.length > 0) { scheduleLabelAtlasFlush(); }
}

// 아틀라스 **한 장**을 굽는다. 포인트 생성은 createAtlasPoints 가 프레임에 나눠 맡는다.
function bakeOneLabelAtlas() {
	const batch = labelAtlasPend.splice(0, LABEL_ATLAS_BATCH);
	if (batch.length === 0) { return; }
	const t0 = performance.now();
	const pack = packLabelAtlas(batch);
	if (pack == null) {
		// 담을 수 없는 묶음(비정상적으로 큰 라벨) — 종전 경로로 하나씩 넣는다
		for (const it of batch) { createLabelPoint(it, null); window.LABEL_ATLAS_STATS.fallback++; }
		return;
	}
	// 담지 못한 뒤쪽은 다음 아틀라스로 되돌린다
	if (pack.count < batch.length) { labelAtlasPend = batch.slice(pack.count).concat(labelAtlasPend); }

	const buf = new Uint8ClampedArray(pack.w * pack.h * 4);
	for (let i = 0; i < pack.count; i++) {
		const it = batch[i], sl = pack.slots[i];
		const src = new Uint8ClampedArray(it.buf);
		for (let r = 0; r < it.h; r++) {
			buf.set(src.subarray(r * it.w * 4, (r + 1) * it.w * 4), ((sl.y + r) * pack.w + sl.x) * 4);
		}
	}
	const t1 = performance.now();
	let atlasId = 0;
	try { atlasId = Module.XDECreateLabelAtlas(buf, pack.w, pack.h); } catch (e) { atlasId = 0; }
	const t2 = performance.now();
	if (!atlasId) {
		for (let i = 0; i < pack.count; i++) { createLabelPoint(batch[i], null); window.LABEL_ATLAS_STATS.fallback++; }
		return;
	}
	window.LABEL_ATLAS_STATS.atlases++;
	window.LABEL_ATLAS_STATS.labels += pack.count;
	window.LABEL_ATLAS_STATS.packMs += (t1 - t0);
	window.LABEL_ATLAS_STATS.uploadMs += (t2 - t1);
	createAtlasPoints(batch, pack, atlasId, 0, labelAtlasGen);
}

// 구운 아틀라스의 포인트를 만든다. **한 프레임에 다 만들지 않는다** — 256개면 createPoint +
// setImageAtlas + addObject + 지형고도 조회가 256벌이라 그 프레임이 통째로 끊긴다.
// **레지스트리 반납은 마지막 청크 뒤**다. 그 전에 반납하면 아직 칸을 참조하지 않은 라벨이
// 남아 있는 동안 등록이 사라진다(포인트가 잡은 뒤에는 참조계수가 GL 텍스처를 살려 둔다).
function createAtlasPoints(batch, pack, atlasId, offset, gen) {
	// clearPoi 가 지나갔으면 이 아틀라스는 통째로 버린다 — 라벨도 이미 지워졌다.
	if (gen !== labelAtlasGen) {
		labelAtlasBusy = false;
		try { Module.XDEReleaseLabelAtlas(atlasId); } catch (e) {}
		return;
	}
	// 지형 전환 창이 열렸으면 엔진을 부르면 안 된다(`memory access out of bounds` 트랩 조건).
	// 남은 것은 보류 큐로 되돌린다 — flushLabelAtlas 앞머리와 같은 handshake 라 유실이 아니다.
	if (GLOBAL.terrainTransition) {
		for (let i = offset; i < pack.count; i++) { poiPendingQueue.set(batch[i].id, batch[i]); poiSeenIds.delete(batch[i].id); }
		labelAtlasBusy = false;
		try { Module.XDEReleaseLabelAtlas(atlasId); } catch (e) {}
		return;
	}
	const end = LABEL_ATLAS_FRAME_SPLIT ? Math.min(pack.count, offset + LABEL_ATLAS_POINT_CHUNK) : pack.count;
	const t0 = performance.now();
	for (let i = offset; i < end; i++) {
		createLabelPoint(batch[i], { id: atlasId, x: pack.slots[i].x, y: pack.slots[i].y, w: batch[i].w, h: batch[i].h });
	}
	const chunkMs = performance.now() - t0;
	window.LABEL_ATLAS_STATS.pointMs += chunkMs;
	if (chunkMs > window.LABEL_ATLAS_STATS.maxChunkMs) { window.LABEL_ATLAS_STATS.maxChunkMs = chunkMs; }
	if (end < pack.count) {
		labelAtlasBusy = true;
		requestAnimationFrame(() => createAtlasPoints(batch, pack, atlasId, end, gen));
		return;
	}
	labelAtlasBusy = false;
	try { Module.XDEReleaseLabelAtlas(atlasId); } catch (e) {}
	// 이 장이 끝났으니 남은 대기열이 있으면 다음 프레임에 이어 굽는다.
	if (labelAtlasPend.length > 0) { scheduleLabelAtlasFlush(); }
}
// iyeti78_260921 **모이기를 기다린다(coalesce).** rAF 로 바로 예약하면 라벨이 띄엄띄엄 도착할 때
// 프레임마다 3~4장짜리 아틀라스를 굽는다(실측: 아틀라스 4장에 라벨 14개 = 장당 3.5개).
// 아틀라스의 목적이 "여러 장을 모아 업로드 1회"인데 그러면 이득이 사라진다 — 장수가 늘어
// 메모리(장당 패딩)도 같이 는다. 그래서 **가득 차면 즉시, 아니면 잠깐 기다렸다가** 굽는다.
// 대기 시간은 사람이 못 느끼는 수준으로 짧게 둔다(라벨이 늦게 뜨면 안 된다 — 실기 "최대한 빨리").
const LABEL_ATLAS_COALESCE_MS = 60;
function scheduleLabelAtlasFlush() {
	if (labelAtlasTimer) { return; }
	// 이미 한 장 분량이 모였으면 기다릴 이유가 없다 — 다음 프레임에 바로 굽는다.
	if (labelAtlasPend.length >= LABEL_ATLAS_BATCH) {
		labelAtlasTimer = requestAnimationFrame(() => { labelAtlasTimer = 0; flushLabelAtlas(); });
		return;
	}
	labelAtlasTimer = setTimeout(() => { labelAtlasTimer = 0; flushLabelAtlas(); }, LABEL_ATLAS_COALESCE_MS);
}

// 실제로 엔진 객체를 만드는 부분 — 아틀라스 칸(atlas)이 있으면 setImageAtlas, 없으면 종전 setImage.
function createLabelPoint(item, atlas) {
	// 레이어는 addBuiltLabel 이 고른 것을 item 에 실어 보낸다 — 여기서 같은 접두사 스위치를
	// 한 벌 더 두면 나중에 한쪽에만 접두사가 추가돼 아틀라스 on/off 가 다른 레이어로 갈린다.
	// 다만 모으는 사이에 clearPoi 가 지나갔을 수 있으므로 **지금 살아 있는지는 다시 본다.**
	const layer = pickLabelLayer(item);
	if (layer == null || layer !== item._layer) {
		// **버리면서 seen 에 남기면 그 라벨은 영영 안 돌아온다.** addBuiltLabel 은 아틀라스에
		// 넣기 전에 이미 poiSeenIds 에 등록했으므로, 여기서 못 만들면 등록을 되돌리고 워커
		// seen 에서도 빼야 다음 area 요청에 다시 온다 — 축출·보류드롭이 쓰는 것과 같은 handshake.
		poiSeenIds.delete(item.id);
		poiPendingDropIds.push(item.id);
		return;
	}
	try {
		// 봉우리는 DEM 을 맞추지 않는다(2026-08-31 실기 지시) — 데이터의 해발고도(ele)에 그대로 앵커.
		let eleH = (item.ele != null && item.id.startsWith("peak_")) ? Number(item.ele) : null;
		let terrH = (eleH != null && isFinite(eleH)) ? eleH : terrHeight(item.lon, item.lat);
		// iyeti78_260922 **지붕 위로 띄우지 않는다**(실기 "건물 위에 poi 띄우지 말자").
		// 종전에는 poi_/hn_ 라벨을 건물 높이 + 2m 로 올려 지붕에 얹었다. 건물이 안 그려지는
		// 상태(모드 '없음', 시야 밖, 아직 로딩 중)에서는 **라벨만 공중에 뜬 것처럼 보인다** —
		// 실기 신고 "poi 가 왜 하늘에 떠 있을까"가 그것이다. 이제 지면 고도에 그대로 붙인다.
		// 되살리려면 git 이력에서 roofLift / poiRoofPts 를 찾을 것.
		let height = terrH;
		let point = Module.createPoint(item.id);
		point.setPosition(new Module.JSVector3D(item.lon, item.lat, height));
		point.setVisibleRange(true, item.near, item.far);
		point.imageScale = 1;	// 라벨은 1:1(축소 없음 — 위 LABEL_DPR 주석)
		if (atlas) { point.setImageAtlas(atlas.id, atlas.x, atlas.y, atlas.w, atlas.h); }
		else { point.setImage(new Uint8ClampedArray(item.buf), item.w, item.h); }
		layer.addObject(point, 0);
		poiLive.set(item.id, { lon: item.lon, lat: item.lat, far: item.far, near: item.near, h: height, terr: (eleH != null ? null : terrH), point: point, occl: false, cls: item.cls, struct: item.struct, z: item.z });	// z = 출처 타일 줌(축출 보호 판정, poiKeepParent)
		if (terrH === 0) { queueHeightFix(point, item.lon, item.lat); }	// DEM 미로드였으면 이후 보정
	} catch (err) {
		console.error("[POI] createLabelPoint", err);
	}
}

// 워커가 만든 라벨(ImageData)을 엔진에 넣는다. 지형고도만 메인에서 계산.
function addBuiltLabel(item) {
	// **범례 칩 경합 가드** — 위 legendChipBlocks 참고(건물번호 포함, houseActive() 로 판정).
	if (legendChipBlocks(item)) { return; }
	let layer = pickLabelLayer(item);
	// clearPoi 가 레이어를 비우는 사이의 레이스(addPlaceLabel 과 같은 계열)뿐 아니라,
	// **레이어가 non-null 이어도 안전하지 않은 창이 있다** — 베이스맵 전환/새로고침의
	// XDEPlanetRefresh() 가 지형을 0레벨부터 다시 만드는 동안에는, poi_map()이 이미 새 레이어를
	// 만들어 layer 가 유효해도 Module.createPoint/point.setImage 가 엔진 내부(지형 재생성 중)
	// 상태를 만나 "memory access out of bounds" 로 트랩한다(실측: 이 함수 자신의 try/catch 가
	// 그 트랩을 잡아도, 트랩 직후 엔진이 오염돼 **다음 프레임의 렌더 루프**에서 안 잡히는
	// pageerror 로 다시 터진다 — 콜드 로드 + 벡터 전환 재현 시 addBuiltLabel 호출이 전환 후 3초
	// 넘게도 이어져 이 창에 걸린다). GLOBAL.terrainTransition 이 그 창이다(index.html
	// beginTerrainTransition — setBaseMap/refreshMap 이 연다).
	if (layer == null || poiSeenIds.has(item.id)) { return; }
	if (GLOBAL.terrainTransition) {
		// 창이 열려 있는 동안(지형 전환)에는 Module.createPoint/setImage 를 부르지 않는다
		// (위 트랩 사유) — 그렇다고 버리면
		// 워커의 seen 때문에 이 id 는 다시는 안 온다. poiSeenIds 에는 아직 등록하지 않는다(아직
		// 만들지 않았으므로) — 큐에서 꺼내 처리할 때 이 함수를 다시 타면서 등록된다. 같은 id 가
		// 큐에 여러 번 들어와도 Map 이라 한 자리만 차지한다(최신 값으로 갱신).
		if (!poiPendingQueue.has(item.id) && poiPendingQueue.size >= POI_PENDING_MAX) {
			let oldestKey = poiPendingQueue.keys().next().value;
			poiPendingQueue.delete(oldestKey);
			// **버린 id 는 워커 seen 에서도 빼야 한다(2026-09-08).** 안 그러면 워커가 "이미 보냈다"로
			// 기억해 다시 안 보내므로 그 라벨은 clearPoi 전까지 영영 안 나온다 — 실기 로그에서 한
			// 세션에 118·122·522·656·2,517·1,124·600·110 개(합 5,769)가 이렇게 사라졌다.
			// 축출 경로가 이미 쓰는 것과 같은 handshake 다. 이걸 보내면 나중에 그 영역이 다시
			// 관심 범위에 들어올 때 워커가 다시 만들어 준다 — 드롭이 유실이 아니라 "미룸"이 된다.
			poiPendingDropIds.push(oldestKey);
			poiPendingDropped++;
			window.POI_MOVE_STATS.dropped++;
		}
		poiPendingQueue.set(item.id, item);
		window.POI_MOVE_STATS.queued++;
		return;
	}
	// **화면 밖 생성 게이트** — poiSeenIds 등록 전에 걸러야 드롭한 id 가 다음 area 요청에서 다시
	// 온다(위 poiScreenGatePass 주석 참고). 지면 고도만 쓴다(지붕 올리기는 2026-09-22 에 제거).
	// 크지 않으므로 지형고도만으로 게이트하고, 실제 표시 높이는 아래에서 그대로 다시 계산한다.
	let gateHeight = 0;
	try { gateHeight = terrHeight(item.lon, item.lat); } catch (e) {}
	if (!poiScreenGatePass(item.id, item.lon, item.lat, gateHeight)) { return; }
	poiSeenIds.add(item.id);
	// 계측 전용 — 실제 엔진 createPoint/setImage 호출 시각(프레임당 분포용, verify 하니스가 읽는다).
	// 헤드리스는 GPU 업로드 비용이 안 잡히므로 "프레임당 새 라벨 생성 수"를 대리 지표로 쓴다(문서 참고).
	if (window.POI_MOVE_STATS.createTimes.length < 20000) { window.POI_MOVE_STATS.createTimes.push(performance.now()); }
	// **버퍼 길이 == w·h·4 인지 확인한다.** 어긋나면 엔진이 다음 행부터 어긋난 자리를 읽어
	// 라벨이 가로줄로 찢어진다 — 깨진 라벨을 넣느니 안 넣는다.
	let need = item.w * item.h * 4;
	if (item.buf.byteLength !== need) {
		console.warn("[label] 버퍼 크기 불일치 — id", item.id, "w", item.w, "h", item.h, "필요", need, "실제", item.buf.byteLength);
		return;
	}
	// iyeti78_260917 아틀라스로 모아서 굽는다(위 flushLabelAtlas). 한 프레임 안에서만 모으므로
	// 라벨이 늦게 나타나지는 않는다 — 같은 프레임 끝의 rAF 에서 통째로 올라간다.
	if (LABEL_ATLAS_ON && typeof Module.XDECreateLabelAtlas === "function") {
		item._layer = layer;	// 위에서 고른 레이어 — 구울 때 아직 같은 것인지 확인한다
		labelAtlasPend.push(item);
		// iyeti78_260921 **여기서 동기로 굽지 않는다.** 이 자리는 라벨을 60개/프레임으로 만드는
		// 루프 안이라, 256장째가 되는 순간 그 프레임이 굽기까지 떠안았다 — 다음 rAF 로 넘긴다.
		if (LABEL_ATLAS_FRAME_SPLIT) { scheduleLabelAtlasFlush(); }
		else if (labelAtlasPend.length >= LABEL_ATLAS_BATCH) { flushLabelAtlas(); }
		else { scheduleLabelAtlasFlush(); }
		return;
	}
	item._layer = layer;
	createLabelPoint(item, null);
}

// 지형 전환 창이 닫힐 때(index.html beginTerrainTransition) **또는** 이동이 멈췄을 때
// (updatePoiViewport 의 이동 판정) 보류 큐(poiPendingQueue)를 비운다. 수백~수천 개가 한꺼번에 쌓여 있을
// 수 있어 createLabelItems 와 같은 rAF 청크 방식(LABEL_CHUNK_SIZE개/프레임)으로 나눠 처리한다
// — 한 프레임에 다 만들면 이번엔 그 프레임이 끊긴다.
// iyeti78_260917 **onDone 은 청크가 다 끝난 뒤에 불린다.** 아래 flushPendingPoiChunk 이
// requestAnimationFrame 으로 나눠 돌기 때문에, 이 함수가 반환한 시점에는 아직 라벨을 다
// 만들지 않았다 — 그걸 모르고 호출부에서 바로 requestPoiOnce() 를 부르면 **재요청이 evict 보다
// 먼저 워커에 닿아** 워커가 아직 seen 에 있는 id 를 건너뛴다. 그 뒤엔 카메라가 멈춰 있어
// 다음 요청이 없으므로 그 라벨은 영영 안 온다(실측: 휠로 줌인하면 큐 22,685개 중 게이트를
// 통과한 것이 319개뿐이고, 정지 후 25초를 더 기다려도 라벨이 한 건도 안 들어왔다).
function flushPendingPoi(onDone) {
	if (poiPendingQueue.size === 0) { if (onDone) { onDone(); } return; }
	if (poiPendingDropped > 0) {
		console.warn("[POI] 보류 큐 상한(" + POI_PENDING_MAX + ") 초과로", poiPendingDropped, "개를 뒤로 미룸 — 워커 seen 에서 빼 다시 받는다(유실 아님)");
		poiPendingDropped = 0;
		poiFlushDropIds();
	}
	let items = Array.from(poiPendingQueue.values());
	poiPendingQueue.clear();
	flushPendingPoiChunk(items, 0, onDone);
}
function flushPendingPoiChunk(items, offset, onDone) {
	let end = Math.min(items.length, offset + LABEL_CHUNK_SIZE);
	for (let i = offset; i < end; i++) { addBuiltLabel(items[i]); }	// 창은 이미 닫히고 이동도 멈췄으므로 정상 경로로 만들어진다
	if (end < items.length) {
		requestAnimationFrame(() => flushPendingPoiChunk(items, end, onDone));
	}
	else if (onDone) { onDone(); }		// iyeti78_260917 모든 청크가 끝난 뒤에만(위 주석)
}

// 두 경위도 간 지면거리(m) 근사(등거리 원통 투영) — evictFarLabels가 far 초과 여부를 판단하는 데 쓴다.
function groundDist(lon1, lat1, lon2, lat2) {
	let dLat = (lat2 - lat1) * 111320;
	let dLon = (lon2 - lon1) * 111320 * Math.cos(lat1 * Math.PI / 180);
	return Math.hypot(dLon, dLat);
}

// 카메라가 각 라벨의 far(등급별 표시거리)보다 POI_EVICT_MARGIN배 이상 멀어지면 엔진에서 완전히
// 제거한다 — setVisibleRange만으로는 화면에 안 그릴 뿐 객체/텍스처가 메모리에 계속 남는다.
// 배수를 두는 이유: far 경계 딱 맞춰 지우면 그 경계를 살짝 넘나들 때마다 지웠다 다시 만들었다
// 반복하며 깜빡일 수 있다. overlay-worker.js에도 삭제된 id를 알려 seen/poiPlaced에서 지워야
// 나중에 다시 가까워졌을 때 재생성된다(안 알리면 워커가 "이미 만들었다"고 계속 거부한다).
const POI_EVICT_MARGIN = 1.5;

// ── 라벨 총량 상한(2026-09-08 "POI 라벨도 자동 정리 대상이 되어야 한다") ─────────────────────
// 위 거리 기준(evictFarLabels)만으로는 라벨이 전부 각자의 far 안에 있으면 하나도 안 지워진다 —
// 총량이 무한정 늘 수 있다(실측: 이동/회전 억제 켠 채 poi_ 라벨만 11,319개). POI_LIVE_MAX 를
// 넘으면 "표시 여유가 가장 적은 것"부터 추가로 지운다.
// iyeti78_260922 **주석이 코드와 어긋나 있어 바로잡는다.** 여기엔 "기본값 0 = 무제한, 기본은
// 반드시 꺼 둔다"고 적혀 있었지만 아래 코드는 이미 2500 이다(그 계측은 오래 전에 끝났다).
// 지금 동작은 **상한 2500 이 켜진 상태**이고, 0 으로 두면 무제한(옛 동작)으로 돌아간다.
// `?poilivemax=N` 으로 런타임에 바꾼다.
// 저사양은 1200 — 라벨 텍스처가 서울 도심 실측 24.81MiB 다(sandbox/CLAUDE.md).
const POI_LIVE_MAX_DEFAULT = SANDBOX_LOW_SPEC ? 1200 : 2500;
let POI_LIVE_MAX = POI_LIVE_MAX_DEFAULT;
// 정렬 기준 = dist/far 비율(표시 여유). far 는 라벨 등급마다 다른데(hn_ 는 근접 전용이라 far 가
// 작고, place_ 국가급은 far 가 사실상 무제한) 이 비율은 "그 라벨 자신의 표시 반경 안에서 카메라가
// 얼마나 바깥쪽에 있는가"로 정규화되므로, 단순히 far 값이나 개수로 정렬하면 생기는 접두 편중
// (hn_ 984개/타일처럼 압도적으로 많은 종류가 통째로 남거나 통째로 지워지는 것)이 생기지 않는다 —
// 비율이 크다는 것은 "이미 그 등급 안에서 가장자리(=화면에서 사라지기 직전이거나 이미 밖)"라는
// 뜻이라 종류에 무관하게 같은 잣대다.
// 화면 중앙 보호: 비율만으로 고르면 "반경은 작지만 딱 그 가장자리"인 라벨(근접 전용 등급이라
// far 가 작아 카메라가 살짝만 움직여도 비율이 커지는 경우)이 실제로는 화면에 보이는데도 뽑힐 수
// 있다 — 그래서 3D 거리 기준 최근접 POI_LIVE_PROTECT_MIN개는 비율과 무관하게 상한 정리 후보에서
// 아예 제외한다(화면 중앙은 대개 카메라에서 가장 가까운 것들이다 — 틸트해서 수평선을 볼 때도 그
// 방향의 지척 라벨은 화면 아래쪽에 여전히 살아 있어야 하므로 보호 대상). LRU(마지막으로 본 시각)
// 는 쓰지 않았다 — 라벨은 생성 후 프레임마다 "지금 화면에 보이는지"를 추적하는 훅이 없어(가림
// 검사는 800ms 틱 전수 순회일 뿐 화면표시 여부가 아니다) 정확한 최근성을 못 재고, 거짓 LRU 값으로
// 정렬하면 오히려 오판의 소지가 커진다.
const POI_LIVE_PROTECT_MIN = 200;
try {
	let qLiveMax = parseInt(new URLSearchParams(location.search).get("poilivemax"), 10);
	if (!isNaN(qLiveMax) && qLiveMax >= 0) { POI_LIVE_MAX = qLiveMax; }
} catch (e) {}
// 계측 훅(POI_LOG 은 워커 전용) — 상한 초과 정리가 몇 번, 몇 개나 지웠는지. 접두별 분포는 기존
// window.POI_MOVE_LABEL_COUNTS() 를 그대로 재사용(poiLive 기준이라 상한 정리 후 값도 바로 반영됨).
window.POI_LIVE_STATS = { capEvictions: 0, capEvictedTotal: 0, lastSize: 0 };

// evictFarLabels 의 두 정리(거리 초과·상한 초과)가 공유하는 제거 루틴 — 레이어 분기 로직을
// 한 곳에 두어 둘 중 하나만 고치는 사고를 막는다.
function removeLiveLabel(id) {
	let layer = id.startsWith("hn_") ? (GLOBAL.hnLayer || GLOBAL.poiLayer)
		: id.startsWith("ex_") ? (GLOBAL.exLayer || GLOBAL.poiLayer)
		: (id.startsWith("rd_") || id.startsWith("sh_") || id.startsWith("cy_")) ? (GLOBAL.rdrLayer || GLOBAL.roadLayer)
		: id.startsWith("poi_") ? GLOBAL.poiLayer
		: id.startsWith("road_") ? GLOBAL.roadLayer
		: (id.startsWith("peak_") || id.startsWith("river_")) ? GLOBAL.peakLayer : GLOBAL.placeLayer;
	try { if (layer) { layer.removeAtKey(id); } } catch (e) {}
	poiLive.delete(id);
	roadChipLive.delete(id);
	poiSeenIds.delete(id);
}

// ── 지형 뒤 라벨 가림 (2026-08-28 "카메라를 눕히면 산 뒤의 POI 는 안 보이도록") ─────────────
// 카메라 눈 → 라벨 시선(직선)을 따라 표본점의 지형고도를 재서, 시선 고도보다 높은 능선이
// 있으면 그 라벨을 숨긴다(setVisibleRange far=0.1 — 객체는 남겨 복원이 싸다). 조건:
// - 내려다볼 때(tilt ≥ OCCL_TILT_MAX)는 전부 복원하고 건너뛴다 — 가릴 능선이 없다.
// - 건물은 가리지 않는다("건물 뒤에는 보여도") — 지형(getTerrHeightFast)만 본다.
// - 지구 곡률 보정: 표면을 따라 보간한 경위도의 "직선 시선" 고도는 현(chord)이므로
//   d1·d2/2R 만큼 내려간다 — 원거리 산봉우리(수십 km)에서 이게 없으면 전부 오판.
// - 미로드 타일의 지형고도는 0 이라 가림이 "덜" 잡힐 뿐 오판(잘못 숨김)은 없다.
const OCCL_TILT_MAX = 60;		// 이보다 세워 보면(내려보기) 가림 검사 안 함
const OCCL_SAMPLES = 8;		// 시선 표본 수(양 끝 12%는 제외 — 자기 지형/자기 건물 오판 방지)
const OCCL_MARGIN = 5;		// 능선이 시선보다 이만큼(m) 높아야 가림 — DEM 잡음 완충
function updateTerrainOcclusion(loc, tilt, camAlt) {
	if (poiLive.size === 0) { return; }
	let lift = (tilt >= OCCL_TILT_MAX);	// 내려보기 — 전부 복원만
	let m = Module.getMap();
	for (let [id, e] of poiLive) {
		if (e.point == null) { continue; }
		let hide = false;
		if (!lift) {
			let D = groundDist(loc.longitude, loc.latitude, e.lon, e.lat);
			if (D > 200) {		// 코앞 라벨은 검사 낭비
				for (let i = 1; i <= OCCL_SAMPLES; i++) {
					let t = 0.12 + (0.76 * i) / OCCL_SAMPLES;
					let sl = loc.longitude + (e.lon - loc.longitude) * t;
					let sp = loc.latitude + (e.lat - loc.latitude) * t;
					let los = camAlt + (e.h - camAlt) * t - (D * t * D * (1 - t)) / 12756274;	// 곡률 d1·d2/2R
					if (m.getTerrHeightFast(sl, sp) > los + OCCL_MARGIN) { hide = true; break; }
				}
			}
		}
		if (hide !== e.occl) {
			e.occl = hide;
			try { e.point.setVisibleRange(true, hide ? 0 : (e.near || 1), hide ? 0.1 : e.far); } catch (err) {}
		}
	}
}

// ── 지형 세분화 재앵커 (2026-08-31 "산 poi 가 먼저 로딩되고 세밀 지형이 오면 묻힌다") ─────────
// 라벨 고도는 생성 시점 지형으로 굳는데, 거친 DEM(상위 레벨)일 때 만든 라벨은 세밀 지형이
// 로딩되며 지면이 올라오면 묻힌다(산 봉우리에서 수십 m 차이). 기존 heightFix 는 "고도 0(미로드)"
// 만 다뤄 이 경우를 놓친다. 2초 틱(updatePoiViewport)마다 살아있는 라벨의 지형고도를 다시 재서
// 2m 이상 달라졌으면 재배치한다 — 6천 라벨 × getTerrHeightFast ≈ 1.2ms(실측 건물 표본과 동급).
// 지붕 리프트(h − terr)는 보존하고, terrHeight 캐시도 새 값으로 덮어 재굽기와 어긋나지 않게 한다.
function reanchorLabelHeights() {
	if (poiLive.size === 0) { return 0; }
	let m = Module.getMap();
	let fixed = 0;
	for (let [id, e] of poiLive) {
		if (e.point == null || e.terr == null) { continue; }
		let nh = m.getTerrHeightFast(e.lon, e.lat);
		if (!nh) { continue; }					// 미로드/0 — heightFix 몫
		if (Math.abs(nh - e.terr) < 2) { continue; }
		let lift = e.h - e.terr;				// 지붕 POI 의 리프트 보존
		try {
			e.point.setPosition(new Module.JSVector3D(e.lon, e.lat, nh + lift));
			e.terr = nh; e.h = nh + lift;
			terrHeightCacheSet(e.lon, e.lat, nh);
			fixed++;
		} catch (err) {}
	}
	if (fixed > 0) { window.__reanchor = (window.__reanchor || 0) + fixed; }	// 계측용
	return fixed;
}

// iyeti78_260917 **상위타일 라벨은 메모리 정리에서 빼 준다(실기 지시).**
// 낮은 줌 타일에서 나온 라벨(국가·시도·큰 도시, 주요 봉우리)은 수가 적은 대신, 지우면
// **카메라를 높였을 때 화면이 통째로 비어 보인다** — 그리고 그때는 이미 그 타일이 재파싱
// 대상에서 빠져 있어 다시 안 만들어지는 일이 잦았다(evictGen 주석의 축출↔재파싱 문제와 한 쌍).
// 기준: 라벨에 실려 온 출처 줌(overlay-worker.js processTile 이 찍는다) <= 이 값이면 보존.
// PLACE_FETCH_ZOOMS 는 4~14, POI 는 10~14, PEAK 은 7/10/12 다 — 10 이면 "국가~광역" 대가
// 통째로 남고 동/상점 같은 촘촘한 것은 종전대로 정리된다.
const POI_KEEP_PARENT_ZOOM = 10;
// 보존이 무제한이면 지구를 크게 돌아다닐 때 상위 라벨만으로도 계속 쌓인다 — 상한을 둔다.
// 넘치면 보존 대상 중에서도 **가장 먼 것부터** 내준다(가까운 것이 다시 필요할 확률이 높다).
const POI_KEEP_PARENT_MAX = 3000;
// 이 라벨을 축출에서 보호할 것인가. z 가 없는 라벨(구 워커/구 경로)은 보호하지 않는다 —
// 모르는 것을 보호하면 상한 없는 누적이 된다.
function poiKeepParent(p) {
	return p != null && p.z !== undefined && p.z <= POI_KEEP_PARENT_ZOOM;
}

function evictFarLabels(camLon, camLat, camAlt) {
	if (poiLive.size === 0) { return; }
	// iyeti78_260803 **3D 거리로 판단한다.** 수평 거리만 보면 카메라 바로 아래의 라벨은 고도를
	// 아무리 올려도 안 지워진다 — 고도 1.8km 에서 far 800m 매장 라벨 5,271개가 살아 있던 원인.
	// 3D 거리는 sqrt(수평² + 고도²) 이상이므로 far×여유를 넘으면 표시 불가가 확정이다.
	// 워커의 고도 게이트(생성 차단)와 짝 — 지웠는데 다시 만드는 왕복이 없다.
	let alt2 = (camAlt || 0) * (camAlt || 0);
	let toEvict = [];
	let keepCount = 0;
	for (let [id, p] of poiLive) {
		if (poiKeepParent(p)) { keepCount++; continue; }		// 상위타일 라벨은 거리로 지우지 않는다
		let g = groundDist(camLon, camLat, p.lon, p.lat);
		if (Math.sqrt(g * g + alt2) > p.far * POI_EVICT_MARGIN) { toEvict.push(id); }
	}
	// 보존 대상이 상한을 넘으면 그중 먼 것부터 내준다(보존이 무제한 누적이 되지 않게).
	if (keepCount > POI_KEEP_PARENT_MAX) {
		let keep = [];
		for (let [id, p] of poiLive) {
			if (!poiKeepParent(p)) { continue; }
			let g = groundDist(camLon, camLat, p.lon, p.lat);
			keep.push({ id: id, d3: Math.sqrt(g * g + alt2) });
		}
		keep.sort((a, b) => b.d3 - a.d3);					// 먼 것 먼저
		for (let i = 0; i < keepCount - POI_KEEP_PARENT_MAX; i++) { toEvict.push(keep[i].id); }
	}
	if (toEvict.length > 0) {
		for (let id of toEvict) { removeLiveLabel(id); }
		// toEvict 는 종류가 섞여 있고 어느 워커가 만들었는지 메인은 기록하지 않는다 — 두 워커
		// 모두에 보낸다. 각 워커 핸들러는 prefix 로 자기 것만 반응하고 나머지는 no-op 이다.
		for (const w of poiWorkerAll()) { w.postMessage({ type: "evict", ids: toEvict }); }
	}

	// ── 총량 상한(POI_LIVE_MAX, 기본 0=무제한) ── 위 far 기준 정리 뒤에도 여전히 초과면,
	// 넘치는 만큼 "표시 여유가 가장 적은 것"(dist/far 비율이 큰 것)부터 추가로 지운다.
	// 선정 기준·화면 중앙 보호 근거는 POI_LIVE_MAX 선언부 주석 참고.
	if (POI_LIVE_MAX > 0 && poiLive.size > POI_LIVE_MAX) {
		let over = poiLive.size - POI_LIVE_MAX;
		let entries = [];
		for (let [id, p] of poiLive) {
			if (poiKeepParent(p)) { continue; }				// 상위타일 라벨은 총량 상한에서도 뺀다
			let g = groundDist(camLon, camLat, p.lon, p.lat);
			let d3 = Math.sqrt(g * g + alt2);
			entries.push({ id: id, d3: d3, ratio: d3 / (p.far || 1) });
		}
		entries.sort((a, b) => a.d3 - b.d3);					// 3D 최근접 순
		let protectN = Math.min(entries.length, POI_LIVE_PROTECT_MIN);
		let candidates = entries.slice(protectN);				// 화면 중앙권(최근접)은 후보 제외
		candidates.sort((a, b) => b.ratio - a.ratio);			// 여유가 가장 적은(비율 큰) 것부터
		let capEvict = candidates.slice(0, over).map((e) => e.id);
		if (capEvict.length > 0) {
			for (let id of capEvict) { removeLiveLabel(id); }
			for (const w of poiWorkerAll()) { w.postMessage({ type: "evict", ids: capEvict }); }
			window.POI_LIVE_STATS.capEvictions++;
			window.POI_LIVE_STATS.capEvictedTotal += capEvict.length;
		}
	}
	window.POI_LIVE_STATS.lastSize = poiLive.size;
}

// ── 화면 밖 라벨 회수 스윕 (2026-09-09 실기 지시: "안보이는것은 poi도 메모리에서 정리해야할거
// 같다. 너무 쌓이는거 같다.") ──────────────────────────────────────────────────────────
// 실측(강남 800m/tilt60, 정지 대 이동·회전 왕복 뒤): 늘어난 76개 중 61개(80%)가 화면 밖. 화면 밖
// 62개를 10초 재검사해도 62→62→62(교집합 100%) — 스래싱 없는 안정적 orphan 이라 유예를 짧게 잡아도
// 안전하다. 지형 가림(occl)·far 초과는 실측상 둘 다 별개 범주(가림은 두 상태 모두 0, far 초과는
// 화면 안에 있고 카메라가 가까워지면 그려질 정상 후보)라 이 스윕 대상에서 제외한다.
// **회수 판정은 poiScreenGatePass 와 같은 화면 판정(mapToScreenPointEX, (0,0)=화면 밖/카메라 뒤)을
// 재사용한다** — 새 판정을 만들지 않는다. 다만 매 틱 새로 만드는 라벨(생성 게이트)과 달리 이미 살아
// 있는 라벨은 경계에서 오락가락할 수 있어 **연속 N 회(strike) 화면 밖일 때만** 회수한다(임포스터
// "회수 루틴에 자리 확인이 없으면 스래싱" 선례와 같은 이유 — 편도 판정 한 번으로 끊지 않는다).
// **전수 순회 비용을 라운드로빈으로 묶는다** — 라벨이 수천 개라 매 틱 전부 투영하면 embind 왕복이
// 그만큼이라, "메모리를 아끼려는 코드가 프레임을 먹는" 임포스터 선례를 그대로 반복한다.
// 틱당 정해진 개수만 훑고 다음 틱에 이어서 간다(개수는 아래 목표 지연에서 역산한다).
// iyeti78_260923 **정리 간격은 숫자 하나로 정한다**(실기 "on/off 가 아니라 수치로 바꿀 수 있을까").
// 종전에는 손잡이가 셋이었고(`?poioffsweep` 켬/끔 · `?poioffstrikes` 횟수 · `?poioffscan` 틱당 스캔)
// **셋 중 어느 것도 "간격"이 아니었다** — 실제 회수 지연은 그것들의 곱이라 사람이 계산해야 했다:
//     회수 지연 = STRIKES x (라벨수 / 틱당스캔) x 틱주기
// 스윕은 라운드로빈이라 라벨 하나는 **한 바퀴에 한 번만** 검사된다. 그래서 라벨이 늘면 틱당스캔이
// 같아도 지연이 저절로 늘어난다 — 고정값을 두는 한 "간격"을 약속할 수 없다.
// 이제 **목표 지연(ms)만 주고 틱당스캔을 역산**한다. 0 이면 회수하지 않는다(종전 `?poioffsweep=0`).
// `?poisweep=2500` 처럼 URL 로 바꾼다. 런타임은 setPoiSweepMs(ms).
//
// **기본값 600 (저사양 1200)** — 실기 "좀 더 좁아도 될 것 같은데"(2026-09-23)로 1200 에서 내렸다.
// 내릴 수 있는 근거는 비용이 싸다는 것이다: 실측 300회 스캔이 **0.30~0.60ms**(스캔당 1.3~2.0us)라
// 목표를 반으로 줄여 스캔이 배가 돼도 틱당 1ms 남짓이고, 틱은 300ms 마다 온다.
// 더 좁히려면 **틱주기(POI_VIEWPORT_TICK_MS)가 바닥**이다 — STRIKES(2) x 틱(300) = 600ms 아래로는
// 목표를 줘도 한 바퀴를 한 틱에 끝내는 것 이상 빨라지지 않는다(역산의 cycles 가 1 에서 멈춘다).
const POI_VIEWPORT_TICK_MS = SANDBOX_LOW_SPEC ? 600 : 300;	// updatePoiViewport 틱 — 역산의 분모
let POI_SWEEP_TARGET_MS = SANDBOX_LOW_SPEC ? 1200 : 600;
try {
	let qSweep = parseInt(new URLSearchParams(location.search).get("poisweep"), 10);
	if (!isNaN(qSweep) && qSweep >= 0) { POI_SWEEP_TARGET_MS = qSweep; }
} catch (e) {}
let POI_OFFSCREEN_STRIKES = 2;			// 연속 이 횟수만큼 화면 밖이면 회수(실측 지속률 100% — 짧아도 안전)
// 틱당 투영 상한. **프레임을 지키는 안전판일 뿐 간격을 정하는 값이 아니다** —
// 실측 300회 = 0.30~0.60ms(스캔당 1.3~2.0us)라 1600회도 2~3ms 수준이다. 상한에 걸리면 목표를
// 못 지키므로(역산이 잘린다) 총량 상한 POI_LIVE_MAX(2500) + 도로를 한두 바퀴에 훑을 만큼은 준다.
const POI_OFFSCREEN_SCAN_MAX = SANDBOX_LOW_SPEC ? 500 : 1600;
// 목표 지연에서 이번 틱에 훑을 개수를 역산한다. 한 바퀴에 허용된 틱 수로 라벨을 나눈다.
function poiSweepScanPerTick(n) {
	if (POI_SWEEP_TARGET_MS <= 0) { return 0; }
	let cycles = Math.max(1, Math.floor(POI_SWEEP_TARGET_MS / (POI_OFFSCREEN_STRIKES * POI_VIEWPORT_TICK_MS)));
	return Math.max(1, Math.min(POI_OFFSCREEN_SCAN_MAX, Math.ceil(n / cycles)));
}
function setPoiSweepMs(ms) {
	if (typeof ms !== "number" || !isFinite(ms) || ms < 0) { return false; }
	POI_SWEEP_TARGET_MS = ms;
	return true;
}
window.setPoiSweepMs = setPoiSweepMs;
window.getPoiSweepMs = function () { return POI_SWEEP_TARGET_MS; };
const poiOffscreenStrikeCount = new Map();	// id -> 연속 화면 밖 판정 횟수(화면 안이면 즉시 0으로 리셋)
let poiOffscreenCursor = 0;					// 라운드로빈 위치 — poiLive+roadChipLive id 배열 기준
// 계측 훅(POI_LOG 은 워커 전용 상수라 여기서 못 씀 — ReferenceError. 루트 CLAUDE.md 규약 5).
window.POI_OFFSCREEN_STATS = { ticks: 0, scanned: 0, evicted: 0, skippedOccl: 0, skippedFar: 0, lastMs: 0, maxMs: 0, skipMoving: 0 };

function poiOffscreenSweep(camLon, camLat, camAglAlt) {
	if (POI_SWEEP_TARGET_MS <= 0) { return; }	// 0 = 회수하지 않음
	// **이동 중에는 훑지 않는다** — 이유는 "왕복 직후 라벨이 사라지는 딥을 막으려고"가 **아니다**.
	// 그렇게 넣었다가 실측으로 기각됐다(2026-09-09): 딥은 스윕을 **완전히 꺼도** 난다
	// (최저점 끔 6·1 대 켬 0·0, 최종값은 둘 다 33~35로 같음). 원인은 스윕이 아니라
	// **이동 중 생성 억제**(2026-09-22 에 제거된 장치 — 위 POI_MOVE_STOP_DELAY_MS 주석 참고)로,
	// 멈춘 뒤 워커가 다시 보내줘야 채워지기 때문이었다. 이 가드는 그걸 못 고친다: poiIsMoving 은
	// 정지 400ms 뒤 꺼지는데 실손실은 **정지 직후 첫 1~2틱**에 난다(직전 뷰포인트의 라벨이 새 화면
	// 기준 대부분 화면 밖이라 STRIKES=2 = 약 1.6초에 회수된다) — 가드가 막는 구간과 다르다.
	// **남긴 이유는 비용이다**: 이동 중 틱당 최대 POI_OFFSCREEN_SCAN_MAX 회의 embind 투영을
	// 건너뛴다(실측 16~17틱, 300회 = 0.40~0.60ms). 프레임이 가장 중요한 순간의 CPU를 안 쓰는 쪽이 맞다.
	// 회수 효과는 가드가 있어도 그대로다(화면 밖 68 -> 0 유지, 라벨·텍스처 총량 -33~39%).
	// poiIsMoving 은 이 호출보다 **뒤에서** 갱신되므로 여기서는 한 틱 전 값이다.
	if (poiIsMoving) { window.POI_OFFSCREEN_STATS.skipMoving++; return; }
	let ids = [];
	for (let id of poiLive.keys()) { ids.push(id); }
	for (let id of roadChipLive.keys()) { ids.push(id); }		// 도로도 화면 밖 55.6% 라 제외하면 안 됨
	let n = ids.length;
	if (n === 0) { return; }
	let t0 = performance.now();
	if (poiOffscreenCursor >= n) { poiOffscreenCursor = 0; }
	let scanCount = Math.min(poiSweepScanPerTick(n), n);	// 목표 지연에서 역산(고정값 아님)
	let m = Module.getMap();
	let alt2 = (camAglAlt || 0) * (camAglAlt || 0);
	let toEvict = [];
	for (let k = 0; k < scanCount; k++) {
		let idx = (poiOffscreenCursor + k) % n;
		let id = ids[idx];
		let e = poiLive.get(id);
		let isRoad = false;
		if (e == null) { e = roadChipLive.get(id); isRoad = true; }
		if (e == null) { continue; }	// 그 사이 다른 경로로 회수됨
		// iyeti78_260917 상위타일 라벨은 화면 밖이어도 회수하지 않는다(위 poiKeepParent 주석).
		// 회전으로 잠깐 화면을 벗어나는 것만으로 국가·광역 지명이 사라지던 경로가 여기다.
		if (!isRoad && poiKeepParent(e)) {
			poiOffscreenStrikeCount.delete(id);
			window.POI_OFFSCREEN_STATS.skippedParent = (window.POI_OFFSCREEN_STATS.skippedParent || 0) + 1;
			continue;
		}
		if (e.occl === true) {			// 지형 가림 — 두 상태(정지/이동) 모두 0 이라 대상에서 제외(위 근거)
			poiOffscreenStrikeCount.delete(id);
			window.POI_OFFSCREEN_STATS.skippedOccl++;
			continue;
		}
		if (!isRoad && e.far != null) {
			let g = groundDist(camLon, camLat, e.lon, e.lat);
			if (Math.sqrt(g * g + alt2) > e.far * POI_EVICT_MARGIN) {	// far 초과 — evictFarLabels 몫, 화면 안일 수 있어 제외
				poiOffscreenStrikeCount.delete(id);
				window.POI_OFFSCREEN_STATS.skippedFar++;
				continue;
			}
		}
		window.POI_OFFSCREEN_STATS.scanned++;
		let v3 = null, v2 = null, offscreen = false;
		try {
			v3 = new Module.JSVector3D(e.lon, e.lat, e.h || 0);
			v2 = m.mapToScreenPointEX(v3);		// poiScreenGatePass 와 같은 판정(주석 참고) — (0,0)=화면 밖/카메라 뒤
			offscreen = (v2.x === 0 && v2.y === 0);
		} catch (err) { offscreen = false; }	// 실패는 통과(회수하지 않음) — 게이트가 기능을 깨면 안 됨
		finally {
			try { if (v3) v3.delete(); } catch (err) {}	// embind 객체는 반드시 delete() — 안 하면 힙이 샌다
			try { if (v2) v2.delete(); } catch (err) {}
		}
		if (offscreen) {
			let c = (poiOffscreenStrikeCount.get(id) || 0) + 1;
			if (c >= POI_OFFSCREEN_STRIKES) {
				poiOffscreenStrikeCount.delete(id);
				toEvict.push(id);
			} else {
				poiOffscreenStrikeCount.set(id, c);
			}
		} else {
			poiOffscreenStrikeCount.delete(id);
		}
	}
	poiOffscreenCursor = (poiOffscreenCursor + scanCount) % n;
	if (toEvict.length > 0) {
		for (let id of toEvict) { removeLiveLabel(id); }
		// 워커 seen 에서 빼 다음 area 요청에서 다시 오게 한다(위 poiScreenGatePass 주석과 같은 이유) —
		// 큐에 넣기만 하면 바로 다음 줄 poiFlushDropIds() 호출부(updatePoiViewport)가 실제로 보낸다.
		for (let id of toEvict) { poiPendingDropIds.push(id); }
		window.POI_OFFSCREEN_STATS.evicted += toEvict.length;
	}
	window.POI_OFFSCREEN_STATS.ticks++;
	let dt = performance.now() - t0;
	window.POI_OFFSCREEN_STATS.lastMs = dt;
	if (dt > window.POI_OFFSCREEN_STATS.maxMs) { window.POI_OFFSCREEN_STATS.maxMs = dt; }
}

// 터치 중이면 true — 제스처 동안 POI 작업 중단(팬/줌 부드럽게), 손 떼면 재개. wirePoiTouchPause 참고.
let poiTouchActive = false;
let poiTouchWired = false;

function wirePoiTouchPause() {
	if (poiTouchWired) {
		return;
	}
	poiTouchWired = true;
	let mapEl = document.getElementById("map");
	mapEl.addEventListener("touchstart", () => { poiTouchActive = true; }, { passive: true });
	let onEnd = (e) => {
		if (e.touches && e.touches.length > 0) {
			return;	// 다른 손가락이 아직 있으면 유지
		}
		poiTouchActive = false;
		poiLastPose = null;	// 이동한 위치로 강제 재로드
		updatePoiViewport();
	};
	mapEl.addEventListener("touchend", onEnd, { passive: true });
	mapEl.addEventListener("touchcancel", onEnd, { passive: true });
}

function drawTile(buf, Pbf, VectorTile, sprite, tileX, tileY, zoom, kinds) {
	let tile = new VectorTile(new Pbf(buf));
	for (let kind of kinds) {
		let sourceLayer = tile.layers[kind];
		if (sourceLayer == null) {
			continue;
		}
		for (let i = 0; i < sourceLayer.length; i++) {
			let feature = sourceLayer.feature(i);
			if (kind === "place") {
				addPlaceLabel(feature, tileX, tileY, zoom);
			} else if (kind === "transportation_name") {
				// 도로명: 주요 도로 + 충분히 긴 것만, 가장 긴 선의 중간점에 빌보드 1개.
				let rstyle = ROAD_CLASS_STYLE[feature.properties.class];
					if (rstyle == null) { continue; }	// 대상 등급 아님
				let rname = feature.properties["name:ko"] || feature.properties.name;
				if (!rname) { continue; }
				let mid = roadMidpointMain(feature);
				if (mid == null) { continue; }
				let ll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, mid.x, mid.y);
				if (roadFilterRect != null && (ll[0] < roadFilterRect.minx || ll[0] > roadFilterRect.maxx
					|| ll[1] < roadFilterRect.miny || ll[1] > roadFilterRect.maxy)) {
					continue;
				}
				let reps = feature.extent * 0.02;
				let ll2 = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, mid.x + mid.dx * reps, mid.y + mid.dy * reps);
				// 워커 경로(overlay-worker.js의 roadStruct)와 같은 규칙으로 고가/지하차도/터널을 구분한다.
				let rstruct = roadStructMain(rname);
				let structTable = labelDark ? ROAD_STRUCT_COLOR_DARK : ROAD_STRUCT_COLOR;
				let rcolor = (rstruct && structTable[rstruct])
					|| (labelDark ? (ROAD_CLASS_COLOR_DARK[feature.properties.class] || ROAD_DEFAULT_COLOR_DARK) : rstyle.color);
				// mono(고대비 흑백 스타일): 등급색이 배경에 전멸하므로 목탄 단일색으로 통일
				if (labelTheme === "mono") { rcolor = ROAD_MONO_COLOR; }
				addRoadFromItem({ road: true, id: "road_" + rname, lon: ll[0], lat: ll[1], lon2: ll2[0], lat2: ll2[1], near: 1, far: rstyle.far, roadName: rname, color: rcolor, struct: rstruct });
			} else {
				// 가시거리(poiFilterRect) 밖의 POI는 애초에 만들지 않는다 — 밀집 z14 타일의 수천 개를
				// 다 만들면 부하가 크다. lon/lat은 여기서 계산해 넘김.
				let g = feature.loadGeometry()[0][0];
				let ll = tileLocalToLonLat(tileX, tileY, zoom, feature.extent, g.x, g.y);
				if (poiFilterRect != null && (ll[0] < poiFilterRect.minx || ll[0] > poiFilterRect.maxx
					|| ll[1] < poiFilterRect.miny || ll[1] > poiFilterRect.maxy)) {
					continue;
				}
				addPoiLabel(feature, ll[0], ll[1], sprite);
			}
		}
	}
}

// 2초마다 호출. getRenderTileMeshList()로 엔진이 실제 렌더링 중인 지형 타일 범위를 읽어
// 그 영역의 POI/place를 로드한다. (type:23 타일콜백은 이 세션에서 안 떠서 폴링 방식으로 대체.)
function updatePoiViewport() {
	if (GLOBAL.placeLayer == null && GLOBAL.poiLayer == null && GLOBAL.roadLayer == null && GLOBAL.buildingLayer == null && GLOBAL.peakLayer == null) {
		return;
	}
	fixHeights();	// DEM 미로드로 고도 0이던 포인트 보정(정지 상태에서도 DEM 로드되면 반영 — 포즈 게이트 앞)
	try { reanchorLabelHeights(); } catch (e) {}	// 지형 세분화로 지면이 올라온 라벨 재배치(위 주석 — 역시 포즈 게이트 앞)
	// **권역은 카메라가 옮겨 갈 때 다시 잡아야 한다.** 스타일 전환 때 한 번만 부르고 있었는데,
	// 그러면 그 순간 카메라가 있던 권역에 래치된다 — 실측: 서울에서 봐도 대전(119 출구)이
	// 잡혀 있었다(역 배지 노선색도 같이 틀렸다). 같은 권역이면 즉시 리턴하므로 매 틱 불러도 된다.
	if (transitLabelMode) { try { loadTransitColours(); } catch (e) {} }
	if (cycleLabelMode) { try { loadCycleRoutes(); } catch (e) {} }
	// 시야 밖에서 대기 중인 인스턴스 타일 재점검 — **포즈 게이트 앞**이어야 한다: 회전(getDirect)은
	// lon/lat/alt/tilt 를 안 바꿔 게이트를 통과 못 하는데, 시야 판정은 헤딩에 의존한다.
	try { recheckPendingBatches(); } catch (e) {}
	if (poiTouchActive) {
		return;	// 제스처 중 중단 (touchend에서 재개)
	}
	try {
		let cam = Module.getViewCamera();
		let loc = cam.getLocation();
		let alt = loc.altitude;
		// **POI LOD 는 상대고도(AGL)로 판정한다(2026-08-31 사용자 지시).** 절대고도를 쓰면 고지대
		// (지면 700~800m)에서 far 게이트(camAlt > far×1.1)·축출 3D 거리·밀집 셀 크기가 전부 부풀어
		// POI 가 안 나온다. 엔진 setVisibleRange 는 실제 3D 거리라 무관 — JS 판정들만 AGL 로.
		// 절대고도(alt)는 포즈 감지·지형 가림(LOS 는 해수면 기준 좌표계)에 그대로 쓴다.
		let aglAlt = alt;
		try {
			let tg = Module.getMap().getTerrHeightFast(loc.longitude, loc.latitude);
			if (tg > 0 && tg < alt) { aglAlt = Math.max(1, alt - tg); }
		} catch (e) {}
		let tiltNow = cam.getTilt();
		let headNow = cam.getDirect();		// 방위각(도) — 회전 판정용(아래 moved/poseSame). getDirect 는
											// 0~360 순환이라 비교는 반드시 poiHeadingDiffAbs 로 한다.
		try { updateTerrainOcclusion(loc, tiltNow, alt); } catch (e) {}	// 지형 뒤 라벨 가림(위 주석)
		// **POI_LIVE_MAX(총량 상한) 전용 — 포즈 게이트 앞에서 매 틱 돈다(2026-09-08).**
		// 아래(포즈 게이트 뒤)의 기존 evictFarLabels 호출은 카메라가 움직일 때만 불린다 —
		// POI_LIVE_MAX=0(기본/무제한)일 때는 그 자리 그대로 옛 동작과 완전히 같아야 하므로
		// **건드리지 않았다**(다른 계측이 이 파일로 진행 중이라는 지시 — 기본값 동작은 절대 바꾸지
		// 않는다). 문제는 상한을 켰을 때: 카메라가 멈춘 뒤에도 워커가 이미 보낸 area 응답이
		// addBuiltLabel 로 계속 들어와 poiLive 가 늘어나는데(비동기 배달은 800ms 틱과 무관), 포즈
		// 게이트 뒤 호출만으로는 그 사이 상한이 전혀 안 지켜진다(실측: poilivemax=3000 인데
		// 이동을 멈춘 뒤에도 계속 자라 10,409개까지 감. 상한이 하나도 안 걸림). 그래서
		// **POI_LIVE_MAX > 0 일 때만** 여기서 한 번 더 evictFarLabels 를 불러 상한을 매 틱 강제한다
		// (0 이면 비교 한 줄 외 아무 일도 안 해 옛 경로에 영향 없음). updateTerrainOcclusion 도
		// 이미 포즈 무관 전수 순회라 비용 성격이 같다.
		// iyeti78_260921 "들어갔다 나오면 다시 호출"은 POI_REFRESH_ON_MOVE 가 대신한다(이동이
		// 끝날 때마다 통째로 다시 받으므로 재진입만 따로 감지할 이유가 없다). 증분 방식으로
		// 되돌릴 때(`?poirefresh=0`)만 필요하므로 그때만 부른다.
		if (!POI_REFRESH_ON_MOVE) { try { poiCheckReenter(aglAlt); } catch (e) {} }
		if (POI_LIVE_MAX > 0) { try { evictFarLabels(loc.longitude, loc.latitude, aglAlt); } catch (e) {} }
		// 화면 밖 라벨 회수(2026-09-09) — **포즈 게이트(아래 poseSame&&rectSame return) 앞**이어야 한다.
		// 지도를 크게 옮기면 여러 틱 동안 poseSame 이 계속 false 라 게이트를 통과하니 문제 없어 보이지만,
		// 반대로 카메라를 세워 둔 채(포즈 불변) 회전만 반복하면 rectSame 도 같이 성립해 게이트 뒤 코드가
		// 아예 안 돌 수 있다 — 임포스터 선례("회수 루틴은 early-return 앞에")와 같은 이유로 앞에 둔다.
		try { poiOffscreenSweep(loc.longitude, loc.latitude, aglAlt); } catch (e) {}
		try { poiFlushDropIds(); } catch (e) {}		// 드롭 id 를 워커에 알림(긴 드래그 중에도, 스윕 회수분 포함)

		// **이동 판정** — updatePoiViewport 의 기존 틱을 그대로 쓴다
		// (새 인터벌 없음). 아래 poseSame 과 같은 epsilon 식으로 "포즈가 바뀌었나"만 따로 재서
		// poiIsMoving/poiMoveStopTimer 를 갱신한다 — poiLastPose 자체는 옵션 토글 등으로도 null이
		// 되므로 이동 판정에는 못 쓴다(전용 poiMoveCheckPose 사용).
		// **방위각도 본다(2026-09-07)** — 제자리 회전은 lon/lat/alt/tilt 를 안 바꿔 이게 없으면
		// poiIsMoving 이 전혀 안 켜졌다(실기: 회전 중 렉).
		if (POI_REFRESH_ON_MOVE) {
			// iyeti78_260921 **캐시가 null 이면 "모른다"이지 "움직였다"가 아니다**(실기 지적).
			// 예전에는 `poiMoveCheckPose == null` 을 곧바로 moved 로 쳤는데, clearPoi 가 이 값을
			// null 로 되돌리기 때문에 **재쿼리가 스스로 다음 재쿼리를 부르는 루프**가 생겼다
			// (실기 "안 움직이는데도 계속 가져오네?"). 첫 관측은 포즈를 기록만 하고 넘어간다 —
			// 진짜 이동은 다음 틱에 비교로 잡히므로 놓치는 것도 없다.
			let moved = poiMoveCheckPose != null
				&& (Math.abs(loc.longitude - poiMoveCheckPose.lon) >= Math.max(0.00001, alt * 0.000002)
				|| Math.abs(loc.latitude - poiMoveCheckPose.lat) >= Math.max(0.00001, alt * 0.000002)
				|| Math.abs(alt - poiMoveCheckPose.alt) >= Math.max(1, alt * 0.02)
				|| Math.abs(tiltNow - poiMoveCheckPose.tilt) >= 1
				|| poiHeadingDiffAbs(headNow, poiMoveCheckPose.head) >= POI_MOVE_HEADING_DEG);
			poiMoveCheckPose = { lon: loc.longitude, lat: loc.latitude, alt: alt, tilt: tiltNow, head: headNow };
			if (moved) {
				// 화면이 통째로 바뀌므로 화면 밖 게이트의 쿨다운도 즉시 비운다(재평가가 맞다) — 위
				// poiScreenGatePass 주석 참고.
				if (poiScreenDropCooldown.size > 0) { poiScreenDropCooldown.clear(); }
				poiIsMoving = true;
				window.POI_MOVE_STATS.isMoving = true;
				clearTimeout(poiMoveStopTimer);
				poiMoveStopTimer = setTimeout(function () {
					poiIsMoving = false;
					window.POI_MOVE_STATS.isMoving = false;
					window.POI_MOVE_STATS.flushes++;
					// 창이 닫힐 때(index.html beginTerrainTransition)와 같은 순서: 먼저 큐를 비우고
					// (이동 중 만들어만 두고 못 넣은 것), 그다음 정지 상태에서도 재스캔되도록
					// requestPoiOnce — 카메라가 그대로면 poseSame 가드가 재요청을 막아 큐에 없던
					// 항목(워커가 아직 안 만든 것)이 영영 안 나올 수 있다.
					//
					// iyeti78_260917 **순서가 핵심이다: 큐 처리 완료 -> evict -> 재요청.**
					// 셋을 그냥 나란히 부르면 안 된다 — flushPendingPoi 는 rAF 로 나눠 돌아
					// 반환 시점에 아직 안 끝났고, 그 사이 게이트가 화면 밖으로 버린 id 들의
					// evict 가 재요청보다 늦게 나간다. 그러면 워커는 seen 에 있는 그 id 를
					// 건너뛰고, 카메라가 멈춰 있어 다음 요청도 없으니 영영 안 온다.
					// (실측: 휠 줌인 후 큐 22,685 / 게이트 통과 319 / 정지 25초 뒤에도 추가 0건)
					// iyeti78_260921 **이동이 끝나면 통째로 다시 받는다**(POI_REFRESH_ON_MOVE).
					// 증분 경로(아래 else)의 순서 문제·seen 꼬임을 구조적으로 없앤다 —
					// clearPoi(true) 가 워커의 tileDone/tileSig/seen 까지 비우므로 "이미 만들었다"고
					// 거부당하는 경우 자체가 사라진다. 압출 건물은 보존한다(인자 true).
					if (POI_REFRESH_ON_MOVE) {
						// iyeti78_260921 **같은 자리면 다시 받지 않는다.** 안 그러면 자기유발 루프가 돈다:
						// clearPoi 가 poiMoveCheckPose 를 null 로 만드는데, 이동 판정 첫 줄이
						// `poiMoveCheckPose == null` 이면 "움직였다"라서 다음 틱이 또 재쿼리를 건다
						// (실기 신고 "안 움직이는데도 계속 가져오네?" 가 정확히 이것이었다).
						// 그래서 ① 마지막 재쿼리 포즈와 비교해 같으면 건너뛰고,
						//        ② 재쿼리한 뒤에는 poiMoveCheckPose 를 **지금 포즈로 복구**한다.
						let curPose = { lon: loc.longitude, lat: loc.latitude, alt: alt, tilt: tiltNow, head: headNow };
						let samePose = poiRefreshPose != null
							&& Math.abs(curPose.lon - poiRefreshPose.lon) < Math.max(0.00001, alt * 0.000002)
							&& Math.abs(curPose.lat - poiRefreshPose.lat) < Math.max(0.00001, alt * 0.000002)
							&& Math.abs(curPose.alt - poiRefreshPose.alt) < Math.max(1, alt * 0.02)
							&& Math.abs(curPose.tilt - poiRefreshPose.tilt) < 1
							&& poiHeadingDiffAbs(curPose.head, poiRefreshPose.head) < POI_MOVE_HEADING_DEG;
						if (!samePose) {
							poiRefreshPose = curPose;
							// iyeti78_260921 **지우지 않는다.** clearPoi + poi_map 은 라벨을 전부 없앴다
							// 다시 만들어 눈에 띄게 깜박였다(실기 지적). 대신 워커의 배치 기억만 비우면
							// (rescan hard) 지금 화면의 라벨이 전부 다시 오고, 메인은 살아 있는 id 를
							// poiSeenIds 로 건너뛰므로 **빠진 것만** 생긴다 — 사라지는 순간이 없다.
							// 화면 밖으로 나간 라벨 정리는 기존 evictFarLabels / 화면 밖 스윕이 맡는다.
							try { for (const w of poiWorkerAll()) { w.postMessage({ type: "rescan", hard: true }); } } catch (e) {}
							try { requestPoiOnce(); } catch (e) {}
							poiMoveCheckPose = curPose;		// 이게 없으면 다음 틱이 또 "움직였다"
						}
					}
					else {
					try {
						flushPendingPoi(function () {
							try { poiFlushDropIds(); } catch (e) {}		// 반드시 재요청보다 먼저
							try { requestPoiOnce(); } catch (e) {}
						});
					} catch (e) {}
					}
				}, POI_REFRESH_ON_MOVE ? POI_REFRESH_SETTLE_MS : POI_MOVE_STOP_DELAY_MS);
			}
		}

		// 카메라가 (고도 비례 허용오차 내에서) 안 움직였고 **지형 bbox도 그대로면** 건너뜀 —
		// 정지 시 불필요한 재스캔 방지. 지형 bbox 비교가 꼭 필요하다: 새로고침/베이스맵 전환
		// 직후에는 카메라가 그대로여도 지형이 0레벨부터 다시 세분화되며 bbox가 계속 깊어지는데,
		// 포즈만 보고 건너뛰면 그 사이 스캔이 영영 없다("움직여야 POI가 나오는" 증상).
		let rect = getRenderedTerrainBbox();
		let rectEps = 1e-9;
		// 방위각도 본다(2026-09-07) — bbox(rectSame)가 회전을 걸러 준다는 보장이 없다(같은 hull이
		// 나오는 회전각이 있을 수 있다). poiLastPose 에 head 를 같이 찍으므로(아래) 짝이 맞는다.
		let poseSame = poiLastPose != null
			&& Math.abs(loc.longitude - poiLastPose.lon) < Math.max(0.00001, alt * 0.000002)
			&& Math.abs(loc.latitude - poiLastPose.lat) < Math.max(0.00001, alt * 0.000002)
			&& Math.abs(alt - poiLastPose.alt) < Math.max(1, alt * 0.02)
			&& Math.abs(tiltNow - poiLastPose.tilt) < 1
			&& poiHeadingDiffAbs(headNow, poiLastPose.head) < POI_MOVE_HEADING_DEG;
		let rectSame = poiLastRect != null && rect != null
			&& Math.abs(rect.minx - poiLastRect.minx) < rectEps
			&& Math.abs(rect.maxx - poiLastRect.maxx) < rectEps
			&& Math.abs(rect.miny - poiLastRect.miny) < rectEps
			&& Math.abs(rect.maxy - poiLastRect.maxy) < rectEps;
		if (poseSame && rectSame) {
			return;
		}
		// 포즈 캐시는 여기서 찍지 않는다 — 아래에서 실제로 요청을 냈는지(rect != null) 확인한 뒤에 찍는다.

		// 카메라 위치가 바뀔 때마다 각 라벨의 far 대비 너무 멀어진 것을 정리(메모리 무한 증가 방지).
		// (POI_LIVE_MAX > 0 이면 위에서 포즈 게이트 앞에 이미 한 번 불렀다 — 여기서 또 불러도
		// poiLive 가 그새 안 바뀌었으면 내부에서 지울 것이 없어 실질 비용은 없다. 상한이 꺼져
		// 있으면(기본값) 이 줄이 유일한 호출이라 옛 동작과 완전히 같다.)
		evictFarLabels(loc.longitude, loc.latitude, aglAlt);

		// 카메라 중심 기준 수평(지면)거리 필터 박스 두 개. 라벨은 이 박스 안일 때만 생성한다.
		// 지면거리 기준이라, 3D 직선거리(고도에 지배됨)와 달리 "가까운데 화면 아래"와 "먼 수평선 쪽"을
		// 제대로 구분한다 → 틸트해도 가까운 라벨은 유지되고 수평선 쪽 먼 지명만 잘린다.
		// tilt: 90=수직 내려봄, 0=수평선. 눕힐수록(t 작을수록) place 반경을 줄여 수평선 벽을 막는다.
		let t = Math.max(0, Math.min(1, tiltNow / 90));
		let mkRect = (radiusM) => {
			let dLat = radiusM / 111320;					// 1°lat ≈ 111,320m
			let dLon = radiusM / (111320 * Math.cos(loc.latitude * Math.PI / 180));
			return {
				minx: loc.longitude - dLon, maxx: loc.longitude + dLon,
				miny: loc.latitude - dLat, maxy: loc.latitude + dLat
			};
		};
		poiFilterRect = mkRect(POI_TEXT_FAR * 1.5);			// 거리 POI: 가까운 것만
		roadFilterRect = mkRect(ROAD_FAR_MAX);				// 도로명(폴백용): 최상위 등급 far까지
		let placeRadius = Math.max(50000, Math.min(4000000, aglAlt * 3)) * Math.max(0.3, t);
		placeFilterRect = mkRect(placeRadius);				// (폴백용) 지명 대략 반경
		// 지명은 등급별 far로 필터: 카메라 중심(placeCenter)+고도(camAlt)를 워커에 넘겨,
		// 고도가 등급 far보다 높거나(줌아웃) 지면거리가 far 밖이면 아예 로드/빌드 안 함 → 겹침·파싱부하 감소.
		let placeCenter = { lon: loc.longitude, lat: loc.latitude };
		// 3D 건물: **지금 렌더되는 지형 범위(rect)에 맞춘다**(실기 "어차피 타일이 로딩되는 게
		// 있잖아, 그거랑 맞춰야 할 거 같은데").
		// 종전에는 고정 반경(BUILDING_FAR × 1.5)이라 **실제로 로딩된 타일과 따로 놀았다**:
		// 지형은 왔는데 건물은 반경 밖이라 안 그리거나, 반경은 넓은데 그쪽 타일이 없어 빈 곳이 생겼다.
		// rect 는 getRenderedTerrainBbox() — 가장 깊은 줌으로 **실제 렌더 중인 지형 타일들의 합**이라,
		// 여기에 맞추면 "보이는 지형에는 건물이 있다"가 구조적으로 성립한다.
		// BUILDING_FAR(슬라이더)는 이제 **상한**으로만 쓴다 — 고도를 올리면 rect 가 대륙 크기까지
		// 커지는데 그대로 요청하면 건물 수가 폭발한다. 둘 중 좁은 쪽을 쓴다.
		let loadBuilding = showBuilding;
		buildingFilterRect = null;
		if (loadBuilding) {
			let capRect = mkRect(BUILDING_FAR * BUILDING_FILTER_MUL);
			buildingFilterRect = (rect != null) ? {
				minx: Math.max(rect.minx, capRect.minx), maxx: Math.min(rect.maxx, capRect.maxx),
				miny: Math.max(rect.miny, capRect.miny), maxy: Math.min(rect.maxy, capRect.maxy)
			} : capRect;
			// 교집합이 비면(지형이 카메라 주변에 아직 없다) 상한 사각형으로 폴백 — 빈 화면보다 낫다.
			if (buildingFilterRect.minx >= buildingFilterRect.maxx
				|| buildingFilterRect.miny >= buildingFilterRect.maxy) { buildingFilterRect = capRect; }
			// iyeti78_260930 **GBA 는 지형과 무관하게 카메라 둘레 건물 시야 반경을 통째로 받는다**(실기 "GBA 건물만
			// 15레벨이라서 좀 더 넓게"). 레이어 컬 거리(setMaxDistance)도 BUILDING_FAR 라 그 밖은 어차피 안 그린다.
			// 워커는 이 사각형으로 z15 타일을 고르고, GBA_MAX_TILES 를 넘으면 가까운 것부터 자른다.
			if (BUILDING_SOURCE === "gba") { buildingFilterRect = mkRect(BUILDING_FAR); }
		}

		// 레이어 전체 최대거리(3D). 고도보다 항상 크게 둬서(가까운 라벨이 사라지지 않게) 대략적 상한만.
		// 상한을 두지 않는다 → 국가명(far 무제한)이 아주 멀리서도 안 잘림. 등급별 컷은 각 라벨 setVisibleRange far가 담당.
		let baseMax = (aglAlt < POI_CLOSE_RANGE_ALT)	// AGL 기준 — 고지대에서도 street 레벨 진입(위 주석)
			? PLACE_CLOSE_MAX_DISTANCE
			: Math.max(500000, alt * 5);
		if (GLOBAL.placeLayer != null) { GLOBAL.placeLayer.setMaxDistance(baseMax); }
		if (GLOBAL.poiLayer != null) { GLOBAL.poiLayer.setMaxDistance(baseMax); }
		if (GLOBAL.peakLayer != null) { GLOBAL.peakLayer.setMaxDistance(baseMax); }
		if (GLOBAL.roadLayer != null) { GLOBAL.roadLayer.setMaxDistance(baseMax); }
		if (GLOBAL.buildingLayer != null) { GLOBAL.buildingLayer.setMaxDistance(BUILDING_FAR); }	// 건물 전용 거리(POI 와 분리)

		// rect 는 위 가드 단계에서 구했다(getRenderedTerrainBbox). **없으면 이번 틱은 요청하지
		// 않는다** — 지형이 준비되면 다음 틱에 나간다(카메라 범위로 앞당기는 것은 계측이 반박했다,
		// 위 POI_EARLY_RECT 주석). houseActive() 도 포함 — 건물번호만 켜고 나머지를 다 끈 조합에서도 area 요청이 나가야 한다.
		let houseNow = houseActive();
		if (rect != null && (showPlace || showPoi || showRoad || loadBuilding || showPeak || houseNow || showBoundary)) {
			// 범례 칩(2026-09-08) — 꺼진 그룹을 실제 class 문자열 배열로 펼쳐 보낸다(단일 진실은
			// PLACE_LEGEND_GROUPS 등, overlay.js 위쪽). 워커는 이 배열을 Set 으로만 조회한다.
			let excludePlaceClasses = expandExcluded(PLACE_LEGEND_GROUPS, placeChipOff);
			let excludePoiClasses = expandExcluded(POI_LEGEND_GROUPS, poiChipOff);
			let excludeRoadClasses = expandExcluded(ROAD_CLASS_LEGEND_GROUPS, roadClassChipOff);
			let excludeRoadStructs = expandExcluded(ROAD_STRUCT_LEGEND_GROUPS, roadStructChipOff);
			let hidePeakKind = !!peakGroupOff.peak;
			let hideRiverKind = !!peakGroupOff.river;
			if (poiWorker != null && poiWorkerReady) {
				// 타일 선택·fetch·파싱·비트맵 전부 워커에서 처리
				// tilt 를 함께 보낸다 — 워커가 place/road 의 등급별 far 에 틸트 비례 배율을
				// 곱해, 눕힐수록 지평선 방향 라벨의 **생성 자체**를 줄인다(화면공간 겹침은
				// 엔진 declutter 가 담당 — 이쪽은 파싱·비트맵·업로드 부하 절감용).
				let roadCenter = { lon: loc.longitude, lat: loc.latitude };
				poiWorker.postMessage({ type: "area", rect: rect, poiFilter: poiFilterRect, placeCenter: placeCenter, camAlt: aglAlt, tilt: tiltNow, roadCenter: roadCenter, buildingFilter: buildingFilterRect, loadPlace: showPlace, loadPoi: showPoi, loadRoad: showRoad, loadBuilding: loadBuilding, buildingSource: BUILDING_SOURCE, loadBoundary: showBoundary, boundaryRect: showBoundary ? mkRect(Math.max(3000, Math.min(4000000, aglAlt * 2))) : null, loadPeak: showPeak, loadHouse: houseNow,
					excludePlaceClasses: excludePlaceClasses, excludePoiClasses: excludePoiClasses, excludeRoadClasses: excludeRoadClasses, excludeRoadStructs: excludeRoadStructs, hidePeakKind: hidePeakKind, hideRiverKind: hideRiverKind });
				// **워커 B(secondary)** — hn_/ex_/cy_ 전담(POI_WORKER_SPLIT 주석 참고). loadHouse 가
				// housenumber pseudo-kind 게이트다(houseActive() — 지명 마스터 AND 건물번호 칩).
				// loadBuilding 은 hn_ 지붕 배치(roofIdx)에만 쓰인다 — overlay-worker.js 의
				// workerRole==="secondary" 가 place/poi(실제)/road/building(압출)/peak 블록 자체를
				// 건너뛰므로 나머지 플래그(exclude*·hidePeakKind 포함)는 무의미하지만 명시적으로
				// 꺼서/그대로 보내 의도를 남긴다. rect/poiFilter/buildingFilter 는 secondary 가 안 쓰지만
				// (housenumber·ex_·cy_ 는 poiFilter 를 안 본다) 무해하므로 그대로 같이 보낸다.
				if (poiWorker2 != null && poiWorker2Ready) {
					poiWorker2.postMessage({ type: "area", rect: rect, poiFilter: poiFilterRect, placeCenter: placeCenter, camAlt: aglAlt, tilt: tiltNow, roadCenter: roadCenter, buildingFilter: buildingFilterRect, loadPlace: false, loadPoi: false, loadRoad: false, loadBuilding: loadBuilding, buildingSource: BUILDING_SOURCE, loadPeak: false, loadHouse: houseNow,
						excludePlaceClasses: excludePlaceClasses, excludePoiClasses: excludePoiClasses, excludeRoadClasses: excludeRoadClasses, excludeRoadStructs: excludeRoadStructs, hidePeakKind: hidePeakKind, hideRiverKind: hideRiverKind });
				}
			} else {
				// 폴백(메인). 워커 미지원 환경 + **최초 로딩(ready 전)의 첫 area 도 여기다** — 이걸
				// "ready 까지 대기"로 바꿨더니 세계뷰가 빈 화면이 됐다(2026-08-27 실측): 세계뷰의
				// 지형 bbox([0,180] 폭)는 워커 경로에서 모든 place 줌이 MAX_TILES_PER_ZOOM(14장)에
				// 걸려 스킵된다 — 즉 세계뷰 지명은 원래부터 이 폴백이 만든다. 폴백과 워커의 글자
				// 크기는 같게 맞춰 뒀다(PLACE_CLASS_SIZE 전부 1.0 = 14px) — 크기를 등급으로 다시
				// 가르려면 폴백에도 같은 배율을 넣어야 "처음 화면과 전환 후"가 같다.
				loadPoiArea(rect);
			}
		}

		// 지형 메쉬 목록이 아직 비어 rect가 null이면 포즈를 찍지 않는다 — 안 찍어야 다음 틱에 위
		// 움직임 가드를 통과해 재시도한다. refreshMap()이 부르는 XDEPlanetRefresh()가 지형을
		// 0레벨부터 재로드시켜 직후에는 getRenderTileMeshList()가 비는데, 예전에는 여기서 포즈를
		// 먼저 찍어 버려서 "새로고침 후 카메라를 안 건드리면 POI가 영구히 안 나오는" 버그가 있었다.
		// (rect는 있는데 체크박스가 다 꺼진 경우는 "할 일 없음"이 맞으므로 찍는 게 정상이다.)
		// poiLastRect도 함께 찍는다 — 지형이 이후 더 세분화되어 bbox가 달라지면 위 가드의
		// rectSame이 깨져 자동으로 재스캔된다(카메라 정지 상태여도).
		if (rect != null) {
			poiLastPose = { lon: loc.longitude, lat: loc.latitude, alt: alt, tilt: tiltNow, head: headNow };
			poiLastRect = rect;
		}
	} catch (err) {
		console.error('[POI] camera-tracking update failed', err);
	}
}

// getRenderTileMeshList()에서 가장 깊은 줌의 지형 타일들 합친 lon/lat bbox 반환 (화면 중심 상세 영역)
function getRenderedTerrainBbox() {
	let raw = Module.getMap().getRenderTileMeshList();
	if (!raw) {
		return null;
	}
	let maxZoom = -1;
	let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
	for (let entry of raw.split(',')) {
		let parts = entry.split('#');
		if (parts.length < 7) {
			continue;
		}
		let zoom = parseInt(parts[0], 10);
		let elMinLon = parseFloat(parts[3]), elMinLat = parseFloat(parts[4]);
		let elMaxLon = parseFloat(parts[5]), elMaxLat = parseFloat(parts[6]);
		if (zoom > maxZoom) {
			maxZoom = zoom;
			minLon = elMinLon; minLat = elMinLat; maxLon = elMaxLon; maxLat = elMaxLat;
		} else if (zoom === maxZoom) {
			minLon = Math.min(minLon, elMinLon);
			minLat = Math.min(minLat, elMinLat);
			maxLon = Math.max(maxLon, elMaxLon);
			maxLat = Math.max(maxLat, elMaxLat);
		}
	}
	if (maxZoom < 0) {
		return null;
	}
	// iyeti78_260930 **카메라 발밑 둘레를 합친다**(실기 "앞쪽 압출 건물이 안 보인다").
	// 가장 깊은 줌이 늘 화면 앞쪽을 덮는 건 아니다 — 낮게 눕혀 보면 그 단계가 **타일 한 장(약 400m)**
	// 뿐이고 카메라 옆에 치우쳐, 실측(부산 남천동 307m·틸트 25°)에서는 **카메라 위치조차 bbox 밖**이었다.
	// 건물 필터가 이 bbox 라 앞쪽 아파트 단지가 통째로 빠지고, 워커는 필터 밖 건물을 보류했다가
	// **bbox 가 바뀔 때만** 다시 보므로 멈춰 있으면 영영 안 나왔다.
	// 얕은 줌까지 합치는 쪽은 기각했다 — 두 단계만 더 합쳐도 z14 가 54~120장으로 불어나 워커의
	// 줌당 상한(MAX_TILES_PER_ZOOM)에 걸리고, 그러면 z14 가 통째로 스킵돼 건물·POI 가 **전부** 사라진다.
	// 발밑 상자도 **z14 가 상한을 넘으면 넣지 않는다** — 높이 올라 멀리 보면 가장 깊은 줌이 카메라에서
	// 멀어져, 합친 bbox 가 그 사이를 통째로 잇는다(실측 5,000m·틸트 45°: z14 6장 → 20장).
	// 그 고도에서는 발밑이 화면에 거의 없으니 종전 bbox 가 맞다.
	let bbox = { minx: minLon, maxx: maxLon, miny: minLat, maxy: maxLat };
	try {
		let loc = Module.getViewCamera().getLocation();
		if (isFinite(loc.longitude) && isFinite(loc.latitude) && isFinite(loc.altitude)) {
			let rM = Math.max(500, Math.min(1500, loc.altitude * 3));
			let dLat = rM / 111320, dLon = rM / (111320 * Math.cos(loc.latitude * Math.PI / 180));
			let ext = {
				minx: Math.min(minLon, loc.longitude - dLon), maxx: Math.max(maxLon, loc.longitude + dLon),
				miny: Math.min(minLat, loc.latitude - dLat), maxy: Math.max(maxLat, loc.latitude + dLat)
			};
			let nw = lonLatToTile(ext.minx, ext.maxy, POI_FETCH_ZOOM), se = lonLatToTile(ext.maxx, ext.miny, POI_FETCH_ZOOM);
			if ((se.x - nw.x + 1) * (se.y - nw.y + 1) <= MAX_TILES_PER_ZOOM) { bbox = ext; }
		}
	} catch (e) {}
	return bbox;
}

// 메인 스레드 폴백 (워커/OffscreenCanvas 미지원 시에만 사용). 정상 경로는 워커의 'area' 처리.
function loadPoiArea(rect) {
	let kindsByZoom = new Map();
	for (let z of PLACE_FETCH_ZOOMS) {
		if (!kindsByZoom.has(z)) kindsByZoom.set(z, []);
		kindsByZoom.get(z).push("place");
	}
	if (!kindsByZoom.has(POI_FETCH_ZOOM)) kindsByZoom.set(POI_FETCH_ZOOM, []);
	kindsByZoom.get(POI_FETCH_ZOOM).push("poi");
	if (showRoad) {
		for (let z of ROAD_FETCH_ZOOMS) {
			if (!kindsByZoom.has(z)) kindsByZoom.set(z, []);
			kindsByZoom.get(z).push("transportation_name");
		}
	}

	let orderedZooms = [POI_FETCH_ZOOM];
	for (let z of kindsByZoom.keys()) {
		if (z !== POI_FETCH_ZOOM) orderedZooms.push(z);
	}

	Promise.all([loadPoiVectorTileModule(), loadPoiSprite(), fontsReady()]).then(([vt, sprite]) => {
		for (let zoom of orderedZooms) {
			let kinds = kindsByZoom.get(zoom);
			let minTile = lonLatToTile(rect.minx, rect.maxy, zoom);	// 북서 코너
			let maxTile = lonLatToTile(rect.maxx, rect.miny, zoom);	// 남동 코너
			let tileCount = (maxTile.x - minTile.x + 1) * (maxTile.y - minTile.y + 1);
			if (tileCount > MAX_TILES_PER_ZOOM) {
				continue;
			}
			for (let tx = minTile.x; tx <= maxTile.x; tx++) {
				for (let ty = minTile.y; ty <= maxTile.y; ty++) {
					fetchTileOnce(zoom, tx, ty)
						.then(buf => { if (buf) drawTile(buf, vt.Pbf, vt.VectorTile, sprite, tx, ty, zoom, kinds); })
						.catch(err => console.error('[POI] fetch/draw error', kinds, zoom, tx, ty, err));
				}
			}
		}
	}).catch(err => console.error('[POI] module/sprite/font load failed', err));
}

function poi_map() {
	if (GLOBAL.placeLayer != null || GLOBAL.poiLayer != null) {
		poiSeenIds.clear();
		fetchedTileKeys.clear();
	}
	poiLastPose = null;
	initPoiWorker();
	for (const w of poiWorkerAll()) { w.postMessage({ type: "clear", keepBuilding: poiKeepBuildingOnce }); }
	poiKeepBuildingOnce = false;

	// 모든 포인트를 addObject()로 넣는 단일 ELT_3DPOINT 레이어.
	//
	// **라벨은 1:1 스케일로 그린다.** 엔진(CalculateImageScaleXY)의 배율은
	//   scale = min(1.0, min(minPixel.x, minPixel.y) / 이미지폭)
	// 이다 — 축소만 되고 확대는 없으며, 이미지 '높이'는 아예 보지 않는다.
	// minPixel을 어떤 캔버스 폭보다도 크게 두면 scale이 항상 1.0으로 고정되어
	// 텍스처 1픽셀이 화면 1픽셀에 그대로 대응한다(축소 보간이 없어 글자가 선명하다).
	// 그래서 라벨의 화면 크기는 minPixel이 아니라 **캔버스 픽셀 크기와 폰트 크기**가 정한다
	// (PLACE_TEXT_SIZE / POI_TEXT_FONT_SIZE 로 조절 — 도로명도 PLACE_TEXT_SIZE를 따른다).
	const LABEL_NO_SHRINK = 8192;	// 어떤 라벨 캔버스보다도 크게 → scale 1.0 고정
	let layerList = new Module.JSLayerList(true);
	// **declutter(화면공간 밀집 제거)** — 카메라를 눕히면 지평선 근처 좁은 화면 띠에
	// 라벨이 겹겹이 쌓이는 것을 엔진이 화면 그리드 선점으로 거른다(가까운 것 우선,
	// 밀린 라벨은 짧게 페이드 아웃). place/poi/road 가 **같은 그리드를 공유**하므로
	// 세 레이어 모두 켜야 레이어 간 겹침까지 잡힌다. 토글은 「라벨 정리」 체크박스.
	let layerStyle = {
		poi: {
			scaleable: {
				activate: true,
				// range의 min === max는 렌더링을 깨뜨리므로 작지만 구분되는 값(교훈 참고).
				range: { min: 5, max: 5 },
				minPixel: { x: LABEL_NO_SHRINK, y: LABEL_NO_SHRINK }
			},
			fadeable: { activate: false },
			declutter: { activate: true, cellPixel: DECLUTTER_CELL_PX }
		}
	};
	// 도로 라벨도 같은 이유로 1:1 고정(위 주석 참고).
	let roadStyle = {
		poi: {
			scaleable: {
				activate: true,
				range: { min: 5, max: 5 },
				minPixel: { x: LABEL_NO_SHRINK, y: LABEL_NO_SHRINK }
			},
			fadeable: { activate: false },
			declutter: { activate: true, cellPixel: DECLUTTER_CELL_PX }
		}
	};
	// place/poi/road를 별도 레이어로 → 체크박스로 독립 on/off(setVisible) 가능
	// **createLayer 가 NULL 을 줄 수 있다** — 같은 이름의 레이어가 이미 있을 때다(clearPoi 주석 참고).
	// 그 값을 그대로 쓰면 널 역참조로 WASM 이 죽으므로, 남아 있으면 그 레이어를 재사용한다.
	function ensureLayer(name, type) {
		let ly = null;
		try { ly = layerList.createLayer(name, type); } catch (e) { ly = null; }
		if (ly == null) {
			try { ly = layerList.nameAtLayer(name); } catch (e) { ly = null; }
			if (ly != null) { try { ly.removeAll(); } catch (e) {} }	// 재사용 전 잔여 객체 정리
		}
		if (ly == null) { console.error("[POI] 레이어 확보 실패:", name); }
		return ly;
	}
	GLOBAL.placeLayer = ensureLayer('place_layer', Module.ELT_3DPOINT);
	GLOBAL.poiLayer = ensureLayer('poi_layer', Module.ELT_3DPOINT);
	GLOBAL.roadLayer = ensureLayer('road_layer', Module.ELT_3DPOINT);
	// 산봉우리 — 별도 레이어로 둔다(전용 on/off 칩 + 시야 제어가 필요하다).
	GLOBAL.peakLayer = ensureLayer('peak_layer', Module.ELT_3DPOINT);
	// 건물번호 전용 레이어 — **declutter 그리드에서 제외**하려고 분리한다(setLabelDeclutter 는
	// place/poi/road/peak 만 등록). 조밀한 주택 번호가 44px 그리드에서 71%씩 밀려나던 원인
	// (실기 부산 유엔로: 소스엔 다 있는데 화면엔 큰 건물 것만 남음 — declutter 통계로 확증).
	// 반복 도로명(rd_) 전용 레이어 — road_layer 의 declutter(44px)가 같은 이름 반복을 밀어내
	// "OSM처럼 반복"이 화면에서 안 보였다(생성은 정상 — rd_ 190개 실측). 간격은 생성이 보장하므로
	// declutter 없이 그대로 그린다. 기존 도로당 1개(road_)는 종전대로 declutter 대상.
	GLOBAL.rdrLayer = ensureLayer('rdr_layer', Module.ELT_3DPOINT);
	if (GLOBAL.rdrLayer != null) {
		// **레이어 시야는 그 레이어에 든 것 중 가장 먼 far 보다 커야 한다** — 310km 였을 때
		// 자전거 종주길 이름표(far 800km)가 전국 뷰에서 통째로 잘렸다(라벨은 17개 만들어졌는데
		// 화면엔 0개 — 레이어 컷은 개별 far 보다 먼저 걸린다). 개별 far 가 각자 잘라 준다.
		GLOBAL.rdrLayer.setMaxDistance(1200000);	// 방패 300km · 이름 반복 3km · 종주길 이름 800km
		try {
			GLOBAL.rdrLayer.setLayerStyle({ poi: {
				scaleable: { activate: true, range: { min: 5, max: 5 }, minPixel: { x: LABEL_NO_SHRINK, y: LABEL_NO_SHRINK } },
				fadeable: { activate: false },
				declutter: { activate: false }
			} });
		} catch (e) {}
		try { GLOBAL.rdrLayer.setSelectable(false); } catch (e) {}
	}
	GLOBAL.hnLayer = ensureLayer('hn_layer', Module.ELT_3DPOINT);
	if (GLOBAL.hnLayer != null) {
		GLOBAL.hnLayer.setMaxDistance(5000);	// AGL≤400 에서만 쓰니 5km 면 충분
		// **1:1 스케일은 걸고 declutter 는 뺀 전용 스타일.** 이걸 빠뜨렸더니 hn 라벨이 엔진 기본
		// 거리-축소를 타서 **작은 캔버스(1~2자리 번호)가 축소로 뭉개져 안 보였다**(실기 "1~2자리라서
		// 그런가?" — 그 가설이 맞았다. 3자리 375·381 만 보이던 이유). 다른 라벨 레이어와 같은
		// scaleable(minPixel = LABEL_NO_SHRINK) 규칙을 적용하되 declutter 만 끈다(분리 목적 유지).
		try {
			GLOBAL.hnLayer.setLayerStyle({ poi: {
				scaleable: { activate: true, range: { min: 5, max: 5 }, minPixel: { x: LABEL_NO_SHRINK, y: LABEL_NO_SHRINK } },
				fadeable: { activate: false },
				declutter: { activate: false }
			} });
		} catch (e) { console.warn("[hn] layerStyle 실패(엔진 구버전?):", e); }
		try { GLOBAL.hnLayer.setSelectable(false); } catch (e) {}	// 라벨은 클릭 대상 아님(다른 라벨 레이어와 동일)
	}
	// 지하철 출입구 전용 레이어 — **declutter 를 끈다.** 역 하나에 출구가 8~12개인데 화면 44px
	// 그리드에 걸리면 역마다 한두 개만 남는다(건물번호에서 겪은 것과 같은 함정: 조밀한 라벨을
	// 공용 그리드에 넣으면 71%가 밀려났다). 대신 far 1.5km + AGL 게이트로 양을 조절한다.
	GLOBAL.exLayer = ensureLayer('ex_layer', Module.ELT_3DPOINT);
	if (GLOBAL.exLayer != null) {
		GLOBAL.exLayer.setMaxDistance(POI_EXIT_FAR * 2);
		try {
			GLOBAL.exLayer.setLayerStyle({ poi: {
				scaleable: { activate: true, range: { min: 5, max: 5 }, minPixel: { x: LABEL_NO_SHRINK, y: LABEL_NO_SHRINK } },
				fadeable: { activate: false },
				declutter: { activate: false }
			} });
		} catch (e) { console.warn("[exit] layerStyle 실패(엔진 구버전?):", e); }
		try { GLOBAL.exLayer.setSelectable(false); } catch (e) {}
	}
	if (GLOBAL.placeLayer == null || GLOBAL.poiLayer == null || GLOBAL.roadLayer == null || GLOBAL.peakLayer == null) { return; }
	for (let ly of [GLOBAL.placeLayer, GLOBAL.poiLayer, GLOBAL.peakLayer]) {
		ly.setMaxDistance(5000000);
		ly.setLayerStyle(layerStyle);
	}
	GLOBAL.roadLayer.setMaxDistance(5000000);
	GLOBAL.roadLayer.setLayerStyle(roadStyle);
	// 라벨은 클릭 선택 대상이 아니다 — 켜두면 건물 클릭 시 라벨(무명 3D포인트)이 먼저 잡혀
	// "선택했는데 이름이 없는" 현상이 난다(SELECT_POINT 모드의 mouseSelect3D 우선순위).
	for (let ly of [GLOBAL.placeLayer, GLOBAL.poiLayer, GLOBAL.roadLayer, GLOBAL.peakLayer]) {
		try { ly.setSelectable(false); } catch (e) {}
	}
	GLOBAL.placeLayer.setVisible(showPlace);
	GLOBAL.poiLayer.setVisible(showPoi);
	GLOBAL.roadLayer.setVisible(showRoad);
	GLOBAL.peakLayer.setVisible(showPeak);
	if (GLOBAL.hnLayer != null) { GLOBAL.hnLayer.setVisible(houseActive()); }	// 기본 꺼짐(kinds 게이트로 어차피 비어 있지만 명시)

	// 3D 건물: 압출 폴리곤 레이어(ELT_POLYHEDRON) + 공유 스타일(연회색 채움 + 외곽선).
	// (ELT_POLYHEDRON 미지원 등으로 실패해도 place/poi/road는 정상 동작하도록 try/catch)
	try {
		// clearPoi(keepBuildings)가 참조를 남겨 뒀으면 그대로 쓴다 — ensureLayer 는 재사용 시
		// removeAll 로 내용을 비우므로, 여기서 다시 부르면 보존한 압출 건물이 사라진다.
		if (GLOBAL.buildingLayer == null) {
			GLOBAL.buildingLayer = ensureLayer('building_layer', Module.ELT_POLYHEDRON);
		}
		if (GLOBAL.buildingLayer == null) { throw new Error("building_layer 확보 실패"); }
		// 엔진 픽 차단(2026-08-11): 배치 객체가 엔진 선택에 잡히면 타일 전체가 선택색으로 칠해진다.
		// (객체 단위 setSelectable(false) 도 배치 객체 생성 시 함께 건다 — 피킹은 객체 플래그를 본다)
		try { GLOBAL.buildingLayer.setSelectable(false); } catch (e) {}
		// iyeti78_260921 벽 그라데이션 + 지붕 흰색(실기 지시). 엔진 셰이더가 한다 —
		// JSPolygonStyle 은 채움색 하나뿐이라 한 건물 안의 면별 음영을 여기서는 못 만든다.
		// **옛 엔진 산출물에는 이 API 가 없다**(아틀라스처럼 배포본이 뒤처질 수 있다) — 없으면
		// 조용히 건너뛰고 종전처럼 단색으로 그린다. `?bldggrad=0` 이면 꺼서 A/B 로 볼 수 있다.
		// 바닥 밝기(벽의 가장 어두운 값). **0.90(230/255)은 눈으로 안 갈렸다** — 실기 "왜 또
		// 그라데이션이 없냐". 같은 화면에서 값만 바꿔 찍어 고른 값이 0.70 이다:
		//   0.90 = 230~255  사실상 안 보임 / 0.80 = 204~255 거의 안 보임
		//   0.70 = 179~255  **면이 갈리면서도 여전히 흰 건물**  <- 채택
		//   0.55 = 140~255  뚜렷하지만 회색기가 돈다
		// 엔진 기본값(0.901961)을 두고 여기서 덮는다 — 이건 지도의 시각 결정이라 샌드박스 몫이고,
		// 바꿔도 엔진 재빌드가 필요 없다. `?bldgfloor=0.55` 처럼 URL 로도 바꿀 수 있다.
		if (new URLSearchParams(location.search).get("bldggrad") !== "0") {
			try {
				if (typeof Module.XDESetExtrudeGradient === "function") { Module.XDESetExtrudeGradient(true); }
				let qf = parseFloat(new URLSearchParams(location.search).get("bldgfloor"));
				// iyeti78_260921 **세로 그라데이션이 주 신호다**(실기 "심플모드처럼 밑에서 위쪽으로 밝게").
				// 0.88 은 폭이 31단계(224~255)뿐이라 눈에 안 띄었다. 심플모드(real3d3002)는 바닥이
				// 0.5(128)인데 그건 흰 건물에는 너무 어둡다 — 그 사이인 0.70(179~255, 76단계)으로 갔었다.
				// iyeti78_260929 **0.70 도 안 보였다**(실기 "그라데이션이 빠진 것 같다"). 값이 셰이더까지
				// 도달하는 것은 확인했다 — 0.20 으로 주면 뚜렷하다. 폭이 좁아 안 보였을 뿐이다.
				// 실기 지시로 **밑 0.55 / 꼭대기 0.95** 로 간다(140~242, 102단계).
				let floor = (isFinite(qf) && qf >= 0 && qf <= 1) ? qf : 0.55;
				if (typeof Module.XDESetExtrudeGradientFloor === "function") { Module.XDESetExtrudeGradientFloor(floor); }
				// 꼭대기값. **여태 엔진 기본값(0.95)에 맡기고 여기서 안 걸고 있었다** — 바닥만 조절해서는
				// 폭을 온전히 못 정한다. 이제 양 끝을 다 건다. `?bldgtop=1.0` 으로 바꿀 수 있다.
				let qt = parseFloat(new URLSearchParams(location.search).get("bldgtop"));
				// iyeti78_260929 **0.95 는 지붕과 안 갈렸다**(실기 "지붕과 벽의 경계가 안 보인다").
				// 화면 픽셀 분포 실측: 지붕 255 에 210,685px, 벽 꼭대기 242 에 4,621px — 차이가 13 뿐이라
				// 흰 건물에서는 눈에 안 띈다(셰이더는 지붕을 따로 1.0 으로 그린다 — glsl.h 의 fRoofFlag).
				// 0.90(=230) 으로 내려 차이를 25 로 벌린다 — 실기 선택.
				let top = (isFinite(qt) && qt >= 0 && qt <= 1) ? qt : 0.90;
				if (typeof Module.XDESetExtrudeGradientTop === "function") { Module.XDESetExtrudeGradientTop(top); }
				// 면 방향 음영(광원을 가장 등진 면의 밝기). 세로 그라데이션과 **조정 축이 다르다** —
				// "위아래 차이가 부족하다"는 bldgfloor, "모서리가 안 갈린다"는 이쪽이다. `?bldgface=0.85`
				// 면 음영은 **거들기만** 한다 — 세로 그라데이션과 같은 세기로 주면 서로 상쇄돼
				// 위아래 차이가 흐려진다. 모서리를 가르는 최소한만 남긴다.
				let qs2 = parseFloat(new URLSearchParams(location.search).get("bldgface"));
				// iyeti78_260930 **0.95 는 모서리가 안 보였다**(실기 "건물벽 모서리 부분이 잘 보이지 않는다").
				// 벽은 수평 노멀이라 램버트 최댓값이 0.60 에 묶인다(광원 고도 53°) — 0.95 면 면 톤이
				// 0.95~0.98 로 **3% 만** 움직여 인접한 두 벽이 사실상 같은 색이 된다. 노멀이 없어서가
				// 아니라 값이 평평했던 것이다. 0.85 면 0.85~0.94 로 벌어져 모서리가 읽힌다.
				// 세로 그라데이션과 **곱해지므로** 가장 어두운 구석은 0.55 × 0.85 = 119 다.
				let faceShade = (isFinite(qs2) && qs2 >= 0 && qs2 <= 1) ? qs2 : 0.85;
				if (typeof Module.XDESetExtrudeFaceShade === "function") { Module.XDESetExtrudeFaceShade(faceShade); }
			} catch (e) {}
		}
		GLOBAL.buildingLayer.setMaxDistance(BUILDING_FAR);	// 건물 전용 거리(updatePoiViewport 에서 갱신)
		GLOBAL.buildingLayer.setVisible(showBuilding);
		// iyeti78_260921 배치 스타일(buildingBatchStyleFor)과 **같은 규칙**을 쓴다 — 흰색 채움 +
		// 외곽선 없음. 면을 가르는 것은 엔진 셰이더(벽 그라데이션 + 지붕 흰색)다.
		// 한쪽만 고치면 배치 경로와 개별 경로의 건물이 화면에서 다르게 보인다.
		buildingStyle = new Module.JSPolygonStyle();
		buildingStyle.setFill(true);
		buildingStyle.setFillColor(new Module.JSColor(BUILDING_FLAT.fill[0], BUILDING_FLAT.fill[1], BUILDING_FLAT.fill[2]));
		buildingStyle.setOutLine(false);
	} catch (e) {
		GLOBAL.buildingLayer = null;
		console.error('[POI] 건물 레이어 생성 실패(ELT_POLYHEDRON?)', e);
	}

	wirePoiTouchPause();
	updatePoiViewport();
	// iyeti78_260921 800 -> 300ms (실기 "최대한 빨리 나오게 하자"). 정지 시에는 poiLastPose
	// 게이트가 곧바로 반환하므로 부하가 거의 없다 — 비용은 움직일 때만 든다.
	// 저사양은 600ms — 틱마다 embind 호출(카메라·지형 bbox 조회)이 들어가고 그 비용이 CPU 에 직접 걸린다.
	GLOBAL.poiViewportInterval = setInterval(updatePoiViewport, POI_VIEWPORT_TICK_MS);	// 이동 후 라벨 반응 빠르게(정지 시 poiLastPose 게이트로 부하 없음)
}

// 카메라가 안 움직였어도 POI 스캔을 한 번 강제한다 — 베이스맵 전환/새로고침 직후용.
// 포즈 캐시를 비우면 움직임 가드를 통과하고, 지형 메쉬 목록이 아직 비어 있으면(rect null)
// 포즈를 다시 안 찍으므로 다음 틱(800ms)마다 지형이 준비될 때까지 알아서 재시도한다.
function requestPoiOnce() {
	poiLastPose = null;
	try { updatePoiViewport(); } catch (e) {}
}

// 레이어 정리 시 POI 상태 해제
// keepBuildings=true 면 **압출 건물은 남긴다**(실기 지시 "라벨 글자 크기만 바꾸는데 압출은 다시
// 그리지 말자"). 라벨(place/poi/road/peak)은 비트맵에 크기·색이 구워져 있어 재생성이 불가피하지만
// 건물 압출은 라벨 옵션과 무관하다 — 수천 채를 다시 fetch·압출하는 비용만 든다. 보존 항목:
// 건물 레이어(비우지도, 참조를 놓지도 않는다 — poi_map 의 ensureLayer 재사용이 removeAll 을
// 부르므로 참조가 살아 있어야 건너뛴다), 메인 추적 상태, 워커 seen 의 bld_ 항목(재전송 차단).
let poiKeepBuildingOnce = false;	// poi_map 이 자체적으로 보내는 {type:'clear'} 에도 실어 보내기 위한 1회성 플래그
function clearPoi(keepBuildings) {
	let keepB = (keepBuildings === true);
	// iyeti78_260917 아직 굽지 않은 아틀라스 배치도 버린다 — 여기서 안 비우면 방금 removeAll
	// 한 레이어에 옛 라벨이 다시 들어간다(createLabelPoint 의 레이어 재확인이 대부분 막지만
	// 그건 우연히 막히는 것이지 설계가 아니다).
	labelAtlasPend.length = 0;
	labelAtlasGen++;		// iyeti78_260921 프레임에 걸쳐 진행 중이던 포인트 생성을 무효화한다
	labelAtlasBusy = false;
	if (labelAtlasTimer) { cancelAnimationFrame(labelAtlasTimer); clearTimeout(labelAtlasTimer); labelAtlasTimer = 0; }
	if (GLOBAL.placeLayer != null || GLOBAL.poiLayer != null || GLOBAL.roadLayer != null || GLOBAL.buildingLayer != null || GLOBAL.peakLayer != null) {
		try { if (GLOBAL.placeLayer) GLOBAL.placeLayer.removeAll(); } catch (e) {}	// 엔진에서 실제 포인트 제거(참조만 null하면 계속 렌더됨)
		try { if (GLOBAL.poiLayer) GLOBAL.poiLayer.removeAll(); } catch (e) {}
		try { if (GLOBAL.roadLayer) GLOBAL.roadLayer.removeAll(); } catch (e) {}
		try { if (GLOBAL.peakLayer) GLOBAL.peakLayer.removeAll(); } catch (e) {}
		try { if (GLOBAL.hnLayer) GLOBAL.hnLayer.removeAll(); } catch (e) {}
		try { if (GLOBAL.exLayer) GLOBAL.exLayer.removeAll(); } catch (e) {}
		try { if (GLOBAL.rdrLayer) GLOBAL.rdrLayer.removeAll(); } catch (e) {}
		try { if (!keepB && GLOBAL.buildingLayer) GLOBAL.buildingLayer.removeAll(); } catch (e) {}
		// **레이어는 지우지 않고 남긴다 — 다음 poi_map 이 재사용한다(ensureLayer).**
		// 엔진 createLayer 는 같은 이름이 있으면 **NULL 을 반환**하므로(JSLayerList.cpp) 그 값을
		// 그대로 쓰면 널 역참조로 `memory access out of bounds` 가 난다 → ensureLayer 가 막는다.
		// 반대로 delLayerAtName 으로 지우는 쪽은 택하지 않았다: 임포스터 굽기 대기열·선택맵이
		// 그 레이어의 객체를 들고 있을 수 있어(같은 계열 사고가 ../CLAUDE.md 에 기록돼 있다)
		// 해제 시점이 엇갈리면 더 나쁜 크래시가 된다. removeAll 로 내용만 비우는 게 안전하다.
		GLOBAL.placeLayer = null;
		GLOBAL.poiLayer = null;
		GLOBAL.roadLayer = null;
		if (!keepB) { GLOBAL.buildingLayer = null; }	// 참조가 남아 있어야 poi_map 이 ensureLayer(removeAll)를 건너뛴다
		GLOBAL.peakLayer = null;
		GLOBAL.hnLayer = null;
		GLOBAL.exLayer = null;
		GLOBAL.rdrLayer = null;
		poiSeenIds.clear();
		poiPendingQueue.clear();	// 지운 뒤에 옛(전환 전) 라벨이 되살아나지 않도록 보류 큐도 비운다
		poiPendingDropped = 0;
		// 이동 억제 상태도 같이 리셋 — 안 하면 지운 뒤 옛 디바운스 타이머가 발화해 이미 비운
		// 큐에 대고 flushPendingPoi/requestPoiOnce 를 부른다(해는 없지만 불필요한 재스캔).
		poiIsMoving = false;
		clearTimeout(poiMoveStopTimer);
		poiMoveStopTimer = null;
		poiMoveCheckPose = null;
		window.POI_MOVE_STATS.isMoving = false;
		poiLive.clear();
		roadChipLive.clear();
		roadImgCache.clear();
		fetchedTileKeys.clear();
		heightFixList.length = 0;
		poiLastPose = null;
		if (!keepB) {
			// 건물 배치/선택 상태 리셋(엔진 객체는 위 removeAll 이 이미 지웠다 — 여기선 JS 추적만)
			buildingInstMeta.clear();
			for (let t of buildingBatchTiles.values()) { if (t.timer != null) { clearTimeout(t.timer); } }
			buildingBatchTiles.clear();
			extractedBld = null;	// 엔진 객체는 위 removeAll 이 지웠다
			buildingCatStyles.clear();
			buildingBatchCatStyles.clear();
		}
		poiKeepBuildingOnce = keepB;
		for (const w of poiWorkerAll()) { w.postMessage({ type: "clear", keepBuilding: keepB }); }
	}
	if (GLOBAL.poiViewportInterval != null) {
		clearInterval(GLOBAL.poiViewportInterval);
		GLOBAL.poiViewportInterval = null;
	}
}
