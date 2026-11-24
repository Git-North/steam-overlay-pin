/**
 * The DOM scanner, kept as a plain-JavaScript string on purpose.
 *
 * It has to run inside *other* pages (overlay windows) through the Chrome DevTools Protocol, so it
 * must be fully self-contained. Writing it as a string means the bundler can never rewrite it or
 * inject helper references that don't exist in the target page.
 *
 * Read-only: it inspects attributes, geometry and React prop *names*. It never clicks and never mutates.
 * Privacy: it returns no page text. Labels (aria-label, title, short leaf text, the document title) are
 * reported only when they consist of ordinary UI words; anything else comes back as "[text:N]" (its length).
 * The same rules live in util.ts as uiLabel/titleLabel; scanner.test.ts checks that both sides agree.
 */

import { UI_WORDS } from './util';

const UI_WORD_MAP = JSON.stringify(Object.fromEntries(UI_WORDS.map((w) => [w, 1])));

export const DEFAULT_PATTERN = '\\bpin(ned|s)?\\b|unpin|pinned|overlay|notes|opacity|inplace|dock';

export interface ScannerOptions {
	/** regex source, case-insensitive; matched against class/id/aria-label/title/data-* names and storage keys */
	pattern?: string;
	/** hashed class token -> readable CSS-module name (from Millennium's class map) */
	tokens?: Record<string, string>;
	maxMatches?: number;
	maxElements?: number;
	/** false = skip the element walk (storage keys only) */
	elements?: boolean;
	storage?: boolean;
}

export interface ScannerMatch {
	tag: string;
	cls: string;
	/** readable names of known hashed classes on this element */
	known: string[];
	/** only plain identifier ids; anything else is "[id:N]" */
	id: string;
	/** aria-label, title and text: UI words only, otherwise "[text:N]" */
	aria: string;
	title: string;
	role: string;
	text: string;
	visible: boolean;
	rect: { x: number; y: number; w: number; h: number } | null;
	/** React prop names (not values) */
	props: string[];
	/** subset of props that are function handlers, e.g. onClick */
	handlers: string[];
	/** nearest React component names, innermost first */
	owners: string[];
	/** short ancestor chain, e.g. div.OverlayPinnedView > button.x1 */
	path: string;
}

export interface ScannerStorageEntry {
	key: string;
	length: number;
	shape: { type: string; length?: number; keys?: string[]; itemKeys?: string[] };
}

export interface ScannerResult {
	ok: boolean;
	origin: string;
	path: string;
	title: string;
	readyState: string;
	htmlClass: string;
	bodyClass: string;
	elementCount: number;
	matchCount: number;
	truncated: boolean;
	matches: ScannerMatch[];
	/** [token, readableName] for classes seen on matches */
	classTokens: Array<[string, string]>;
	storageKeyCount: number;
	storage: ScannerStorageEntry[];
	errors: string[];
}

export const SCANNER_SOURCE = String.raw`(function (opts) {
  opts = opts || {};
  var out = {
    ok: true, origin: '', path: '', title: '', readyState: '', htmlClass: '', bodyClass: '',
    elementCount: 0, matchCount: 0, truncated: false, matches: [], classTokens: [],
    storageKeyCount: 0, storage: [], errors: []
  };
  function cap(s, n) {
    s = String(s === null || s === undefined ? '' : s);
    return s.length > n ? s.slice(0, n) + '...' : s;
  }
  function note(label, e) {
    if (out.errors.length < 20) out.errors.push(label + ': ' + cap(e && e.message ? e.message : e, 120));
  }
  var re;
  try {
    re = new RegExp(opts.pattern || 'pin|overlay|notes|opacity|inplace|dock', 'i');
  } catch (e) {
    out.ok = false;
    note('pattern', e);
    return out;
  }
  var tokens = opts.tokens || {};
  var maxMatches = opts.maxMatches > 0 ? opts.maxMatches : 120;
  var maxElements = opts.maxElements > 0 ? opts.maxElements : 20000;
  var has = Object.prototype.hasOwnProperty;
  function lookup(tok) { return has.call(tokens, tok) ? tokens[tok] : null; }
  function readable(tok) { return lookup(tok) || tok; }

  // privacy filters, mirrored by uiLabel / titleLabel in util.ts
  var UI_WORDS = ${UI_WORD_MAP};
  function squash(v) { return String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim(); }
  function uiLabel(v, max) {
    var s = squash(v);
    if (!s) return '';
    var shrunk = '[text:' + s.length + ']';
    if (s.length > max || /[^A-Za-z .,:;!?'&+\/-]/.test(s)) return shrunk;
    var parts = s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/), n = 0;
    for (var p = 0; p < parts.length; p++) {
      if (!parts[p]) continue;
      n++;
      if (!has.call(UI_WORDS, parts[p])) return shrunk;
    }
    return n > 0 ? s : shrunk;
  }
  function identifierLike(s) {
    return /^[A-Za-z0-9_.:#-]{1,80}$/.test(s) && (/[_.:#0-9]/.test(s) || (s.match(/[A-Z]/g) || []).length >= 2);
  }
  function titleLabel(v, max) {
    var s = squash(v);
    return !s ? '' : identifierLike(s) ? s : uiLabel(s, max);
  }
  function idOf(v) {
    var s = String(v === null || v === undefined ? '' : v);
    return /^[A-Za-z0-9_-]{1,60}$/.test(s) ? s : (s ? '[id:' + s.length + ']' : '');
  }
  function keyOf(k) {
    k = String(k);
    return /^[A-Za-z0-9_.:@-]{1,80}$/.test(k) ? k : '[key:' + k.length + ']';
  }

  try {
    out.origin = location.origin;
    out.path = location.pathname;
    out.title = titleLabel(document.title, 80);
    out.readyState = document.readyState;
    out.htmlClass = cap(document.documentElement && document.documentElement.getAttribute('class'), 200);
    out.bodyClass = cap(document.body && document.body.getAttribute('class'), 200);
  } catch (e) { note('page', e); }

  function dataAttrHit(el) {
    var attrs = el.attributes;
    for (var i = 0; i < attrs.length; i++) {
      var n = attrs[i].name;
      if (n.indexOf('data-') === 0 && re.test(n)) return true;
    }
    return false;
  }

  function pathOf(el) {
    var parts = [], cur = el, depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      var c = (cur.getAttribute('class') || '').split(/\s+/)[0];
      parts.unshift(cur.tagName.toLowerCase() + (c ? '.' + cap(readable(c), 40) : ''));
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ');
  }

  function describe(el, known) {
    var d = {
      tag: el.tagName.toLowerCase(),
      cls: cap(el.getAttribute('class') || '', 160),
      known: known,
      id: idOf(el.getAttribute('id')),
      aria: uiLabel(el.getAttribute('aria-label'), 60),
      title: uiLabel(el.getAttribute('title'), 60),
      role: cap(el.getAttribute('role') || '', 20),
      text: '', visible: false, rect: null, props: [], handlers: [], owners: [], path: ''
    };
    if (el.children && el.children.length === 0) {
      d.text = uiLabel(el.textContent, 40);
    }
    try {
      var r = el.getBoundingClientRect();
      d.rect = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      var cs = window.getComputedStyle(el);
      d.visible = r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
    } catch (e) { note('rect', e); }
    try {
      var keys = Object.keys(el), propsKey = null, fiberKey = null;
      for (var k = 0; k < keys.length; k++) {
        if (keys[k].indexOf('__reactProps$') === 0) propsKey = keys[k];
        else if (keys[k].indexOf('__reactFiber$') === 0) fiberKey = keys[k];
      }
      if (propsKey) {
        var pr = el[propsKey];
        for (var pk in pr) {
          if (pk === 'children') continue;
          if (d.props.length < 25) d.props.push(cap(pk, 30));
          if (/^on[A-Z]/.test(pk) && typeof pr[pk] === 'function' && d.handlers.length < 12) d.handlers.push(pk);
        }
      }
      if (fiberKey) {
        var f = el[fiberKey], depth = 0;
        while (f && depth < 14 && d.owners.length < 6) {
          var t = f.type;
          if (t && typeof t !== 'string') {
            var dn = t.displayName || t.name || (t.render && (t.render.displayName || t.render.name));
            if (dn) d.owners.push(cap(dn, 40));
          }
          f = f.return;
          depth++;
        }
      }
    } catch (e) { note('react', e); }
    d.path = pathOf(el);
    return d;
  }

  if (opts.elements !== false) {
    try {
      var all = document.querySelectorAll('*');
      out.elementCount = all.length;
      var seen = Object.create(null);
      for (var i = 0; i < all.length && i < maxElements; i++) {
        var el = all[i];
        var cls = el.getAttribute('class') || '';
        var known = [];
        var toks = cls ? cls.split(/\s+/) : [];
        for (var j = 0; j < toks.length; j++) {
          var nm = lookup(toks[j]);
          if (nm && known.indexOf(nm) < 0) known.push(nm);
        }
        var hit = known.length > 0 || re.test(cls) ||
          re.test(el.getAttribute('id') || '') ||
          re.test(el.getAttribute('aria-label') || '') ||
          re.test(el.getAttribute('title') || '') ||
          dataAttrHit(el);
        if (!hit) continue;
        out.matchCount++;
        for (var q = 0; q < toks.length; q++) {
          if (toks[q] && (lookup(toks[q]) || re.test(toks[q]))) seen[toks[q]] = readable(toks[q]);
        }
        if (out.matches.length < maxMatches) out.matches.push(describe(el, known));
        else out.truncated = true;
      }
      for (var key in seen) {
        if (out.classTokens.length < 80) out.classTokens.push([key, seen[key]]);
      }
    } catch (e) { note('elements', e); }
  }

  function plainKey(k) { return /^[A-Za-z0-9_-]{1,30}$/.test(k) ? k : '[other]'; }
  function shapeOf(raw) {
    var v;
    try { v = JSON.parse(raw); } catch (e) { return { type: 'string' }; }
    if (v === null) return { type: 'null' };
    if (Array.isArray(v)) {
      var first = v.length && v[0] && typeof v[0] === 'object' ? Object.keys(v[0]).slice(0, 20).map(plainKey) : [];
      return { type: 'array', length: v.length, itemKeys: first };
    }
    if (typeof v === 'object') return { type: 'object', keys: Object.keys(v).slice(0, 20).map(plainKey) };
    return { type: typeof v };
  }

  if (opts.storage !== false) {
    try {
      var ls = window.localStorage;
      out.storageKeyCount = ls.length;
      for (var s = 0; s < ls.length && out.storage.length < 40; s++) {
        var skey = ls.key(s);
        if (!re.test(skey)) continue;
        var raw = ls.getItem(skey) || '';
        out.storage.push({ key: keyOf(skey), length: raw.length, shape: shapeOf(raw) });
      }
    } catch (e) { note('storage', e); }
  }

  return out;
})`;

/** Source of an expression that runs the scanner with the given options (for Runtime.evaluate or eval). */
export function scannerExpression(opts: ScannerOptions): string {
	return `${SCANNER_SOURCE}(${JSON.stringify(opts)})`;
}
