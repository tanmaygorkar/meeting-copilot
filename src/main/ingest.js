'use strict';
/**
 * Turns FS documents (.docx, .pdf, .md, .txt, .html) into heading-aware chunks.
 * Each chunk keeps its document name and full heading path so answers can cite
 * "Document > Section".
 */
const fs = require('fs/promises');
const path = require('path');
const { parse } = require('node-html-parser');

const SUPPORTED_EXTENSIONS = ['.docx', '.pdf', '.md', '.markdown', '.txt', '.html', '.htm'];

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'main', 'aside', 'nav',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'ul', 'ol', 'li', 'pre', 'blockquote', 'dl', 'dt', 'dd', 'form', 'fieldset', 'figure',
  'figcaption', 'caption', 'br', 'hr', 'body', 'html', 'select'
]);
const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'svg', 'head', 'template', 'iframe', 'canvas',
  'video', 'audio', 'img', 'input', 'textarea', 'meta', 'link', 'title'
]);

function clean(t) {
  return String(t || '').replace(/ /g, ' ').replace(/[ \t\r\n\f\v]+/g, ' ').trim();
}

class SectionBuilder {
  constructor() {
    this.sections = [];
    this.stack = [];
    this.lastRealLevel = 0;
    this.cur = this._new([]);
  }
  _new(headingPath) {
    const s = { headingPath, lines: [] };
    this.sections.push(s);
    return s;
  }
  heading(level, text, real = true) {
    level = Math.max(1, Math.min(6, level));
    this.stack = this.stack.slice(0, level - 1);
    this.stack[level - 1] = text;
    if (real) this.lastRealLevel = level;
    this.cur = this._new(this.stack.filter(Boolean));
  }
  line(text, prefix = '') {
    const t = clean(text);
    if (t) this.cur.lines.push(prefix + t);
  }
  done() {
    return this.sections.filter((s) => s.lines.length > 0);
  }
}

/* ---------------- HTML (also used for .docx via mammoth) ---------------- */

function tagOf(node) {
  return node && node.nodeType === 1 ? String(node.rawTagName || '').toLowerCase() : '';
}

function hasBlockDescendant(el) {
  for (const c of el.childNodes) {
    if (c.nodeType !== 1) continue;
    if (BLOCK_TAGS.has(tagOf(c)) || hasBlockDescendant(c)) return true;
  }
  return false;
}

function isFullyBold(el) {
  const full = clean(el.text).replace(/\s/g, '');
  if (!full) return false;
  const bold = el.querySelectorAll('strong, b').map((x) => x.text).join('').replace(/\s/g, '');
  return bold === full;
}

/** Many FS documents use bold or numbered paragraphs instead of real Word heading styles. */
function pseudoHeadingLevel(p, t, builder) {
  if (t.length > 90 || /[.;,]$/.test(t)) return 0;
  const words = t.split(' ').length;
  if (words > 14) return 0;
  const bold = isFullyBold(p);
  const num = t.match(/^(\d{1,2}(?:\.\d{1,2}){0,4})\.?\s+[A-Za-z(]/);
  if (num) {
    const depth = num[1].split('.').length;
    if (depth >= 2 || bold) return Math.min(depth, 6);
    return 0;
  }
  if (bold && words <= 10 && !/[?!]$/.test(t)) return Math.min(builder.lastRealLevel + 1, 6);
  return 0;
}

function tableLines(table) {
  const rows = [];
  for (const tr of table.querySelectorAll('tr')) {
    const cells = tr.childNodes
      .filter((c) => c.nodeType === 1 && /^(td|th)$/i.test(c.rawTagName || ''))
      .map((c) => clean(c.text));
    if (cells.some(Boolean)) rows.push(cells);
  }
  if (!rows.length) return [];
  const header = rows[0];
  const headerLike = rows.length > 1 && header.length >= 2 && header.every((h) => h && h.length <= 40);
  if (!headerLike) return rows.map((r) => r.filter(Boolean).join(' | '));
  // Repeat column names on every row so a row still makes sense when the table is split across chunks.
  const out = ['Table columns: ' + header.join(' | ')];
  for (const r of rows.slice(1)) {
    if (r.length === header.length) {
      out.push(r.map((c, i) => (c ? `${header[i]}: ${c}` : '')).filter(Boolean).join('; '));
    } else {
      out.push(r.filter(Boolean).join(' | '));
    }
  }
  return out;
}

function listLines(list, depth, b) {
  for (const li of list.childNodes) {
    const tag = tagOf(li);
    if (tag === 'ul' || tag === 'ol') { listLines(li, depth + 1, b); continue; }
    if (tag !== 'li') continue;
    let own = '';
    const nested = [];
    for (const c of li.childNodes) {
      const ct = tagOf(c);
      if (ct === 'ul' || ct === 'ol') nested.push(c);
      else own += ' ' + c.text;
    }
    b.line(own, '  '.repeat(depth) + '- ');
    for (const n of nested) listLines(n, depth + 1, b);
  }
}

function walkHtml(node, b) {
  for (const child of node.childNodes) {
    if (child.nodeType === 3) { b.line(child.text); continue; }
    if (child.nodeType !== 1) continue;
    const tag = tagOf(child);
    if (SKIP_TAGS.has(tag)) continue;
    if (/^h[1-6]$/.test(tag)) {
      const t = clean(child.text);
      if (t) b.heading(Number(tag[1]), t, true);
      continue;
    }
    if (tag === 'table') { for (const l of tableLines(child)) b.line(l); continue; }
    if (tag === 'ul' || tag === 'ol') { listLines(child, 0, b); continue; }
    if (tag === 'select') {
      const opts = child.querySelectorAll('option').map((o) => clean(o.text)).filter(Boolean);
      if (opts.length) b.line('Options: ' + opts.join(', '));
      continue;
    }
    if (tag === 'p') {
      const t = clean(child.text);
      if (!t) continue;
      const lvl = pseudoHeadingLevel(child, t, b);
      if (lvl) b.heading(lvl, t, /^\d/.test(t));
      else b.line(t);
      continue;
    }
    if (!hasBlockDescendant(child)) { b.line(child.text); continue; }
    walkHtml(child, b);
  }
}

function sectionsFromHtml(html) {
  const root = parse(String(html || ''), {
    comment: false,
    blockTextElements: { script: false, style: false, noscript: false, pre: true }
  });
  const b = new SectionBuilder();
  walkHtml(root, b);
  return b.done();
}

/* ---------------- Markdown and plain text ---------------- */

function sectionsFromMarkdown(md) {
  const b = new SectionBuilder();
  let inFence = false;
  for (const raw of String(md || '').split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue; }
    const m = !inFence && raw.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (m) { b.heading(m[1].length, clean(m[2].replace(/[*_`]/g, '')), true); continue; }
    if (/^\s*\|?\s*:?-{3,}/.test(raw) && raw.includes('-')) continue; // table separator rows
    b.line(raw.replace(/\*\*|__/g, ''));
  }
  return b.done();
}

function plainHeadingLevel(t) {
  if (t.length > 80 || /[.;,:]$/.test(t)) return 0;
  const words = t.split(' ').length;
  if (words > 10) return 0;
  const m = t.match(/^(\d{1,2}(?:\.\d{1,2}){0,4})\.?\s+[A-Z(]/);
  if (m) {
    const depth = m[1].split('.').length;
    if (depth >= 2 || words <= 6) return Math.min(depth, 6);
  }
  if (words >= 2 && words <= 8 && /^[A-Z0-9 &/()'-]+$/.test(t) && /[A-Z]{3}/.test(t)) return 1;
  return 0;
}

function sectionsFromPlain(text) {
  const b = new SectionBuilder();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const t = clean(raw);
    if (!t) continue;
    if (/^page \d+( of \d+)?$/i.test(t)) continue; // page footers
    if (/(\.\s?){4,}\s*\d+\s*$/.test(t)) continue; // table of contents leaders
    const lvl = plainHeadingLevel(t);
    if (lvl) b.heading(lvl, t, true);
    else b.line(t);
  }
  return b.done();
}

/* ---------------- Chunking ---------------- */

function splitLong(line, max) {
  const out = [];
  let buf = '';
  for (const sentence of line.split(/(?<=[.!?])\s+/)) {
    if (sentence.length > max) {
      if (buf) { out.push(buf); buf = ''; }
      for (let i = 0; i < sentence.length; i += max) out.push(sentence.slice(i, i + max));
      continue;
    }
    if (buf && buf.length + sentence.length + 1 > max) { out.push(buf); buf = ''; }
    buf = buf ? buf + ' ' + sentence : sentence;
  }
  if (buf) out.push(buf);
  return out;
}

function chunkSections(sections, { docId, docName, maxChars = 1400 }) {
  const chunks = [];
  const push = (headingPath, lines) => {
    const text = lines.join('\n').trim();
    if (!text) return;
    chunks.push({
      id: `${docId}:${chunks.length}`,
      docId,
      docName,
      heading: headingPath.join(' > ') || 'Introduction',
      text,
      order: chunks.length
    });
  };
  for (const s of sections) {
    let buf = [];
    let len = 0;
    for (const line of s.lines) {
      if (line.length > maxChars) {
        if (buf.length) { push(s.headingPath, buf); buf = []; len = 0; }
        for (const piece of splitLong(line, maxChars)) push(s.headingPath, [piece]);
        continue;
      }
      if (len + line.length + 1 > maxChars && buf.length) { push(s.headingPath, buf); buf = []; len = 0; }
      buf.push(line);
      len += line.length + 1;
    }
    if (buf.length) push(s.headingPath, buf);
  }
  return chunks;
}

/** Keeps table columns apart in PDFs ("Role | Can create callback") instead of gluing cells together. */
async function renderPdfPage(pageData) {
  const tc = await pageData.getTextContent({ normalizeWhitespace: true, disableCombineTextItems: false });
  let out = '';
  let lastY = null;
  let lastEnd = null;
  for (const it of tc.items) {
    const x = it.transform[4];
    const y = it.transform[5];
    if (lastY !== null && Math.abs(y - lastY) > 2) {
      out += '\n';
      lastEnd = null;
    } else if (lastEnd !== null) {
      const gap = x - lastEnd;
      if (gap > 14) out += ' | ';
      else if (gap > 1.5 && !out.endsWith(' ') && !it.str.startsWith(' ')) out += ' ';
    }
    out += it.str;
    lastY = y;
    lastEnd = x + (it.width || 0);
  }
  return out;
}

/* ---------------- Entry point ---------------- */

async function sectionsFromFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.docx': {
      const mammoth = require('mammoth');
      const { value } = await mammoth.convertToHtml(
        { path: filePath },
        {
          styleMap: [
            "p[style-name^='toc'] => !",
            "p[style-name^='TOC'] => !",
            "p[style-name='Title'] => h1:fresh"
          ]
        }
      );
      return sectionsFromHtml(value);
    }
    case '.html':
    case '.htm':
      return sectionsFromHtml(await fs.readFile(filePath, 'utf8'));
    case '.pdf': {
      // Require the inner module directly; the package index runs a debug self-test in some setups.
      const pdfParse = require('pdf-parse/lib/pdf-parse.js');
      const data = await pdfParse(await fs.readFile(filePath), { pagerender: renderPdfPage });
      return sectionsFromPlain(data.text);
    }
    case '.md':
    case '.markdown':
      return sectionsFromMarkdown(await fs.readFile(filePath, 'utf8'));
    case '.txt':
      return sectionsFromPlain(await fs.readFile(filePath, 'utf8'));
    default:
      throw new Error(`Unsupported file type "${ext}". Use ${SUPPORTED_EXTENSIONS.join(', ')}`);
  }
}

async function ingestFile(filePath, { docId, maxChars } = {}) {
  const name = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const sections = await sectionsFromFile(filePath);
  const chunks = chunkSections(sections, { docId, docName: name, maxChars });
  if (!chunks.length) {
    throw new Error(
      `No readable text found in ${name}. If it is a scanned PDF, upload the original Word file instead.`
    );
  }
  const chars = chunks.reduce((n, c) => n + c.text.length, 0);
  return { name, ext, chunks, chars };
}

module.exports = {
  SUPPORTED_EXTENSIONS,
  ingestFile,
  sectionsFromHtml,
  sectionsFromMarkdown,
  sectionsFromPlain,
  chunkSections,
  clean
};
