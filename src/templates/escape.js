'use strict';

// Calendar text comes from invites and feeds that other people write, so
// everything that goes into newsletter HTML passes through one of these.

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Plain text, for element content and quoted attributes. */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ENTITIES[c]);
}

// Event descriptions are often HTML (Google Calendar writes it), so basic
// formatting is rebuilt from scratch: no source attribute survives except a
// checked link address.
const KEEP = new Set(['a', 'b', 'br', 'em', 'i', 'li', 'ol', 'p', 'strong', 'u', 'ul']);
// Layout wrappers: drop the tag, keep the text inside
const DROP = new Set(['body', 'div', 'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'html', 'span', 'table', 'tbody', 'td', 'tr']);

// Like escapeHtml, but leaves entities such as &nbsp; alone
function escapeText(text) {
  return text.replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#\d{1,7}|#x[0-9a-fA-F]{1,6});)|[<>"']/g, c => ENTITIES[c]);
}

function linkTag(attrs) {
  const m = attrs.match(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i);
  const href = (m ? (m[1] ?? m[2] ?? m[3]) : '').replace(/&amp;/g, '&').trim();
  return /^(https?:|mailto:)/i.test(href) ? `<a href="${escapeHtml(href)}">` : '<a>';
}

/** Description text with basic formatting kept and everything else made inert. */
function richText(value) {
  const src  = String(value ?? '');
  const tag  = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)(\s[^<>]*)?\/?>/g;
  const open = [];
  let out = '';
  let last = 0;
  let m;

  while ((m = tag.exec(src))) {
    const [match, closing, rawName, attrs = ''] = m;
    const name = rawName.toLowerCase();
    if (!KEEP.has(name) && !DROP.has(name)) continue; // stays in the text, escaped below

    out += escapeText(src.slice(last, m.index));
    last = tag.lastIndex;

    if (DROP.has(name)) continue;
    if (name === 'br') {
      out += '<br>';
    } else if (!closing) {
      out += name === 'a' ? linkTag(attrs) : `<${name}>`;
      open.push(name);
    } else if (open.includes(name)) {
      let top;
      do { top = open.pop(); out += `</${top}>`; } while (top !== name);
    }
  }

  out += escapeText(src.slice(last));
  while (open.length) out += `</${open.pop()}>`; // never leave the layout broken
  return out;
}

/** A #rrggbb color, or the fallback. */
function safeColor(value, fallback) {
  return /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

/** An http(s) or uploaded-file address, escaped for an attribute, or ''. */
function safeImageUrl(value) {
  const url = String(value ?? '').trim();
  return /^(https?:\/\/|\/uploads\/)/i.test(url) ? escapeHtml(url) : '';
}

module.exports = { escapeHtml, richText, safeColor, safeImageUrl };
