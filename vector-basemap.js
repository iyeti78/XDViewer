// OSM 벡터 배경지도 — TileServer-GL의 벡터타일(pbf)을 받아 워커에서 실시간으로 그려 지구본에 입힌다.
//
// 구조(샌드박스에서 옮겨 옴):
//   엔진 WMTS ── 가짜 URL `./vtile/{z}/{x}/{y}.png` 요청
//        └→ 서비스워커(vector-tile-sw.js)가 가로채 렌더 워커(vector-tile-worker.js)에 넘기고,
//           워커가 pbf를 받아 스타일대로 캔버스에 그려 PNG로 돌려준다(공유 코어 vector-tile-render.js).
//   pbf는 앱의 로컬 서버(/__xdpbf__)를 거쳐 받는다 — 타일 서버가 Origin 붙은 요청에 403을 주기 때문.
//
// 서비스워커는 보안 컨텍스트에서만 동작한다. 앱을 `http://127.0.0.1`로 띄우는 이유 중 하나다
// (file:// 에서는 등록 자체가 안 된다).
(function () {
    // 샌드박스와 같은 스타일 목록(style/*.json). 라벨 테마는 POI 오버레이를 옮길 때 쓴다.
    const STYLE_LIST = [
        { id: 'qwant', name: 'OSM Basic', url: './style/style-qwant.json', label: 'dark' },
        { id: 'gray', name: '그레이', url: './style/style-gray.json', label: 'dark' },
        { id: 'terrain', name: 'Stamen Terrain', url: './style/style-stamen-terrain.json', label: 'dark' },
        { id: 'cycle', name: '자전거', url: './style/style-cycle.json', label: 'dark' },
        { id: 'transit', name: '대중교통', url: './style/style-transit.json', label: 'dark' },
        { id: 'hiking', name: '하이킹', url: './style/style-hiking.json', label: 'dark' },
        { id: 'osmbright', name: 'OSM Bright', url: './style/style-osm-bright.json', label: 'dark' },
        { id: 'positron', name: 'Positron', url: './style/style-positron.json', label: 'dark' },
        { id: 'dark', name: 'Dark Matter', url: './style/style-dark-matter.json', label: 'night' },
        { id: 'klokantech', name: 'Klokantech', url: './style/style-klokantech-basic.json', label: 'dark' },
        { id: 'liberty', name: 'OSM Liberty', url: './style/style-osm-liberty.json', label: 'dark' },
        { id: 'fiord', name: 'Fiord Color', url: './style/style-fiord-color.json', label: 'night' },
        { id: 'toner', name: 'Toner', url: './style/style-toner.json', label: 'mono' }
    ];
    const POOL_SIZE = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 2));

    let workers = [];
    let swReady = null;          // 서비스워커 등록 Promise
    let currentStyle = null;     // 적용한 스타일 객체
    let currentStyleUrl = null;
    let hillshadeOn = true;      // 지형 음영 — 벡터 배경지도에서는 기본으로 켠다

    /** 서비스워커 등록(한 번만). 제어권을 잡을 때까지 기다린다. */
    function ensureServiceWorker() {
        if (swReady) return swReady;
        if (!navigator.serviceWorker) {
            swReady = Promise.reject(new Error('이 환경에서는 서비스워커를 쓸 수 없습니다'));
            return swReady;
        }
        // 이미 설치돼 있어도 새로고침 직후에는 제어를 못 잡은 상태로 오는 경우가 있다(실측) →
        // controllerchange 를 기다리고, 그래도 없으면 claim 을 한 번 더 요청한다.
        swReady = navigator.serviceWorker.register('./vector-tile-sw.js', { type: 'module', updateViaCache: 'none' })
            .then((reg) => new Promise((resolve, reject) => {
                if (navigator.serviceWorker.controller) return resolve();
                navigator.serviceWorker.addEventListener('controllerchange', () => resolve());
                navigator.serviceWorker.ready.then(() => {
                    try { if (reg.active) reg.active.postMessage({ type: 'claim' }); } catch (e) { /* 무시 */ }
                });
                setTimeout(() => (navigator.serviceWorker.controller ? resolve() : reject(new Error('서비스워커가 제어를 잡지 못했습니다'))), 12000);
            }));
        return swReady;
    }

    /** 렌더 워커 풀을 만들고 서비스워커와 직통 포트를 맺는다 */
    function ensurePool() {
        if (workers.length === 0) {
            for (let i = 0; i < POOL_SIZE; i++) {
                try { workers.push(new Worker('./vector-tile-worker.js', { type: 'module' })); }
                catch (e) { console.error('[vtile] 렌더 워커 생성 실패:', e.message); break; }
            }
            console.log(`[vtile] 렌더 워커 ${workers.length}개`);
        }
        const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
        if (!sw) return;
        // 옛 포트를 먼저 버리게 한다 — 죽은 포트가 쌓이면 라운드로빈이 그걸 골라 타일이 멈춘다.
        sw.postMessage({ type: 'render-ports-reset' });
        sw.postMessage({ type: 'hillshade', on: hillshadeOn });
        for (const w of workers) {
            if (currentStyle) w.postMessage({ type: 'style', style: currentStyle });
            w.postMessage({ type: 'hillshade', on: hillshadeOn });
            const ch = new MessageChannel();
            w.postMessage({ type: 'port' }, [ch.port1]);
            sw.postMessage({ type: 'render-port' }, [ch.port2]);
        }
    }

    /** 스타일 JSON을 받아 서비스워커와 워커 모두에 알린다 */
    async function applyStyle(url) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`스타일을 불러오지 못했습니다(HTTP ${res.status})`);
        currentStyle = await res.json();
        currentStyleUrl = url;
        const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
        if (sw) sw.postMessage({ type: 'style', style: currentStyle });
        for (const w of workers) w.postMessage({ type: 'style', style: currentStyle });
    }

    window.VectorBasemap = {
        styles: STYLE_LIST,
        get styleUrl() { return currentStyleUrl; },

        /** 벡터 배경지도 준비(서비스워커 + 워커 풀 + 스타일). 성공하면 타일 URL 템플릿을 돌려준다. */
        async enable(styleUrl) {
            await ensureServiceWorker();
            ensurePool();
            await applyStyle(styleUrl || (STYLE_LIST[0] && STYLE_LIST[0].url));
            // 서비스워커가 다시 깨어나면 상태를 잃는다 → 요청해 오면 다시 보내 준다.
            navigator.serviceWorker.addEventListener('message', (e) => {
                if (e.data && e.data.type === 'need-state') {
                    if (currentStyle) navigator.serviceWorker.controller.postMessage({ type: 'style', style: currentStyle });
                    ensurePool();
                }
            });
            return './vtile/{z}/{x}/{y}.png';
        },

        /** 스타일만 교체(배경지도는 그대로) */
        async setStyle(styleUrl) { await applyStyle(styleUrl); },

        /** 지형 음영 켜기/끄기 — DEM을 타일마다 받아 음영을 곱한다(레벨 13까지 데이터가 있다) */
        setHillshade(on) {
            hillshadeOn = !!on;
            const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
            if (sw) sw.postMessage({ type: 'hillshade', on: hillshadeOn });
            for (const w of workers) w.postMessage({ type: 'hillshade', on: hillshadeOn });
        },
        get hillshade() { return hillshadeOn; },

        /** 벡터 배경지도를 끌 때 — 렌더 워커를 회수한다(서비스워커는 남겨 둔다) */
        disable() {
            for (const w of workers) { try { w.terminate(); } catch (e) { /* 무시 */ } }
            workers = [];
        }
    };
})();
