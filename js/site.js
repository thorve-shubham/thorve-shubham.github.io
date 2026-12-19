/* ==========================================================================
   site.js — everything on the page that must work without WebGL
   --------------------------------------------------------------------------
   - the scroll "director": turns scroll position into the numbers the 3D
     scene reads (which shot, how jammed the consumers are, how far the
     migration has cut over, which career record is being read)
   - the impact readout (45 -> 17 minutes), scrubbed by scroll
   - the motion control, which respects prefers-reduced-motion and
     remembers an explicit choice
   - navigation: scroll spy and the small-screen menu

   Classic script, ES5, no fetch, no modules: the page has to open straight
   off the filesystem as well as from GitHub Pages. Everything here is
   progressive: without this file the page is still complete, only static.
   ========================================================================== */

(function () {
  'use strict';

  var root = document.documentElement;
  var ST = window.ST = window.ST || {};

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function smooth(a, b, v) { var t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
  function toArray(list) { return Array.prototype.slice.call(list || []); }

  /* --------------------------------------------------------------- state */
  var reducedMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var KEY = 'st:motion';
  function readPref() { try { return window.localStorage.getItem(KEY); } catch (e) { return null; } }
  function writePref(v) { try { window.localStorage.setItem(KEY, v); } catch (e) { /* private mode */ } }

  var state = ST.state = {
    shot: 0,
    names: ['hero'],
    captions: [''],
    jam: 0,          // 0 = consumers keeping up, 1 = fully backed up
    release: 0,      // progress of the fix, 0..1
    migrate: 0,      // 0 = all on-prem, 1 = all in the cloud
    cursor: 4,       // career offset being read, 4 (newest) .. 0
    reduced: !!(reducedMQ && reducedMQ.matches),
    motion: true,
    gl: 'pending'
  };
  var pref = readPref();
  state.motion = pref ? pref === 'on' : !state.reduced;

  var subscribers = [];
  ST.subscribe = function (fn) { subscribers.push(fn); };
  function emit() {
    for (var i = 0; i < subscribers.length; i++) {
      try { subscribers[i](state); } catch (e) { /* a broken subscriber never stops the page */ }
    }
  }

  /* -------------------------------------------------------------- motion */
  function syncMotion() {
    root.classList.toggle('motion-off', !state.motion);
    toArray(document.querySelectorAll('[data-motion]')).forEach(function (b) {
      b.textContent = state.motion ? 'Pause motion' : 'Play motion';
    });
  }
  ST.setMotion = function (on, remember) {
    state.motion = !!on;
    if (remember) writePref(on ? 'on' : 'off');
    syncMotion();
    emit();
  };
  if (reducedMQ) {
    var onReduced = function (e) {
      state.reduced = e.matches;
      if (!readPref()) ST.setMotion(!e.matches, false);
    };
    if (reducedMQ.addEventListener) reducedMQ.addEventListener('change', onReduced);
    else if (reducedMQ.addListener) reducedMQ.addListener(onReduced);
  }

  /* ----------------------------------------------------------------- HUD */
  /* The scene reports on itself: frame rate, points drawn, quality tier. */
  var hud = {};
  ST.report = function (r) {
    if (r.off) { root.classList.add('no-gl'); return; }
    if (hud.fps) hud.fps.textContent = r.fps;
    if (hud.points) hud.points.textContent = Math.round(r.points / 1000) + 'k';
    if (hud.tier) hud.tier.textContent = r.tier;
  };

  /* ------------------------------------------------------------ director */
  var sections = [], layout = [], track = null, trackBox = null;
  var migration = null, migBox = null, roles = [], roleCenters = [];
  var navLinks = [], readout = {}, lastCaption = -1, lastMinutes = -1, lastRole = -1;
  var impactIndex = -1;

  function measure() {
    var y = window.pageYOffset || 0;
    state.vh = window.innerHeight;
    state.vw = window.innerWidth;
    layout = sections.map(function (el) {
      var r = el.getBoundingClientRect();
      return { top: r.top + y, h: r.height };
    });
    if (track) { var t = track.getBoundingClientRect(); trackBox = { top: t.top + y, h: t.height }; }
    if (migration) { var m = migration.getBoundingClientRect(); migBox = { top: m.top + y, h: m.height }; }
    roleCenters = roles.map(function (el) {
      var r = el.getBoundingClientRect();
      return r.top + y + Math.min(r.height * 0.4, 180);
    });
    compute();
  }

  function compute() {
    var y = window.pageYOffset || 0, vh = state.vh || window.innerHeight;

    // Shot: each section takes over as its top travels from the bottom of
    // the viewport to 40% down. Sections are ordered, so the sum is a
    // continuous, monotonic value from 0 to n - 1.
    var shot = 0;
    for (var i = 1; i < layout.length; i++) {
      shot += clamp((y + vh - layout[i].top) / (0.6 * vh), 0, 1);
    }
    state.shot = shot;

    // Impact: the sticky stage scrubs the fix from 45 minutes to 17.
    if (trackBox) {
      var p = clamp((y - trackBox.top) / Math.max(1, trackBox.h - vh), 0, 1);
      state.release = smooth(0.12, 0.72, p);
      var near = impactIndex >= 0 ? clamp(1 - Math.abs(shot - impactIndex), 0, 1) : 0;
      state.jam = near * (1 - state.release);
    }

    // Migration: records cut over while the first half of the section is read.
    if (migBox) {
      // 0 as the section arrives (top 40% down the viewport), 1 once its top
      // has scrolled about half a screen past the top: the cutover plays out
      // while the copy is being read.
      var pm = (y - (migBox.top - 0.4 * vh)) / (0.9 * vh);
      state.migrate = smooth(0.12, 0.95, pm);
    }

    // Career log: which record sits at the reading line.
    if (roleCenters.length) {
      var focus = y + vh * 0.45, n = roleCenters.length, f = 0;
      if (focus >= roleCenters[n - 1]) f = n - 1;
      else if (focus > roleCenters[0]) {
        for (var j = 0; j < n - 1; j++) {
          if (focus < roleCenters[j + 1]) { f = j + (focus - roleCenters[j]) / (roleCenters[j + 1] - roleCenters[j]); break; }
        }
      }
      state.cursor = (n - 1) - f;        // newest record is first in the DOM
      var reading = Math.round(f);
      if (reading !== lastRole) {
        if (roles[lastRole]) roles[lastRole].classList.remove('is-reading');
        if (roles[reading]) roles[reading].classList.add('is-reading');
        lastRole = reading;
      }
    }

    renderReadout();
    spy(shot);
    caption(shot);
    emit();
  }

  function renderReadout() {
    if (!readout.num) return;
    var minutes = 45 - 28 * state.release;
    var whole = Math.round(minutes);
    if (whole !== lastMinutes) {
      readout.num.textContent = whole;
      if (readout.label) readout.label.textContent = whole;
      lastMinutes = whole;
    }
    if (readout.bar) readout.bar.style.transform = 'scaleX(' + (minutes / 45).toFixed(4) + ')';
    if (readout.box) readout.box.classList.toggle('is-done', state.release > 0.98);
  }

  function spy(shot) {
    if (!navLinks.length) return;
    var current = sections[clamp(Math.round(shot), 0, sections.length - 1)];
    var id = current && (current.getAttribute('data-nav') || current.id);
    navLinks.forEach(function (a) {
      var on = a.getAttribute('href') === '#' + id;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'location'); else a.removeAttribute('aria-current');
    });
  }

  function caption(shot) {
    if (!hud.caption) return;
    var i = clamp(Math.round(shot), 0, state.captions.length - 1);
    if (i === lastCaption) return;
    lastCaption = i;
    hud.caption.textContent = state.captions[i] || '';
  }

  var ticking = false;
  function onScroll() {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(function () { ticking = false; compute(); });
  }

  var resizeTimer = 0;
  function onResize() {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(measure, 120);
  }

  /* -------------------------------------------------------- mobile menu */
  function initMenu() {
    var toggle = document.querySelector('[data-menu]');
    var panel = document.getElementById('nav');
    if (!toggle || !panel) return;

    function setOpen(open) {
      root.classList.toggle('menu-open', open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggle.textContent = open ? 'Close' : 'Menu';
    }
    toggle.addEventListener('click', function () {
      setOpen(toggle.getAttribute('aria-expanded') !== 'true');
    });
    panel.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('a')) setOpen(false);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && root.classList.contains('menu-open')) { setOpen(false); toggle.focus(); }
    });
    var wide = window.matchMedia('(min-width: 60rem)');
    var onWide = function (e) { if (e.matches) setOpen(false); };
    if (wide.addEventListener) wide.addEventListener('change', onWide);
    else if (wide.addListener) wide.addListener(onWide);
  }

  /* ---------------------------------------------------------------- boot */
  function boot() {
    sections = toArray(document.querySelectorAll('[data-shot]'));
    state.names = sections.map(function (el) { return el.getAttribute('data-shot'); });
    state.captions = sections.map(function (el) { return el.getAttribute('data-caption') || ''; });
    impactIndex = state.names.indexOf('impact');
    track = document.querySelector('[data-track]');
    migration = document.querySelector('[data-shot="migration"]');
    roles = toArray(document.querySelectorAll('[data-record]'));
    navLinks = toArray(document.querySelectorAll('.nav a[href^="#"]'));
    readout.box = document.querySelector('[data-readout]');
    readout.num = document.querySelector('[data-minutes]');
    readout.bar = document.querySelector('[data-after]');
    readout.label = document.querySelector('[data-minutes-label]');
    hud.caption = document.querySelector('[data-hud="caption"]');
    hud.fps = document.querySelector('[data-hud="fps"]');
    hud.points = document.querySelector('[data-hud="points"]');
    hud.tier = document.querySelector('[data-hud="tier"]');

    toArray(document.querySelectorAll('[data-motion]')).forEach(function (b) {
      b.addEventListener('click', function () { ST.setMotion(!state.motion, true); });
    });
    syncMotion();
    initMenu();

    measure();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('load', measure);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(measure);
    if ('ResizeObserver' in window) {
      var ro = new ResizeObserver(onResize);
      ro.observe(document.body);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
