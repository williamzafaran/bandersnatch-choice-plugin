/**
 * generate-metadata.js
 * Converts the original Netflix SegmentMap.js, bandersnatch.js, and choices/en.js
 * assets into the full v2 bandersnatch-metadata.json schema used by the Jellyfin plugin.
 *
 * Run from the repo root (with assets/ temporarily present):
 *   node generate-metadata.js
 */

const fs   = require('fs');
const path = require('path');

// ── Load source files ────────────────────────────────────────────────────────

const assetsDir = path.join(__dirname, 'assets');

if (!fs.existsSync(assetsDir)) {
    console.log('ℹ️  assets/ directory not found — skipping regeneration.');
    console.log('   The existing Web/bandersnatch-metadata.json is already complete.');
    process.exit(0);
}

// SegmentMap.js declares global SegmentMap
let SegmentMap;
{
    const raw = fs.readFileSync(path.join(assetsDir, 'SegmentMap.js'), 'utf8');
    const sandboxed = {};
    new Function(raw + '\nthis.SegmentMap = SegmentMap;').call(sandboxed);
    SegmentMap = sandboxed.SegmentMap;
}

// bandersnatch.js declares global bandersnatch
let bv;
{
    const raw = fs.readFileSync(path.join(assetsDir, 'bandersnatch.js'), 'utf8');
    const sandboxed = {};
    new Function(raw + '\nthis.bandersnatch = bandersnatch;').call(sandboxed);
    bv = sandboxed.bandersnatch.videos['80988062'].interactiveVideoMoments.value;
}

// choices/en.js declares global en
let choiceLabels;
{
    const raw = fs.readFileSync(path.join(assetsDir, 'choices', 'en.js'), 'utf8');
    const sandboxed = {};
    new Function(raw + '\nthis.en = en;').call(sandboxed);
    choiceLabels = sandboxed.en ?? {};
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const DEFAULT_DURATION_MS = 18734000;
const rawSegments = SegmentMap.segments;
const rawMoments  = bv.momentsBySegment ?? {};

function resolveDefaultNext(rawNext) {
    if (!rawNext) return null;
    if (rawNext.startsWith('nsg-')) return null;
    if (!rawSegments[rawNext]) return null;
    return rawNext;
}

// ── Build full schema ────────────────────────────────────────────────────────

const out = {
    version: 2,
    initialSegment: SegmentMap.initialSegment || '1A',
    detection: {
        titleContains: 'Bandersnatch',
        durationMs: DEFAULT_DURATION_MS,
        durationToleranceMs: 1800000
    },
    initialState:  bv.stateHistory  ?? {},
    preconditions: bv.preconditions ?? {},
    segmentGroups: bv.segmentGroups ?? {},
    choicePoints:  {},
    segments:      {}
};

let momentCount     = 0;
let impressionCount = 0;
let actionCount     = 0;

for (const [segId, seg] of Object.entries(rawSegments)) {
    const segMomentsRaw = (rawMoments[segId] ?? []).slice().sort((a, b) => a.startMs - b.startMs);
    const enSegLabels   = choiceLabels[segId] ?? {};

    const impressions = [];
    const moments     = [];
    const actions     = [];

    for (const m of segMomentsRaw) {
        // 1. State impression triggers (e.g. notification:playbackImpression)
        if (!m.choices && m.impressionData?.type === 'userState' && m.impressionData?.data?.persistent) {
            impressions.push({
                startMs:      m.startMs,
                endMs:        m.endMs,
                precondition: m.precondition ?? null,
                set:          m.impressionData.data.persistent
            });
            impressionCount++;
            continue;
        }

        // 2. Notification actions (e.g. exitToPostPlay in 0cr1/0cr2/0Cr4)
        if (m.type === 'notification:action' && m.action) {
            actions.push({
                startMs: m.startMs,
                endMs:   m.endMs,
                type:    m.action.type
            });
            actionCount++;
            continue;
        }

        // 3. Interactive choice moments (scene:cs_bs, scene:interstitialPostPlay_v2, scene:cs_bs_phone)
        if (m.choices && m.choices.length > 0) {
            const isPhone = m.type === 'scene:cs_bs_phone';
            const options = m.choices.map((c, idx) => {
                const defaultPhoneText = c.code ? `DIAL ${c.code}` : 'WRONG NUMBER';
                const label = enSegLabels[c.id]
                    ?? c.text
                    ?? (isPhone ? defaultPhoneText : null)
                    ?? c.id
                    ?? `Option ${idx + 1}`;
                const set   = (c.impressionData?.type === 'userState' && c.impressionData?.data?.persistent)
                    ? c.impressionData.data.persistent
                    : null;

                return {
                    id:            c.id ?? null,
                    text:          label,
                    nextSegmentId: c.segmentId && rawSegments[c.segmentId] ? c.segmentId : null,
                    sg:            c.sg ?? null,
                    code:          c.code ?? null,
                    set
                };
            });

            const momentSet = (m.impressionData?.type === 'userState' && m.impressionData?.data?.persistent)
                ? m.impressionData.data.persistent
                : null;

            moments.push({
                id:                 m.id ?? segId,
                type:               m.type,
                appearMs:           isPhone ? (m.uiDisplayMS ?? m.startMs) : m.startMs,
                endMs:              m.endMs,
                immediate:          !(m.config?.disableImmediateSceneTransition ?? true),
                defaultChoiceIndex: typeof m.defaultChoiceIndex === 'number' ? m.defaultChoiceIndex : 0,
                precondition:       m.precondition ?? null,
                code:               m.inputConfig?.sequence ?? null,
                set:                momentSet,
                options
            });
            momentCount++;
        }
    }

    // Backward-compatible choicePoint entry for any older cached client JS
    let legacyCpId = null;
    for (let mi = moments.length - 1; mi >= 0; mi--) {
        const m = moments[mi];
        if (m.options.length > 0 && m.options.every(o => o.nextSegmentId)) {
            legacyCpId = segId;
            out.choicePoints[segId] = {
                label:         segId,
                appearMs:      m.appearMs,
                segmentEndMs:  m.endMs,
                requiredState: {},
                options:       m.options.map((o, idx) => ({
                    text:          o.text,
                    nextSegmentId: o.nextSegmentId,
                    isDefault:     idx === m.defaultChoiceIndex
                }))
            };
            break;
        }
    }

    out.segments[segId] = {
        startMs:       seg.startTimeMs,
        // Keep non-nullable numeric endMs (IDNT has undefined endTimeMs in SegmentMap)
        endMs:         typeof seg.endTimeMs === 'number' ? seg.endTimeMs : DEFAULT_DURATION_MS,
        choicePointId: legacyCpId,
        defaultNext:   resolveDefaultNext(seg.defaultNext),
        hasGroup:      segId in (bv.segmentGroups ?? {}),
        impressions,
        moments,
        actions
    };
}

// ── Write output ─────────────────────────────────────────────────────────────

const outPath = path.join(__dirname, 'Web', 'bandersnatch-metadata.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8');

const segCount = Object.keys(out.segments).length;
const sgCount  = Object.keys(out.segmentGroups).length;
const pcCount  = Object.keys(out.preconditions).length;

console.log(`✅ Generated bandersnatch-metadata.json (v2 full graph)`);
console.log(`   Segments:       ${segCount}`);
console.log(`   Choice moments: ${momentCount}`);
console.log(`   Impressions:    ${impressionCount}`);
console.log(`   Actions:        ${actionCount}`);
console.log(`   SegmentGroups:  ${sgCount}`);
console.log(`   Preconditions:  ${pcCount}`);
console.log(`   Output:         ${outPath}`);
