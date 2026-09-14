/**
 * bandersnatch.js  —  v2.0
 * Bandersnatch Interactive Choice Plugin for Jellyfin
 *
 * New in v2.0:
 *  - Segment tracking: knows which segment is playing at all times
 *  - Auto dead-end transitions via defaultNext (SS* replay flows work like Netflix)
 *  - Custom interactive timeline showing story history with choice marks
 *  - Virtual elapsed-time display (sum of segments actually watched)
 *  - Rewritten seek detection: forward-cross → 5-sec auto-redirect; backward-cross → undo prompt
 *  - Ambiguous-position restart (5-sec countdown when state is lost)
 *  - SS* replay segments styled distinctly in choice overlay
 */

(function () {
    'use strict';

    // ================================================================
    // CONSTANTS
    // ================================================================

    const API            = '/BandersnatchChoice';
    const TITLE_KEY      = 'bandersnatch';
    const DURATION_MS    = 18_734_000;          // expected full-cut length
    const DURATION_TOL   = 60_000;              // ±60 s tolerance
    const MIN_SEEK_DELTA = 2;                   // seconds — ignore micro-seeks

    // ================================================================
    // STATE
    // ================================================================

    let pluginConfig  = { enabled: true, leadInSeconds: 10, autoDetect: true, manualItemId: null };
    let metadata      = null;
    let isActive      = false;
    let currentItemId = null;
    let video         = null;

    // Seek tracking
    let previousTime   = 0;
    let isSeeking      = false;
    let seekStartTime  = 0;
    let pluginSeeking  = false;   // suppress seek detection on plugin-driven seeks

    // Choice state
    let activeChoicePoint = null;
    let highlightedIndex  = 0;

    // Segment tracking (new in v2.0)
    let currentSegmentId  = null;
    /** @type {Array<{segmentId:string, startMs:number, endMs:number, choicePointId:string|null, choiceMade:string|null, appearMs:number|null}>} */
    let segmentHistory    = [];
    let isTransitioning   = false;  // guard against double-fires during transitions
    let isShowingPrompt   = false;  // suppress choice/segment checks while a prompt is up

    // Session state (persisted)
    let sessionState = { currentSegmentId: '1A', segmentHistory: [], stateFlags: {} };

    // DOM references
    let choiceOverlayEl   = null;
    let choiceButtonsEl   = null;
    let countdownBarEl    = null;
    let seekPromptEl      = null;
    let ambiguousPromptEl = null;
    let timelineContainerEl = null;

    let domObserver = null;
    let controlsObserver = null;  // watches player DOM to re-hide native seekbar

    // ================================================================
    // ENTRY POINT
    // ================================================================

    function init() {
        console.log('[Bandersnatch] Plugin v2.0 loaded — watching for video.');
        domObserver = new MutationObserver(onDOMChange);
        domObserver.observe(document.body, { childList: true, subtree: true });
        onDOMChange();
    }

    // ================================================================
    // VIDEO DETECTION
    // ================================================================

    function onDOMChange() {
        const el = document.querySelector('video');
        if (el && el !== video) {
            onVideoAppeared(el);
        } else if (!el && video) {
            onVideoRemoved();
        }
    }

    async function onVideoAppeared(videoEl) {
        video = videoEl;
        console.log('[Bandersnatch] Video element found — resolving item ID.');

        let itemId = null;
        for (let i = 0; i < 6; i++) {
            await sleep(500);
            itemId = await resolveCurrentItemId(video);
            if (itemId) break;
        }
        if (!itemId) { console.warn('[Bandersnatch] Item ID unresolved — giving up.'); return; }

        pluginConfig = await fetchPluginConfig();
        if (!pluginConfig.enabled) { console.log('[Bandersnatch] Disabled in settings.'); return; }

        const item = await fetchItemDetails(itemId);
        if (!item || !isBandersnatch(item)) {
            console.log('[Bandersnatch] Not Bandersnatch — skipping.');
            return;
        }

        console.log('[Bandersnatch] ✅ Bandersnatch detected — activating interactive mode.');
        currentItemId = itemId;

        metadata = await fetchMetadata();
        if (!metadata) { console.error('[Bandersnatch] Metadata load failed.'); return; }

        loadSessionState();
        createOverlays();
        attachVideoListeners();
        startControlsObserver();

        isActive = true;
        console.log('[Bandersnatch] Active. Segment:', currentSegmentId);
    }

    function onVideoRemoved() {
        console.log('[Bandersnatch] Video removed — deactivating.');
        isActive = false;
        video = null;
        currentItemId = null;
        metadata = null;
        activeChoicePoint = null;
        currentSegmentId = null;
        segmentHistory = [];
        controlsObserver?.disconnect();
        removeOverlays();
    }

    // ================================================================
    // ITEM DETECTION
    // ================================================================

    async function resolveCurrentItemId(videoEl) {
        const src = videoEl?.src || videoEl?.querySelector?.('source')?.src || '';
        if (src && !src.startsWith('blob:')) {
            const m = src.match(/\/Videos\/([a-f0-9]{8,})\//i);
            if (m) return m[1];
        }
        const hashId = (window.location.hash + window.location.search)
            .match(/[?&#]id=([a-f0-9]{32})/i)?.[1];
        if (hashId) return hashId;
        try {
            if (window.ApiClient) {
                const sessions = await window.ApiClient.getSessions();
                const mine = sessions?.find(s => s.NowPlayingItem?.Id);
                if (mine?.NowPlayingItem?.Id) return mine.NowPlayingItem.Id;
            }
        } catch { /* no getSessions */ }
        try {
            const headers = {};
            const tok = getAuthToken();
            if (tok) headers['X-Emby-Authorization'] = `MediaBrowser Token="${tok}"`;
            const r = await fetch('/Sessions', { headers });
            if (r.ok) {
                const ss = await r.json();
                const mine = ss.find(s => s.NowPlayingItem?.Id);
                if (mine?.NowPlayingItem?.Id) return mine.NowPlayingItem.Id;
            }
        } catch { /* network */ }
        return null;
    }

    function isBandersnatch(item) {
        if (pluginConfig.manualItemId && item.Id === pluginConfig.manualItemId) return true;
        if (!pluginConfig.autoDetect) return false;
        const titleOk = (item.Name ?? '').toLowerCase().includes(TITLE_KEY);
        const durMs   = (item.RunTimeTicks ?? 0) / 10_000;
        const durOk   = durMs === 0 || Math.abs(durMs - DURATION_MS) < DURATION_TOL;
        return titleOk && durOk;
    }

    // ================================================================
    // API CALLS
    // ================================================================

    async function fetchPluginConfig() {
        try { const r = await fetch(`${API}/Config`); return r.ok ? r.json() : {}; } catch { return {}; }
    }
    async function fetchMetadata() {
        try { const r = await fetch(`${API}/Metadata`); return r.ok ? r.json() : null; } catch { return null; }
    }
    async function fetchItemDetails(id) {
        try {
            const tok = getAuthToken();
            const h = tok ? { 'X-Emby-Authorization': `MediaBrowser Token="${tok}"` } : {};
            const r = await fetch(`/Items/${id}`, { headers: h });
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

    // ================================================================
    // SESSION STATE
    // ================================================================

    function stateKey() { return `bc_state_v2_${currentItemId}`; }

    function loadSessionState() {
        try {
            const stored = localStorage.getItem(stateKey());
            if (stored) {
                const p = JSON.parse(stored);
                if (p.currentSegmentId && Array.isArray(p.segmentHistory)
                    && metadata.segments[p.currentSegmentId]) {
                    currentSegmentId = p.currentSegmentId;
                    segmentHistory   = p.segmentHistory;
                    sessionState     = p;
                    console.log('[Bandersnatch] Session resumed at', currentSegmentId);
                    buildTimeline();
                    return;
                }
            }
        } catch { /* ignore */ }
        resetToStart();
    }

    function saveSessionState() {
        try {
            sessionState = { currentSegmentId, segmentHistory, stateFlags: sessionState.stateFlags ?? {} };
            localStorage.setItem(stateKey(), JSON.stringify(sessionState));
        } catch { /* ignore */ }
    }

    function resetToStart() {
        currentSegmentId = '1A';
        segmentHistory   = [];
        sessionState     = { currentSegmentId: '1A', segmentHistory: [], stateFlags: {} };
        saveSessionState();
        buildTimeline();
        console.log('[Bandersnatch] Session reset to start.');
    }

    function meetsRequiredState(req) {
        if (!req || Object.keys(req).length === 0) return true;
        for (const [k, v] of Object.entries(req)) {
            if ((sessionState.stateFlags ?? {})[k] !== v) return false;
        }
        return true;
    }

    // ================================================================
    // SEGMENT TRACKING & TRANSITIONS
    // ================================================================

    /**
     * Core transition function — moves playback to a new segment.
     * Pushes the CURRENT segment to history before changing.
     *
     * @param {string}      nextId        - target segment ID
     * @param {'choice'|'auto'|'restart'} reason
     * @param {string|null} choiceMadeId  - nextSegmentId chosen (null for auto-transitions)
     */
    function transitionToSegment(nextId, reason, choiceMadeId = null) {
        if (isTransitioning) return;
        if (!metadata.segments[nextId]) {
            console.warn('[Bandersnatch] Unknown segment:', nextId);
            return;
        }

        isTransitioning = true;

        // Push DEPARTING segment to history
        if (currentSegmentId) {
            const curSeg = metadata.segments[currentSegmentId];
            const cpId   = curSeg?.choicePointId ?? null;
            const cp     = cpId ? metadata.choicePoints[cpId] : null;
            segmentHistory.push({
                segmentId:    currentSegmentId,
                startMs:      curSeg?.startMs  ?? 0,
                endMs:        curSeg?.endMs    ?? 0,
                choicePointId: cpId,
                choiceMade:   choiceMadeId,
                appearMs:     cp?.appearMs ?? null
            });
        }

        currentSegmentId = nextId;
        pluginSeeking = true;
        video.currentTime = metadata.segments[nextId].startMs / 1000;

        hideChoiceOverlay();
        buildTimeline();
        saveSessionState();

        console.log(`[Bandersnatch] → ${nextId} (${reason})`);
        setTimeout(() => { isTransitioning = false; }, 300);
    }

    /** Called every timeupdate — auto-transition when a linear segment ends */
    function checkSegmentEnd() {
        if (!currentSegmentId || isTransitioning || activeChoicePoint || isShowingPrompt) return;
        const seg = metadata.segments[currentSegmentId];
        if (!seg?.defaultNext) return;
        if (video.currentTime * 1000 < seg.endMs - 100) return;

        console.log(`[Bandersnatch] Segment ${currentSegmentId} ended → auto → ${seg.defaultNext}`);
        transitionToSegment(seg.defaultNext, 'auto', null);
    }

    /** Undo the last recorded user choice and return to its choice-timer start */
    function undoToLastChoice() {
        let lastIdx = -1;
        for (let i = segmentHistory.length - 1; i >= 0; i--) {
            if (segmentHistory[i].choiceMade !== null) { lastIdx = i; break; }
        }

        if (lastIdx === -1) {
            // No recorded choice — restart the whole movie
            resetToStart();
            pluginSeeking = true;
            video.currentTime = 0;
            video.play();
            return;
        }

        const entry = segmentHistory[lastIdx];
        segmentHistory   = segmentHistory.slice(0, lastIdx); // remove that entry + everything after
        currentSegmentId = entry.segmentId;

        const targetMs = entry.appearMs ?? entry.startMs;
        pluginSeeking = true;
        video.currentTime = targetMs / 1000;
        video.play();

        buildTimeline();
        saveSessionState();
        console.log(`[Bandersnatch] Undone to ${currentSegmentId} @ ${targetMs}ms`);
    }

    // ================================================================
    // VIDEO EVENT LISTENERS
    // ================================================================

    function attachVideoListeners() {
        video.addEventListener('timeupdate', onTimeUpdate);
        video.addEventListener('seeking',    onSeeking);
        video.addEventListener('seeked',     onSeeked);
    }

    function onSeeking() {
        isSeeking = true;
        seekStartTime = previousTime;
    }

    function onSeeked() {
        isSeeking = false;

        if (pluginSeeking) {
            pluginSeeking = false;
            previousTime  = video.currentTime;
            return;
        }

        if (!isActive || isShowingPrompt || !currentSegmentId) return;

        const cur   = video.currentTime;
        const delta = Math.abs(cur - seekStartTime);
        if (delta < MIN_SEEK_DELTA) return;

        const seg            = metadata.segments[currentSegmentId];
        if (!seg)            { showAmbiguousPrompt(); return; }

        const segStartSec    = seg.startMs / 1000;
        const segEndSec      = seg.endMs   / 1000;
        const seekedForward  = cur > seekStartTime;

        if (seekedForward && cur > segEndSec) {
            // Crossed the end of the current segment (missed choice point)
            const cpId    = seg.choicePointId;
            const cp      = cpId ? metadata.choicePoints[cpId] : null;
            const returnTo = cp ? cp.appearMs / 1000 : segStartSec;
            showForwardCrossPrompt(returnTo);
        } else if (!seekedForward && cur < segStartSec) {
            // Crossed back before the current segment started
            showUndoChoicePrompt('seek');
        }
        // Small seek within current segment — allowed freely, no prompt
    }

    function onTimeUpdate() {
        if (!isSeeking) previousTime = video.currentTime;
        if (!isActive)  return;

        checkChoiceWindow();
        checkSegmentEnd();
        updateTimelineFill();
        updateVirtualTime();
    }

    // ================================================================
    // SEEK PROMPTS
    // ================================================================

    /**
     * Forward seek crossed segment end.
     * 5-second auto-redirect, single button to go back immediately.
     */
    function showForwardCrossPrompt(returnToSec) {
        video.pause();
        isShowingPrompt = true;

        const msgEl  = seekPromptEl.querySelector('.bc-seek-prompt__msg');
        const btnPri = seekPromptEl.querySelector('.bc-seek-prompt__btn--primary');
        const btnSec = seekPromptEl.querySelector('.bc-seek-prompt__btn--secondary');

        btnSec.style.display = 'none'; // no "stay here" for forward cross

        let cd = 5;
        msgEl.textContent = `You skipped a choice point. Taking you back in ${cd}s…`;

        const doReturn = () => {
            clearInterval(timer);
            seekPromptEl.style.display = 'none';
            isShowingPrompt = false;
            btnSec.style.display = '';
            pluginSeeking = true;
            video.currentTime = Math.max(0, returnToSec);
            video.play();
        };

        const timer = setInterval(() => {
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
     * Backward seek crossed segment start.
     * YES → undo last choice; NO → jump to current segment's start.
     * @param {'seek'|'drag'} source
     */
    function showUndoChoicePrompt(source) {
        video.pause();
        isShowingPrompt = true;

        const msgEl  = seekPromptEl.querySelector('.bc-seek-prompt__msg');
        const btnPri = seekPromptEl.querySelector('.bc-seek-prompt__btn--primary');
        const btnSec = seekPromptEl.querySelector('.bc-seek-prompt__btn--secondary');

        msgEl.textContent    = 'Undo your last choice?';
        btnSec.style.display = '';

        const newPri = btnPri.cloneNode(true);
        const newSec = btnSec.cloneNode(true);
        btnPri.replaceWith(newPri);
        btnSec.replaceWith(newSec);

        newPri.textContent = '← Yes, undo choice';
        newSec.textContent = 'No, stay →';

        newPri.addEventListener('click', () => {
            seekPromptEl.style.display = 'none';
            isShowingPrompt = false;
            undoToLastChoice();
        });

        newSec.addEventListener('click', () => {
            seekPromptEl.style.display = 'none';
            isShowingPrompt = false;
            if (source === 'seek') {
                // Backward seek already moved video — put them at current segment's start
                const seg = metadata.segments[currentSegmentId];
                pluginSeeking = true;
                video.currentTime = (seg?.startMs ?? 0) / 1000;
            }
            video.play();
        });

        seekPromptEl.style.display = 'flex';
    }

    /**
     * Video position is ambiguous (resumed mid-file with no tracked state).
     * 5-second countdown then restart from beginning.
     */
    function showAmbiguousPrompt() {
        video.pause();
        isShowingPrompt = true;

        const msgEl = ambiguousPromptEl.querySelector('.bc-ambiguous__msg');
        const btn   = ambiguousPromptEl.querySelector('.bc-ambiguous__btn');

        let cd = 5;
        msgEl.textContent = `Story position lost. Restarting in ${cd}s…`;

        const doRestart = () => {
            clearInterval(timer);
            ambiguousPromptEl.style.display = 'none';
            isShowingPrompt = false;
            resetToStart();
            pluginSeeking = true;
            video.currentTime = 0;
            video.play();
        };

        const timer = setInterval(() => {
            cd--;
            msgEl.textContent = `Story position lost. Restarting in ${cd}s…`;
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

    function checkChoiceWindow() {
        if (!metadata || !currentSegmentId || isShowingPrompt) return;

        const currentTimeMs = video.currentTime * 1000;
        const seg           = metadata.segments[currentSegmentId];
        const cpId          = seg?.choicePointId;
        if (!cpId) {
            if (activeChoicePoint) hideChoiceOverlay();
            return;
        }

        const cp = metadata.choicePoints[cpId];
        if (!cp || !meetsRequiredState(cp.requiredState)) {
            if (activeChoicePoint) hideChoiceOverlay();
            return;
        }

        const inWindow = currentTimeMs >= cp.appearMs && currentTimeMs < cp.segmentEndMs;
        const pastEnd  = currentTimeMs >= cp.segmentEndMs;

        if (inWindow) {
            if (activeChoicePoint?.id !== cpId) {
                showChoiceOverlay(cpId, cp);
            } else {
                updateCountdown(cp.segmentEndMs - currentTimeMs, cp.segmentEndMs - cp.appearMs);
            }
        } else if (pastEnd && activeChoicePoint?.id === cpId) {
            commitChoice();
        } else if (!inWindow && activeChoicePoint) {
            hideChoiceOverlay();
        }
    }

    // ================================================================
    // CHOICE OVERLAY
    // ================================================================

    /** SS* and S37* segments are replay/dead-end split-screen moments */
    function isReplaySegment(segId) {
        return /^SS/i.test(segId) || /^S3[0-9]/i.test(segId);
    }

    function showChoiceOverlay(cpId, cp) {
        activeChoicePoint = { id: cpId, ...cp };
        highlightedIndex  = 0;

        const isReplay = isReplaySegment(cpId);

        choiceButtonsEl.innerHTML = '';
        cp.options.forEach((opt, i) => {
            const btn = document.createElement('button');
            btn.className = 'bc-choice-btn' + (i === 0 ? ' bc-choice-btn--highlighted' : '');
            btn.textContent = opt.text;
            btn.setAttribute('aria-label', opt.text);
            btn.dataset.index = String(i);
            btn.addEventListener('mouseenter', () => setHighlight(i));
            btn.addEventListener('click',      () => setHighlight(i));
            choiceButtonsEl.appendChild(btn);
        });

        updateCountdown(cp.segmentEndMs - video.currentTime * 1000, cp.segmentEndMs - cp.appearMs);

        // Visual variant for replay / dead-end moments
        choiceOverlayEl.classList.toggle('bc-choice-overlay--replay', isReplay);
        choiceOverlayEl.style.display = 'flex';

        document.addEventListener('keydown', onChoiceKeyDown);
        console.log(`[Bandersnatch] Choice overlay: "${cp.label}" (${isReplay ? 'replay' : 'story'})`);
    }

    function hideChoiceOverlay() {
        choiceOverlayEl.style.display = 'none';
        activeChoicePoint = null;
        document.removeEventListener('keydown', onChoiceKeyDown);
    }

    function setHighlight(index) {
        choiceButtonsEl.querySelectorAll('.bc-choice-btn').forEach((btn, i) =>
            btn.classList.toggle('bc-choice-btn--highlighted', i === index));
        highlightedIndex = index;
    }

    function onChoiceKeyDown(e) {
        if (!activeChoicePoint) return;
        const count = activeChoicePoint.options.length;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
            e.preventDefault(); setHighlight((highlightedIndex + 1) % count);
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
            e.preventDefault(); setHighlight((highlightedIndex - 1 + count) % count);
        }
    }

    function updateCountdown(remainingMs, totalMs) {
        if (!activeChoicePoint) return;
        const f = Math.max(0, Math.min(1, remainingMs / totalMs));
        countdownBarEl.style.width = `${f * 100}%`;
    }

    function commitChoice() {
        if (!activeChoicePoint) return;

        const opts     = activeChoicePoint.options;
        const selected = opts[highlightedIndex] ?? opts.find(o => o.isDefault) ?? opts[0];

        if (!metadata.segments[selected.nextSegmentId]) {
            console.error('[Bandersnatch] Unknown target segment:', selected.nextSegmentId);
            hideChoiceOverlay();
            return;
        }

        console.log(`[Bandersnatch] Commit: "${selected.text}" → ${selected.nextSegmentId}`);
        transitionToSegment(selected.nextSegmentId, 'choice', selected.nextSegmentId);
    }

    // ================================================================
    // CUSTOM TIMELINE (SEEKBAR)
    // ================================================================

    /**
     * (Re)builds the custom interactive timeline from segmentHistory + currentSegment.
     * Called after every transition and on startup.
     */
    function buildTimeline() {
        const tlEl = document.getElementById('bc-timeline');
        if (!tlEl || !currentSegmentId) return;

        const curSeg = metadata.segments[currentSegmentId];
        if (!curSeg) return;

        // Total virtual duration = sum of history durations + current segment duration
        let histMs = 0;
        for (const e of segmentHistory) histMs += e.endMs - e.startMs;
        const curDur  = curSeg.endMs - curSeg.startMs;
        const totalMs = histMs + curDur;
        if (totalMs <= 0) return;

        tlEl.innerHTML = '';
        let offsetPct  = 0;

        // ── History segments (completed, fully filled) ───────────────
        for (const entry of segmentHistory) {
            const dur      = entry.endMs - entry.startMs;
            const widthPct = (dur / totalMs) * 100;

            const segEl = document.createElement('div');
            segEl.className = 'bc-tl-segment bc-tl-segment--done';
            segEl.style.cssText = `left:${offsetPct.toFixed(4)}%;width:${widthPct.toFixed(4)}%`;
            tlEl.appendChild(segEl);

            // Red choice mark at boundary where user made a decision
            if (entry.choiceMade !== null) {
                const markEl = document.createElement('div');
                markEl.className = 'bc-tl-choice-mark';
                markEl.style.left = `${(offsetPct + widthPct).toFixed(4)}%`;
                tlEl.appendChild(markEl);
            }

            offsetPct += widthPct;
        }

        // ── Current segment (partially filled) ──────────────────────
        const curWidthPct = (curDur / totalMs) * 100;
        const curSegEl = document.createElement('div');
        curSegEl.className = 'bc-tl-segment bc-tl-segment--current';
        curSegEl.style.cssText = `left:${offsetPct.toFixed(4)}%;width:${curWidthPct.toFixed(4)}%`;

        const fillEl = document.createElement('div');
        fillEl.id = 'bc-tl-fill';
        fillEl.className = 'bc-tl-fill';
        curSegEl.appendChild(fillEl);
        tlEl.appendChild(curSegEl);

        // ── Draggable thumb ──────────────────────────────────────────
        const thumbEl = document.createElement('div');
        thumbEl.id = 'bc-tl-thumb';
        thumbEl.className = 'bc-tl-thumb';
        tlEl.appendChild(thumbEl);

        updateTimelineFill();
    }

    /** Updates fill width + thumb position every timeupdate — cheap DOM write */
    function updateTimelineFill() {
        const fillEl  = document.getElementById('bc-tl-fill');
        const thumbEl = document.getElementById('bc-tl-thumb');
        if (!fillEl || !thumbEl || !currentSegmentId) return;

        const curSeg = metadata.segments[currentSegmentId];
        if (!curSeg) return;

        const posInSeg = (video.currentTime * 1000) - curSeg.startMs;
        const segDur   = curSeg.endMs - curSeg.startMs;
        const f        = Math.max(0, Math.min(1, posInSeg / segDur));
        fillEl.style.width = `${(f * 100).toFixed(2)}%`;

        // Thumb in overall timeline
        let histMs = 0;
        for (const e of segmentHistory) histMs += e.endMs - e.startMs;
        const totalMs      = histMs + segDur;
        const thumbFrac    = (histMs + posInSeg) / totalMs;
        thumbEl.style.left = `${(thumbFrac * 100).toFixed(2)}%`;
    }

    // ── Timeline drag ────────────────────────────────────────────────

    function initTimelineDrag() {
        const container = document.getElementById('bc-timeline-container');
        if (!container) return;
        container.addEventListener('mousedown', e => {
            if (!isActive || !currentSegmentId) return;
            e.preventDefault();

            const onMove = ev => updateThumbPreview(ev.clientX);
            const onUp   = ev => {
                document.removeEventListener('mousemove', onMove);
                commitTimelineDrag(ev.clientX);
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp, { once: true });
        });
    }

    function updateThumbPreview(clientX) {
        const tlEl = document.getElementById('bc-timeline');
        const thumbEl = document.getElementById('bc-tl-thumb');
        if (!tlEl || !thumbEl) return;

        const rect = tlEl.getBoundingClientRect();
        const f    = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        thumbEl.style.left = `${(f * 100).toFixed(2)}%`;
    }

    function buildTimelineModel() {
        const model = [];
        let cumMs = 0;
        for (let i = 0; i < segmentHistory.length; i++) {
            const e = segmentHistory[i];
            const dur = e.endMs - e.startMs;
            model.push({ segId: e.segmentId, histIdx: i, startMs: cumMs, endMs: cumMs + dur, isCurrent: false });
            cumMs += dur;
        }
        if (currentSegmentId) {
            const seg = metadata.segments[currentSegmentId];
            if (seg) {
                const dur = seg.endMs - seg.startMs;
                model.push({ segId: currentSegmentId, histIdx: -1, startMs: cumMs, endMs: cumMs + dur, isCurrent: true });
            }
        }
        return model;
    }

    function commitTimelineDrag(clientX) {
        const tlEl = document.getElementById('bc-timeline');
        if (!tlEl || !currentSegmentId) return;

        const rect    = tlEl.getBoundingClientRect();
        const f       = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const model   = buildTimelineModel();
        if (!model.length) return;

        const totalMs = model[model.length - 1].endMs;
        const targetMs = f * totalMs;

        const entry = model.find(e => targetMs <= e.endMs) ?? model[model.length - 1];

        if (entry.isCurrent) {
            // Scrub within current segment — allow freely
            const seg = metadata.segments[entry.segId];
            const targetVideoMs = seg.startMs + (targetMs - entry.startMs);
            pluginSeeking = true;
            video.currentTime = targetVideoMs / 1000;
        } else {
            // Dragged into history → undo choice prompt
            showUndoChoicePrompt('drag');
        }
    }

    // ================================================================
    // VIRTUAL TIME DISPLAY
    // ================================================================

    function updateVirtualTime() {
        const el = document.getElementById('bc-virtual-time');
        if (!el || !currentSegmentId) return;

        let ms = 0;
        for (const e of segmentHistory) ms += e.endMs - e.startMs;
        const seg = metadata.segments[currentSegmentId];
        if (seg) ms += Math.max(0, (video.currentTime * 1000) - seg.startMs);

        el.textContent = formatMs(Math.max(0, ms));
    }

    function formatMs(ms) {
        const s = Math.floor(ms / 1000);
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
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

    let styleInjected = false;
    function injectHideStyles() {
        if (styleInjected) return;
        const player = document.querySelector('.videoPlayerContainer, .htmlVideoPlayer');
        if (!player) return;

        // Inject a <style> tag once
        const s = document.createElement('style');
        s.id = 'bc-hide-native';
        s.textContent = `
            /* Bandersnatch plugin — hide native seekbar & time display */
            .videoPlayerContainer .sliderContainer,
            .videoPlayerContainer .osdPositionSlider,
            .videoPlayerContainer .playerPositionSlider,
            .videoPlayerContainer [data-type="positionSlider"],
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

    function createOverlays() {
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

        document.body.appendChild(choiceOverlayEl);
        document.body.appendChild(seekPromptEl);
        document.body.appendChild(ambiguousPromptEl);
        document.body.appendChild(timelineContainerEl);

        // Drag interaction
        initTimelineDrag();

        // Build initial timeline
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
