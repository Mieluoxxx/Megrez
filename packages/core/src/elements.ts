/**
 * Lightweight message element model replacing Satori/Koishi's `h` & `Element`.
 */

export type Dict<T = unknown> = Record<string, T>;

export type Fragment =
  | string
  | number
  | boolean
  | Element
  | Fragment[]
  | null
  | undefined;

export function escapeText(source: string, inline = false): string {
  const result = source
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return inline ? result.replace(/"/g, "&quot;") : result;
}

export function unescapeText(source: string): string {
  return source
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&amp;/g, "&");
}

function toDataUrl(
  input: string | Buffer | Uint8Array | ArrayBuffer,
  mime?: string,
): string {
  if (typeof input === "string") return input;
  const buf =
    input instanceof Buffer
      ? input
      : input instanceof Uint8Array
        ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
        : Buffer.from(input);
  return `data:${mime || "application/octet-stream"};base64,${buf.toString("base64")}`;
}

export class Element {
  type: string;
  attrs: Dict<any>;
  children: Element[];

  constructor(type: string, attrs: Dict<any> = {}, children: Element[] = []) {
    this.type = type;
    this.attrs = { ...attrs };
    this.children = children;
  }

  toString(strip = false): string {
    if (this.type === "text") {
      const content = String(this.attrs.content ?? "");
      return strip ? content : escapeText(content);
    }
    const inner = this.children.map((c) => c.toString(strip)).join("");
    if (strip) return inner;
    const attrsStr = Object.entries(this.attrs)
      .filter(([, v]) => v !== undefined && v !== null && v !== false)
      .map(([k, v]) => {
        if (v === true) return ` ${k}`;
        return ` ${k}="${escapeText(String(v), true)}"`;
      })
      .join("");
    if (!inner) return `<${this.type}${attrsStr}/>`;
    return `<${this.type}${attrsStr}>${inner}</${this.type}>`;
  }
}

function normalizeFragment(source: Fragment): Element[] {
  if (source === null || source === undefined || source === false || source === true) {
    return [];
  }
  if (source instanceof Element) {
    return [source];
  }
  if (Array.isArray(source)) {
    const out: Element[] = [];
    for (const item of source) {
      out.push(...normalizeFragment(item));
    }
    return out;
  }
  const str = String(source);
  if (!str) return [];
  return parseElements(str);
}

const TAG_RE = /<(\/)?([a-zA-Z][\w:-]*)((?:\s+[^<>/"'=]+(?:=(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/)?>/g;
const ATTR_RE = /([a-zA-Z_:][\w:.-]*)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(raw: string): Dict<any> {
  const attrs: Dict<any> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(raw)) !== null) {
    const key = m[1]!;
    const val = m[2] ?? m[3] ?? m[4];
    attrs[key] = val === undefined ? true : unescapeText(val);
  }
  return attrs;
}

export function parseElements(source: string): Element[] {
  if (!source) return [];
  // Fast path: plain text without tags
  if (!source.includes("<")) {
    return [new Element("text", { content: unescapeText(source) })];
  }
  const root: Element[] = [];
  const stack: Element[] = [];
  const push = (el: Element) => {
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(el);
    else root.push(el);
  };

  TAG_RE.lastIndex = 0;
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TAG_RE.exec(source)) !== null) {
    if (m.index > lastIndex) {
      const text = source.slice(lastIndex, m.index);
      if (text) push(new Element("text", { content: unescapeText(text) }));
    }
    const isClose = Boolean(m[1]);
    const tag = m[2]!;
    const rawAttrs = m[3] ?? "";
    const isSelfClose = Boolean(m[4]);

    if (isClose) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i]!.type === tag) {
          stack.length = i;
          break;
        }
      }
    } else {
      const el = new Element(tag, parseAttrs(rawAttrs));
      push(el);
      if (!isSelfClose) {
        stack.push(el);
      }
    }
    lastIndex = TAG_RE.lastIndex;
  }

  if (lastIndex < source.length) {
    const tail = source.slice(lastIndex);
    if (tail) push(new Element("text", { content: unescapeText(tail) }));
  }

  return root;
}

export function selectElements(
  source: Element[] | Fragment,
  query: string,
): Element[] {
  const list = Array.isArray(source) && source.every((x) => x instanceof Element)
    ? (source as Element[])
    : normalizeFragment(source);
  const targets = new Set(
    query
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const result: Element[] = [];
  const walk = (nodes: Element[]) => {
    for (const node of nodes) {
      if (targets.has(node.type.toLowerCase())) {
        result.push(node);
      }
      if (node.children.length > 0) {
        walk(node.children);
      }
    }
  };
  walk(list);
  return result;
}

function createElement(
  type: string,
  attrs?: Dict<any>,
  children?: Fragment,
): Element {
  const childElements =
    children === undefined ? [] : normalizeFragment(children);
  return new Element(type, attrs ?? {}, childElements);
}

export interface ElementFactory {
  (type: string, attrs?: Dict<any>, children?: Fragment): Element;
  text(content: string): Element;
  at(id: string, attrs?: Dict<any>): Element;
  quote(id: string, attrs?: Dict<any>): Element;
  image(
    src: string | Buffer | Uint8Array | ArrayBuffer,
    mime?: string,
    attrs?: Dict<any>,
  ): Element;
  img(
    src: string | Buffer | Uint8Array | ArrayBuffer,
    mime?: string,
    attrs?: Dict<any>,
  ): Element;
  video(
    src: string | Buffer | Uint8Array | ArrayBuffer,
    mime?: string,
    attrs?: Dict<any>,
  ): Element;
  audio(
    src: string | Buffer | Uint8Array | ArrayBuffer,
    mime?: string,
    attrs?: Dict<any>,
  ): Element;
  file(
    src: string | Buffer | Uint8Array | ArrayBuffer,
    mime?: string,
    attrs?: Dict<any>,
  ): Element;
  escape(source: string, inline?: boolean): string;
  unescape(source: string): string;
  parse(source: string): Element[];
  normalize(source: Fragment): Element[];
  select(source: Element[] | Fragment, query: string): Element[];
}

export const h: ElementFactory = Object.assign(createElement, {
  text(content: string): Element {
    return new Element("text", { content: String(content ?? "") });
  },
  at(id: string, attrs?: Dict<any>): Element {
    return new Element("at", { id, ...attrs });
  },
  quote(id: string, attrs?: Dict<any>): Element {
    return new Element("quote", { id, ...attrs });
  },
  image(
    src: string | Buffer | Uint8Array | ArrayBuffer,
    mime?: string,
    attrs?: Dict<any>,
  ): Element {
    return new Element("img", { src: toDataUrl(src, mime), ...attrs });
  },
  img(
    src: string | Buffer | Uint8Array | ArrayBuffer,
    mime?: string,
    attrs?: Dict<any>,
  ): Element {
    return new Element("img", { src: toDataUrl(src, mime), ...attrs });
  },
  video(
    src: string | Buffer | Uint8Array | ArrayBuffer,
    mime?: string,
    attrs?: Dict<any>,
  ): Element {
    return new Element("video", { src: toDataUrl(src, mime), ...attrs });
  },
  audio(
    src: string | Buffer | Uint8Array | ArrayBuffer,
    mime?: string,
    attrs?: Dict<any>,
  ): Element {
    return new Element("audio", { src: toDataUrl(src, mime), ...attrs });
  },
  file(
    src: string | Buffer | Uint8Array | ArrayBuffer,
    mime?: string,
    attrs?: Dict<any>,
  ): Element {
    return new Element("file", { src: toDataUrl(src, mime), ...attrs });
  },
  escape: escapeText,
  unescape: unescapeText,
  parse: parseElements,
  normalize: normalizeFragment,
  select: selectElements,
});
