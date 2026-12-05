/**
 * bandersnatch.js  —  v2.1
 * Bandersnatch Interactive Choice Plugin for Jellyfin
 *
 * Full Netflix-faithful state engine & timeline:
 *  - All 250 segments & 174 choice moments (story, SS and S replay/postplay, 6A/6B phone keypad)
 *  - Evaluates all 62 persistent state variables (p_*), 241 preconditions, 111 segmentGroups, 108 playbackImpressions
 *  - Honors immediate vs non-immediate transitions and multi-moment / in-segment choices (2B, 2Bp1, 2Bt1, 7D)
 *  - Custom interactive timeline with history, choice marks, virtual elapsed time, and multi-step drag undo
 *  - Restores exact stateSnapshots on undo so branches never get stuck on stale flags
 *  - Seek forward/backward crossing guards + race-condition lock + ambiguous-resume detection
 */

(function () {
    'use strict';

    // ================================================================
    // CONSTANTS
    // ================================================================

    const API            = '/BandersnatchChoice';
    const TITLE_KEY      = 'bandersnatch';
    const DURATION_MS    = 18_734_000;          // expected full-cut length
    const DURATION_TOL   = 1_800_000;           // ±30 min tolerance
    const MIN_SEEK_DELTA = 2;                   // seconds — ignore micro-seeks inside same segment

    // ================================================================
    // STATE
    // ================================================================

    let pluginConfig  = {
        enabled: true,
        leadInSeconds: 10,
        autoDetect: true,
        manualItemId: null,
        selectedItemIds: [],
        excludedItemIds: [],
        useExplicitSelection: false
    };
    let metadata      = null;
    let isActive      = false;
    let currentItemId = null;
    let video         = null;
    let videoAppearedAt = 0;

    // Seek tracking
    let previousTime   = 0;
    let isSeeking      = false;
    let seekStartTime  = 0;
    let pluginSeeking  = false;   // suppress seek detection on plugin-driven seeks

    // Choice / moment state
    let activeMoment      = null; // { segId, momentIdx, ...moment }
    let highlightedIndex  = 0;
    let phoneDigits       = [];
    let phoneChoiceIdx    = null; // resolved option index once 5 digits entered

    // Per-segment-visit tracking (cleared on transition / undo / restart)
    let appliedImpressions = new Set();
    let completedMoments   = new Set();

    // Segment & state-machine tracking
    let currentSegmentId  = null;
    let stateFlags        = {};
    let currentEntryState = {};
    /**
     * @type {Array<{
     *   segmentId: string,
     *   startMs: number,
     *   endMs: number,
     *   choiceMade: string|null,
     *   appearMs: number|null,
     *   entryState: Object,
     *   beforeChoiceState: Object
     * }>}
     */
    let segmentHistory    = [];
    let isTransitioning   = false;
    let transitionTimer   = null;
    let isShowingPrompt   = false;
    let promptTimer       = null;

    // DOM references
    let choiceOverlayEl     = null;
    let choiceButtonsEl     = null;
    let countdownBarEl      = null;
    let seekPromptEl        = null;
    let ambiguousPromptEl   = null;
    let timelineContainerEl = null;

    let domObserver      = null;
    let controlsObserver = null;
    let styleInjected    = false;
    let appearanceToken  = 0;
    let lastVideoSrc     = '';
    let lastRouteItemId  = null;

    // ================================================================
    // ENTRY POINT
    // ================================================================

    function captureRouteItemId() {
        const m = (window.location.hash + window.location.search)
            .match(/[?&#]id=([a-f0-9-]{32,36})/i);
        if (m) lastRouteItemId = normalizeId(m[1]);
    }

    function init() {
        console.log('[Bandersnatch] Plugin v2.1.2 loaded — watching for video.');
        captureRouteItemId();
        window.addEventListener?.('hashchange', captureRouteItemId);
        window.addEventListener?.('popstate', captureRouteItemId);
        domObserver = new MutationObserver(onDOMChange);
        domObserver.observe(document.body, { childList: true, subtree: true });
        document.addEventListener('fullscreenchange', mountOverlaysToHost);
        document.addEventListener('webkitfullscreenchange', mountOverlaysToHost);
        onDOMChange();
    }

    // ================================================================
    // VIDEO DETECTION
    // ================================================================

    function onDOMChange() {
        const el = document.querySelector('video');
        if (el && el !== video) {
            onVideoAppeared(el);
        } else if (el && el === video) {
            const curSrc = el.currentSrc || el.src || '';
            if (curSrc && lastVideoSrc && curSrc !== lastVideoSrc) {
                console.log('[Bandersnatch] Video src changed — re-detecting fresh movie session.');
                onVideoRemoved();
                onVideoAppeared(el);
            }
        } else if (!el && video) {
            onVideoRemoved();
        }
    }

    async function onVideoAppeared(videoEl) {
        const myToken = ++appearanceToken;
        video = videoEl;
        lastVideoSrc = videoEl.currentSrc || videoEl.src || '';
        videoAppearedAt = Date.now();
        console.log('[Bandersnatch] Video element found — resolving item ID.');

        let itemId = null;
        for (let i = 0; i < 16; i++) {
            itemId = await resolveCurrentItemId(videoEl);
            if (itemId) break;
            await sleep(500);
            if (myToken !== appearanceToken || video !== videoEl) return;
        }
        if (!itemId) { console.warn('[Bandersnatch] Item ID unresolved — giving up.'); return; }

        pluginConfig = await fetchPluginConfig();
        if (myToken !== appearanceToken || video !== videoEl) return;
        if (!pluginConfig.enabled) { console.log('[Bandersnatch] Disabled in settings.'); return; }

        const item = await fetchItemDetails(itemId);
        if (myToken !== appearanceToken || video !== videoEl) return;
        if (!item || !isBandersnatch(item)) {
            console.log('[Bandersnatch] Not Bandersnatch — skipping.');
            return;
        }

        console.log('[Bandersnatch] Bandersnatch detected — activating interactive mode.');
        currentItemId = itemId;
        lastVideoSrc = videoEl.currentSrc || videoEl.src || lastVideoSrc;

        metadata = await fetchMetadata();
        if (myToken !== appearanceToken || video !== videoEl) return;
        if (!metadata || !metadata.segments) { console.error('[Bandersnatch] Metadata load failed.'); return; }

        await loadSessionState();
        if (myToken !== appearanceToken || video !== videoEl) return;
        createOverlays();
        attachVideoListeners();
        startControlsObserver();

        isActive = true;
        verifyInitialPlaybackPosition();
        console.log('[Bandersnatch] Active. Segment:', currentSegmentId);
    }

    function onVideoRemoved() {
        console.log('[Bandersnatch] Video removed — deactivating.');
        appearanceToken++;
        isActive = false;
        isSeeking = false;
        pluginSeeking = false;
        isTransitioning = false;
        isShowingPrompt = false;
        clearTimeout(transitionTimer);
        clearInterval(promptTimer);
        transitionTimer = null;
        promptTimer = null;

        document.removeEventListener('keydown', onChoiceKeyDown, true);
        if (video) {
            video.removeEventListener('timeupdate',     onTimeUpdate);
            video.removeEventListener('seeking',        onSeeking);
            video.removeEventListener('seeked',         onSeeked);
            video.removeEventListener('loadedmetadata', onLoadedMetadata);
            video.removeEventListener('emptied',        onVideoEmptied);
        }

        video = null;
        lastVideoSrc = '';
        currentItemId = null;
        metadata = null;
        activeMoment = null;
        currentSegmentId = null;
        segmentHistory = [];
        stateFlags = {};
        currentEntryState = {};
        appliedImpressions.clear();
        completedMoments.clear();
        controlsObserver?.disconnect();
        removeOverlays();
    }

    // ================================================================
    // ITEM DETECTION
    // ================================================================

    async function resolveCurrentItemId(videoEl) {
        const src = videoEl?.currentSrc || videoEl?.src || videoEl?.querySelector?.('source')?.src || '';
        if (src && !src.startsWith('blob:')) {
            const m = src.match(/\/Videos\/([a-f0-9-]{8,})\//i);
            if (m) return normalizeId(m[1]);
        }
        captureRouteItemId();
        const hashId = (window.location.hash + window.location.search)
            .match(/[?&#]id=([a-f0-9-]{32,36})/i)?.[1];
        if (hashId) return normalizeId(hashId);

        const uid = (() => {
            try { return window.ApiClient?.getCurrentUserId?.() ?? null; } catch { return null; }
        })();
        const pickSessionItem = sessions => {
            if (!Array.isArray(sessions)) return null;
            if (uid) {
                const own = sessions.find(s => normalizeId(s.UserId) === normalizeId(uid) && s.NowPlayingItem?.Id);
                if (own) return own.NowPlayingItem.Id;
            }
            return sessions.find(s => s.NowPlayingItem?.Id)?.NowPlayingItem?.Id ?? null;
        };

        try {
            if (window.ApiClient?.getSessions) {
                const sessions = await window.ApiClient.getSessions();
                const found = pickSessionItem(sessions);
                if (found) return found;
            }
        } catch { /* no getSessions */ }
        try {
            const headers = {};
            const tok = getAuthToken();
            if (tok) headers['X-Emby-Authorization'] = `MediaBrowser Token="${tok}", Client="BandersnatchChoice"`;
            const r = await fetch(apiUrl('/Sessions'), { headers });
            if (r.ok) {
                const found = pickSessionItem(await r.json());
                if (found) return found;
            }
        } catch { /* network */ }
        if (lastRouteItemId) return lastRouteItemId;
        return null;
    }

    function normalizeId(id) {
        return (id ?? '').replace(/-/g, '').toLowerCase();
    }

    function isBandersnatch(item) {
        const itemId = normalizeId(item.Id);
        if (itemId && pluginConfig.manualItemId && itemId === normalizeId(pluginConfig.manualItemId)) return true;
        if (itemId && Array.isArray(pluginConfig.selectedItemIds) &&
            pluginConfig.selectedItemIds.some(id => normalizeId(id) === itemId)) return true;
        if (itemId && Array.isArray(pluginConfig.excludedItemIds) &&
            pluginConfig.excludedItemIds.some(id => normalizeId(id) === itemId)) return false;
        if (pluginConfig.useExplicitSelection) return false;
        if (!pluginConfig.autoDetect) return false;
        const text = `${item.Name ?? ''} ${item.OriginalTitle ?? ''} ${item.Path ?? ''}`.toLowerCase();
        const titleOk = text.includes(TITLE_KEY);
        const durMs   = (item.RunTimeTicks ?? 0) / 10_000;
        const exactDurOk = durMs > 0 && Math.abs(durMs - DURATION_MS) <= 180_000;
        const durOk   = durMs === 0 || Math.abs(durMs - DURATION_MS) < DURATION_TOL;
        return (titleOk && durOk) || exactDurOk;
    }

    // ================================================================
    // API CALLS
    // ================================================================

    function apiUrl(path) {
        const clean = path.startsWith('/') ? path.slice(1) : path;
        try {
            if (window.ApiClient?.getUrl) return window.ApiClient.getUrl(clean);
        } catch { /* ignore */ }
        return path;
    }

    async function fetchPluginConfig() {
        try {
            const r = await fetch(apiUrl(`${API}/Config?t=${Date.now()}`), { cache: 'no-store' });
            return r.ok ? r.json() : {};
        } catch { return {}; }
    }
    async function fetchMetadata() {
        try {
            const r = await fetch(apiUrl(`${API}/Metadata?t=${Date.now()}`), { cache: 'no-store' });
            return r.ok ? r.json() : null;
        } catch { return null; }
    }
    async function fetchItemDetails(id) {
        try {
            if (window.ApiClient?.getItem && window.ApiClient?.getCurrentUserId) {
                const uid = window.ApiClient.getCurrentUserId();
                if (uid) {
                    const item = await window.ApiClient.getItem(uid, id);
                    if (item) return item;
                }
            }
        } catch { /* fall back to direct REST fetch */ }
        try {
            const tok = getAuthToken();
            const h = tok ? { 'X-Emby-Authorization': `MediaBrowser Token="${tok}", Client="BandersnatchChoice"` } : {};
            const r = await fetch(apiUrl(`/Items/${id}`), { headers: h });
            return r.ok ? r.json() : null;
        } catch { return null; }
    }
    function getAuthToken() {
        try { if (window.ApiClient?.accessToken?.()) return window.ApiClient.accessToken(); } catch { }
        try {
            const raw = localStorage.getItem('jellyfin_credentials');
            return raw ? (JSON.parse(raw)?.Servers?.[0]?.AccessToken ?? null) : null;
        } catch { return null; }
    }

    function getCurrentUserId() {
        try {
            const uid = window.ApiClient?.getCurrentUserId?.();
            if (uid) return normalizeId(uid);
        } catch { /* ignore */ }
        try {
            const raw = localStorage.getItem('jellyfin_credentials');
            const uid = raw ? JSON.parse(raw)?.Servers?.[0]?.UserId : null;
            if (uid) return normalizeId(uid);
        } catch { /* ignore */ }
        return null;
    }

    function authHeaders(extra = {}) {
        const headers = { ...extra };
        const tok = getAuthToken();
        if (tok) headers['X-Emby-Authorization'] = `MediaBrowser Token="${tok}", Client="BandersnatchChoice"`;
        return headers;
    }

    // ================================================================
    // SESSION STATE & PRECONDITION EVALUATOR (PER-JELLYFIN-USER)
    // ================================================================

    function stateKey() {
        const uid = getCurrentUserId() || 'anon';
        return `bc_state_v2_${uid}_${currentItemId}`;
    }

    function cloneState(obj) {
        return JSON.parse(JSON.stringify(obj || {}));
    }

    function initialStateSnapshot() {
        return cloneState(metadata?.initialState ?? {});
    }

    function applyLoadedState(p) {
        if (!p || !p.currentSegmentId || !Array.isArray(p.segmentHistory) || !metadata.segments[p.currentSegmentId]) {
            return false;
        }
        currentSegmentId  = p.currentSegmentId;
        segmentHistory    = p.segmentHistory;
        stateFlags        = { ...initialStateSnapshot(), ...(p.stateFlags ?? {}) };
        currentEntryState = cloneState(p.currentEntryState ?? stateFlags);
        appliedImpressions.clear();
        completedMoments.clear();
        return true;
    }

    async function loadSessionState() {
        const uid = getCurrentUserId();
        // 1. Prefer server-side per-user Jellyfin progress (cross-device & isolated per user)
        if (uid && getAuthToken()) {
            try {
                const qs = new URLSearchParams({ itemId: currentItemId, userId: uid, t: String(Date.now()) });
                const r = await fetch(apiUrl(`${API}/Progress?${qs.toString()}`), {
                    headers: authHeaders(),
                    cache: 'no-store'
                });
                if (r.ok) {
                    const data = await r.json();
                    if (data?.found && applyLoadedState(data.state)) {
                        try { localStorage.setItem(stateKey(), JSON.stringify(data.state)); } catch { /* ignore */ }
                        console.log('[Bandersnatch] User session resumed from Jellyfin server at', currentSegmentId);
                        buildTimeline();
                        return;
                    }
                }
            } catch { /* offline / fallback to user-scoped localStorage */ }
        }

        // 2. Fallback: user-scoped browser localStorage
        try {
            const stored = localStorage.getItem(stateKey());
            if (stored && applyLoadedState(JSON.parse(stored))) {
                console.log('[Bandersnatch] User session resumed from localStorage at', currentSegmentId);
                buildTimeline();
                return;
            }
        } catch { /* ignore */ }

        resetToStart();
    }

    function saveSessionState() {
        const payload = {
            currentSegmentId,
            segmentHistory,
            stateFlags,
            currentEntryState
        };

        try {
            localStorage.setItem(stateKey(), JSON.stringify(payload));
        } catch { /* ignore */ }

        const uid = getCurrentUserId();
        if (uid && getAuthToken()) {
            const qs = new URLSearchParams({ itemId: currentItemId, userId: uid });
            try {
                fetch(apiUrl(`${API}/Progress?${qs.toString()}`), {
                    method: 'POST',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify(payload),
                    keepalive: true
                }).catch(() => { /* ignore network errors during unload */ });
            } catch { /* ignore */ }
        }
    }

    function resetToStart() {
        currentSegmentId  = metadata?.initialSegment || '1A';
        segmentHistory    = [];
        stateFlags        = initialStateSnapshot();
        currentEntryState = cloneState(stateFlags);
        appliedImpressions.clear();
        completedMoments.clear();
        saveSessionState();
        buildTimeline();
        console.log('[Bandersnatch] Session reset to start.');
    }

    function isTimeInsideSegment(timeSec, segId, toleranceSec = 3) {
        const seg = metadata?.segments?.[segId];
        if (!seg) return false;
        const ms = timeSec * 1000;
        const tol = toleranceSec * 1000;
        return ms >= seg.startMs - tol && ms <= seg.endMs + tol;
    }

    function verifyInitialPlaybackPosition() {
        if (!video || !currentSegmentId) return;
        const cur = video.currentTime;
        const initSeg = metadata?.initialSegment || '1A';
        // Fresh start near 0:00 -> reset stale history/flags for a clean new playthrough
        if (cur < 5 && (segmentHistory.length > 0 || currentSegmentId !== initSeg || completedMoments.size > 0 || appliedImpressions.size > 0)) {
            console.log('[Bandersnatch] Fresh movie session detected at start — resetting to', initSeg);
            resetToStart();
            return;
        }
        // Resumed mid-file outside tracked segment (e.g. different device / cleared storage / Jellyfin resume)
        if (cur >= 5 && !isTimeInsideSegment(cur, currentSegmentId, 3)) {
            showAmbiguousPrompt();
        }
    }

    /** Evaluates an inner AST expression node (where strings are literal values, not precondition names) */
    function evalAst(node, state) {
        if (node === null || node === undefined) return true;
        if (typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node;
        if (!Array.isArray(node)) return true;

        const op = node[0];
        if (op === 'persistentState') return state[node[1]];
        if (op === 'not') return !evalAst(node[1], state);
        if (op === 'and') return node.slice(1).every(c => !!evalAst(c, state));
        if (op === 'or')  return node.slice(1).some(c => !!evalAst(c, state));
        // eslint-disable-next-line eqeqeq
        if (op === 'eql') return evalAst(node[1], state) == evalAst(node[2], state);
        return true;
    }

    /** Evaluates a named precondition (string key) or inline AST precondition */
    function evalCondition(cond, state) {
        if (cond === null || cond === undefined) return true;
        if (typeof cond === 'string') {
            const ref = metadata?.preconditions?.[cond];
            return ref !== undefined ? !!evalAst(ref, state) : false;
        }
        return !!evalAst(cond, state);
    }

    /** Resolves a Netflix segmentGroup dynamically using current stateFlags */
    function resolveSegmentGroup(sgName, state, visited = new Set()) {
        if (!sgName || visited.has(sgName)) return null;
        visited.add(sgName);

        const entries = metadata?.segmentGroups?.[sgName];
        if (!entries) return null;

        for (const item of entries) {
            if (typeof item === 'string') {
                const pc = metadata?.preconditions?.[item];
                if (pc !== undefined && !evalCondition(pc, state)) continue;
                if (metadata.segments[item]) return item;
                continue;
            }
            if (item.precondition && !evalCondition(item.precondition, state)) continue;
            if (item.segmentGroup) {
                const sub = resolveSegmentGroup(item.segmentGroup, state, visited);
                if (sub) return sub;
            } else if (item.segment && metadata.segments[item.segment]) {
                return item.segment;
            }
        }
        return null;
    }

    function applyStateSet(setObj) {
        if (!setObj) return;
        for (const [k, v] of Object.entries(setObj)) {
            stateFlags[k] = v;
        }
    }

    // ================================================================
    // SEGMENT TRACKING & TRANSITIONS
    // ================================================================

    /**
     * Moves playback to a new segment, recording the departing segment in history.
     *
     * @param {string} nextId
     * @param {'choice'|'auto'|'restart'} reason
     * @param {{ choiceMade?: string|null, appearMs?: number|null, beforeChoiceState?: Object }} [meta]
     */
    function transitionToSegment(nextId, reason, meta = {}) {
        if (isTransitioning) return;
        if (!metadata.segments[nextId]) {
            console.warn('[Bandersnatch] Unknown segment:', nextId);
            return;
        }

        isTransitioning = true;
        clearTimeout(transitionTimer);

        if (currentSegmentId) {
            const curSeg = metadata.segments[currentSegmentId];
            segmentHistory.push({
                segmentId:         currentSegmentId,
                startMs:           curSeg?.startMs ?? 0,
                endMs:             curSeg?.endMs   ?? 0,
                choiceMade:        meta.choiceMade ?? null,
                appearMs:          meta.appearMs   ?? null,
                entryState:        cloneState(currentEntryState),
                beforeChoiceState: cloneState(meta.beforeChoiceState ?? currentEntryState)
            });
        }

        currentSegmentId  = nextId;
        currentEntryState = cloneState(stateFlags);
        appliedImpressions.clear();
        completedMoments.clear();

        hideChoiceOverlay();
        pluginSeeking = true;
        video.currentTime = metadata.segments[nextId].startMs / 1000;

        buildTimeline();
        saveSessionState();

        console.log(`[Bandersnatch] → ${nextId} (${reason})`);

        // Fallback clear if browser drops seeked event on buffer edge
        transitionTimer = setTimeout(() => {
            isTransitioning = false;
            pluginSeeking   = false;
        }, 5000);
    }

    /** Evaluates dynamic routing or static defaultNext when a segment reaches its end */
    function resolveNextSegmentAtEnd(segId) {
        const seg = metadata?.segments?.[segId];
        if (!seg) return null;
        if (seg.hasGroup) {
            const resolved = resolveSegmentGroup(segId, stateFlags);
            if (resolved) return resolved;
        }
        return seg.defaultNext ?? null;
    }

    function checkImpressions(currentTimeMs) {
        const seg = metadata?.segments?.[currentSegmentId];
        if (!seg?.impressions?.length) return;

        let changed = false;
        seg.impressions.forEach((imp, idx) => {
            if (appliedImpressions.has(idx)) return;
            if (currentTimeMs >= imp.startMs && currentTimeMs < imp.endMs) {
                appliedImpressions.add(idx);
                if (!imp.precondition || evalCondition(imp.precondition, stateFlags)) {
                    applyStateSet(imp.set);
                    changed = true;
                }
            }
        });
        if (changed) saveSessionState();
    }

    function checkSegmentEnd() {
        if (!currentSegmentId || isTransitioning || activeMoment || isShowingPrompt || isSeeking || pluginSeeking) return;
        const seg = metadata.segments[currentSegmentId];
        if (!seg) return;

        // Do not auto-end while a branching choice moment hasn't elapsed yet
        if (Math.round(video.currentTime * 1000) < seg.endMs - 100) return;

        const nextId = resolveNextSegmentAtEnd(currentSegmentId);
        if (!nextId) return; // Terminal (IDNT) — let video finish naturally

        console.log(`[Bandersnatch] Segment ${currentSegmentId} ended → auto → ${nextId}`);
        transitionToSegment(nextId, 'auto', { choiceMade: null, appearMs: null });
    }

    /**
     * Rewinds playback & choice log back to `targetHistIdx` in `segmentHistory`.
     * Restores exact `beforeChoiceState` so future state flags never leak.
     */
    function undoToHistoryIndex(targetHistIdx) {
        if (targetHistIdx < 0 || targetHistIdx >= segmentHistory.length) {
            resetToStart();
            pluginSeeking = true;
            video.currentTime = 0;
            video.play();
            return;
        }

        const entry      = segmentHistory[targetHistIdx];
        segmentHistory   = segmentHistory.slice(0, targetHistIdx);
        currentSegmentId = entry.segmentId;

        stateFlags        = cloneState(entry.beforeChoiceState ?? entry.entryState ?? initialStateSnapshot());
        currentEntryState = cloneState(entry.entryState ?? stateFlags);
        appliedImpressions.clear();
        completedMoments.clear();

        const targetMs = entry.appearMs ?? entry.startMs;
        hideChoiceOverlay();
        pluginSeeking = true;
        video.currentTime = targetMs / 1000;
        video.play();

        buildTimeline();
        saveSessionState();
        console.log(`[Bandersnatch] Undone to ${currentSegmentId} @ ${targetMs}ms (history len: ${segmentHistory.length})`);
    }

    function findLastChoiceHistoryIndex() {
        for (let i = segmentHistory.length - 1; i >= 0; i--) {
            if (segmentHistory[i].choiceMade !== null) return i;
        }
        return -1;
    }

    /** Returns the final moment in `seg` that branches to another segment (if any) */
    function getBranchingMoment(seg) {
        if (!seg?.moments?.length) return null;
        for (let i = seg.moments.length - 1; i >= 0; i--) {
            const m = seg.moments[i];
            if (m.options?.some(o => o.nextSegmentId || o.sg)) return m;
        }
        return null;
    }

    // ================================================================
    // VIDEO EVENT LISTENERS
    // ================================================================

    function attachVideoListeners() {
        video.addEventListener('timeupdate',     onTimeUpdate);
        video.addEventListener('seeking',        onSeeking);
        video.addEventListener('seeked',         onSeeked);
        video.addEventListener('loadedmetadata', onLoadedMetadata);
        video.addEventListener('emptied',        onVideoEmptied);
    }

    function onLoadedMetadata() {
        if (!video || !isActive) return;
        const curSrc = video.currentSrc || video.src || '';
        if (curSrc && lastVideoSrc && curSrc !== lastVideoSrc) {
            console.log('[Bandersnatch] New video source loaded — resetting for fresh session.');
            const el = video;
            onVideoRemoved();
            onVideoAppeared(el);
            return;
        }
        lastVideoSrc = curSrc || lastVideoSrc;
        verifyInitialPlaybackPosition();
    }

    function onVideoEmptied() {
        if (!video) return;
        const el = video;
        setTimeout(() => {
            if (video === el && !el.currentSrc && !el.src) {
                onVideoRemoved();
            }
        }, 250);
    }

    function onSeeking() {
        isSeeking = true;
        seekStartTime = previousTime;
    }

    function onSeeked() {
        isSeeking = false;

        if (pluginSeeking) {
            pluginSeeking   = false;
            isTransitioning = false;
            clearTimeout(transitionTimer);
            previousTime    = video.currentTime;
            return;
        }

        if (!isActive || isShowingPrompt || !currentSegmentId) return;

        const cur = video.currentTime;
        const seg = metadata.segments[currentSegmentId];
        if (!seg) { showAmbiguousPrompt(); return; }

        // Handle Jellyfin async server-side auto-resume right after player mount
        if (Date.now() - videoAppearedAt < 3000 && seekStartTime < 1 && cur > 5 && !isTimeInsideSegment(cur, currentSegmentId, 3)) {
            showAmbiguousPrompt();
            return;
        }

        const segStartSec   = seg.startMs / 1000;
        const segEndSec     = seg.endMs   / 1000;
        const seekedForward = cur > seekStartTime;
        const delta         = Math.abs(cur - seekStartTime);
        const branchMoment  = getBranchingMoment(seg);

        // 1. Forward seek crossed segment end (or landed in final 200ms over an active choice)
        if (seekedForward && (cur > segEndSec || (branchMoment && cur >= (branchMoment.endMs / 1000) - 0.2))) {
            hideChoiceOverlay();
            const returnTo = branchMoment
                ? branchMoment.appearMs / 1000
                : Math.max(segStartSec, Math.min(seekStartTime, segEndSec - 3));
            showForwardCrossPrompt(returnTo);
            return;
        }

        // 2. Backward seek crossed segment start
        if (!seekedForward && cur < segStartSec) {
            hideChoiceOverlay();
            const lastChoiceIdx = findLastChoiceHistoryIndex();
            showUndoChoicePrompt('seek', lastChoiceIdx, 1);
            return;
        }

        // 3. Seek stayed inside current segment — reset moments whose appearMs is ahead of new cursor
        if (delta >= MIN_SEEK_DELTA || !seekedForward) {
            const curMs = Math.round(cur * 1000);
            seg.moments?.forEach((m, idx) => {
                if (m.appearMs > curMs) completedMoments.delete(idx);
            });
            if (activeMoment && (curMs < activeMoment.appearMs || curMs >= activeMoment.endMs)) {
                hideChoiceOverlay();
            }
            previousTime = cur;
        }
    }

    function onTimeUpdate() {
        if (isSeeking && video && video.seeking === false) {
            isSeeking = false;
        }
        if (!isSeeking) previousTime = video.currentTime;
        if (!isActive)  return;

        updateTimelineFill();
        updateVirtualTime();

        // Guard against race conditions when seeks or transitions are in flight
        if (isSeeking || pluginSeeking || isTransitioning || isShowingPrompt) return;

        const currentTimeMs = Math.round(video.currentTime * 1000);
        checkImpressions(currentTimeMs);
        checkChoiceWindow(currentTimeMs);
        checkSegmentEnd();
    }

    // ================================================================
    // SEEK PROMPTS
    // ================================================================

    /**
     * Forward seek crossed segment end / decision point.
     * 5-second auto-redirect, single button to go back immediately.
     */
    function showForwardCrossPrompt(returnToSec) {
        video.pause();
        isShowingPrompt = true;
        clearInterval(promptTimer);

        const msgEl  = seekPromptEl.querySelector('.bc-seek-prompt__msg');
        const btnPri = seekPromptEl.querySelector('.bc-seek-prompt__btn--primary');
        const btnSec = seekPromptEl.querySelector('.bc-seek-prompt__btn--secondary');

        btnSec.style.display = 'none';

        let cd = 5;
        msgEl.textContent = `You skipped a choice point. Taking you back in ${cd}s…`;

        const doReturn = () => {
            clearInterval(promptTimer);
            promptTimer = null;
            seekPromptEl.style.display = 'none';
            isShowingPrompt = false;
            btnSec.style.display = '';
            pluginSeeking = true;
            video.currentTime = Math.max(0, returnToSec);
            video.play();
        };

        promptTimer = setInterval(() => {
            cd--;
            msgEl.textContent = `You skipped a choice point. Taking you back in ${cd}s…`;
            if (cd <= 0) doReturn();
        }, 1000);

        const newBtn = btnPri.cloneNode(true);
        btnPri.replaceWith(newBtn);
        newBtn.textContent = 'Go Back Now';
        newBtn.addEventListener('click', doReturn);

        seekPromptEl.style.display = 'flex';
    }

    /**
     * Backward seek or timeline drag into history.
     * YES -> undo back to targetHistIdx (or restart if -1); NO -> stay in current segment.
     *
     * @param {'seek'|'drag'} source
     * @param {number} targetHistIdx
     * @param {number} choicesCount
     */
    function showUndoChoicePrompt(source, targetHistIdx, choicesCount) {
        video.pause();
        isShowingPrompt = true;
        clearInterval(promptTimer);

        const msgEl  = seekPromptEl.querySelector('.bc-seek-prompt__msg');
        const btnPri = seekPromptEl.querySelector('.bc-seek-prompt__btn--primary');
        const btnSec = seekPromptEl.querySelector('.bc-seek-prompt__btn--secondary');

        if (targetHistIdx < 0) {
            msgEl.textContent = 'Go back to the beginning of the movie?';
        } else if (choicesCount > 1) {
            msgEl.textContent = `Go back here and undo your last ${choicesCount} choices?`;
        } else {
            msgEl.textContent = 'Undo your last choice?';
        }
        btnSec.style.display = '';

        const newPri = btnPri.cloneNode(true);
        const newSec = btnSec.cloneNode(true);
        btnPri.replaceWith(newPri);
        btnSec.replaceWith(newSec);

        newPri.textContent = targetHistIdx < 0
            ? '← Yes, restart'
            : (choicesCount > 1 ? '← Yes, undo & go back' : '← Yes, undo choice');
        newSec.textContent = 'No, stay →';

        newPri.addEventListener('click', () => {
            seekPromptEl.style.display = 'none';
            isShowingPrompt = false;
            undoToHistoryIndex(targetHistIdx);
        });

        newSec.addEventListener('click', () => {
            seekPromptEl.style.display = 'none';
            isShowingPrompt = false;
            if (source === 'seek') {
                // Backward seek moved cursor before current segment — jump to start of current segment
                const seg = metadata.segments[currentSegmentId];
                stateFlags = cloneState(currentEntryState);
                appliedImpressions.clear();
                completedMoments.clear();
                pluginSeeking = true;
                video.currentTime = (seg?.startMs ?? 0) / 1000;
            } else {
                // Drag preview moved thumb visually — restore it immediately
                updateTimelineFill();
            }
            video.play();
        });

        seekPromptEl.style.display = 'flex';
    }

    /**
     * Video position is ambiguous (resumed mid-file with no matching tracked state).
     * 5-second countdown then restart from beginning.
     */
    function showAmbiguousPrompt() {
        video.pause();
        isShowingPrompt = true;
        clearInterval(promptTimer);
        hideChoiceOverlay();

        const msgEl = ambiguousPromptEl.querySelector('.bc-ambiguous__msg');
        const btn   = ambiguousPromptEl.querySelector('.bc-ambiguous__btn');

        let cd = 5;
        msgEl.textContent = `Story position is ambiguous. Restarting in ${cd}s…`;

        const doRestart = () => {
            clearInterval(promptTimer);
            promptTimer = null;
            ambiguousPromptEl.style.display = 'none';
            isShowingPrompt = false;
            resetToStart();
            pluginSeeking = true;
            video.currentTime = 0;
            video.play();
        };

        promptTimer = setInterval(() => {
            cd--;
            msgEl.textContent = `Story position is ambiguous. Restarting in ${cd}s…`;
            if (cd <= 0) doRestart();
        }, 1000);

        const newBtn = btn.cloneNode(true);
        btn.replaceWith(newBtn);
        newBtn.addEventListener('click', doRestart);

        ambiguousPromptEl.style.display = 'flex';
    }

    // ================================================================
    // CHOICE WINDOW DETECTION
    // ================================================================

    function checkChoiceWindow(currentTimeMs) {
        if (!metadata || !currentSegmentId || isShowingPrompt) return;
        const seg = metadata.segments[currentSegmentId];
        const moments = seg?.moments;
        if (!moments?.length) {
            if (activeMoment) hideChoiceOverlay();
            return;
        }

        // If an active moment has elapsed, commit it
        if (activeMoment && activeMoment.segId === currentSegmentId) {
            if (currentTimeMs >= activeMoment.endMs) {
                commitActiveMoment();
                return;
            }
            if (currentTimeMs >= activeMoment.appearMs) {
                updateCountdown(activeMoment.endMs - currentTimeMs, activeMoment.endMs - activeMoment.appearMs);
                return;
            }
            hideChoiceOverlay();
        }

        // Otherwise check if cursor entered any incomplete moment
        for (let i = 0; i < moments.length; i++) {
            if (completedMoments.has(i)) continue;
            const m = moments[i];
            if (m.precondition && !evalCondition(m.precondition, stateFlags)) continue;
            if (currentTimeMs >= m.appearMs && currentTimeMs < m.endMs) {
                showChoiceOverlay(currentSegmentId, i, m);
                return;
            }
        }
    }

    // ================================================================
    // CHOICE OVERLAY (BUTTONS & PHONE KEYPAD)
    // ================================================================

    function isReplaySegment(segId) {
        return /^SS/i.test(segId) || /^S\d/i.test(segId);
    }

    function showChoiceOverlay(segId, momentIdx, m) {
        activeMoment = { segId, momentIdx, ...m };
        const opts = m.options ?? [];
        highlightedIndex = Math.max(0, Math.min(opts.length - 1, m.defaultChoiceIndex ?? 0));
        phoneDigits    = [];
        phoneChoiceIdx = null;

        const isReplay = isReplaySegment(segId);
        choiceButtonsEl.innerHTML = '';

        if (m.type === 'scene:cs_bs_phone') {
            renderPhoneKeypad(m);
        } else {
            opts.forEach((opt, i) => {
                const btn = document.createElement('button');
                btn.className = 'bc-choice-btn' + (i === highlightedIndex ? ' bc-choice-btn--highlighted' : '');
                btn.textContent = opt.text;
                btn.setAttribute('aria-label', opt.text);
                btn.dataset.index = String(i);
                btn.addEventListener('mouseenter', () => setHighlight(i));
                btn.addEventListener('click', () => {
                    setHighlight(i);
                    if (m.immediate) {
                        commitActiveMoment();
                    }
                });
                choiceButtonsEl.appendChild(btn);
            });
        }

        if (m.set) {
            applyStateSet(m.set);
            saveSessionState();
        }

        updateCountdown(m.endMs - Math.round(video.currentTime * 1000), m.endMs - m.appearMs);
        choiceOverlayEl.classList.toggle('bc-choice-overlay--replay', isReplay);
        choiceOverlayEl.style.display = 'flex';

        document.addEventListener('keydown', onChoiceKeyDown, true);
        console.log(`[Bandersnatch] Choice overlay: ${segId}#${momentIdx} (${m.type}, imm=${!!m.immediate})`);
    }

    function renderPhoneKeypad(m) {
        const wrap = document.createElement('div');
        wrap.className = 'bc-phone-wrap';

        const display = document.createElement('div');
        display.id = 'bc-phone-display';
        display.className = 'bc-phone-display';
        wrap.appendChild(display);

        const pad = document.createElement('div');
        pad.className = 'bc-phone-pad';
        for (let d = 0; d <= 9; d++) {
            const key = document.createElement('button');
            key.className = 'bc-phone-key';
            key.textContent = String(d);
            key.addEventListener('click', () => enterPhoneDigit(String(d), m));
            pad.appendChild(key);
        }
        const back = document.createElement('button');
        back.className = 'bc-phone-key bc-phone-key--back';
        back.textContent = '⌫';
        back.setAttribute('aria-label', 'Backspace');
        back.addEventListener('click', () => {
            if (phoneChoiceIdx !== null || phoneDigits.length === 0) return;
            phoneDigits.pop();
            updatePhoneDisplay();
        });
        pad.appendChild(back);

        wrap.appendChild(pad);
        choiceButtonsEl.appendChild(wrap);
        updatePhoneDisplay();
    }

    function enterPhoneDigit(digit, m) {
        if (!activeMoment || activeMoment.type !== 'scene:cs_bs_phone') return;
        if (phoneChoiceIdx !== null || phoneDigits.length >= 5) return;

        phoneDigits.push(digit);
        updatePhoneDisplay();

        if (phoneDigits.length === 5) {
            const entered = phoneDigits.join('');
            const expected = m.code || '20541';
            phoneChoiceIdx = entered === expected ? 0 : 1;
            const display = document.getElementById('bc-phone-display');
            if (display) {
                display.classList.add(entered === expected ? 'bc-phone-display--match' : 'bc-phone-display--wrong');
            }
            console.log(`[Bandersnatch] Phone dialed ${entered} (match=${entered === expected})`);
        }
    }

    function updatePhoneDisplay() {
        const display = document.getElementById('bc-phone-display');
        if (!display) return;
        const slots = [];
        for (let i = 0; i < 5; i++) {
            slots.push(phoneDigits[i] ?? '–');
        }
        display.textContent = slots.join(' ');
    }

    function hideChoiceOverlay() {
        if (choiceOverlayEl) choiceOverlayEl.style.display = 'none';
        if (choiceButtonsEl) choiceButtonsEl.innerHTML = '';
        activeMoment = null;
        phoneDigits = [];
        phoneChoiceIdx = null;
        document.removeEventListener('keydown', onChoiceKeyDown, true);
    }

    function setHighlight(index) {
        choiceButtonsEl.querySelectorAll('.bc-choice-btn').forEach((btn, i) =>
            btn.classList.toggle('bc-choice-btn--highlighted', i === index));
        highlightedIndex = index;
    }

    function onChoiceKeyDown(e) {
        if (!activeMoment) return;

        if (activeMoment.type === 'scene:cs_bs_phone') {
            if (/^[0-9]$/.test(e.key)) {
                e.preventDefault();
                e.stopPropagation();
                enterPhoneDigit(e.key, activeMoment);
            } else if (e.key === 'Backspace' && phoneChoiceIdx === null && phoneDigits.length > 0) {
                e.preventDefault();
                e.stopPropagation();
                phoneDigits.pop();
                updatePhoneDisplay();
            }
            return;
        }

        const count = activeMoment.options.length;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            if (count > 1) setHighlight((highlightedIndex + 1) % count);
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            if (count > 1) setHighlight((highlightedIndex - 1 + count) % count);
        } else if (e.key === 'Enter' && activeMoment.immediate) {
            e.preventDefault();
            e.stopPropagation();
            commitActiveMoment();
        }
    }

    function updateCountdown(remainingMs, totalMs) {
        if (!activeMoment || totalMs <= 0) return;
        const f = Math.max(0, Math.min(1, remainingMs / totalMs));
        countdownBarEl.style.width = `${f * 100}%`;
    }

    function commitActiveMoment() {
        if (!activeMoment) return;

        const m = activeMoment;
        const opts = m.options;
        const idx = m.type === 'scene:cs_bs_phone'
            ? (phoneChoiceIdx ?? m.defaultChoiceIndex ?? 1)
            : highlightedIndex;
        const selected = opts[idx] ?? opts[m.defaultChoiceIndex ?? 0] ?? opts[0];

        if (!selected) {
            hideChoiceOverlay();
            return;
        }

        // Resolve target segment (direct segmentId OR dynamic segmentGroup)
        let targetSegId = selected.nextSegmentId ?? null;
        if (!targetSegId && selected.sg) {
            targetSegId = resolveSegmentGroup(selected.sg, stateFlags);
        }

        // In-segment non-navigating prompt (e.g. 2B "NO" or 7D "YES" / "FUCK YEAH")
        if (!targetSegId) {
            completedMoments.add(m.momentIdx);
            applyStateSet(selected.set);
            saveSessionState();
            hideChoiceOverlay();
            console.log(`[Bandersnatch] In-segment choice "${selected.text}" (continuing ${m.segId})`);
            return;
        }

        if (!metadata.segments[targetSegId]) {
            console.error('[Bandersnatch] Unknown target segment:', targetSegId);
            hideChoiceOverlay();
            return;
        }

        // Snapshot stateFlags right BEFORE applying this choice's impressions
        const beforeChoiceState = cloneState(stateFlags);
        applyStateSet(selected.set);

        console.log(`[Bandersnatch] Commit: "${selected.text}" → ${targetSegId}`);
        transitionToSegment(targetSegId, 'choice', {
            choiceMade: targetSegId,
            appearMs: m.appearMs,
            beforeChoiceState
        });
    }

    // ================================================================
    // CUSTOM TIMELINE (SEEKBAR)
    // ================================================================

    function getSegDurationMs(seg) {
        if (!seg) return 0;
        const end = typeof seg.endMs === 'number' && seg.endMs > seg.startMs
            ? seg.endMs
            : ((video?.duration ? video.duration * 1000 : DURATION_MS));
        return Math.max(1000, end - seg.startMs);
    }

    function buildTimeline() {
        const tlEl = document.getElementById('bc-timeline');
        if (!tlEl || !currentSegmentId) return;

        const curSeg = metadata.segments[currentSegmentId];
        if (!curSeg) return;

        let histMs = 0;
        for (const e of segmentHistory) histMs += Math.max(0, e.endMs - e.startMs);
        const curDur  = getSegDurationMs(curSeg);
        const totalMs = histMs + curDur;
        if (totalMs <= 0) return;

        tlEl.innerHTML = '';
        let offsetPct  = 0;

        for (const entry of segmentHistory) {
            const dur      = Math.max(0, entry.endMs - entry.startMs);
            const widthPct = (dur / totalMs) * 100;

            const segEl = document.createElement('div');
            segEl.className = 'bc-tl-segment bc-tl-segment--done';
            segEl.style.cssText = `left:${offsetPct.toFixed(4)}%;width:${widthPct.toFixed(4)}%`;
            tlEl.appendChild(segEl);

            if (entry.choiceMade !== null) {
                const markEl = document.createElement('div');
                markEl.className = 'bc-tl-choice-mark';
                markEl.style.left = `${(offsetPct + widthPct).toFixed(4)}%`;
                tlEl.appendChild(markEl);
            }

            offsetPct += widthPct;
        }

        const curWidthPct = (curDur / totalMs) * 100;
        const curSegEl = document.createElement('div');
        curSegEl.className = 'bc-tl-segment bc-tl-segment--current';
        curSegEl.style.cssText = `left:${offsetPct.toFixed(4)}%;width:${curWidthPct.toFixed(4)}%`;

        const fillEl = document.createElement('div');
        fillEl.id = 'bc-tl-fill';
        fillEl.className = 'bc-tl-fill';
        curSegEl.appendChild(fillEl);
        tlEl.appendChild(curSegEl);

        const thumbEl = document.createElement('div');
        thumbEl.id = 'bc-tl-thumb';
        thumbEl.className = 'bc-tl-thumb';
        tlEl.appendChild(thumbEl);

        updateTimelineFill();
    }

    function updateTimelineFill() {
        const fillEl  = document.getElementById('bc-tl-fill');
        const thumbEl = document.getElementById('bc-tl-thumb');
        if (!fillEl || !thumbEl || !currentSegmentId || !video) return;

        const curSeg = metadata.segments[currentSegmentId];
        if (!curSeg) return;

        const posInSeg = Math.max(0, (video.currentTime * 1000) - curSeg.startMs);
        const segDur   = getSegDurationMs(curSeg);
        const f        = Math.max(0, Math.min(1, posInSeg / segDur));
        fillEl.style.width = `${(f * 100).toFixed(2)}%`;

        let histMs = 0;
        for (const e of segmentHistory) histMs += Math.max(0, e.endMs - e.startMs);
        const totalMs      = histMs + segDur;
        const thumbFrac    = Math.max(0, Math.min(1, (histMs + Math.min(posInSeg, segDur)) / totalMs));
        thumbEl.style.left = `${(thumbFrac * 100).toFixed(2)}%`;
    }

    function initTimelineDrag() {
        const tlEl = document.getElementById('bc-timeline');
        if (!tlEl) return;

        const startDrag = clientX => {
            if (!isActive || !currentSegmentId || isShowingPrompt) return;
            updateThumbPreview(clientX);

            const onMouseMove = ev => updateThumbPreview(ev.clientX);
            const onTouchMove = ev => {
                if (ev.touches?.[0]) updateThumbPreview(ev.touches[0].clientX);
            };
            const finishDrag = finalX => {
                document.removeEventListener('mousemove', onMouseMove);
                document.removeEventListener('touchmove', onTouchMove);
                document.removeEventListener('mouseup', onMouseUp);
                document.removeEventListener('touchend', onTouchEnd);
                commitTimelineDrag(finalX);
            };
            const onMouseUp = ev => finishDrag(ev.clientX);
            const onTouchEnd = ev => finishDrag(ev.changedTouches?.[0]?.clientX ?? clientX);

            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('touchmove', onTouchMove, { passive: true });
            document.addEventListener('mouseup', onMouseUp, { once: true });
            document.addEventListener('touchend', onTouchEnd, { once: true });
        };

        tlEl.addEventListener('mousedown', e => { e.preventDefault(); startDrag(e.clientX); });
        tlEl.addEventListener('touchstart', e => {
            if (e.touches?.[0]) startDrag(e.touches[0].clientX);
        }, { passive: true });
    }

    function updateThumbPreview(clientX) {
        const tlEl = document.getElementById('bc-timeline');
        const thumbEl = document.getElementById('bc-tl-thumb');
        if (!tlEl || !thumbEl) return;

        const rect = tlEl.getBoundingClientRect();
        if (rect.width <= 0) return;
        const f = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        thumbEl.style.left = `${(f * 100).toFixed(2)}%`;
    }

    function buildTimelineModel() {
        const model = [];
        let cumMs = 0;
        for (let i = 0; i < segmentHistory.length; i++) {
            const e = segmentHistory[i];
            const dur = Math.max(0, e.endMs - e.startMs);
            model.push({ segId: e.segmentId, histIdx: i, startMs: cumMs, endMs: cumMs + dur, isCurrent: false });
            cumMs += dur;
        }
        if (currentSegmentId) {
            const seg = metadata.segments[currentSegmentId];
            if (seg) {
                const dur = getSegDurationMs(seg);
                model.push({ segId: currentSegmentId, histIdx: -1, startMs: cumMs, endMs: cumMs + dur, isCurrent: true });
            }
        }
        return model;
    }

    function commitTimelineDrag(clientX) {
        const tlEl = document.getElementById('bc-timeline');
        if (!tlEl || !currentSegmentId) return;

        const rect = tlEl.getBoundingClientRect();
        if (rect.width <= 0) return;
        const f     = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const model = buildTimelineModel();
        if (!model.length) return;

        const totalMs  = model[model.length - 1].endMs;
        const targetMs = f * totalMs;
        const entry    = model.find(e => targetMs <= e.endMs) ?? model[model.length - 1];

        if (entry.isCurrent) {
            const seg          = metadata.segments[entry.segId];
            const branchMoment = getBranchingMoment(seg);
            let targetVideoMs  = seg.startMs + (targetMs - entry.startMs);

            // Prevent dragging to 100% / past the choice end and bypassing a decision point
            if (branchMoment && targetVideoMs >= branchMoment.endMs - 500) {
                targetVideoMs = branchMoment.appearMs;
            } else if (!branchMoment && targetVideoMs >= seg.endMs - 500) {
                targetVideoMs = Math.max(seg.startMs, seg.endMs - 1500);
            }

            // Re-enable any in-segment moments ahead of targetVideoMs
            seg.moments?.forEach((m, idx) => {
                if (m.appearMs > targetVideoMs) completedMoments.delete(idx);
            });
            if (activeMoment && (targetVideoMs < activeMoment.appearMs || targetVideoMs >= activeMoment.endMs)) {
                hideChoiceOverlay();
            }

            pluginSeeking = true;
            video.currentTime = targetVideoMs / 1000;
            updateTimelineFill();
            updateVirtualTime();
            return;
        }

        // Dragged into history -> resolve exact choice to rewind to
        let targetChoiceIdx = -1;
        for (let i = entry.histIdx; i < segmentHistory.length; i++) {
            if (segmentHistory[i].choiceMade !== null) {
                targetChoiceIdx = i;
                break;
            }
        }
        if (targetChoiceIdx === -1) {
            targetChoiceIdx = findLastChoiceHistoryIndex();
        }

        let choicesToUndo = 0;
        if (targetChoiceIdx >= 0) {
            for (let i = targetChoiceIdx; i < segmentHistory.length; i++) {
                if (segmentHistory[i].choiceMade !== null) choicesToUndo++;
            }
        }

        showUndoChoicePrompt('drag', targetChoiceIdx, choicesToUndo);
    }

    // ================================================================
    // VIRTUAL TIME DISPLAY
    // ================================================================

    function updateVirtualTime() {
        const el = document.getElementById('bc-virtual-time');
        if (!el || !currentSegmentId || !video) return;

        let ms = 0;
        for (const e of segmentHistory) ms += Math.max(0, e.endMs - e.startMs);
        const seg = metadata.segments[currentSegmentId];
        if (seg) ms += Math.max(0, (video.currentTime * 1000) - seg.startMs);

        el.textContent = formatMs(Math.max(0, ms));
    }

    function formatMs(ms) {
        const s   = Math.floor(ms / 1000);
        const h   = Math.floor(s / 3600);
        const m   = Math.floor((s % 3600) / 60);
        const sec = s % 60;
        return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    }

    // ================================================================
    // NATIVE CONTROLS OBSERVER (hides Jellyfin seekbar & time)
    // ================================================================

    function startControlsObserver() {
        injectHideStyles();
        controlsObserver = new MutationObserver(injectHideStyles);
        controlsObserver.observe(document.body, { childList: true, subtree: true });
    }

    function injectHideStyles() {
        if (styleInjected) return;
        const player = document.querySelector('.videoPlayerContainer, .htmlVideoPlayer');
        if (!player) return;

        const s = document.createElement('style');
        s.id = 'bc-hide-native';
        s.textContent = `
            /* Bandersnatch plugin — hide native seekbar & raw file timestamps */
            .videoPlayerContainer .sliderContainer,
            .videoPlayerContainer .osdPositionSlider,
            .videoPlayerContainer .osdPositionSliderContainer,
            .videoPlayerContainer .playerPositionSlider,
            .videoPlayerContainer [data-type="positionSlider"],
            .videoPlayerContainer .osdTimeText,
            .videoPlayerContainer .currentTime,
            .videoPlayerContainer .duration,
            .videoPlayerContainer .runtime,
            .videoPlayerContainer .videoPlayerTime { display: none !important; }
        `;
        document.head.appendChild(s);
        styleInjected = true;
    }

    // ================================================================
    // DOM CREATION & TEARDOWN
    // ================================================================

    function getOverlayHost() {
        return document.fullscreenElement || document.webkitFullscreenElement || document.body;
    }

    function mountOverlaysToHost() {
        const host = getOverlayHost();
        if (!host) return;
        [choiceOverlayEl, seekPromptEl, ambiguousPromptEl, timelineContainerEl].forEach(el => {
            if (el && el.parentNode !== host) host.appendChild(el);
        });
    }

    function createOverlays() {
        removeOverlays();

        // ── Choice overlay ───────────────────────────────────────────
        choiceOverlayEl = document.createElement('div');
        choiceOverlayEl.className = 'bc-choice-overlay';
        choiceOverlayEl.style.display = 'none';
        choiceOverlayEl.innerHTML = `
            <div class="bc-choice-panel">
                <div class="bc-choice-buttons" id="bc-buttons"></div>
                <div class="bc-countdown-track">
                    <div class="bc-countdown-bar" id="bc-bar"></div>
                </div>
            </div>
        `;
        choiceButtonsEl = choiceOverlayEl.querySelector('#bc-buttons');
        countdownBarEl  = choiceOverlayEl.querySelector('#bc-bar');

        // ── Seek prompt (forward cross + undo choice) ────────────────
        seekPromptEl = document.createElement('div');
        seekPromptEl.className = 'bc-seek-overlay';
        seekPromptEl.style.display = 'none';
        seekPromptEl.innerHTML = `
            <div class="bc-seek-card">
                <p class="bc-seek-prompt__msg"></p>
                <div class="bc-seek-actions">
                    <button class="bc-seek-btn bc-seek-prompt__btn--primary">Go Back</button>
                    <button class="bc-seek-btn bc-seek-prompt__btn--secondary">Stay Here</button>
                </div>
            </div>
        `;

        // ── Ambiguous position prompt ────────────────────────────────
        ambiguousPromptEl = document.createElement('div');
        ambiguousPromptEl.className = 'bc-seek-overlay';
        ambiguousPromptEl.style.display = 'none';
        ambiguousPromptEl.innerHTML = `
            <div class="bc-seek-card">
                <p class="bc-ambiguous__msg"></p>
                <div class="bc-seek-actions">
                    <button class="bc-seek-btn bc-seek-prompt__btn--primary bc-ambiguous__btn">Restart Now</button>
                </div>
            </div>
        `;

        // ── Custom interactive timeline ──────────────────────────────
        timelineContainerEl = document.createElement('div');
        timelineContainerEl.id = 'bc-timeline-container';
        timelineContainerEl.className = 'bc-timeline-container';
        timelineContainerEl.innerHTML = `
            <span class="bc-virtual-time" id="bc-virtual-time">0:00:00</span>
            <div class="bc-timeline" id="bc-timeline" role="slider"
                 aria-label="Story progress" tabindex="0"></div>
        `;

        mountOverlaysToHost();

        initTimelineDrag();
        buildTimeline();
    }

    function removeOverlays() {
        choiceOverlayEl?.remove();
        seekPromptEl?.remove();
        ambiguousPromptEl?.remove();
        timelineContainerEl?.remove();
        document.getElementById('bc-hide-native')?.remove();
        styleInjected = false;
        choiceOverlayEl = seekPromptEl = ambiguousPromptEl = timelineContainerEl = null;
        choiceButtonsEl = countdownBarEl = null;
    }

    // ================================================================
    // UTILITIES
    // ================================================================

    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

    // ================================================================
    // BOOTSTRAP
    // ================================================================

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();
