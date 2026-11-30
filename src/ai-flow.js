import { buildAiEvidence } from './ai-payload.js';
import { CAPTURE_ICONS, INFER_NAMES, SAVE_NAMES, LOAD_IMAGES } from './ai-messages.js';
import { collectAiIcons } from './ai-icon.js';
import { AI_BATCH_SIZE } from './ai-client.js';
import { collectTargets } from './collector.js';
import { checkName } from './detector.js';
import { createFingerprint, createPageKey, exactFingerprintMatch, hasIndependentAction } from './previous-fingerprint.js';
import { animatedSvgs, withoutSvgFrames } from './svg-animation.js';

const memo = new WeakMap();
const loggedResponses = new WeakSet();
const duplicateLinks = new Map();
const MAX_DUPLICATE_LINKS = 128;
const MAX_LINK_MARKUP_LENGTH = 16000;
const FAILED_REQUEST_COOLDOWN_MS = 60000;
let duplicateLinksPage;
let network = Promise.resolve();

function newRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function duplicateLinkKey(element, fingerprint, evidence) {
  if (fingerprint?.sharedLink) return fingerprint.canonical;
  if (fingerprint?.reason !== 'ambiguous-element' || !element.matches('a[href]')) return null;
  const href = element.href;
  if (!element.getAttribute('href').trim() || typeof href !== 'string' || !/^https?:\/\//i.test(href) || href.includes('#')) return null;
  const markup = element.outerHTML;
  if (markup.length > MAX_LINK_MARKUP_LENGTH) return null;
  // Keep the original destination (including the query) and markup local.
  return JSON.stringify([href, markup, evidence]);
}

function freshWork(work) {
  const seen = new Set();
  return work.filter(({ request }) => {
    if (request.promise || seen.has(request)) return false;
    seen.add(request);
    return true;
  });
}

function requestSignature(element, pageKey, evidence, fingerprint) {
  const independentAction = hasIndependentAction(element);
  const canonical = fingerprint?.canonical;
  // The full destination and native state stay local, including query and fragment.
  return JSON.stringify({
    pageKey, evidence,
    attributes: ['href', 'target', 'download', 'data-action', 'data-command', 'formaction']
      .map((attr) => element.getAttribute(attr)),
    href: typeof element.href === 'string' ? element.href : null,
    state: [element.disabled, element.checked, element.selected, element.open],
    fingerprint: independentAction ? withoutSvgFrames(canonical) : canonical,
    icons: independentAction ? null : animatedSvgs(element).map((svg) => svg.outerHTML),
    // The provider sees only a shortened path. Reused banners can change just the query.
    images: [...element.querySelectorAll('img, picture > source')].map((image) =>
      ['src', 'srcset', 'sizes', 'media'].map((attribute) => image.getAttribute(attribute))),
  });
}

function matchingTargets(work, pageKey, readOriginal) {
  if (!work.length) return [];
  const currentTargets = new Set(collectTargets(document));
  return readOriginal(() => work.flatMap((item) => {
    const { element, entry, request } = item;
    if (!currentTargets.has(element)) return [];
    const now = checkName(element);
    if (now.status !== entry.status || now.name !== entry.currentName || now.role !== entry.role
      || (now.reason ?? null) !== (entry.reason ?? null) || (now.hiddenText ?? null) !== (entry.hiddenText ?? null)) return [];
    const current = request.fingerprint || request.linkKey ? createFingerprint(element) : null;
    const evidence = buildAiEvidence(element, entry);
    if (request.linkKey && duplicateLinkKey(element, current, evidence) !== request.linkKey) return [];
    if (requestSignature(element, pageKey, evidence, current) !== request.signature) return [];
    return [{ ...item, exactMatch: exactFingerprintMatch(request.fingerprint, current) }];
  }));
}

export async function resolveAiResults(result, fingerprints, { isCurrent, snapshotIsCurrent, applyMatches, carouselAi, carouselBanners },
  runtime = globalThis.chrome?.runtime) {
  const pageKey = createPageKey(result.pageUrl);
  if (duplicateLinksPage !== result.pageUrl) {
    duplicateLinks.clear();
    duplicateLinksPage = result.pageUrl;
  }
  if (!pageKey || !runtime?.sendMessage || !runtime.id || window !== window.top
    || !result.report.some((entry) => entry.match.decision === 'ai')) return;

  const pendingLinks = new Map();
  const readOriginal = (fn) => result.withOriginalLabels ? result.withOriginalLabels(fn) : fn();
  const work = readOriginal(() => result.report.flatMap((entry, index) => {
    if (entry.match.decision !== 'ai') return [];
    const target = result.missing[index];
    const { element } = target;
    const banner = carouselBanners.get(element);
    const evidence = buildAiEvidence(element, entry);
    const fingerprint = fingerprints[index]?.eligible ? fingerprints[index] : null;
    const signature = requestSignature(element, pageKey, evidence, fingerprint);
    const linkKey = duplicateLinkKey(element, fingerprints[index], evidence);
    const existing = linkKey ? duplicateLinks.get(linkKey) : memo.get(element);
    const shared = pendingLinks.get(linkKey);
    const cached = existing?.signature === signature && existing.expires > Date.now() ? existing : null;
    if (!shared && !cached && !carouselAi.allows(banner)) {
      entry.aiStatus = 'carousel-deferred';
      return [];
    }
    const request = shared ?? cached ?? { signature, payload: { requestId: newRequestId(), ...evidence }, fingerprint, linkKey };
    if (linkKey) pendingLinks.set(linkKey, request);
    request.isCurrent = isCurrent;
    request.snapshotIsCurrent = snapshotIsCurrent;
    if (!shared || (banner && carouselAi.allows(banner))) request.target = { element, entry, banner };
    return [{ element, target, entry, request, reused: Boolean(shared || cached), priority: banner && carouselAi.priority(banner) }];
  }));
  work.sort((a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)));

  function activeTargets(items) {
    const active = items.filter(({ request }) => request.isCurrent())
      .map(({ request }) => ({ ...request.target, request }));
    const recheck = active.filter(({ request }) => !request.snapshotIsCurrent());
    if (!recheck.length) return active;
    const valid = new Set(matchingTargets(recheck, pageKey, readOriginal).map(({ request }) => request));
    return active.filter(({ request }) => request.snapshotIsCurrent() || valid.has(request));
  }

  for (let offset = 0; offset < work.length; offset += AI_BATCH_SIZE) {
    if (!isCurrent()) return;
    const batch = work.slice(offset, offset + AI_BATCH_SIZE);
    const fresh = freshWork(batch);
    if (fresh.length) {
      const send = network.then(async () => {
        // A newer scan can take ownership of a pending request during image preparation.
        const active = activeTargets(fresh).filter(({ banner }) => carouselAi.allows(banner));
        if (!active.length) return { status: 'stale' };
        const sameImageTarget = ({ request, element }) => request.isCurrent() && request.target.element === element;
        const captured = await collectAiIcons(active, async (viewport, rects) => {
          if (!active.every(sameImageTarget)) return { images: [], status: 'scan-changed' };
          return runtime.sendMessage({ type: CAPTURE_ICONS, pageKey, viewport, rects });
        }, async (sources) => {
          const currentIds = new Set(active.filter(sameImageTarget).map(({ request }) => request.payload.requestId));
          const items = sources.filter(({ requestId }) => currentIds.has(requestId));
          return items.length ? runtime.sendMessage({ type: LOAD_IMAGES, pageKey, items }) : { images: [] };
        }).catch(() => null);
        const verified = new Set(activeTargets(active).filter(({ banner }) => carouselAi.allows(banner)).map(({ request }) => request));
        const current = active.filter(({ request }) => verified.has(request));
        if (!current.length) return { status: 'stale' };
        try {
          const items = current.map((item) => {
            const { request } = item;
            const image = sameImageTarget(item) ? captured?.images.get(request.payload.requestId)?.() : undefined;
            request.imageSource = image?.source;
            return { payload: request.payload, fingerprint: request.fingerprint, image: image?.data };
          });
          const imageStatus = items.every(({ image }) => image) ? 'attached'
            : captured?.status === 'captured' ? 'geometry-changed' : captured?.status || 'scan-changed';
          for (const { request } of current) carouselAi.sent(request.target.banner);
          return await runtime.sendMessage({ type: INFER_NAMES, pageKey, items, imageStatus });
        } catch { return { status: 'unavailable' }; }
      });
      network = send.then(() => {}, () => {});
      for (const { element, request } of fresh) {
        request.expires = Infinity;
        if (request.linkKey) {
          duplicateLinks.delete(request.linkKey);
          if (duplicateLinks.size >= MAX_DUPLICATE_LINKS) duplicateLinks.delete(duplicateLinks.keys().next().value);
          duplicateLinks.set(request.linkKey, request);
        } else memo.set(element, request);
        request.promise = send.then((response) => {
          const reply = response?.results?.find((row) => row.requestId === request.payload.requestId);
          const status = reply ? 'ok' : response?.status === 'ok' ? 'stale' : response?.status || 'unavailable';
          request.expires = status === 'ok' ? Infinity : status === 'stale' ? 0
            : response?.retryAt ?? Date.now() + FAILED_REQUEST_COOLDOWN_MS;
          return { status, label: reply?.label, model: response?.model,
            httpStatus: reply?.httpStatus ?? response?.httpStatus, requestCount: reply?.requestCount ?? response?.requestCount,
            retryAt: response?.retryAt };
        });
      }
    }

    const replies = await Promise.all(batch.map(({ request }) => request.promise));
    if (!isCurrent()) {
      if (batch.some(({ reused }) => !reused)) {
        console.info('[FocusBridge AI] 새 검사가 시작되어 이전 검사에는 AI 응답을 반영하지 않았습니다.');
      }
      return;
    }
    const failure = replies.find(({ status }) => status !== 'ok' && status !== 'stale');
    result.aiStatus = failure?.status ?? (replies.every(({ status }) => status === 'stale') ? 'stale' : 'ok');
    const ready = batch.flatMap((item, i) => {
      const { entry } = item;
      const { status, label, model, httpStatus, requestCount } = replies[i];
      entry.aiStatus = status === 'ok' ? (label ? 'stale-element' : 'no-label') : status;
      entry.aiModel = model;
      entry.aiHttpStatus = httpStatus;
      entry.aiRequestCount = requestCount;
      entry.aiReused = item.reused;
      entry.aiImageSource = item.request.imageSource ?? 'none';
      return status === 'ok' && label ? [{ ...item, label }] : [];
    });
    const exactMatches = new Set();
    const matching = matchingTargets(ready, pageKey, readOriginal);
    for (const { element, entry, label, exactMatch } of matching) {
      if (exactMatch) exactMatches.add(element);
      // Keep a banner's fallback until a usable AI name can replace it.
      entry.match = { decision: 'confirm', pattern: 'AI', label, score: 0, candidates: [], source: 'ai',
        ...(entry.match.fallback ? { fallback: entry.match.fallback } : {}) };
      entry.aiStatus = 'label-ready';
    }
    if (matching.length) applyMatches(matching.map(({ target }) => target), matching.map(({ entry }) => entry));

    const unsaved = new Map();
    for (const { element, entry, request } of batch) {
      if (entry.aiStatus !== 'label-ready') continue;
      if (entry.labelApplied !== true || !element.isConnected || element.getAttribute('aria-label') !== entry.match.label) {
        entry.labelApplied = false;
        entry.aiStorage = 'not-applied';
        continue;
      }
      entry.aiStorage = !request.fingerprint ? 'ineligible' : request.saved ? 'already-saved'
        : exactMatches.has(element) ? 'pending' : 'fingerprint-changed';
      if (entry.aiStorage === 'pending' && !request.saving) unsaved.set(request.payload.requestId, request);
    }
    if (unsaved.size && isCurrent()) {
      const saved = Promise.resolve().then(() => runtime.sendMessage({ type: SAVE_NAMES, pageKey, ids: [...unsaved.keys()] }))
        .catch(() => null);
      // The next scan can apply the same response before this save finishes.
      for (const [requestId, request] of unsaved) {
        request.saving = saved.then((reply) => {
          const outcome = reply?.results?.find((row) => row.requestId === requestId);
          if (outcome && outcome.status !== 'storage-error') request.saved = true;
          // A worker restart or expiry can discard an unused save ticket.
          if (!outcome && reply?.status === 'ok') request.expires = 0;
          return outcome?.status || 'storage-error';
        }).finally(() => { request.saving = null; });
      }
    }
    if (batch.some(({ entry }) => entry.aiStorage === 'pending')) {
      await Promise.all(batch.filter(({ entry }) => entry.aiStorage === 'pending').map(async ({ entry, request }) => {
        entry.aiStorage = await request.saving || 'storage-error';
      }));
    }
    // A reused response may never have been logged if its original scan became stale.
    const firstResults = [];
    const seen = new Set();
    for (const item of batch) {
      if (loggedResponses.has(item.request) || seen.has(item.request)) continue;
      seen.add(item.request);
      firstResults.push(item);
    }
    if (firstResults.length) {
      console.groupCollapsed('[FocusBridge AI] 응답 결과');
      console.table(firstResults.map(({ entry }) => ({
        model: entry.aiModel,
        status: entry.labelApplied && entry.aiStatus === 'label-ready' ? 'applied' : entry.aiStatus,
        requests: entry.aiRequestCount,
        reused: entry.aiReused,
        http: entry.aiHttpStatus,
        imageSource: entry.aiImageSource,
        label: entry.match.source === 'ai' ? entry.match.label : null,
        storage: entry.aiStorage,
        selector: entry.selector,
      })));
      console.groupEnd();
      for (const { request } of firstResults) loggedResponses.add(request);
    }
    if (failure) return failure.status === 'service-unavailable' ? failure.retryAt : undefined;
  }
}
