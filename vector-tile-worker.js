// 벡터타일 렌더 워커 (전용 워커, 모듈) — 배선만 있는 얇은 셸.
// 렌더 본체는 vector-tile-render.js(공유 코어)에 있고, 여기는 메시지 처리뿐이다.
//
// **왜 페이지가 이 워커를 소유하는가.** 렌더가 필요한 쪽은 서비스워커(vector-tile-sw.js)인데,
// `ServiceWorkerGlobalScope` 에는 `Worker` 생성자가 없어 SW가 스스로 워커를 만들 수 없다
// (만들려고 하면 스크립트 평가 단계에서 ReferenceError 로 죽어 SW 설치조차 안 된다 — 그 사고 기록이
// vector-tile-sw.js 상단에 있다). 대신 **SW도 MessagePort 는 가질 수 있다.**
// 그래서 페이지가 워커를 띄우고 MessageChannel 을 만들어 한쪽 포트는 워커에게, 다른 쪽은 SW에게 준다.
// 그 뒤로 SW와 워커는 페이지를 거치지 않고 직접 주고받는다(타일당 왕복 1회, 메인 스레드 부담 없음).
//
//   페이지: new Worker() ×N + MessageChannel ×N
//           port1 -> 워커(이 파일),  port2 -> SW
//   타일:   SW --{render z,x,y}--> 워커 --{blob}--> SW
//
// 스타일은 워커를 소유한 페이지가 직접 보낸다(sendVectorState). 페이지가 아직 아무 스타일도
// 안 골랐으면 코어가 기본 style 을 스스로 읽는다(styleReady) — 초기 화면이 비지 않는다.

import { styleReady, applyStyle, setDrawBuildings, setMaxPathVerts, renderTile, setHillshade,
	tileSource, fetchTileBuffer, setPbfOrigin, cacheStats, setTileSize,
	// iyeti78_260922 렌더 결과 영속 캐시 — **이 워커가 기본 경로다**(index.html 의 XHR 훅이 /vtile/ 를
	// 여기로 직결시켜 서비스워커를 지나지 않는다). 그래서 SW 에만 있던 캐시가 한 번도 안 쓰였다.
	renderCacheGet, renderCachePut } from "./vector-tile-render.js";

// 페이지 -> 워커 : port(SW와 이을 포트) / style / buildings / maxpath(계측용)
// SW    -> 워커 : render   (위에서 받은 포트를 통해)

let swPort = null;

self.addEventListener("message", (e) => {
	let m = e.data || {};
	if (m.type === "port") {
		// SW가 재시작하거나 페이지가 새로고침되면 페이지가 새 채널을 만들어 다시 준다 — 옛 포트는 버린다.
		if (swPort) { try { swPort.close(); } catch (err) {} }
		swPort = e.ports[0];
		swPort.onmessage = onRenderRequest;
	} else if (m.type === "style") {
		applyStyle(m.style);
	} else if (m.type === "buildings") {
		setDrawBuildings(m.draw);
	} else if (m.type === "hillshade") {
		setHillshade(m.on, m.strength);		// DEM 음영기복(코어 주석 참고)
	} else if (m.type === "pbf-origin") {
		setPbfOrigin(m.origin);		// 페이지 부팅 프로브가 확정한 오리진 — 실패 선행 없이 바로 그쪽으로
	} else if (m.type === "__stats") {
		self.postMessage({ type: "__stats-done", stats: cacheStats() });
	} else if (m.type === "__dbg") {
		self.__HS_DEBUG = true;			// 음영 계측 로그(개발용) — 페이지에서 켤 때만 찍힌다
	} else if (m.type === "maxpath") {
		setMaxPathVerts(m.n);			// ?maxpath=N (계측용)
	} else if (m.type === "render-direct") {
		// **XHR 직결 경로(2026-08-28)** — 페이지의 XHR 훅이 /vtile/ 요청을 네트워크에 태우지 않고
		// 여기로 바로 보낸다(가짜 URL 이 DevTools Network 에 찍히지 않게). SW 경로와 달리 pbf 도
		// 이 워커가 직접 받는다(fetchTileBuffer — SW 와 같은 공유 구현). 응답은 인코딩된 타일
		// 바이트(ArrayBuffer, 전송이전)로 돌려주고, 실패면 buf:null(페이지가 기존 네트워크로 폴백).
		onRenderDirect(m);
	}
});

// SW 가 요청마다 실어 보내는 플래그를 그리기 직전에 반영한다(캐시 키와 내용을 일치시키는 장치 —
// vector-tile-sw.js 의 renderViaWorker 주석 참고). 바뀔 때만 건드린다.
let lastHs = null, lastBld = null;

async function onRenderDirect(m) {
	try {
		if (typeof m.hs === "boolean" && m.hs !== lastHs) { lastHs = m.hs; setHillshade(m.hs); }
		if (typeof m.bld === "boolean" && m.bld !== lastBld) { lastBld = m.bld; setDrawBuildings(m.bld); }
		// 타일 해상도도 요청마다 실려 온다(hs/bld 와 같은 이유 — SW 플래그와 워커 상태가 어긋나면
		// 잘못된 내용이 그 캐시 키에 영구히 박힌다)
		if (m.ts === 256 || m.ts === 512) { setTileSize(m.ts); }
		await styleReady;		// 캐시 키의 스타일 성분이 확정된 뒤라야 조회가 맞는다
		// **캐시 먼저.** 맞으면 pbf 다운로드·파싱·드로우·인코딩을 통째로 건너뛴다 —
		// 저사양에서 가장 비싼 구간이고, 재방문에서는 이 한 줄이 화면 전체를 대신한다.
		let hit = await renderCacheGet(m.z, m.x, m.y);
		if (hit != null) {
			let hb = await hit.arrayBuffer();
			self.postMessage({ type: "render-direct-done", id: m.id, buf: hb, mime: hit.headers.get("Content-Type") || "" }, [hb]);
			return;
		}
		let buf = await fetchTileBuffer(tileSource(m.z, m.x, m.y));
		let blob = await renderTile(m.z, m.x, m.y, buf);
		// **실데이터로 구운 것만 캐시한다** — pbf 가 비면(일시 실패) 배경색 타일이 눌러앉는다.
		// 저장은 기다리지 않는다(응답을 늦추지 않게).
		if (buf) { renderCachePut(m.z, m.x, m.y, blob); }
		let ab = await blob.arrayBuffer();
		self.postMessage({ type: "render-direct-done", id: m.id, buf: ab, mime: blob.type || "" }, [ab]);
	} catch (err) {
		self.postMessage({ type: "render-direct-done", id: m.id, buf: null });
	}
}

async function onRenderRequest(e) {
	let m = e.data || {};
	if (m.type !== "render") { return; }
	let port = swPort;
	try {
		if (typeof m.hs === "boolean" && m.hs !== lastHs) { lastHs = m.hs; setHillshade(m.hs); }
		if (typeof m.bld === "boolean" && m.bld !== lastBld) { lastBld = m.bld; setDrawBuildings(m.bld); }
		// 타일 해상도도 요청마다 실려 온다(hs/bld 와 같은 이유 — SW 플래그와 워커 상태가 어긋나면
		// 잘못된 내용이 그 캐시 키에 영구히 박힌다)
		if (m.ts === 256 || m.ts === 512) { setTileSize(m.ts); }
		await styleReady;
		let blob = await renderTile(m.z, m.x, m.y, m.buf);
		port.postMessage({ type: "rendered", id: m.id, blob: blob });
	} catch (err) {
		// SW가 폴백으로 직접 그릴 수 있도록 실패를 알린다(응답을 안 보내면 타임아웃까지 기다린다).
		port.postMessage({ type: "rendered", id: m.id, error: String(err && err.message || err) });
	}
}
