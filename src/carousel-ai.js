const CAROUSEL = '[aria-roledescription="carousel" i], [data-carousel], .carousel, .slick-slider, .swiper, .swiper-container';
const SLIDE = '[aria-roledescription="slide" i], [data-carousel-slide], .swiper-slide, .slick-slide, .carousel-item';
const ACTIVE = '[aria-current="true"], [data-active="true"], .swiper-slide-active, .slick-current, .carousel-item.active';
const CONTROLS = '.swiper-button-prev, .swiper-button-next, .swiper-pagination-bullet, .slick-prev, .slick-next, '
  + '.slick-dots button, .dot-navi a, .dot-navi button, .carousel-control-prev, .carousel-control-next, [data-slide-to], [data-bs-slide-to], '
  + '[data-carousel-prev], [data-carousel-next]';
const AUTO_INTERVAL_MS = 15000;
const INTERACTION_MS = 4000;

function rootOf(element) {
  const root = element.closest(`${CAROUSEL}, .swiper-wrapper`);
  return root?.matches('.swiper-wrapper') ? root.parentElement : root;
}

export function carouselBanner(element, entry) {
  if (entry.role !== 'link' || entry.status !== 'empty') return null;
  const slide = element.closest(SLIDE);
  const root = slide && rootOf(slide);
  if (!root) return null;
  const image = element.querySelector('img');
  if (!(entry.match?.pattern === 'BANNER' || (image
    && ![entry.context.parentText, entry.context.prevSiblingText, entry.context.nextSiblingText].some(Boolean)))) return null;
  return { element, image, slide, root };
}

function visibleArea({ element, image, root }) {
  if (!element.isConnected || !root.contains(element)) return 0;
  let rect = element.getBoundingClientRect();
  if ((!rect.width || !rect.height) && element.contains(image)) rect = image.getBoundingClientRect();
  const frame = root.getBoundingClientRect();
  const width = Math.min(rect.right, frame.right, innerWidth) - Math.max(rect.left, frame.left, 0);
  const height = Math.min(rect.bottom, frame.bottom, innerHeight) - Math.max(rect.top, frame.top, 0);
  return width > 0 && height > 0 ? width * height : 0;
}

function bannerKey(element) {
  const images = [...element.querySelectorAll('img, picture > source')].map((image) =>
    ['src', 'srcset', 'sizes', 'media'].map((attribute) => image.getAttribute(attribute)));
  return JSON.stringify([element.href, images]);
}

export function createCarouselAi(scheduleScan) {
  let states = new WeakMap();
  let banners = [];
  let timer = null;
  let retryAt = Infinity;

  function stateFor(root) {
    if (!states.has(root)) states.set(root, { nextAt: 0, choice: null, intent: null });
    return states.get(root);
  }

  function scheduleAt(time) {
    if (retryAt <= time) return;
    clearTimeout(timer);
    retryAt = time;
    timer = setTimeout(() => {
      retryAt = Infinity;
      if (document.visibilityState === 'visible') scheduleScan();
    }, Math.max(0, time - Date.now()));
  }

  function choose(candidates) {
    for (const { root } of banners) stateFor(root).choice = null;
    banners = candidates;
    const now = Date.now();
    const choices = new Map();
    for (const banner of candidates) {
      const { root, slide, element } = banner;
      const state = stateFor(root);
      const area = visibleArea(banner);
      if (!area) continue;
      const intent = state.intent?.until > now ? state.intent : null;
      const focused = Boolean(intent?.focus && element.contains(intent.focus));
      const active = slide.matches(ACTIVE);
      const rank = focused ? 2 : active ? 1 : 0;
      const current = choices.get(root);
      if (!current || rank > current.rank || (rank === current.rank && area > current.area)) {
        choices.set(root, { ...banner, area, active, rank });
      }
    }
    for (const [root, choice] of choices) stateFor(root).choice = { ...choice, key: bannerKey(choice.element) };
  }

  function priority({ element, root }) {
    const intent = stateFor(root).intent;
    return Boolean(intent?.until > Date.now() && (intent.focus ? element.contains(intent.focus)
      : bannerKey(element) !== intent.before));
  }

  function allows(banner) {
    if (!banner) return true;
    const state = stateFor(banner.root);
    if (state.choice?.element !== banner.element || document.visibilityState !== 'visible' || !visibleArea(banner)) return false;
    if (state.choice.active && !banner.slide.matches(ACTIVE) && state.choice.rank !== 2) return false;
    if (priority(banner) || Date.now() >= state.nextAt) return true;
    scheduleAt(state.nextAt);
    return false;
  }

  function sent(banner) {
    if (!banner) return;
    const state = stateFor(banner.root);
    state.nextAt = Date.now() + AUTO_INTERVAL_MS;
    if (priority(banner)) state.intent = null;
  }

  function interaction(event) {
    const element = event.composedPath()[0];
    if (!event.isTrusted || !(element instanceof Element)) return;
    if (event.type === 'click' && !element.closest(CONTROLS)) return;
    if (event.type === 'keydown' && !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const root = rootOf(element) || banners.find((banner) => banner.root.contains(element))?.root;
    if (!root) return;
    const state = stateFor(root);
    const until = Date.now() + INTERACTION_MS;
    if (event.type === 'focusin') {
      if (!banners.some((banner) => banner.root === root && banner.element.contains(element))) return;
      state.intent = { focus: element, until };
    } else {
      state.intent = { before: state.choice?.key, until };
    }
    scheduleScan();
  }

  function viewportChanged(event) {
    if (document.visibilityState !== 'visible') return;
    if (banners.some((banner) => {
      const choice = stateFor(banner.root).choice;
      return (event.type === 'visibilitychange' || !choice || !visibleArea(choice)) && visibleArea(banner) > 0;
    })) scheduleScan();
  }

  function reset() {
    states = new WeakMap();
    banners = [];
    clearTimeout(timer);
    retryAt = Infinity;
  }

  return { choose, allows, sent, priority, interaction, viewportChanged, reset };
}
