// 원본 pbf 영속 캐시 (2026-09-22)
//
// **왜 필요한가.** 같은 z14 pbf 를 **최대 6개 컨텍스트가 각자 받는다** — 렌더 워커 ≤4 개
// (vector-tile-render.js 의 PBF_CACHE_BUDGET 주석이 "풀 크기만큼 배가된다"고 이미 인정)와
// POI 워커 2 개(overlay.js POI_WORKER_SPLIT). 각자 자기 메모리 캐시만 보고 서로를 모른다.
// 유일한 중복 제거가 브라우저 HTTP 캐시인데, 개발 서버(serve.py)는 모든 응답에 `no-store` 를
// 붙이므로 그것도 안 걸린다 — 결과적으로 새로고침마다 전량 재다운로드였다.
//
// **Cache API 는 이름으로 공유된다.** 같은 오리진의 워커·서비스워커가 같은 캐시를 연다.
// 그래서 이 모듈을 양쪽이 import 하면 한 컨텍스트가 받은 타일을 나머지가 그대로 쓴다.
//
// **키에 렌더 버전을 넣지 않는다** — 원본 pbf 는 우리 렌더러 버전과 무관하다. 렌더러를 고쳤다고
// 원본을 다시 받을 이유가 없다(렌더 결과 캐시는 vector-tile-render.js 가 따로 관리한다).
// 오리진도 넣지 않는다 — 8443/8080 래치가 바뀌어도 같은 데이터다(코어 fetchTileBuffer 와 같은 규칙).
//
// iyeti78_260928 **데이터 버전은 넣어야 한다 — 빠뜨렸던 축이다.**
// 위 문장은 "렌더러가 바뀌어도 원본은 그대로"라는 뜻이었는데 **원본 자체가 갱신되는 경우**를
// 생각하지 않았다. 서버 데이터가 바뀌어도 키가 같아 클라이언트는 **TTL(7일) 동안 옛 타일**을 쓴다.
// 강력 새로고침(Ctrl+Shift+R)은 HTTP 캐시만 무시하고 Cache API 는 안 건드려 더 안 보인다 —
// 실측: 새로고침을 반복해도 vtile-pbf-v1 166건 / vtile-render-v5 169건이 그대로 남아 있었다.
// 배포 서버의 overlay.js 에 손으로 `?v=260928kr2` 가 붙어 있던 것이 이 구멍을 막던 임시 조치다
// (저장소 어느 브랜치에도 없었다 — 배포본만 고쳐져 있었다). 그것을 코드로 끌어온다.
//
// **서버 데이터를 갱신하면 이 값을 올린다.** 캐시 키와 요청 URL 에 함께 들어가므로 전 클라이언트가
// 다음 방문에 새로 받는다. 서버는 이 쿼리를 무시한다(실측: `?v=` 유무로 응답 md5 동일).
export const TILE_DATA_VER = "260928kr2";
export const PBF_QUERY = "?v=" + TILE_DATA_VER;		// 요청 URL 에 붙이는 캐시버스터

export const PBF_CACHE = "vtile-pbf-v1";
const PBF_CACHE_MAX = 800;			// z14 pbf 가 100~300KB 라 대략 80~240MB. 장수로 세는 이유는 아래 prune 참고
const PBF_TTL_MS = 7 * 24 * 3600 * 1000;	// 7일 — deploy/Caddyfile 의 pbf max-age 와 같은 값으로 맞춘다
const STAMP = "x-cached-at";		// 저장 시각. Cache API 에 만료 개념이 없어 헤더로 직접 든다

// ns(네임스페이스, 기본 없음) — 2026-09-30 GBA 건물 소스 추가. 같은 z/x/y 라도 소스가 다르면
// 완전히 다른 내용이라(v3 "building" vs GBA "buildings") **키가 같으면 서로 덮어쓴다**.
// 기존 호출자(렌더 워커·SW, poi/place/road)는 ns 를 안 넘겨 예전과 똑같은 키를 그대로 쓴다.
export function pbfCacheKey(z, x, y, ns) {
	return "/__pbf__/" + TILE_DATA_VER + (ns ? "/" + ns : "") + "/" + z + "/" + x + "/" + y;
}

export async function pbfCacheGet(z, x, y, ns) {
	try {
		const c = await caches.open(PBF_CACHE);
		const key = pbfCacheKey(z, x, y, ns);
		const hit = await c.match(key);
		if (!hit) { return null; }
		// 만료된 것은 **지우고 없는 셈 친다** — 그대로 두면 다음 조회에서 또 만료 판정만 반복한다.
		const at = Number(hit.headers.get(STAMP) || 0);
		if (!isFinite(at) || Date.now() - at > PBF_TTL_MS) { c.delete(key); return null; }
		return await hit.arrayBuffer();
	} catch (e) { return null; }	// Cache API 불가 환경(사생활 모드 등)이면 캐시 없이 진행
}

let puts = 0;
export async function pbfCachePut(z, x, y, buf, ns) {
	if (buf == null || buf.byteLength === 0) { return; }	// 빈 응답을 박아 두면 영구 구멍이 된다
	try {
		const c = await caches.open(PBF_CACHE);
		const key = pbfCacheKey(z, x, y, ns);
		if (await c.match(key)) { return; }		// 워커 여럿이 동시에 받을 수 있다 — 넣기 직전 한 번 더 본다
		await c.put(key, new Response(buf, {
			headers: { "Content-Type": "application/x-protobuf", [STAMP]: String(Date.now()) },
		}));
		// Cache API 에 LRU 도 용량 조회도 없다. keys() 가 삽입 순서를 유지하므로(Chromium)
		// 앞에서부터 지운다 — 즉 **LRU 가 아니라 FIFO** 다. 원본 타일은 재방문 패턴이 지역
		// 단위라 FIFO 로도 충분하고, 정확한 LRU 를 만들려면 매 조회마다 재삽입(=쓰기)이 필요해
		// 오히려 비싸다. 매번 세는 것도 비싸서 64회마다 한 번만 본다.
		if ((++puts & 63) === 0) {
			const keys = await c.keys();
			if (keys.length > PBF_CACHE_MAX) {
				for (const k of keys.slice(0, keys.length - PBF_CACHE_MAX)) { c.delete(k); }
			}
		}
	} catch (e) {}
}
