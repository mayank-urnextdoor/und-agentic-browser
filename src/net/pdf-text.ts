/**
 * Best-effort text extraction from PDF bytes, with no dependencies beyond node:zlib.
 *
 * Covers what most text PDFs on the web are made of: FlateDecode content streams, object
 * streams (PDF 1.5+), simple fonts (WinAnsi / standard encodings, read as Latin-1) and
 * composite fonts with a ToUnicode CMap (bfchar / bfrange). Text is read page by page in
 * content-stream order, with line breaks where the text position moves to a new line.
 *
 * Not covered (returns whatever text it could read, possibly none): encrypted PDFs, scanned
 * images (no text layer), fonts without a ToUnicode map that use custom glyph ids, and
 * filters other than FlateDecode. Callers treat an empty result as "no extractable text".
 *
 * PDF files come from the web, so every cost is bounded (a hostile file stops with
 * `truncated` set and the text read so far): decompressed bytes per stream and per file,
 * ToUnicode / width table entries, page-tree depth, tokens, and wall-clock time. Decoded
 * streams are cached by object number, so pages sharing one content stream decode it once.
 * `extractPdfTextIsolated` (pdf-worker.ts) also runs it off the main thread with a memory cap.
 */
import zlib from 'node:zlib';

interface PdfObject {
  body: string;
  stream?: Buffer;
}

type Ref = { ref: number };

const MAX_PAGES = 500;
const MAX_TEXT = 2_000_000;

/** Limits for one extraction (all generous for real documents). */
export interface PdfLimits {
  /** Decompressed bytes of one stream. Default 20 MB. */
  maxStreamBytes: number;
  /** Decompressed bytes of the whole file. Default 50 MB. */
  maxDecodedBytes: number;
  /** ToUnicode (bfchar / bfrange) and glyph-width entries, per file. Default 100 000 each. */
  maxTableEntries: number;
  /** Content-stream tokens, per file. Default 2 000 000. */
  maxTokens: number;
  /** Page-tree nesting depth. Default 64. */
  maxDepth: number;
  /** Wall-clock budget. Default 1500 ms. */
  maxMs: number;
}

export const DEFAULT_PDF_LIMITS: Readonly<PdfLimits> = {
  maxStreamBytes: 20 * 1024 * 1024,
  maxDecodedBytes: 50 * 1024 * 1024,
  maxTableEntries: 100_000,
  maxTokens: 2_000_000,
  maxDepth: 64,
  maxMs: 1500,
};

/** Thrown when a budget runs out; extraction stops and returns what it read. */
class PdfBudgetError extends Error {}

/** The running cost of one extraction. */
class Budget {
  decoded = 0;
  cmapEntries = 0;
  widthEntries = 0;
  tokens = 0;
  reason: string | undefined;
  readonly limits: PdfLimits;
  private readonly deadline: number;
  constructor(limits: PdfLimits) {
    this.limits = limits;
    this.deadline = Date.now() + limits.maxMs;
  }
  /** Note a limit that cut something short without stopping the whole extraction. */
  note(reason: string): void {
    this.reason ??= reason;
  }
  stop(reason: string): never {
    this.note(reason);
    throw new PdfBudgetError(reason);
  }
  time(): void {
    if (Date.now() > this.deadline) this.stop(`took longer than ${this.limits.maxMs} ms`);
  }
}

function latin1(buf: Uint8Array): string {
  return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('latin1');
}

function inflate(data: Buffer, budget: Budget): Buffer | undefined {
  budget.time();
  const left = budget.limits.maxDecodedBytes - budget.decoded;
  if (left <= 0) budget.stop(`more than ${budget.limits.maxDecodedBytes} bytes of decompressed data`);
  const max = Math.min(budget.limits.maxStreamBytes, left);
  for (const fn of [zlib.inflateSync, zlib.inflateRawSync]) {
    try {
      const out = fn(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: max });
      budget.decoded += out.length;
      return out;
    } catch (err) {
      // Output over the limit (a decompression bomb, or one huge stream): never retried raw.
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
        if (max === left) budget.stop(`more than ${budget.limits.maxDecodedBytes} bytes of decompressed data`);
        budget.note(`a stream decompresses to more than ${max} bytes (skipped)`);
        budget.decoded += max;
        return undefined;
      }
      /* not zlib: try raw deflate */
    }
  }
  return undefined;
}

/** Decode a stream's data according to its /Filter (FlateDecode only). Undefined if unsupported. */
function decodeStream(dict: string, data: Buffer, budget: Budget): Buffer | undefined {
  const f = /\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(dict)?.[1];
  if (!f) return data;
  const filters = f.match(/\/\w+/g) ?? [];
  let out: Buffer | undefined = data;
  for (const name of filters) {
    if (!out) return undefined;
    if (name === '/FlateDecode' || name === '/Fl') out = inflate(out, budget);
    else return undefined;
  }
  return out;
}

/** Decoded stream data of object `num`, decoded once per extraction. */
function decodedObject(objs: Map<number, PdfObject>, num: number, budget: Budget, cache: Map<number, Buffer | undefined>): Buffer | undefined {
  if (cache.has(num)) return cache.get(num);
  const o = objs.get(num);
  const d = o?.stream ? decodeStream(o.body, o.stream, budget) : undefined;
  cache.set(num, d);
  return d;
}

/** Parse the objects of a PDF file (including those inside object streams). */
function parseObjects(bytes: Buffer, budget: Budget): Map<number, PdfObject> {
  const text = bytes.toString('latin1');
  const objs = new Map<number, PdfObject>();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if ((objs.size & 1023) === 0) budget.time();
    const num = Number(m[1]);
    const start = m.index + m[0].length;
    const end = text.indexOf('endobj', start);
    if (end < 0) break;
    const raw = text.slice(start, end);
    const si = /\bstream\r?\n/.exec(raw);
    if (si) {
      const body = raw.slice(0, si.index);
      let dataEnd = raw.lastIndexOf('endstream');
      if (dataEnd < 0) dataEnd = raw.length;
      const from = start + si.index + si[0].length;
      let to = start + dataEnd;
      const len = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(body);
      if (len && from + Number(len[1]) <= to) to = from + Number(len[1]);
      objs.set(num, { body, stream: bytes.subarray(from, to) });
    } else {
      objs.set(num, { body: raw });
    }
    re.lastIndex = end + 6;
  }
  // Object streams: /Type /ObjStm /N n /First f; header "num offset" pairs.
  for (const o of [...objs.values()]) {
    if (!o.stream || !/\/Type\s*\/ObjStm/.test(o.body)) continue;
    budget.time();
    const data = decodeStream(o.body, o.stream, budget);
    if (!data) continue;
    const n = Number(/\/N\s+(\d+)/.exec(o.body)?.[1] ?? 0);
    const first = Number(/\/First\s+(\d+)/.exec(o.body)?.[1] ?? 0);
    const s = data.toString('latin1');
    const nums = s.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i < n && i * 2 + 1 < nums.length; i++) {
      const objNum = nums[i * 2]!;
      const off = first + nums[i * 2 + 1]!;
      const next = i + 1 < n && i * 2 + 3 < nums.length ? first + nums[i * 2 + 3]! : s.length;
      if (!objs.has(objNum)) objs.set(objNum, { body: s.slice(off, next) });
    }
  }
  return objs;
}

function refsIn(s: string): number[] {
  return [...s.matchAll(/(\d+)\s+\d+\s+R\b/g)].map((x) => Number(x[1]));
}

/** Value of `/Key` in a dictionary body: a reference, an inline dict `<<...>>`, an array, or a token. */
function dictValue(body: string, key: string): Ref | string | undefined {
  const re = new RegExp(`/${key}(?![\\w])\\s*`);
  const m = re.exec(body);
  if (!m) return undefined;
  const rest = body.slice(m.index + m[0].length);
  const r = /^(\d+)\s+\d+\s+R\b/.exec(rest);
  if (r) return { ref: Number(r[1]) };
  if (rest.startsWith('<<')) {
    let depth = 0;
    for (let i = 0; i < rest.length - 1; i++) {
      if (rest[i] === '<' && rest[i + 1] === '<') {
        depth++;
        i++;
      } else if (rest[i] === '>' && rest[i + 1] === '>') {
        depth--;
        i++;
        if (depth === 0) return rest.slice(0, i + 1);
      }
    }
    return rest;
  }
  if (rest.startsWith('[')) {
    const end = rest.indexOf(']');
    return end >= 0 ? rest.slice(0, end + 1) : rest;
  }
  return /^[^\s/<>[\]]+|^\/[^\s/<>[\]()]+/.exec(rest)?.[0];
}

/** A dictionary given inline or by reference. */
function resolveDict(objs: Map<number, PdfObject>, v: Ref | string | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'string') return v;
  return objs.get(v.ref)?.body;
}

// ------------------------------------------------------------------ ToUnicode CMaps

interface CMap {
  bytes: number;
  map: Map<number, string>;
}

function hexToUnicode(hex: string): string {
  let out = '';
  for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  if (hex.length % 4 === 2) out += String.fromCharCode(parseInt(hex.slice(-2), 16));
  return out;
}

function parseCMap(s: string, budget: Budget): CMap {
  const map = new Map<number, string>();
  const room = () => {
    if (budget.cmapEntries < budget.limits.maxTableEntries) return true;
    budget.note(`more than ${budget.limits.maxTableEntries} ToUnicode entries (rest ignored)`);
    return false;
  };
  const put = (code: number, v: string) => {
    budget.cmapEntries++;
    map.set(code, v.length > 32 ? v.slice(0, 32) : v);
  };
  let bytes = 0;
  for (const block of s.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    const h = /<([0-9a-fA-F]+)>/.exec(block[1]!);
    if (h) bytes = Math.max(bytes, Math.ceil(h[1]!.length / 2));
  }
  for (const block of s.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const p of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) {
      if (!room()) break;
      put(parseInt(p[1]!, 16), hexToUnicode(p[2]!.slice(0, 128)));
      if (!bytes) bytes = Math.ceil(p[1]!.length / 2);
    }
  }
  for (const block of s.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const p of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g)) {
      budget.time();
      if (!room()) break;
      const lo = parseInt(p[1]!, 16);
      const hi = Math.min(parseInt(p[2]!, 16), lo + 0xffff);
      if (!bytes) bytes = Math.ceil(p[1]!.length / 2);
      const dst = p[3]!;
      if (dst.startsWith('[')) {
        const items = [...dst.matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => hexToUnicode(x[1]!));
        for (let c = lo; c <= hi && c - lo < items.length && room(); c++) put(c, items[c - lo]!);
      } else {
        const base = dst.slice(1, -1).slice(-128);
        const head = hexToUnicode(base.slice(0, -4));
        const last = parseInt(base.slice(-4) || '0', 16);
        for (let c = lo; c <= hi && room(); c++) put(c, head + String.fromCharCode(last + (c - lo)));
      }
    }
  }
  return { bytes: bytes || 1, map };
}

// ------------------------------------------------------------------ content streams

type Token = { t: 'str'; v: Buffer } | { t: 'num'; v: number } | { t: 'name'; v: string } | { t: 'op'; v: string } | { t: 'arr'; v: Token[] };

function tokenize(s: Buffer, budget: Budget): Token[] {
  const out: Token[] = [];
  const stack: Token[][] = [];
  let cur = out;
  const n = s.length;
  let i = 0;
  const isWs = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
  const isDelim = (c: number) => c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
  let count = 0;
  while (i < n) {
    if ((++count & 0xffff) === 0) {
      budget.time();
      budget.tokens += 0x10000;
      if (budget.tokens > budget.limits.maxTokens) {
        budget.note(`more than ${budget.limits.maxTokens} content tokens`);
        break;
      }
    }
    const c = s[i]!;
    if (isWs(c)) {
      i++;
    } else if (c === 0x25) {
      while (i < n && s[i] !== 0x0a && s[i] !== 0x0d) i++;
    } else if (c === 0x28) {
      // literal string with escapes and balanced parentheses
      const bytes: number[] = [];
      let depth = 1;
      i++;
      while (i < n && depth > 0) {
        const ch = s[i]!;
        if (ch === 0x5c) {
          const e = s[i + 1]!;
          i += 2;
          if (e === 0x6e) bytes.push(0x0a);
          else if (e === 0x72) bytes.push(0x0d);
          else if (e === 0x74) bytes.push(0x09);
          else if (e === 0x62) bytes.push(0x08);
          else if (e === 0x66) bytes.push(0x0c);
          else if (e >= 0x30 && e <= 0x37) {
            let oct = e - 0x30;
            for (let k = 0; k < 2 && s[i]! >= 0x30 && s[i]! <= 0x37; k++) oct = oct * 8 + (s[i++]! - 0x30);
            bytes.push(oct & 0xff);
          } else if (e === 0x0d || e === 0x0a) {
            if (e === 0x0d && s[i] === 0x0a) i++;
          } else bytes.push(e);
          continue;
        }
        if (ch === 0x28) depth++;
        else if (ch === 0x29) {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        bytes.push(ch);
        i++;
      }
      cur.push({ t: 'str', v: Buffer.from(bytes) });
    } else if (c === 0x3c && s[i + 1] === 0x3c) {
      // inline dictionary (e.g. BDC properties): skip
      let depth = 0;
      while (i < n) {
        if (s[i] === 0x3c && s[i + 1] === 0x3c) {
          depth++;
          i += 2;
        } else if (s[i] === 0x3e && s[i + 1] === 0x3e) {
          depth--;
          i += 2;
          if (depth === 0) break;
        } else i++;
      }
    } else if (c === 0x3c) {
      const end = s.indexOf(0x3e, i);
      const hex = s.subarray(i + 1, end < 0 ? n : end).toString('latin1').replace(/[^0-9a-fA-F]/g, '');
      cur.push({ t: 'str', v: Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex') });
      i = end < 0 ? n : end + 1;
    } else if (c === 0x5b) {
      const arr: Token[] = [];
      cur.push({ t: 'arr', v: arr });
      stack.push(cur);
      cur = arr;
      i++;
    } else if (c === 0x5d) {
      cur = stack.pop() ?? out;
      i++;
    } else if (c === 0x2f) {
      let j = i + 1;
      while (j < n && !isWs(s[j]!) && !isDelim(s[j]!)) j++;
      cur.push({ t: 'name', v: s.subarray(i + 1, j).toString('latin1') });
      i = j;
    } else {
      let j = i;
      while (j < n && !isWs(s[j]!) && !isDelim(s[j]!)) j++;
      if (j === i) {
        i++;
        continue;
      }
      const word = s.subarray(i, j).toString('latin1');
      if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) cur.push({ t: 'num', v: Number(word) });
      else if (word === 'BI') {
        // inline image: skip to EI
        const ei = s.indexOf('EI', j);
        i = ei < 0 ? n : ei + 2;
        continue;
      } else cur.push({ t: 'op', v: word });
      i = j;
    }
  }
  return out;
}

interface FontInfo {
  cmap?: CMap;
  /** Glyph widths (1/1000 em) by character code. */
  widths: Map<number, number>;
  defaultWidth: number;
  /** Bytes per character code (2 for composite fonts). */
  bytes: number;
}

const NO_FONT: FontInfo = { widths: new Map(), defaultWidth: 500, bytes: 1 };

function codes(b: Buffer, font: FontInfo): number[] {
  const n = font.cmap?.bytes ?? font.bytes;
  const out: number[] = [];
  for (let i = 0; i + n <= b.length; i += n) {
    let code = 0;
    for (let k = 0; k < n; k++) code = code * 256 + b[i + k]!;
    out.push(code);
  }
  return out;
}

function decodeCodes(list: number[], font: FontInfo): string {
  if (!font.cmap) return font.bytes === 1 ? Buffer.from(list).toString('latin1') : '';
  const one = font.cmap.bytes === 1;
  return list.map((c) => font.cmap!.map.get(c) ?? (one ? String.fromCharCode(c) : '')).join('');
}

function pageText(content: Buffer, fonts: Map<string, FontInfo>, budget: Budget): string {
  const tokens = tokenize(content, budget);
  let out = '';
  // Whether the text so far ends with whitespace (a regex on the growing string is quadratic).
  let ws = true;
  const append = (t: string) => {
    if (!t) return;
    out += t;
    ws = /\s/.test(t[t.length - 1]!);
  };
  let font = NO_FONT;
  let size = 10;
  // Text line start and current pen position (text space, ignoring Tc/Tw/Tz).
  let lineX = 0;
  let lineY = 0;
  let x = 0;
  // Where the last text drawn ended: BT resets the matrices, not the reading position.
  let penX = 0;
  let penY = 0;
  let started = false;
  const operands: Token[] = [];
  const newline = () => {
    if (out && !out.endsWith('\n')) append('\n');
  };
  const moveTo = (nx: number, ny: number) => {
    if (started && Math.abs(ny - penY) > Math.max(1, size * 0.3)) newline();
    else if (started && nx - penX > size * 0.15 && out && !ws) append(' ');
    lineX = nx;
    lineY = ny;
    x = nx;
  };
  const show = (b: Buffer) => {
    const list = codes(b, font);
    append(decodeCodes(list, font));
    for (const c of list) x += ((font.widths.get(c) ?? font.defaultWidth) / 1000) * size;
    penX = x;
    penY = lineY;
    started = true;
  };
  let ops = 0;
  for (const tok of tokens) {
    if ((++ops & 0x3fff) === 0) budget.time();
    if (tok.t !== 'op') {
      operands.push(tok);
      if (operands.length > 64) operands.shift();
      continue;
    }
    const op = tok.v;
    const nums = operands.filter((o): o is { t: 'num'; v: number } => o.t === 'num').map((o) => o.v);
    const last = (k: number) => nums[nums.length - k] ?? 0;
    switch (op) {
      case 'Tf': {
        const name = [...operands].reverse().find((o) => o.t === 'name') as { v: string } | undefined;
        font = (name && fonts.get(name.v)) || NO_FONT;
        size = Math.abs(last(1)) || size;
        break;
      }
      case 'Td':
      case 'TD':
        if (nums.length >= 2) moveTo(lineX + last(2), lineY + last(1));
        break;
      case 'Tm':
        if (nums.length >= 6) {
          // Tf size 1 with the real size in the matrix (common in generated PDFs).
          const scale = Math.hypot(last(6), last(5));
          if (scale > 1.5 && size <= 1.5) size = size * scale;
          moveTo(last(2), last(1));
        }
        break;
      case 'T*':
        newline();
        x = lineX;
        break;
      case 'BT':
        lineX = 0;
        lineY = 0;
        x = 0;
        break;
      case 'Tj':
      case "'":
      case '"': {
        if (op !== 'Tj') newline();
        const str = [...operands].reverse().find((o) => o.t === 'str') as { v: Buffer } | undefined;
        if (str) show(str.v);
        break;
      }
      case 'TJ': {
        const arr = [...operands].reverse().find((o) => o.t === 'arr') as { v: Token[] } | undefined;
        for (const el of arr?.v ?? []) {
          if (el.t === 'str') show(el.v);
          else if (el.t === 'num') {
            x -= (el.v / 1000) * size;
            penX = x;
            if (el.v < -200 && out && !ws) append(' ');
          }
        }
        break;
      }
    }
    operands.length = 0;
    if (out.length > MAX_TEXT) break;
  }
  return out;
}

/** `/Widths [..]` with `/FirstChar` (simple fonts) or `/W [..]` of the descendant CIDFont. */
function fontWidths(objs: Map<number, PdfObject>, body: string, budget: Budget): { widths: Map<number, number>; dflt?: number } {
  const widths = new Map<number, number>();
  const room = () => {
    if (budget.widthEntries++ < budget.limits.maxTableEntries) return true;
    budget.note(`more than ${budget.limits.maxTableEntries} glyph widths (rest ignored)`);
    return false;
  };
  const arrOf = (v: Ref | string | undefined) => (typeof v === 'string' ? v : v ? objs.get(v.ref)?.body : undefined);
  const simple = arrOf(dictValue(body, 'Widths'));
  if (simple) {
    const first = Number(dictValue(body, 'FirstChar') ?? 0);
    const list = simple.replace(/[[\]]/g, ' ').trim().split(/\s+/);
    for (let i = 0; i < list.length && room(); i++) widths.set(first + i, Number(list[i]));
    return { widths };
  }
  const desc = dictValue(body, 'DescendantFonts');
  const descList = typeof desc === 'string' ? refsIn(desc) : desc ? refsIn(objs.get(desc.ref)?.body ?? '') : [];
  const cid = descList.length ? objs.get(descList[0]!)?.body : undefined;
  if (!cid) return { widths };
  const dw = dictValue(cid, 'DW');
  const w = dictValue(cid, 'W');
  let ws = typeof w === 'string' ? w : w ? (objs.get(w.ref)?.body ?? '') : '';
  // /W is a nested array: "c [w1 w2 ...]" or "cFirst cLast w". dictValue stops at the first "]".
  if (typeof w === 'string') {
    const at = cid.indexOf('/W');
    ws = cid.slice(at + 2);
  }
  const open = ws.indexOf('[');
  if (open >= 0) {
    let depth = 0;
    let close = ws.length;
    for (let i = open; i < ws.length; i++) {
      if (ws[i] === '[') depth++;
      else if (ws[i] === ']' && --depth === 0) {
        close = i;
        break;
      }
    }
    ws = ws.slice(open + 1, close);
  }
  const toks = ws.match(/\[|\]|[-+]?\d*\.?\d+/g) ?? [];
  for (let i = 0; i < toks.length; ) {
    const c = Number(toks[i]);
    if (toks[i + 1] === '[') {
      let j = i + 2;
      let k = 0;
      while (j < toks.length && toks[j] !== ']') {
        if (room()) widths.set(c + k, Number(toks[j]));
        k++;
        j++;
      }
      i = j + 1;
    } else if (i + 2 < toks.length) {
      const hi = Number(toks[i + 1]);
      const wv = Number(toks[i + 2]);
      for (let cc = c; cc <= hi && cc - c < 65536 && room(); cc++) widths.set(cc, wv);
      i += 3;
    } else break;
    if (budget.widthEntries > budget.limits.maxTableEntries) break;
  }
  return { widths, dflt: typeof dw === 'string' ? Number(dw) : 1000 };
}

/** Fonts of a page: resource name -> decoding info. */
function pageFonts(
  objs: Map<number, PdfObject>,
  resources: string | undefined,
  cache: Map<number, CMap | undefined>,
  fontCache: Map<number, FontInfo>,
  budget: Budget,
  streams: Map<number, Buffer | undefined>,
): Map<string, FontInfo> {
  const fonts = new Map<string, FontInfo>();
  const fontDict = resources ? resolveDict(objs, dictValue(resources, 'Font')) : undefined;
  if (!fontDict) return fonts;
  for (const m of fontDict.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) {
    budget.time();
    const fontNum = Number(m[2]);
    const known = fontCache.get(fontNum);
    if (known) {
      fonts.set(m[1]!, known);
      continue;
    }
    const body = objs.get(fontNum)?.body ?? '';
    const composite = /\/Subtype\s*\/Type0\b/.test(body);
    const { widths, dflt } = fontWidths(objs, body, budget);
    const info: FontInfo = { widths, defaultWidth: dflt ?? (composite ? 1000 : 500), bytes: composite ? 2 : 1 };
    const tu = dictValue(body, 'ToUnicode');
    if (tu && typeof tu !== 'string') {
      if (!cache.has(tu.ref)) {
        const data = decodedObject(objs, tu.ref, budget, streams);
        cache.set(tu.ref, data ? parseCMap(data.toString('latin1'), budget) : undefined);
      }
      const cmap = cache.get(tu.ref);
      if (cmap) info.cmap = composite && cmap.bytes < 2 ? { ...cmap, bytes: 2 } : cmap;
    }
    fonts.set(m[1]!, info);
    fontCache.set(fontNum, info);
  }
  return fonts;
}

/** Page objects in document order (Root -> Pages tree), falling back to file order. */
function pages(objs: Map<number, PdfObject>, trailerRoot: number | undefined, budget: Budget): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  // Iterative depth-first walk (document order) with a depth limit: no recursion to overflow.
  const walk = (start: number) => {
    const stack: { num: number; depth: number }[] = [{ num: start, depth: 0 }];
    while (stack.length && out.length < MAX_PAGES) {
      const { num, depth } = stack.pop()!;
      if (seen.has(num)) continue;
      seen.add(num);
      if ((seen.size & 1023) === 0) budget.time();
      const o = objs.get(num);
      if (!o) continue;
      if (/\/Type\s*\/Pages\b/.test(o.body)) {
        if (depth >= budget.limits.maxDepth) {
          budget.note(`page tree nested more than ${budget.limits.maxDepth} levels deep`);
          continue;
        }
        const kids = dictValue(o.body, 'Kids');
        const list = typeof kids === 'string' ? refsIn(kids) : kids ? refsIn(objs.get(kids.ref)?.body ?? '') : [];
        for (let i = list.length - 1; i >= 0; i--) stack.push({ num: list[i]!, depth: depth + 1 });
      } else if (/\/Type\s*\/Page\b/.test(o.body)) out.push(num);
    }
  };
  const catalog = trailerRoot ?? [...objs.entries()].find(([, o]) => /\/Type\s*\/Catalog\b/.test(o.body))?.[0];
  const root = catalog !== undefined ? dictValue(objs.get(catalog)?.body ?? '', 'Pages') : undefined;
  if (root && typeof root !== 'string') walk(root.ref);
  if (out.length) return out;
  return [...objs.entries()].filter(([, o]) => /\/Type\s*\/Page\b/.test(o.body)).map(([n]) => n).slice(0, MAX_PAGES);
}

/** Inherited page attribute (/Resources) through the /Parent chain. */
function inherited(objs: Map<number, PdfObject>, page: number, key: string): string | undefined {
  let num: number | undefined = page;
  for (let depth = 0; num !== undefined && depth < 32; depth++) {
    const o = objs.get(num);
    if (!o) return undefined;
    const v = dictValue(o.body, key);
    if (v !== undefined) return resolveDict(objs, v);
    const parent = dictValue(o.body, 'Parent');
    num = parent && typeof parent !== 'string' ? parent.ref : undefined;
  }
  return undefined;
}

export interface PdfText {
  /** Document title from the Info dictionary, if any. */
  title?: string;
  /** Text per page (pages with no text are empty strings). */
  pages: string[];
  /** The file is encrypted (no text is extracted). */
  encrypted: boolean;
  /** Set when a limit cut the extraction short: why (the text read so far is in `pages`). */
  truncated?: string;
}

/** The note shown to readers when `truncated` is set. */
export function truncationNote(reason: string): string {
  return `[PDF too complex or too large: text truncated (${reason})]`;
}

/** Remove control characters (C0 except tab, DEL, C1) from one line: PDF text and titles reach terminals and models. */
function stripControls(s: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  return s.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g, '');
}

/** Does this look like a PDF file? */
export function isPdf(bytes: Uint8Array): boolean {
  return latin1(bytes.subarray(0, 1024)).includes('%PDF-');
}

/** Extract text from PDF bytes (best effort; see the module doc). */
export function extractPdfText(input: Uint8Array, limits: Partial<PdfLimits> = {}): PdfText {
  const budget = new Budget({ ...DEFAULT_PDF_LIMITS, ...limits });
  const result: PdfText = { pages: [], encrypted: false };
  try {
    extractInto(input, budget, result);
  } catch (err) {
    if (!(err instanceof PdfBudgetError)) throw err;
  }
  if (budget.reason) result.truncated = budget.reason;
  return result;
}

function extractInto(input: Uint8Array, budget: Budget, result: PdfText): void {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const tail = bytes.subarray(Math.max(0, bytes.length - 4096)).toString('latin1');
  const objs = parseObjects(bytes, budget);
  const xrefDicts = [...objs.values()].filter((o) => /\/Type\s*\/XRef\b/.test(o.body)).map((o) => o.body);
  const trailer = [tail, ...xrefDicts].find((t) => /\/Root\s+\d+\s+\d+\s+R/.test(t)) ?? '';
  if (/\/Encrypt\b/.test(trailer)) {
    result.encrypted = true;
    return;
  }
  const rootRef = dictValue(trailer, 'Root');
  const info = resolveDict(objs, dictValue(trailer, 'Info'));
  const title = info ? /\/Title\s*\(((?:\\.|[^\\)])*)\)/.exec(info)?.[1] : undefined;
  if (title) result.title = stripControls(title.replace(/\\(.)/g, '$1').replace(/\s+/g, ' ')).trim() || undefined;
  const cmaps = new Map<number, CMap | undefined>();
  const fontCache = new Map<number, FontInfo>();
  const decoded = new Map<number, Buffer | undefined>();
  let total = 0;
  for (const p of pages(objs, rootRef && typeof rootRef !== 'string' ? rootRef.ref : undefined, budget)) {
    budget.time();
    const body = objs.get(p)!.body;
    const fonts = pageFonts(objs, inherited(objs, p, 'Resources'), cmaps, fontCache, budget, decoded);
    const contents = dictValue(body, 'Contents');
    const refs = contents === undefined ? [] : typeof contents === 'string' ? refsIn(contents) : [contents.ref];
    // /Contents may point at an array object.
    const streams = refs.flatMap((r) => {
      const o = objs.get(r);
      return o && !o.stream && /^\s*\[/.test(o.body) ? refsIn(o.body) : [r];
    });
    const parts: Buffer[] = [];
    let size = 0;
    for (const r of new Set(streams)) {
      const d = decodedObject(objs, r, budget, decoded);
      if (d) {
        parts.push(d, Buffer.from('\n'));
        size += d.length;
      }
      if (size > budget.limits.maxStreamBytes) break;
    }
    const text = parts.length ? pageText(Buffer.concat(parts), fonts, budget) : '';
    const clean = text
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(stripControls)
      .join('\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    result.pages.push(clean);
    total += clean.length;
    if (total > MAX_TEXT) break;
  }
}
