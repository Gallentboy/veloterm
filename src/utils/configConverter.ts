import YAML from 'yaml';

export type ConfigFormat = 'yaml' | 'json' | 'properties';

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/** 递归将任意 JSON/YAML 值拍平为 Spring Boot 风格的 .properties 键值对 */
export function flattenToProperties(value: unknown, prefix = '', out: string[] = []): string {
  appendProperties(value, prefix, out);
  return out.join('\n');
}

/** 仅向 out 追加键值行（不做 join，避免深层递归/大输入下的 O(n²) 字符串拼接） */
function appendProperties(value: unknown, prefix: string, out: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => {
      appendProperties(item, `${prefix}[${idx}]`, out);
    });
    return;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0 && prefix) {
      out.push(`${prefix}=`);
      return;
    }
    for (const k of keys) {
      appendProperties(value[k], prefix ? `${prefix}.${k}` : k, out);
    }
    return;
  }
  if (prefix) {
    const strVal =
      value === null || value === undefined
        ? ''
        : String(value).replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n');
    out.push(`${prefix}=${strVal}`);
  }
}

function parseScalarPropertyValue(raw: string): unknown {
  const unescaped = raw.replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
  if (unescaped === 'true') return true;
  if (unescaped === 'false') return false;
  if (unescaped === 'null') return null;
  if (unescaped !== '' && /^-?\d+(\.\d+)?$/.test(unescaped)) {
    const n = Number(unescaped);
    if (Number.isFinite(n)) return n;
  }
  return unescaped;
}

/** 解析 .properties 文本为嵌套对象/数组 */
export function parsePropertiesToObject(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const eqIdx = rawLine.indexOf('=');
    const colonIdx = rawLine.indexOf(':');
    let sepIdx = -1;
    if (eqIdx !== -1 && colonIdx !== -1) sepIdx = Math.min(eqIdx, colonIdx);
    else sepIdx = Math.max(eqIdx, colonIdx);
    if (sepIdx <= 0) continue;

    const key = rawLine.slice(0, sepIdx).trim();
    const rawVal = rawLine.slice(sepIdx + 1).trimStart();
    const val = parseScalarPropertyValue(rawVal);

    // 拆解 a.b[0].c 为路径段
    const segments: Array<string | number> = [];
    for (const part of key.split('.')) {
      const match = /^([^[\]]+)((?:\[\d+\])+)$/.exec(part);
      if (match) {
        segments.push(match[1]);
        const idxMatches = match[2].matchAll(/\[(\d+)\]/g);
        for (const m of idxMatches) {
          segments.push(Number(m[1]));
        }
      } else {
        segments.push(part);
      }
    }

    let cur: Record<string, unknown> | unknown[] = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      const nextSeg = segments[i + 1];
      const nextIsArray = typeof nextSeg === 'number';

      if (typeof seg === 'number' && Array.isArray(cur)) {
        if (cur[seg] === undefined || typeof cur[seg] !== 'object' || cur[seg] === null) {
          cur[seg] = nextIsArray ? [] : {};
        }
        cur = cur[seg] as Record<string, unknown> | unknown[];
      } else if (typeof seg === 'string' && !Array.isArray(cur)) {
        const existing = cur[seg];
        if (existing === undefined || typeof existing !== 'object' || existing === null) {
          cur[seg] = nextIsArray ? [] : {};
        } else if (nextIsArray && !Array.isArray(existing)) {
          cur[seg] = [];
        }
        cur = cur[seg] as Record<string, unknown> | unknown[];
      }
    }

    const lastSeg = segments[segments.length - 1];
    if (typeof lastSeg === 'number' && Array.isArray(cur)) {
      cur[lastSeg] = val;
    } else if (typeof lastSeg === 'string' && !Array.isArray(cur)) {
      cur[lastSeg] = val;
    }
  }

  return root;
}

export function convertConfig(
  input: string,
  from: ConfigFormat,
  to: ConfigFormat,
): string {
  if (!input.trim()) return '';
  let parsed: unknown;
  if (from === 'json') {
    parsed = JSON.parse(input);
  } else if (from === 'yaml') {
    parsed = YAML.parse(input);
  } else {
    parsed = parsePropertiesToObject(input);
  }

  if (to === 'json') {
    return JSON.stringify(parsed, null, 2);
  }
  if (to === 'yaml') {
    return YAML.stringify(parsed ?? {}, { indent: 2 });
  }
  return flattenToProperties(parsed);
}

export function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function decodeBase64Utf8(b64: string): string {
  const normalized = b64.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function encodeUnicodeEscape(text: string): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp > 0x7f) {
      if (cp <= 0xffff) {
        out += `\\u${cp.toString(16).padStart(4, '0')}`;
      } else {
        const hi = Math.floor((cp - 0x10000) / 0x400) + 0xd800;
        const lo = ((cp - 0x10000) % 0x400) + 0xdc00;
        out += `\\u${hi.toString(16)}\\u${lo.toString(16)}`;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

export function decodeUnicodeEscape(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

export interface DecodedJwt {
  header: string;
  payload: string;
  signature: string;
  exp?: number;
  iat?: number;
}

export function decodeJwt(token: string): DecodedJwt {
  const parts = token.trim().replace(/^Bearer\s+/i, '').split('.');
  if (parts.length < 2) {
    throw new Error('Invalid JWT format: expected header.payload[.signature]');
  }
  const headerObj = JSON.parse(decodeBase64Utf8(parts[0]));
  const payloadObj = JSON.parse(decodeBase64Utf8(parts[1]));
  return {
    header: JSON.stringify(headerObj, null, 2),
    payload: JSON.stringify(payloadObj, null, 2),
    signature: parts[2] ?? '',
    exp: typeof payloadObj?.exp === 'number' ? payloadObj.exp : undefined,
    iat: typeof payloadObj?.iat === 'number' ? payloadObj.iat : undefined,
  };
}
