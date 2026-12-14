import type { Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "./fixtures";
import { SCREENS } from "../src/i18n/screens";
import { LOCALES } from "../src/i18n/locales";
import type { ScreenEntry } from "../src/i18n/types";

// An audit with findings still open, so it fails: run on demand with
// SILENTSILO_I18N_AUDIT=1, not with the suite.
test.skip(!process.env.SILENTSILO_I18N_AUDIT, "the 8-language audit runs on demand");

/**
 * Layout and translation audit: every main screen and sheet, in every
 * language, at two phone sizes. Reports text that does not fit, English or
 * raw keys left on a translated screen, and text below WCAG AA contrast.
 * Not part of CI; run it by hand:
 *   PW_PORT=1437 npx playwright test e2e/i18n-layout.spec.ts --output test-results-i18n
 * I18N_REPORT=<folder> also writes each run's findings there as JSON, and
 * I18N_SHOTS=<folder> a screenshot of every screen it measured.
 */

type Lang = (typeof LOCALES)[number]["id"];
const LANGS: Lang[] = ["en", "ro", "de", "fr", "es", "it", "pt-BR", "pl"];
const VIEWPORTS = [
  { name: "390x844", width: 390, height: 844 },
  { name: "360x640", width: 360, height: 640 },
];

// ---------------------------------------------------------------- catalog

const ENTRIES: [string, ScreenEntry][] = (
  SCREENS as unknown as Record<string, ScreenEntry>[]
).flatMap((screen) => Object.entries(screen));
const KEYS = new Set(ENTRIES.map(([key]) => key));

const norm = (s: string) => s.replace(/[\s  ]+/g, " ").trim();
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every form of a text: a string, or the values of its plural forms. */
function forms(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value as Record<string, string>);
  return [];
}

/** The forms a language shows for an entry; English where it has none. */
function localForms(entry: ScreenEntry, lang: Lang): string[] {
  if (lang === "en") return forms(entry.en);
  const own = forms(entry[lang]);
  return own.length ? own : forms(entry.en);
}

/** A template as an anchored pattern, or null when too little of it is
 * literal to tell it from any other text. */
function templateRe(text: string): RegExp | null {
  const literal = text.replace(/\{\w+\}/g, "");
  if ((literal.match(/\p{L}/gu) ?? []).length < 4) return null;
  const body = norm(text)
    .split(/(\{\w+\})/)
    .map((part) => (/^\{\w+\}$/.test(part) ? "(.+?)" : escape(part)))
    .join("");
  return new RegExp(`^${body}$`, "su");
}

type Matcher = { exact: Set<string>; templates: RegExp[] };
function matcher(texts: string[]): Matcher {
  const m: Matcher = { exact: new Set(), templates: [] };
  for (const t of texts) {
    if (/\{\w+\}/.test(t)) {
      const re = templateRe(t);
      if (re) m.templates.push(re);
    } else m.exact.add(norm(t));
  }
  return m;
}
const matches = (m: Matcher, text: string) =>
  m.exact.has(text) || m.templates.some((re) => re.test(text));

type LangCatalog = {
  /** What the language shows: its own texts, English where it lacks one. */
  local: Matcher;
  /** English texts of entries this language has its own translation for. */
  english: Matcher;
  /** English texts of entries this language has no translation for. */
  missing: Matcher;
  cache: Map<string, "ok" | "english" | "missing" | "other">;
};

const catalogs = new Map<Lang, LangCatalog>();
function catalog(lang: Lang): LangCatalog {
  let c = catalogs.get(lang);
  if (c) return c;
  const local: string[] = [];
  const english: string[] = [];
  const missing: string[] = [];
  for (const [, entry] of ENTRIES) {
    const own = lang === "en" ? [] : forms(entry[lang]);
    const en = forms(entry.en);
    local.push(...localForms(entry, lang));
    if (lang === "en") continue;
    if (own.length === 0) missing.push(...en);
    else english.push(...en.filter((f) => !own.includes(f)));
  }
  c = {
    local: matcher(local),
    english: matcher(english),
    missing: matcher(missing),
    cache: new Map(),
  };
  catalogs.set(lang, c);
  return c;
}

function classify(lang: Lang, text: string): "ok" | "english" | "missing" | "other" {
  const c = catalog(lang);
  const hit = c.cache.get(text);
  if (hit) return hit;
  const result = matches(c.local, text)
    ? "ok"
    : matches(c.english, text)
      ? "english"
      : matches(c.missing, text)
        ? "missing"
        : "other";
  c.cache.set(text, result);
  return result;
}

/** Whether a text is the app's own copy (in this language or English),
 * not a name or value the user typed. */
const isUiCopy = (lang: Lang, text: string) => classify(lang, text) !== "other";

/** Anchored pattern for every translation of the entries whose English is
 * `en`, filled with `params`; `prefix` leaves the end open. */
function tr(lang: Lang, en: string, params: Record<string, string> = {}, prefix = false): RegExp {
  const found = ENTRIES.filter(([, e]) => typeof e.en === "string" && e.en === en);
  if (!found.length) throw new Error(`no catalog entry says "${en}"`);
  const alts = new Set(
    found.flatMap(([, e]) =>
      localForms(e, lang).map((f) => f.replace(/\{(\w+)\}/g, (w, n: string) => params[n] ?? w)),
    ),
  );
  // A prefix ends at a word's end.
  return new RegExp(
    `^(?:${[...alts].map(escape).join("|")})${prefix ? "(?![\\p{L}’'])" : "$"}`,
    "u",
  );
}

// English that is not in the catalog at all: two of these words in a text
// of three or more words. Words that are also words in one of the other
// languages ("are" in Romanian, "has" in Spanish, "to" in Polish) are left out.
const ENGLISH_WORDS = new Set(
  "the your this with from will have you what which when there been before after than into only still here these those its don't can't isn't doesn't won't and of is for not it".split(
    " ",
  ),
);
function looksEnglish(text: string): boolean {
  const words = text.toLowerCase().match(/[\p{L}']+/gu) ?? [];
  if (words.length < 3) return false;
  return words.filter((w) => ENGLISH_WORDS.has(w)).length >= 2;
}

// Mock data the user would have typed: never translated.
const USER_DATA = [
  /\.(pdf|jpg|png|txt|docx?)\b/i,
  /@|https?:\/\/|example\.com/,
  /^(Documents|Photos|Personal|Work|Family|Camera|Screenshots|Downloads|Taxes 2025|Pixel 10 Pro|Office PC|YubiKey 5 NFC|Laptop)$/,
];
const isUserData = (text: string) => USER_DATA.some((re) => re.test(text));

// Errors the mock throws as plain English; the real backend sends them with
// their catalog code, which the app translates.
const MOCK_ENGLISH = new Set([
  "The sign-in was stopped.",
  "Cancelled.",
  "Stopped.",
  "That recovery code does not open this silo.",
]);

// ------------------------------------------------------------ in the page

type Raw = {
  texts: { text: string; el: string; attr?: string }[];
  cut: { el: string; text: string; axis: string; ellipsis: boolean; over: number }[];
  wrap: { el: string; text: string; lines: number }[];
  spill: { el: string; text: string; side: string; by: number }[];
  offscreen: { el: string; text: string; by: number }[];
  hscroll: { el: string; over: number }[];
  covered: { el: string; text: string; by: string }[];
  contrast: { el: string; text: string; ratio: number; need: number; fg: string; bg: string }[];
};

/** Runs in the browser: measures the open sheet, or the whole screen.
 * `vw` and `vh` are the phone's size: with mobile emulation a page wider than the
 * screen widens innerWidth (and innerHeight) with it, which would hide the overflow. */
function collect([vw, vh]: [number, number]): Raw {
  const out: Raw = {
    texts: [],
    cut: [],
    wrap: [],
    spill: [],
    offscreen: [],
    hscroll: [],
    covered: [],
    contrast: [],
  };
  const clean = (s: string) => s.replace(/[\s  ]+/g, " ").trim();
  const shown = (el: Element) => {
    const opts = {
      checkOpacity: true,
      checkVisibilityCSS: true,
      opacityProperty: true,
      visibilityProperty: true,
    };
    if (!(el as HTMLElement).checkVisibility(opts)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && r.right > 0 && r.left < vw;
  };
  const describe = (el: Element) => {
    const cls =
      typeof el.className === "string" && el.className.trim()
        ? `.${el.className.trim().split(/\s+/).join(".")}`
        : "";
    const role = el.getAttribute("role") ? `[role=${el.getAttribute("role")}]` : "";
    const parent = el.parentElement;
    const pcls =
      parent && typeof parent.className === "string" && parent.className.trim()
        ? `${parent.tagName.toLowerCase()}.${parent.className.trim().split(/\s+/)[0]} > `
        : "";
    return `${pcls}${el.tagName.toLowerCase()}${cls}${role}`;
  };

  const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(shown);
  const scope: Element = dialogs.length ? dialogs[dialogs.length - 1]! : document.body;

  // Page-wide horizontal scroll, whatever is open.
  const doc = document.scrollingElement ?? document.documentElement;
  if (doc.scrollWidth > vw + 1)
    out.hscroll.push({ el: "page (wider than the screen)", over: doc.scrollWidth - vw });

  const all = [scope, ...scope.querySelectorAll("*")].filter((el) => shown(el));
  const inlineTags = new Set([
    "SPAN",
    "STRONG",
    "B",
    "EM",
    "I",
    "A",
    "CODE",
    "SMALL",
    "BDI",
    "TIME",
    "MARK",
    "ABBR",
  ]);

  // --- texts, by block: direct text plus inline children, split at blocks.
  for (const el of all) {
    if (el.closest("pre, textarea, input, select, svg, [aria-hidden='true']")) continue;
    const direct = [...el.childNodes].some(
      (n) => n.nodeType === Node.TEXT_NODE && clean(n.textContent ?? ""),
    );
    if (direct) {
      const parts: string[] = [];
      let cur = "";
      for (const n of el.childNodes) {
        if (n.nodeType === Node.TEXT_NODE) cur += n.textContent;
        else if (
          n instanceof HTMLElement &&
          inlineTags.has(n.tagName) &&
          getComputedStyle(n).display.startsWith("inline") &&
          !n.matches("button, [role=button]")
        )
          cur += n.innerText;
        else {
          parts.push(cur);
          cur = "";
        }
      }
      parts.push(cur);
      for (const p of parts.map(clean).filter(Boolean))
        out.texts.push({ text: p, el: describe(el) });
    }
    for (const attr of ["aria-label", "placeholder", "title", "alt"]) {
      const v = el.getAttribute(attr);
      if (v && clean(v)) out.texts.push({ text: clean(v), el: describe(el), attr });
    }
  }

  // --- cut text: an element that clips and holds more than it shows.
  for (const el of all) {
    if (!(el instanceof HTMLElement) || !clean(el.innerText)) continue;
    if (el.matches("input, textarea, select, pre")) continue;
    const cs = getComputedStyle(el);
    const ellipsis = cs.textOverflow === "ellipsis";
    const clipX = cs.overflowX === "hidden" || cs.overflowX === "clip" || ellipsis;
    const clipY =
      cs.overflowY === "hidden" ||
      cs.overflowY === "clip" ||
      (cs as unknown as { webkitLineClamp: string }).webkitLineClamp !== "none";
    if (clipX && el.scrollWidth > el.clientWidth + 1)
      out.cut.push({
        el: describe(el),
        text: clean(el.innerText).slice(0, 90),
        axis: "x",
        ellipsis,
        over: el.scrollWidth - el.clientWidth,
      });
    if (clipY && el.scrollHeight > el.clientHeight + 1)
      out.cut.push({
        el: describe(el),
        text: clean(el.innerText).slice(0, 90),
        axis: "y",
        ellipsis,
        over: el.scrollHeight - el.clientHeight,
      });
    // A scroller that scrolls sideways is text the user has to pan to read.
    // The chip rows are meant to scroll sideways.
    if (
      (cs.overflowX === "auto" || cs.overflowX === "scroll") &&
      el.scrollWidth > el.clientWidth + 1 &&
      !el.matches(".chips") &&
      el !== document.documentElement &&
      el !== document.body
    )
      out.hscroll.push({ el: describe(el), over: el.scrollWidth - el.clientWidth });
  }

  // --- text nodes: wrapped labels, text out of its box, text off screen.
  const buttonish =
    ".btn, .text-btn, .segmented button, .tab, [role=tab], .chip, .file-action, .toast-action";
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = clean(n.textContent ?? "");
    const parent = n.parentElement;
    if (
      !text ||
      !parent ||
      !shown(parent) ||
      parent.closest("pre, svg, .visually-hidden, textarea")
    )
      continue;
    range.selectNodeContents(n);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0.5);
    if (!rects.length) continue;
    const box = {
      left: Math.min(...rects.map((r) => r.left)),
      right: Math.max(...rects.map((r) => r.right)),
      top: Math.min(...rects.map((r) => r.top)),
      bottom: Math.max(...rects.map((r) => r.bottom)),
    };
    const button = parent.closest(buttonish);
    if (button && scope.contains(button)) {
      const tops = new Set(rects.map((r) => Math.round(r.top / 4)));
      if (tops.size > 1)
        out.wrap.push({ el: describe(button), text: text.slice(0, 90), lines: tops.size });
    }
    // The nearest box that is not inline holds the text.
    let holder: Element = parent;
    while (holder.parentElement && getComputedStyle(holder).display === "inline")
      holder = holder.parentElement;
    const hs = getComputedStyle(holder);
    const clips = hs.overflowX !== "visible" || hs.textOverflow === "ellipsis";
    if (!clips) {
      const h = holder.getBoundingClientRect();
      const right = box.right - h.right;
      const left = h.left - box.left;
      const bottom = box.bottom - h.bottom;
      if (right > 1)
        out.spill.push({
          el: describe(holder),
          text: text.slice(0, 90),
          side: "right",
          by: Math.round(right),
        });
      else if (left > 1)
        out.spill.push({
          el: describe(holder),
          text: text.slice(0, 90),
          side: "left",
          by: Math.round(left),
        });
      else if (
        bottom > 2 &&
        hs.overflowY === "visible" &&
        hs.height !== "auto" &&
        holder.matches(buttonish)
      )
        out.spill.push({
          el: describe(holder),
          text: text.slice(0, 90),
          side: "bottom",
          by: Math.round(bottom),
        });
    }
    if (box.right > vw + 1) {
      let scrolled = false;
      for (let a: Element | null = parent; a && a !== document.body; a = a.parentElement) {
        const o = getComputedStyle(a).overflowX;
        if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") scrolled = true;
      }
      if (!scrolled)
        out.offscreen.push({
          el: describe(parent),
          text: text.slice(0, 90),
          by: Math.round(box.right - vw),
        });
    }
  }

  // --- controls: past the screen's edge, or under a floating element the
  // list cannot scroll them clear of.
  const controls = all.filter((el) =>
    el.matches(
      "button, a[href], input, select, textarea, [role=button], [role=switch], [role=tab], [role=radio], [role=checkbox]",
    ),
  );
  const label = (el: Element) =>
    clean(
      (el as HTMLElement).innerText ||
        el.getAttribute("aria-label") ||
        el.getAttribute("placeholder") ||
        "",
    ).slice(0, 60);
  for (const el of controls) {
    const r = el.getBoundingClientRect();
    let sideways = false;
    for (let a: Element | null = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const o = getComputedStyle(a).overflowX;
      if (o === "auto" || o === "scroll") sideways = true;
    }
    if (!sideways && (r.right > vw + 1 || r.left < -1))
      out.offscreen.push({
        el: describe(el),
        text: label(el),
        by: Math.round(r.right > vw + 1 ? r.right - vw : -r.left),
      });
    const cx = Math.min(Math.max(r.left + r.width / 2, 0), vw - 1);
    const cy = r.top + r.height / 2;
    if (cy < 0 || cy >= vh) continue;
    const hit = document.elementFromPoint(cx, cy);
    if (!hit || el.contains(hit) || hit.contains(el)) continue;
    let cover: Element | null = hit;
    while (cover && !["fixed", "absolute"].includes(getComputedStyle(cover).position))
      cover = cover.parentElement;
    if (!cover || cover.contains(el) || cover.closest(".toast-region, .scrim")) continue;
    const c = cover.getBoundingClientRect();
    if (c.top <= r.top) continue;
    let room = 0;
    for (let a: Element | null = el.parentElement; a; a = a.parentElement) {
      const o = getComputedStyle(a).overflowY;
      if ((o === "auto" || o === "scroll") && a.scrollHeight > a.clientHeight) {
        room = a.scrollHeight - a.clientHeight - a.scrollTop;
        break;
      }
    }
    if (room >= r.bottom - c.top) continue;
    out.covered.push({ el: describe(el), text: label(el), by: describe(cover) });
  }

  // --- contrast, WCAG AA: 4.5, or 3 for large text.
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const colorCache = new Map<string, [number, number, number, number]>();
  // Any CSS colour (rgb, color(), oklab, color-mix) through the canvas.
  const rgba = (css: string): [number, number, number, number] | null => {
    if (!css || css === "transparent") return [0, 0, 0, 0];
    const hit = colorCache.get(css);
    if (hit) return hit;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0,0,0,0)";
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    const c: [number, number, number, number] = [d[0]!, d[1]!, d[2]!, d[3]! / 255];
    colorCache.set(css, c);
    return c;
  };
  const surface = (el: Element): [number, number, number, number] | null => {
    const cs = getComputedStyle(el);
    if (cs.backgroundImage !== "none" && cs.backgroundImage.includes("gradient")) {
      const stops = (
        cs.backgroundImage.match(/(?:rgba?|color|oklab|oklch|lab|lch|hsla?)\([^()]*\)/g) ?? []
      )
        .map(rgba)
        .filter((c): c is [number, number, number, number] => !!c && c[3] > 0);
      if (stops.length) {
        const avg = (i: number) => stops.reduce((t, c) => t + c[i]!, 0) / stops.length;
        return [avg(0), avg(1), avg(2), avg(3)];
      }
    }
    const c = rgba(cs.backgroundColor);
    return c && c[3] > 0 ? c : null;
  };
  const over = (top: number[], bottom: number[]) =>
    [0, 1, 2].map((i) => top[i]! * top[3]! + bottom[i]! * (1 - top[3]!));
  const background = (el: Element) => {
    const layers: number[][] = [];
    for (let node: Element | null = el; node; node = node.parentElement) {
      const s = surface(node);
      if (s) {
        layers.push(s);
        if (s[3] >= 1) break;
      }
    }
    const deepest = layers[layers.length - 1];
    let result: number[] = deepest && deepest[3]! >= 1 ? layers.pop()!.slice(0, 3) : [0, 0, 0];
    for (const layer of layers.reverse()) result = over(layer, result);
    return result;
  };
  const lum = (c: number[]) => {
    const f = (v: number) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
  };
  for (const el of all) {
    if (!(el instanceof HTMLElement)) continue;
    const direct = [...el.childNodes].some(
      (n) => n.nodeType === Node.TEXT_NODE && clean(n.textContent ?? ""),
    );
    if (!direct) continue;
    // Disabled controls are exempt in WCAG.
    if (el.closest("button:disabled, [aria-disabled='true'], input:disabled, fieldset:disabled"))
      continue;
    const cs = getComputedStyle(el);
    const fg = rgba(cs.color);
    if (!fg) continue;
    let opacity = 1;
    for (let a: Element | null = el; a; a = a.parentElement)
      opacity *= Number(getComputedStyle(a).opacity);
    const bg = background(el);
    const shown = over([fg[0], fg[1], fg[2], fg[3] * opacity], bg);
    const [hi, lo] = [lum(shown), lum(bg)].sort((x, y) => y - x);
    const ratio = (hi! + 0.05) / (lo! + 0.05);
    const size = parseFloat(cs.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
    const need = large ? 3 : 4.5;
    if (ratio < need)
      out.contrast.push({
        el: describe(el),
        text: clean(el.innerText).slice(0, 60),
        ratio: Math.round(ratio * 100) / 100,
        need,
        fg: cs.color,
        bg: `rgb(${bg.map((v) => Math.round(v)).join(", ")})`,
      });
  }
  return out;
}

// --------------------------------------------------------------- findings

type Kind =
  | "navigation"
  | "cut"
  | "spill"
  | "offscreen"
  | "hscroll"
  | "covered"
  | "wrap"
  | "raw-key"
  | "placeholder"
  | "untranslated"
  | "missing-translation"
  | "maybe-english"
  | "contrast";
type Finding = {
  kind: Kind;
  lang: Lang;
  viewport: string;
  screen: string;
  el: string;
  text: string;
  detail: string;
};

function analyse(lang: Lang, viewport: string, screen: string, raw: Raw, into: Finding[]) {
  const add = (kind: Kind, el: string, text: string, detail = "") =>
    into.push({ kind, lang, viewport, screen, el, text, detail });

  for (const c of raw.cut) {
    // An ellipsis on a name the user chose is the design: long names are cut
    // on purpose. Cut app copy is a finding, ellipsis or not.
    if (!isUiCopy(lang, c.text) && !c.text.includes(" ")) continue;
    if (!isUiCopy(lang, c.text) && isUserData(c.text)) continue;
    if (c.ellipsis && !isUiCopy(lang, c.text)) continue;
    add(
      "cut",
      c.el,
      c.text,
      `${c.axis === "x" ? "width" : "height"} short by ${c.over}px${c.ellipsis ? ", ellipsis" : ""}`,
    );
  }
  for (const s of raw.spill) add("spill", s.el, s.text, `${s.by}px past the ${s.side} edge`);
  for (const o of raw.offscreen) add("offscreen", o.el, o.text, `${o.by}px past the screen's edge`);
  for (const h of raw.hscroll) add("hscroll", h.el, "", `scrolls sideways by ${h.over}px`);
  for (const v of raw.covered)
    add("covered", v.el, v.text, `under ${v.by}, and the list cannot scroll it clear`);
  for (const w of raw.wrap) add("wrap", w.el, w.text, `${w.lines} lines`);
  for (const c of raw.contrast)
    add("contrast", c.el, c.text, `${c.ratio}:1, needs ${c.need}:1 (${c.fg} on ${c.bg})`);

  for (const { text, el, attr } of raw.texts) {
    const where = attr ? `${el} @${attr}` : el;
    for (const token of text.match(/\b[a-z][a-z0-9]*\.[a-z0-9_]+\b/g) ?? [])
      if (KEYS.has(token)) add("raw-key", where, text);
    if (/\{[A-Za-z_]+\}/.test(text)) add("placeholder", where, text);
    if (lang === "en" || isUserData(text) || MOCK_ENGLISH.has(text)) continue;
    const kind = classify(lang, text);
    if (kind === "english") add("untranslated", where, text);
    else if (kind === "missing") add("missing-translation", where, text);
    else if (kind === "other" && looksEnglish(text)) add("maybe-english", where, text);
  }
}

// ---------------------------------------------------------------- journeys

type Ctx = {
  page: Page;
  lang: Lang;
  /** The translated text for an English one, as an anchored pattern. */
  L: (en: string, params?: Record<string, string>) => RegExp;
  /** Same, open at the end: a row's name continues with its value. */
  Lp: (en: string, params?: Record<string, string>) => RegExp;
  audit: (screen: string) => Promise<void>;
};
type Journey = { name: string; url: string; run: (c: Ctx) => Promise<void> };

const CODE = ["ABCD", "EFGH", "JKMN", "PQRS", "TVWX", "YZ01", "2345", "6789"];
const scrim = (page: Page) => page.locator(".scrim").click({ position: { x: 10, y: 10 } });
const dialog = (page: Page) => page.getByRole("dialog").last();
const back = (page: Page) => page.locator(".top-bar button").first().click();
// A click straight to the element. On Files the page is wider than a 360 px
// screen (reported as hscroll), so emulation zooms out and pushes sheets
// past the bottom edge, where a real click cannot land.
const tap = (l: ReturnType<Page["locator"]>) => l.dispatchEvent("click");
// A Silo row by its title alone: "Clés" must not find "Clés d’accès".
const row = (c: Ctx, en: string) =>
  c.page
    .locator("button.row")
    .filter({ has: c.page.locator("span", { hasText: c.L(en) }) })
    .first();

async function openTab(c: Ctx, en: "Passwords" | "Files" | "Silo") {
  const tab = c.page.getByRole("tab", { name: c.L(en) });
  await tab.click();
  await tab.and(c.page.locator("[aria-selected=true]")).waitFor();
}

async function openSiloRow(c: Ctx, en: string) {
  await openTab(c, "Silo");
  await row(c, en).click();
}

async function closeSheet(c: Ctx) {
  await scrim(c.page);
  await c.page.getByRole("dialog").waitFor({ state: "detached" });
}

const JOURNEYS: Journey[] = [
  {
    name: "new silo",
    url: "/?mock",
    run: async (c) => {
      const { page, L } = c;
      await page.getByRole("button", { name: L("Make a new silo") }).waitFor();
      await c.audit("Welcome");
      await page.getByRole("button", { name: L("Make a new silo") }).click();
      await page.getByRole("button", { name: L("Continue") }).waitFor();
      await c.audit("New silo 1/4: name");
      await page.getByRole("button", { name: L("Continue") }).click();
      await page.getByRole("heading", { name: L("Let this phone unlock the silo") }).waitFor();
      await c.audit("New silo 2/4: this phone's key");
      await page.getByRole("button", { name: L("Use a password instead") }).click();
      await page.getByRole("heading", { name: L("Choose an unlock password") }).waitFor();
      await page.getByLabel(L("New unlock password")).fill("abc");
      await c.audit("New silo 2/4: unlock password, too easy");
      await page.getByLabel(L("New unlock password")).fill("tiger-lamp");
      await page.getByLabel(L("Type it again")).fill("tiger-lamp");
      await page.getByLabel(L("I understand. Use this password.")).waitFor();
      await c.audit("New silo 2/4: unlock password, weak warning");
      await page.getByLabel(L("I understand. Use this password.")).check();
      await page.getByRole("button", { name: L("Use this password") }).click();
      await page.getByRole("heading", { name: L("Your recovery code") }).waitFor();
      await c.audit("New silo 3/4: recovery code, before");
      await page.getByRole("button", { name: L("Make the recovery code") }).click();
      await page.getByText("K7M2", { exact: true }).waitFor();
      await c.audit("New silo 3/4: recovery code shown");
      await page.getByLabel(L("I wrote the code down and keep it apart from this phone")).check();
      await page.getByRole("button", { name: L("Continue") }).click();
      await page.getByRole("heading", { name: L("Where should it back up?") }).waitFor();
      await c.audit("New silo 4/4: storage, S3");
      for (const kind of ["WebDAV", "SFTP", "Google Drive"]) {
        await page.getByRole("button", { name: kind, exact: true }).click();
        await c.audit(`New silo 4/4: storage, ${kind}`);
      }
      await page.getByRole("button", { name: L("Set up later") }).click();
      await dialog(page).waitFor();
      await c.audit("New silo: no backup yet sheet");
    },
  },
  {
    name: "join over SFTP",
    url: "/?mock",
    run: async (c) => {
      const { page, L } = c;
      await page.getByRole("button", { name: L("Set up from backup storage") }).click();
      await page.getByRole("heading", { name: L("Where is the backup?") }).waitFor();
      await c.audit("Join: storage, S3");
      await page.getByRole("button", { name: "Google Drive", exact: true }).click();
      await c.audit("Join: storage, Google Drive");
      await page
        .getByRole("button", { name: L("Connect {provider}", { provider: "Google Drive" }) })
        .click();
      await c.audit("Join: Google Drive sign-in waiting");
      await page.getByRole("button", { name: L("Cancel") }).click();
      await page
        .getByRole("button", { name: L("Connect {provider}", { provider: "Google Drive" }) })
        .waitFor();
      await c.audit("Join: Google Drive sign-in stopped");
      await page.getByRole("button", { name: "SFTP", exact: true }).click();
      await page.getByLabel(L("Host")).fill("nas.example.com");
      await page.getByLabel(L("Username")).fill("alex");
      await page.getByLabel(L("Folder on the server")).fill("/backups/silo");
      await page.getByLabel(L("Password")).fill("test-password");
      await c.audit("Join: storage, SFTP");
      await page.getByRole("button", { name: L("Continue") }).click();
      await dialog(page)
        .getByRole("button", { name: L("They match, continue") })
        .waitFor();
      await c.audit("Join: server fingerprint sheet");
      await dialog(page)
        .getByRole("button", { name: L("They match, continue") })
        .click();
      await page.getByRole("heading", { name: L("Enter your recovery code") }).waitFor();
      await c.audit("Join: recovery code");
      await page.getByRole("button", { name: L("Use a security key instead") }).click();
      await dialog(page).waitFor();
      await c.audit("Join: security key sheet");
      await page
        .getByRole("heading", { name: L("Let this phone unlock the silo") })
        .waitFor({ timeout: 10_000 });
      await c.audit("Join: this phone's key (step 3 of 3)");
    },
  },
  {
    name: "join with the unlock password",
    url: "/?mock&password",
    run: async (c) => {
      const { page, L } = c;
      await page.getByRole("button", { name: L("Set up from backup storage") }).click();
      await page.getByRole("button", { name: "WebDAV", exact: true }).click();
      await page.getByLabel(L("URL")).fill("https://dav.example.com/Family");
      await page.getByLabel(L("Username")).fill("alex");
      await page.getByLabel(L("Password")).fill("test-password");
      await page.getByRole("button", { name: L("Continue") }).click();
      const password = page.getByLabel(L("Unlock password"));
      await password.fill("wrong");
      await page.getByRole("button", { name: L("Continue") }).click();
      await page.getByText(L("That password does not open this silo.")).waitFor();
      await c.audit("Join: unlock password, wrong");
      await password.fill("correct horse battery");
      await page.getByRole("button", { name: L("Continue") }).click();
      await page
        .getByRole("heading", { name: L("Let this phone unlock the silo") })
        .waitFor({ timeout: 10_000 });
      await c.audit("Join: this phone's key, optional");
    },
  },
  {
    name: "device check",
    url: "/?mock&nolock",
    run: async (c) => {
      await c.page.getByRole("heading", { name: c.L("This phone is not ready yet") }).waitFor();
      await c.audit("Device check: no screen lock");
    },
  },
  {
    name: "fingerprint lost",
    url: "/?mock=locked&nobio",
    run: async (c) => {
      const { page, L } = c;
      await page.getByRole("heading", { name: L("This phone is not ready yet") }).waitFor();
      await c.audit("Device check: fingerprint lost");
      await page.getByRole("button", { name: L("Open with the recovery code") }).click();
      await page.getByRole("button", { name: L("Use recovery code") }).waitFor();
      await c.audit("Unlock: no fingerprint");
    },
  },
  {
    name: "unlock after the fingerprints changed",
    url: "/?mock=locked&invalidated",
    run: async (c) => {
      const { page, L } = c;
      await page.getByText(L("This phone's key stopped working")).waitFor({ timeout: 10_000 });
      await c.audit("Unlock: this phone's key stopped working");
      await page.getByRole("button", { name: L("Use recovery code") }).click();
      const sheet = dialog(page);
      await sheet.waitFor();
      await c.audit("Unlock: recovery code sheet");
      const boxes = sheet.getByRole("textbox");
      for (const [i, group] of CODE.entries()) await boxes.nth(i).fill(group);
      await sheet.getByRole("button", { name: L("Unlock") }).click();
      await page
        .getByRole("heading", { name: L("Set this phone up again") })
        .waitFor({ timeout: 10_000 });
      await c.audit("Unlock: set this phone up again");
    },
  },
  {
    name: "unlock with the password or a security key",
    url: "/?mock=locked&nophonekey&password",
    run: async (c) => {
      const { page, L } = c;
      const sheet = dialog(page);
      await sheet.getByLabel(L("Unlock password")).fill("wrong");
      await c.audit("Unlock: password sheet");
      await sheet.getByRole("button", { name: L("Unlock") }).click();
      await sheet.getByText(L("That password does not open this silo.")).waitFor();
      await c.audit("Unlock: password sheet, wrong password");
      await closeSheet(c);
      await c.audit("Unlock: locked, without this phone's key");
      await page.getByRole("button", { name: L("Use security key") }).click();
      await dialog(page).waitFor();
      await c.audit("Unlock: security key sheet");
    },
  },
  {
    name: "passwords: new entries",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page, L } = c;
      await page.getByRole("button", { name: L("New entry") }).waitFor();
      await c.audit("Passwords list");
      for (const kind of ["Login", "Card", "Note", "SSH key"]) {
        await page.goto("/?mock=unlocked");
        await page.getByRole("button", { name: L("New entry") }).click();
        if (kind === "Login") await c.audit("Passwords: new entry type sheet");
        await dialog(page)
          .getByRole("button", { name: L(kind) })
          .click();
        await page.getByRole("button", { name: L("Save") }).waitFor();
        await c.audit(`Entry editor: new ${kind}`);
      }
      await page.goto("/?mock=unlocked");
      await page.getByRole("button", { name: L("New entry") }).click();
      await dialog(page)
        .getByRole("button", { name: L("Login") })
        .click();
      await page.getByRole("button", { name: L("Generate a password") }).click();
      await dialog(page).waitFor();
      await c.audit("Password generator: characters");
      await dialog(page)
        .getByRole("tab", { name: L("Words") })
        .click();
      await c.audit("Password generator: words");
      await dialog(page)
        .getByRole("button", { name: L("Use this password") })
        .click();
      await page.getByRole("button", { name: L("Scan QR code") }).click();
      await dialog(page).waitFor();
      await c.audit("Two-factor QR scanner");
    },
  },
  {
    name: "passwords: an entry",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page, L } = c;
      await page.locator(".row-main").filter({ hasText: "GitHub" }).click();
      await page.getByRole("heading", { name: "GitHub" }).waitFor();
      await c.audit("Entry: GitHub");
      await page.getByRole("button", { name: L("Edit") }).click();
      await page.getByRole("button", { name: L("Delete entry") }).waitFor();
      await c.audit("Entry editor: GitHub");
      await page.getByRole("button", { name: L("Delete entry") }).click();
      await dialog(page).waitFor();
      await c.audit("Entry: delete for good sheet");
      await dialog(page)
        .getByRole("button", { name: L("Delete for good") })
        .click();
      await page.getByRole("button", { name: L("Recently deleted") }).click();
      await dialog(page).waitFor();
      await c.audit("Passwords: recently deleted");
      await closeSheet(c);
      await page.locator(".row-main").filter({ hasText: "Revolut" }).click();
      await page.getByRole("heading", { name: "Revolut" }).waitFor();
      await c.audit("Entry: Revolut, card with a file");
      await page.getByRole("button", { name: /^card\.pdf/ }).click();
      await dialog(page).waitFor();
      await c.audit("Entry: attached file sheet");
    },
  },
  {
    name: "passwords: selection",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page } = c;
      const target = page.locator(".row-main").filter({ hasText: "Home router" });
      const box = (await target.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(600);
      await page.mouse.up();
      await page.getByRole("button", { name: c.L("Delete the selected entries") }).waitFor();
      await c.audit("Passwords: selection bar");
    },
  },
  {
    name: "files",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page, L } = c;
      await openTab(c, "Files");
      await page.getByRole("button", { name: L("Add to this folder") }).waitFor();
      await c.audit("Files list");
      await tap(page.getByRole("button", { name: L("Add to this folder") }));
      await dialog(page).waitFor();
      await c.audit("Files: add sheet");
      await tap(dialog(page).getByRole("button", { name: L("New folder") }));
      await page.getByRole("dialog", { name: L("New folder") }).waitFor();
      await c.audit("Files: new folder sheet");
      await closeSheet(c);
      await tap(
        page.getByRole("button", { name: L("More for {name}", { name: "passport-scan.pdf" }) }),
      );
      await dialog(page).waitFor();
      await c.audit("Files: item menu");
      await tap(dialog(page).getByRole("button", { name: L("Move to another folder") }));
      await page
        .getByRole("dialog", { name: L("Move {name}", { name: "passport-scan.pdf" }) })
        .waitFor();
      await c.audit("Files: move sheet");
      await closeSheet(c);
      await tap(
        page.getByRole("button", { name: L("More for {name}", { name: "car-insurance.jpg" }) }),
      );
      await tap(dialog(page).getByRole("button", { name: L("Select several") }));
      await page.getByRole("button", { name: L("Move the selection") }).waitFor();
      await c.audit("Files: selection bar");
    },
  },
  {
    name: "file details",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page, L } = c;
      await openTab(c, "Files");
      await tap(page.locator("#root").getByRole("button", { name: /^passport-scan\.pdf/ }));
      await page.getByRole("heading", { name: "passport-scan.pdf" }).waitFor();
      await c.audit("File details");
      await tap(page.getByRole("button", { name: L("Rename") }));
      await dialog(page).waitFor();
      await c.audit("File details: rename sheet");
    },
  },
  {
    name: "trash",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page, L } = c;
      await openSiloRow(c, "Trash");
      await page.getByRole("heading", { name: L("Trash") }).waitFor();
      await c.audit("Trash: empty");
      await back(page);
      await openTab(c, "Files");
      for (const name of ["passport-scan.pdf", "car-insurance.jpg"]) {
        await tap(page.getByRole("button", { name: L("More for {name}", { name }) }));
        await tap(dialog(page).getByRole("button", { name: L("Move to trash") }));
        await tap(page.locator(".toast-message"));
        await page.locator(".toast-message").waitFor({ state: "detached" });
      }
      await openSiloRow(c, "Trash");
      await page.getByRole("button", { name: /^passport-scan\.pdf/ }).waitFor();
      await c.audit("Trash: two files");
      await tap(page.getByRole("button", { name: /^passport-scan\.pdf/ }));
      await dialog(page).waitFor();
      await c.audit("Trash: item sheet");
      await closeSheet(c);
      await tap(page.getByRole("button", { name: L("Empty trash") }));
      await dialog(page).waitFor();
      await c.audit("Trash: empty trash sheet");
    },
  },
  {
    name: "silo tab and its sheets",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page, L } = c;
      await openTab(c, "Silo");
      await page.getByRole("button", { name: L("Lock now") }).waitFor();
      await c.audit("Silo tab");
      await page
        .getByRole("button", { name: L("{name}, switch silo", { name: "Personal" }) })
        .click();
      await dialog(page).waitFor();
      await c.audit("Silo: switch silo sheet");
      await closeSheet(c);
      for (const en of [
        "Recovery code",
        "Earlier versions",
        "Lock in the background",
        "Language",
        "Autofill",
        "Passkeys",
      ]) {
        await row(c, en).click();
        await dialog(page).waitFor();
        await c.audit(`Silo: ${en} sheet`);
        await closeSheet(c);
      }
      await page.getByRole("button", { name: L("Remove this silo from the phone") }).click();
      await dialog(page).waitFor();
      await c.audit("Silo: remove silo sheet");
      await closeSheet(c);
      await row(c, "Activity log").click();
      await dialog(page).waitFor();
      await c.audit("Silo: activity log sheet, off");
      await dialog(page)
        .getByRole("switch", { name: L("Keep an activity log") })
        .click();
      await dialog(page)
        .getByRole("button", { name: L("See the log") })
        .click();
      await page.locator(".activity-event").first().waitFor();
      await c.audit("Activity log");
    },
  },
  {
    name: "keys",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page, L } = c;
      await openSiloRow(c, "Keys");
      await page.getByRole("heading", { name: L("Keys") }).waitFor();
      await c.audit("Keys");
      await page.getByRole("button", { name: L("Add security key") }).click();
      await dialog(page).waitFor();
      await c.audit("Keys: add a security key sheet");
      await closeSheet(c);
      await page
        .getByRole("button", { name: L("Options for {name}", { name: "YubiKey 5 NFC" }) })
        .click();
      await dialog(page).waitFor();
      await c.audit("Keys: remove key sheet");
      await closeSheet(c);
      await page
        .getByRole("button", {
          name: new RegExp(
            `${L("Unlock password").source.slice(0, -1)}.*${L("Add a password").source.slice(1)}`,
          ),
        })
        .click();
      await page.getByLabel(L("New unlock password")).fill("short");
      await c.audit("Keys: add unlock password");
    },
  },
  {
    name: "keys with a password and an old Face ID key",
    url: "/?mock=unlocked&password&oldfaceid",
    run: async (c) => {
      const { page, L } = c;
      await openSiloRow(c, "Keys");
      await page.getByRole("heading", { name: L("Keys") }).waitFor();
      await c.audit("Keys: password set, older Face ID key");
      await page
        .getByRole("button", { name: new RegExp(`${L("Unlock password").source.slice(0, -1)}.*`) })
        .click();
      await dialog(page).waitFor();
      await c.audit("Keys: unlock password sheet");
      await dialog(page)
        .getByRole("button", { name: L("Remove password") })
        .click();
      await page.getByRole("dialog", { name: L("Remove the unlock password?") }).waitFor();
      await c.audit("Keys: remove the unlock password sheet");
    },
  },
  {
    name: "backup destinations",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page, L } = c;
      await openSiloRow(c, "Backup destinations");
      await page.getByRole("heading", { name: L("Backup destinations") }).waitFor();
      await c.audit("Backup destinations");
      await page
        .locator(".row", { hasText: "sam@gmail.com" })
        .getByRole("button", { name: L("Remove") })
        .click();
      await dialog(page).waitFor();
      await c.audit("Backup destinations: remove sheet");
      await closeSheet(c);
      await page.getByRole("button", { name: L("Add a backup destination") }).click();
      await page.getByRole("button", { name: "WebDAV", exact: true }).click();
      await page.getByLabel(L("URL")).fill("https://dav.example.com/silo");
      await page.getByLabel(L("Username")).fill("sam");
      await page.getByLabel(L("Password")).fill("dav-password");
      await c.audit("Backup destinations: add form");
      await page.getByRole("button", { name: L("Add this destination") }).click();
      await page.getByRole("dialog", { name: L("Fill the new destination now?") }).waitFor();
      await c.audit("Backup destinations: fill now sheet");
      await dialog(page)
        .getByRole("button", { name: L("Fill now") })
        .click();
      await page.getByText(L("Filling the destination…")).waitFor();
      await c.audit("Backup destinations: filling");
    },
  },
  {
    name: "phone backup",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page, L } = c;
      await openSiloRow(c, "Phone backup");
      await page.getByRole("switch", { name: c.Lp("Photos") }).waitFor();
      await c.audit("Phone backup");
      await page.getByRole("switch", { name: c.Lp("Photos") }).click();
      await page.getByRole("dialog", { name: L("Back up your photos") }).waitFor();
      await c.audit("Phone backup: back up your photos sheet");
      await dialog(page)
        .getByRole("button", { name: L("Continue") })
        .click();
      await page.getByRole("dialog", { name: L("Photos already on this phone") }).waitFor();
      await c.audit("Phone backup: photos already on this phone sheet");
      await dialog(page)
        .getByRole("button", { name: L("Only new ones") })
        .click();
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await c.audit("Phone backup: photos on");
      await page.getByRole("button", { name: c.Lp("Folders") }).click();
      await page.getByRole("dialog", { name: L("Folders to back up") }).waitFor();
      await c.audit("Phone backup: folders sheet");
    },
  },
  {
    name: "devices and health",
    url: "/?mock=unlocked",
    run: async (c) => {
      const { page, L } = c;
      await openSiloRow(c, "Devices");
      await page.getByRole("button", { name: /^Office PC/ }).waitFor();
      await c.audit("Devices");
      await page.getByRole("button", { name: /^Office PC/ }).click();
      await dialog(page).waitFor();
      await c.audit("Devices: name this device sheet");
      await closeSheet(c);
      await back(page);
      await row(c, "Password health").click();
      await page.getByRole("heading", { name: L("Password health") }).waitFor();
      await c.audit("Password health");
      await page.getByRole("button", { name: L("Check now") }).click();
      await page
        .getByRole("button", { name: L("Check now") })
        .and(page.locator(":enabled"))
        .waitFor({ timeout: 10_000 });
      await c.audit("Password health: after the breach check");
    },
  },
  {
    name: "shared file",
    url: "/?mock=unlocked&shared",
    run: async (c) => {
      await c.page.getByRole("heading", { name: c.L("Save to the silo") }).waitFor();
      await c.audit("Save shared file");
    },
  },
  {
    name: "fell behind",
    url: "/?mock=unlocked&sync=behind",
    run: async (c) => {
      const { page, L } = c;
      await openTab(c, "Silo");
      await page.getByRole("button", { name: L("Sync now") }).click();
      await page
        .getByRole("button", { name: L("Rebuild from backup storage") })
        .waitFor({ timeout: 10_000 });
      await c.audit("Silo tab: fell behind");
    },
  },
];

// ------------------------------------------------------------------- tests

const KIND_ORDER: Kind[] = [
  "navigation",
  "raw-key",
  "placeholder",
  "offscreen",
  "hscroll",
  "covered",
  "spill",
  "cut",
  "untranslated",
  "missing-translation",
  "wrap",
  "contrast",
  "maybe-english",
];

function report(findings: Finding[]): string {
  // The same element and text on several screens is one finding.
  const grouped = new Map<string, { f: Finding; screens: Set<string> }>();
  for (const f of findings) {
    const id = [f.kind, f.el, f.text, f.detail].join("|");
    const g = grouped.get(id) ?? { f, screens: new Set() };
    g.screens.add(f.screen);
    grouped.set(id, g);
  }
  const lines: string[] = [];
  for (const kind of KIND_ORDER) {
    const of = [...grouped.values()].filter((g) => g.f.kind === kind);
    if (!of.length) continue;
    lines.push(`\n${kind} (${of.length})`);
    for (const { f, screens } of of)
      lines.push(
        `  [${[...screens].join("; ")}] ${f.el}${f.text ? ` "${f.text}"` : ""}${f.detail ? `: ${f.detail}` : ""}`,
      );
  }
  return lines.join("\n");
}

const themes = [
  ...VIEWPORTS.flatMap((vp) => LANGS.map((lang) => ({ lang, vp, scheme: "dark" as const }))),
  // Contrast does not depend on the language: the light theme once, in English.
  { lang: "en" as Lang, vp: VIEWPORTS[0]!, scheme: "light" as const },
];

for (const { lang, vp, scheme } of themes) {
  test.describe(`${lang} ${vp.name} ${scheme}`, () => {
    test.use({
      viewport: { width: vp.width, height: vp.height },
      colorScheme: scheme,
      locale: lang,
      contextOptions: { reducedMotion: "reduce" },
    });

    test(`i18n layout: ${lang} at ${vp.name}, ${scheme} theme`, async ({ page }, testInfo) => {
      test.setTimeout(15 * 60_000);
      page.setDefaultTimeout(5_000);
      await page.addInitScript((l) => localStorage.setItem("silentsilo.language", l), lang);
      const findings: Finding[] = [];
      let screens = 0;
      const tag = `${vp.name}${scheme === "light" ? " light" : ""}`;
      const ctx: Ctx = {
        page,
        lang,
        L: (en, params) => tr(lang, en, params),
        Lp: (en, params) => tr(lang, en, params, true),
        audit: async (screen) => {
          await page.evaluate(() => document.fonts.ready);
          await page.waitForTimeout(120);
          const raw = await page.evaluate(collect, [vp.width, vp.height] as [number, number]);
          analyse(lang, tag, screen, raw, findings);
          screens++;
          if (process.env.I18N_SHOTS)
            await page.screenshot({
              path: join(
                process.env.I18N_SHOTS,
                `${lang}-${tag.replace(" ", "-")}`,
                `${screen.replace(/[^\w]+/g, "-")}.png`,
              ),
            });
        },
      };
      for (const journey of JOURNEYS) {
        try {
          await page.goto(journey.url);
          await journey.run(ctx);
        } catch (e) {
          const lines = String((e as Error).message ?? e).split("\n");
          const at = lines.findIndex((l) => /waiting for/.test(l));
          const waiting =
            at < 0
              ? ""
              : lines
                  .slice(at, at + 4)
                  .map((l) => l.trim())
                  .join(" ");
          const message = `${lines[0]} ${waiting}`.trim();
          if (process.env.I18N_REPORT)
            await page
              .screenshot({
                path: join(
                  process.env.I18N_REPORT,
                  `fail-${lang}-${tag.replace(" ", "-")}-${journey.name.replace(/\W+/g, "-")}.png`,
                ),
              })
              .catch(() => {});
          findings.push({
            kind: "navigation",
            lang,
            viewport: tag,
            screen: journey.name,
            el: "",
            text: "",
            detail: `stopped after ${screens} screens: ${message}`,
          });
        }
      }
      const json = JSON.stringify({ lang, viewport: tag, screens, findings }, null, 1);
      writeFileSync(testInfo.outputPath("i18n-findings.json"), json);
      if (process.env.I18N_REPORT) {
        mkdirSync(process.env.I18N_REPORT, { recursive: true });
        writeFileSync(join(process.env.I18N_REPORT, `${lang}-${tag.replace(" ", "-")}.json`), json);
      }
      if (findings.length)
        throw new Error(
          `${findings.length} findings in ${lang} at ${tag} over ${screens} screens:${report(findings)}`,
        );
    });
  });
}
