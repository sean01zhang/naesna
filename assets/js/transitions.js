(function () {
  'use strict';

  var STORAGE_KEY = 'nav-transition';
  var ENTRY_PREFIX = 'nav-entry:';
  var LAST_PAGE_KEY = 'nav-last-page';
  var LAST_PAGE_MAX_AGE_MS = 2500;
  var MAX_DELTA = 420;
  var SWIPE_BIAS_X = 40;
  var MIN_SCALE = 0.58;
  var MAX_SCALE = 0.86;
  var FAILSAFE_MS = 460;
  var NAV_PROPS = [
    '--nav-dx',
    '--nav-dy',
    '--nav-scale',
    '--nav-origin-x',
    '--nav-origin-y',
    '--nav-clip-top',
    '--nav-clip-right',
    '--nav-clip-bottom',
    '--nav-clip-left',
    '--nav-clip-open-top',
    '--nav-clip-open-bottom'
  ];
  var root = document.documentElement;
  var initialTransitionRan = Boolean(
    window.__navTransition || root.dataset.navTransition
  );
  var isExiting = false;
  var exitTimer = null;
  var bfcacheRaf = null;
  var activeEntranceMain = null;
  var activeEntranceHandler = null;

  function prefersReducedMotion() {
    return (
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function normalizePath(pathname) {
    if (!pathname) return '/';
    var p = pathname.replace(/\/+/g, '/');
    if (p.length > 1 && p.charAt(p.length - 1) === '/') {
      p = p.slice(0, -1);
    }
    return p || '/';
  }

  // Classify site paths into spatial rank (left-to-right nav order) and depth.
  // Home: / (rank 0, depth 0)
  // Posts list: /posts/ (rank 1, depth 1)
  // Tags list / term: /tags/ (rank 2, depth 1), /tags/<term>/ (rank 2, depth 2)
  // Single post: /posts/<slug>/ or /updates/<slug>/ (rank 1, depth 2)
  function classifyPath(pathname) {
    var p = normalizePath(pathname).toLowerCase();
    if (p === '/') {
      return { kind: 'home', rank: 0, depth: 0 };
    }
    if (p === '/posts' || p.indexOf('/posts/page/') === 0) {
      return { kind: 'list', rank: 1, depth: 1 };
    }
    if (p === '/updates' || p.indexOf('/updates/page/') === 0) {
      return { kind: 'list', rank: 1, depth: 1 };
    }
    if (p.indexOf('/posts/') === 0 || p.indexOf('/updates/') === 0) {
      return { kind: 'post', rank: 1, depth: 2 };
    }
    if (p === '/tags' || p.indexOf('/tags/page/') === 0) {
      return { kind: 'tags', rank: 2, depth: 1 };
    }
    if (p.indexOf('/tags/') === 0) {
      return { kind: 'tag-term', rank: 2, depth: 2 };
    }
    var segments = p.split('/').filter(Boolean);
    return { kind: 'other', rank: 1.5, depth: segments.length };
  }

  function resolveSwipeDirection(from, to) {
    if (to.rank !== from.rank) {
      return to.rank > from.rank ? 'right' : 'left';
    }
    if (to.depth !== from.depth) {
      return to.depth > from.depth ? 'right' : 'left';
    }
    return 'right';
  }

  function isBackForwardNavigation() {
    try {
      if (window.performance && window.performance.getEntriesByType) {
        var entries = window.performance.getEntriesByType('navigation');
        if (entries && entries.length && entries[0].type === 'back_forward') {
          return true;
        }
      }
      if (window.performance && window.performance.navigation) {
        return window.performance.navigation.type === 2;
      }
    } catch (err) {}
    return false;
  }

  function consumeLastPage() {
    try {
      var raw = sessionStorage.getItem(LAST_PAGE_KEY);
      if (!raw) return null;
      sessionStorage.removeItem(LAST_PAGE_KEY);
      return JSON.parse(raw);
    } catch (err) {
      return null;
    }
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function captureRect(el) {
    if (!el || !el.getBoundingClientRect) return null;
    var r = el.getBoundingClientRect();
    return {
      top: Math.round(r.top),
      left: Math.round(r.left),
      width: Math.round(r.width),
      height: Math.round(r.height),
      vw: window.innerWidth,
      vh: window.innerHeight
    };
  }

  function readEntryMetadata(path) {
    try {
      var raw = sessionStorage.getItem(ENTRY_PREFIX + path);
      return raw ? JSON.parse(raw) : null;
    } catch (err) {
      return null;
    }
  }

  function clearNavProps() {
    for (var i = 0; i < NAV_PROPS.length; i++) {
      root.style.removeProperty(NAV_PROPS[i]);
    }
  }

  function applyFlipGeometry(main, rect, isSwipeExpand) {
    var mainRect = main.getBoundingClientRect();
    var vw = window.innerWidth || (rect && rect.vw) || 1280;
    var vh = window.innerHeight || (rect && rect.vh) || 800;
    var W = Math.max(1, mainRect.width || vw);
    var H = Math.max(1, mainRect.height || vh);

    // Anchor around the center of the currently visible slice of <main>
    // so long posts and scrolled exits morph cleanly within the viewport.
    var visTop = clamp(mainRect.top, 0, vh);
    var visBottom = clamp(mainRect.bottom, 0, vh);
    var visH = Math.max(180, visBottom - visTop);
    var visCenterX = mainRect.left + W / 2;
    var visCenterY = visTop + visH / 2;
    var originYNum = Math.round(clamp(visCenterY - mainRect.top, 0, H));

    // Open-state vertical clip stays at/outside the viewport edges so tall
    // articles do not waste clip-path animation time off-screen.
    var openTop = Math.max(0, Math.round(-mainRect.top - 40));
    var openBottom = Math.max(0, Math.round(mainRect.bottom - vh - 40));

    var dx;
    var dy;
    var scale;
    var clipLeft;
    var clipRight;
    var clipTop;
    var clipBottom;

    if (
      rect &&
      typeof rect.top === 'number' &&
      typeof rect.left === 'number'
    ) {
      var cardW = Math.max(40, rect.width || 0);
      var cardH = Math.max(40, rect.height || 0);
      var cardCenterX = rect.left + cardW / 2;
      var cardCenterY = rect.top + cardH / 2;

      dx = clamp(
        Math.round(cardCenterX - visCenterX + (isSwipeExpand ? SWIPE_BIAS_X : 0)),
        -MAX_DELTA,
        MAX_DELTA
      );
      dy = clamp(Math.round(cardCenterY - visCenterY), -MAX_DELTA, MAX_DELTA);

      var ratioW = clamp(cardW / W, 0.25, 1.1);
      var ratioH = clamp(cardH / visH, 0.15, 1.1);
      scale =
        Math.round(
          clamp(0.55 * ratioW + 0.45 * ratioH, MIN_SCALE, MAX_SCALE) * 1000
        ) / 1000;

      var targetLocalW = clamp(cardW / scale, W * 0.45, W);
      var minLocalH = Math.min(visH * 0.26, H * 0.6);
      var maxLocalH = Math.min(visH, H);
      var targetLocalH = clamp(cardH / scale, minLocalH, maxLocalH);

      var insetX = clamp(
        Math.max(0, Math.round((W - targetLocalW) / 2)),
        0,
        Math.round(W * 0.28)
      );
      clipLeft = insetX;
      clipRight = insetX;

      var minBoxH = Math.min(80, H);
      var boxTop = clamp(
        Math.round(originYNum - targetLocalH / 2),
        0,
        Math.max(0, Math.round(H - minBoxH))
      );
      var boxBottom = clamp(
        Math.round(boxTop + targetLocalH),
        Math.min(Math.round(H), boxTop + Math.round(minBoxH)),
        Math.round(H)
      );
      clipTop = Math.max(openTop, boxTop);
      clipBottom = Math.max(openBottom, Math.max(0, Math.round(H - boxBottom)));
    } else {
      dx = isSwipeExpand ? SWIPE_BIAS_X : 0;
      dy = 60;
      scale = 0.76;
      var fallbackX = Math.round(W * 0.08);
      clipLeft = fallbackX;
      clipRight = fallbackX;
      var halfH = Math.round(Math.min(visH, H) * 0.24);
      clipTop = Math.max(openTop, Math.max(0, originYNum - halfH));
      clipBottom = Math.max(
        openBottom,
        Math.max(0, Math.round(H - (originYNum + halfH)))
      );
    }

    // Never allow vertical clip insets to collapse the box to 0 height.
    if (clipTop + clipBottom > Math.max(0, H - 80)) {
      clipTop = openTop;
      clipBottom = openBottom;
    }

    root.style.setProperty('--nav-dx', dx + 'px');
    root.style.setProperty('--nav-dy', dy + 'px');
    root.style.setProperty('--nav-scale', String(scale));
    root.style.setProperty('--nav-origin-x', '50%');
    root.style.setProperty('--nav-origin-y', originYNum + 'px');
    root.style.setProperty('--nav-clip-top', clipTop + 'px');
    root.style.setProperty('--nav-clip-right', clipRight + 'px');
    root.style.setProperty('--nav-clip-bottom', clipBottom + 'px');
    root.style.setProperty('--nav-clip-left', clipLeft + 'px');
    root.style.setProperty('--nav-clip-open-top', openTop + 'px');
    root.style.setProperty('--nav-clip-open-bottom', openBottom + 'px');
  }

  function resolveExitConfig(entry) {
    if (entry && entry.type === 'list-to-post') {
      return {
        mode: 'expand',
        duration: 190,
        rect: entry.rect || null
      };
    }
    if (entry && entry.type === 'home-to-post') {
      return {
        mode: 'swipe-expand',
        duration: 190,
        rect: entry.rect || null
      };
    }
    if (entry && entry.type === 'swipe' && entry.dir === 'left') {
      return {
        mode: 'swipe-left',
        duration: 150
      };
    }
    return {
      mode: 'swipe-right',
      duration: 150
    };
  }

  function cleanupExit() {
    isExiting = false;
    if (exitTimer) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    delete root.dataset.navExit;
    clearNavProps();
    var main = document.querySelector('main');
    if (main) {
      main.style.animation = '';
      main.style.transform = '';
      main.style.transformOrigin = '';
      main.style.clipPath = '';
      main.style.opacity = '';
    }
    var aside = document.querySelector('aside');
    if (aside) {
      aside.style.animation = '';
      aside.style.opacity = '';
    }
  }

  function runPostExit(e, fromPath, href, payload) {
    var main = document.querySelector('main');
    if (!main) return;

    e.preventDefault();
    isExiting = true;

    if (root.dataset.navTransition) {
      cleaned = false;
      cleanup();
    }

    var entry = readEntryMetadata(fromPath);
    var cfg = resolveExitConfig(entry);

    if (cfg.mode === 'expand' || cfg.mode === 'swipe-expand') {
      applyFlipGeometry(main, cfg.rect, cfg.mode === 'swipe-expand');
    }

    var finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      if (exitTimer) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
      main.removeEventListener('animationend', onExitEnd, false);
      try {
        payload.ts = Date.now();
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
      } catch (err) {}
      window.location.href = href;
    }

    function onExitEnd(ev) {
      if (ev.target !== main) return;
      finish();
    }

    main.addEventListener('animationend', onExitEnd, false);
    root.dataset.navExit = cfg.mode;
    exitTimer = setTimeout(finish, cfg.duration + 60);
  }

  // 1. Outgoing click intent capture.
  document.addEventListener(
    'click',
    function (e) {
      if (e.defaultPrevented || e.button !== 0) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (prefersReducedMotion()) return;

      var target = e.target;
      if (!target || !target.closest) return;
      var link = target.closest('a[href]');
      if (!link) return;

      var targetAttr = link.getAttribute('target');
      if (targetAttr && targetAttr !== '_self') return;
      if (link.hasAttribute('download')) return;

      var rawHref = link.getAttribute('href');
      if (!rawHref || rawHref.charAt(0) === '#') return;

      var url;
      try {
        url = new URL(link.href, window.location.href);
      } catch (err) {
        return;
      }

      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      if (url.origin !== window.location.origin) return;

      var fromPath = normalizePath(window.location.pathname);
      var toPath = normalizePath(url.pathname);
      if (fromPath === toPath && url.search === window.location.search) return;

      if (isExiting) {
        e.preventDefault();
        return;
      }

      var from = classifyPath(fromPath);
      var to = classifyPath(toPath);
      var postCard = link.closest('.post-card');

      var payload;
      if (from.kind === 'home' && to.kind === 'post') {
        payload = {
          type: 'home-to-post',
          dir: 'right',
          rect: captureRect(postCard || link),
          ts: Date.now(),
          targetPath: toPath,
          fromPath: fromPath
        };
      } else if (
        (from.kind === 'list' || from.kind === 'tag-term') &&
        to.kind === 'post' &&
        postCard
      ) {
        payload = {
          type: 'list-to-post',
          dir: 'right',
          rect: captureRect(postCard),
          ts: Date.now(),
          targetPath: toPath,
          fromPath: fromPath
        };
      } else {
        payload = {
          type: 'swipe',
          dir: resolveSwipeDirection(from, to),
          rect: null,
          ts: Date.now(),
          targetPath: toPath,
          fromPath: fromPath
        };
      }

      try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
      } catch (err) {}

      if (from.kind === 'post') {
        runPostExit(e, fromPath, link.href, payload);
      }
    },
    false
  );

  // 2. Incoming entrance animation & guaranteed cleanup.
  var cleaned = false;
  var failsafeTimer = null;

  function detachEntranceListener() {
    if (activeEntranceMain && activeEntranceHandler) {
      activeEntranceMain.removeEventListener(
        'animationend',
        activeEntranceHandler,
        false
      );
    }
    activeEntranceMain = null;
    activeEntranceHandler = null;
  }

  function cleanup() {
    if (bfcacheRaf) {
      cancelAnimationFrame(bfcacheRaf);
      bfcacheRaf = null;
    }
    detachEntranceListener();
    if (cleaned) return;
    cleaned = true;
    if (failsafeTimer) {
      clearTimeout(failsafeTimer);
      failsafeTimer = null;
    }
    if (window.__navTransitionTimer) {
      clearTimeout(window.__navTransitionTimer);
      window.__navTransitionTimer = null;
    }
    delete root.dataset.navTransition;
    delete root.dataset.navTransitionReady;
    clearNavProps();
    var main = document.querySelector('main');
    if (main) {
      main.style.animation = '';
      main.style.transform = '';
      main.style.transformOrigin = '';
      main.style.clipPath = '';
      main.style.opacity = '';
    }
    var aside = document.querySelector('aside');
    if (aside) {
      aside.style.animation = '';
      aside.style.opacity = '';
    }
    try {
      delete window.__navTransition;
    } catch (err) {
      window.__navTransition = undefined;
    }
  }

  function startEntranceLifecycle(main) {
    cleaned = false;
    detachEntranceListener();
    if (failsafeTimer) {
      clearTimeout(failsafeTimer);
      failsafeTimer = null;
    }
    activeEntranceMain = main;
    activeEntranceHandler = function onEnd(e) {
      if (e.target !== main) return;
      cleanup();
    };
    main.addEventListener('animationend', activeEntranceHandler, false);
    failsafeTimer = setTimeout(cleanup, FAILSAFE_MS);
  }

  function runEntrance() {
    var mode = root.dataset.navTransition;
    if (!mode) return;

    initialTransitionRan = true;

    if (prefersReducedMotion()) {
      cleanup();
      return;
    }

    var main = document.querySelector('main');
    if (!main) {
      cleanup();
      return;
    }

    var currentPath = normalizePath(window.location.pathname);
    var currentKind = classifyPath(currentPath).kind;
    var data = window.__navTransition;

    if (mode === 'expand' || mode === 'swipe-expand') {
      applyFlipGeometry(main, data && data.rect, mode === 'swipe-expand');
      root.dataset.navTransitionReady = 'true';
    }

    if (currentKind === 'post' && data) {
      try {
        sessionStorage.setItem(
          ENTRY_PREFIX + currentPath,
          JSON.stringify({
            type: data.type || null,
            dir: data.dir || null,
            rect: data.rect || null,
            fromPath: data.fromPath || null
          })
        );
      } catch (err) {}
    }

    startEntranceLifecycle(main);
  }

  function runBackForwardEntrance() {
    if (prefersReducedMotion()) return;

    var last = consumeLastPage();
    if (
      !last ||
      typeof last.path !== 'string' ||
      typeof last.ts !== 'number' ||
      Date.now() - last.ts >= LAST_PAGE_MAX_AGE_MS
    ) {
      return;
    }

    var currentPath = normalizePath(window.location.pathname);
    var lastPath = normalizePath(last.path);
    if (lastPath === currentPath) return;

    var main = document.querySelector('main');
    if (!main) return;

    var dir = resolveSwipeDirection(
      classifyPath(lastPath),
      classifyPath(currentPath)
    );
    var mode = dir === 'left' ? 'swipe-left' : 'swipe-right';

    // Force reflow after cleanup so CSS animation restarts reliably on a bfcache-restored DOM.
    void main.offsetWidth;

    var trigger = function () {
      bfcacheRaf = null;
      if (prefersReducedMotion()) {
        cleaned = false;
        cleanup();
        return;
      }
      root.dataset.navTransition = mode;
      startEntranceLifecycle(main);
    };

    if (typeof window.requestAnimationFrame === 'function') {
      bfcacheRaf = window.requestAnimationFrame(trigger);
    } else {
      trigger();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', runEntrance, { once: true });
  } else {
    runEntrance();
  }

  // 3. Track outgoing page for Back/Forward directional transitions.
  window.addEventListener('pagehide', function () {
    if (bfcacheRaf) {
      cancelAnimationFrame(bfcacheRaf);
      bfcacheRaf = null;
    }
    try {
      sessionStorage.setItem(
        LAST_PAGE_KEY,
        JSON.stringify({
          path: normalizePath(window.location.pathname),
          ts: Date.now()
        })
      );
    } catch (err) {}
  });

  // 4. Clean up bfcache restores and play directional entrance on Back/Forward navigation.
  window.addEventListener('pageshow', function (e) {
    var isBackForward =
      Boolean(e.persisted) ||
      (!initialTransitionRan && isBackForwardNavigation());

    if (isBackForward || isExiting || root.dataset.navExit) {
      if (isExiting || root.dataset.navExit) {
        cleanupExit();
      }
      if (isBackForward || root.dataset.navTransition) {
        cleaned = false;
        cleanup();
      }
    }

    if (isBackForward) {
      runBackForwardEntrance();
    }
  });
})();
