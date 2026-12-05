export type DiffMode = 'text' | 'json';

export interface TextDiffOptions {
  ignoreCase: boolean;
  ignoreTrimWhitespace: boolean;
}

export interface JsonDiffOptions {
  /** 宽松类型等价："1" == 1、"true" == true */
  looseTypeEquality: boolean;
  /** 忽略 Value 字符串大小写 */
  ignoreValueCase: boolean;
  /** 忽略 Key 键名大小写 */
  ignoreKeyCase: boolean;
}

export interface TextDiffPrepared {
  leftDisplay: string;
  rightDisplay: string;
  ignoredCaseCount: number;
}

export interface JsonDiffStats {
  ignoredTypeCount: number;
  ignoredValueCaseCount: number;
  ignoredKeyCaseCount: number;
  keyCaseCollisions: number;
}

export type JsonDiffPrepared =
  | {
      ok: true;
      leftDisplay: string;
      rightDisplay: string;
      stats: JsonDiffStats;
    }
  | {
      ok: false;
      leftError: string | null;
      rightError: string | null;
    };

function compareStrings(a: string, b: string, ignoreCase: boolean): number {
  if (ignoreCase) {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    if (la < lb) return -1;
    if (la > lb) return 1;
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 仅按当前 Key 排序规则递归规范化单侧 JSON 值 */
function sortJsonKeysDeep(value: unknown, ignoreKeyCase: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonKeysDeep(item, ignoreKeyCase));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value).sort((a, b) => compareStrings(a, b, ignoreKeyCase));
    for (const k of keys) {
      sorted[k] = sortJsonKeysDeep(value[k], ignoreKeyCase);
    }
    return sorted;
  }
  return value;
}

function tryParseFiniteNumber(str: string): number | null {
  const trimmed = str.trim();
  if (trimmed === '') return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

function matchBoolString(str: string, boolVal: boolean, ignoreValueCase: boolean): boolean {
  const target = boolVal ? 'true' : 'false';
  const candidate = ignoreValueCase ? str.trim().toLowerCase() : str;
  return candidate === target;
}

type PrimitiveMatchKind = 'exact' | 'valueCase' | 'looseType' | 'none';

function matchPrimitives(
  left: unknown,
  right: unknown,
  options: JsonDiffOptions,
): PrimitiveMatchKind {
  if (left === right) {
    return 'exact';
  }

  if (typeof left === 'string' && typeof right === 'string') {
    if (options.ignoreValueCase && left.toLowerCase() === right.toLowerCase()) {
      return 'valueCase';
    }
    return 'none';
  }

  if (!options.looseTypeEquality) {
    return 'none';
  }

  // 数字 <-> 数字字符串 ("1" == 1, "1.0" == 1)
  if (typeof left === 'number' && Number.isFinite(left) && typeof right === 'string') {
    const parsed = tryParseFiniteNumber(right);
    if (parsed !== null && parsed === left) {
      return 'looseType';
    }
  }
  if (typeof right === 'number' && Number.isFinite(right) && typeof left === 'string') {
    const parsed = tryParseFiniteNumber(left);
    if (parsed !== null && parsed === right) {
      return 'looseType';
    }
  }

  // 布尔 <-> 布尔字符串 ("true" == true, "false" == false)
  if (typeof left === 'boolean' && typeof right === 'string') {
    if (matchBoolString(right, left, options.ignoreValueCase)) {
      return 'looseType';
    }
  }
  if (typeof right === 'boolean' && typeof left === 'string') {
    if (matchBoolString(left, right, options.ignoreValueCase)) {
      return 'looseType';
    }
  }

  return 'none';
}

function alignJsonPair(
  left: unknown,
  right: unknown,
  options: JsonDiffOptions,
  stats: JsonDiffStats,
): { leftAligned: unknown; rightAligned: unknown } {
  // 1. Object vs Object
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left).sort((a, b) => compareStrings(a, b, options.ignoreKeyCase));
    const rightKeys = Object.keys(right).sort((a, b) => compareStrings(a, b, options.ignoreKeyCase));

    const leftExactSet = new Set(leftKeys);
    // lowerKey -> 唯一匹配的左侧原 key（若有大小写碰撞则标记）
    const leftLowerMap = new Map<string, string>();
    const leftCollisions = new Set<string>();
    if (options.ignoreKeyCase) {
      for (const lk of leftKeys) {
        const lower = lk.toLowerCase();
        if (leftLowerMap.has(lower)) {
          leftCollisions.add(lower);
          stats.keyCaseCollisions += 1;
        } else {
          leftLowerMap.set(lower, lk);
        }
      }
    }

    const leftAligned: Record<string, unknown> = {};
    const rightRawAligned: Record<string, unknown> = {};
    const consumedLeftKeys = new Set<string>();

    // 先处理右侧每个 key，尝试与左侧精确或忽略大小写匹配
    const rightLowerSeen = new Set<string>();
    for (const rk of rightKeys) {
      let targetLeftKey: string | undefined;
      if (leftExactSet.has(rk) && !consumedLeftKeys.has(rk)) {
        targetLeftKey = rk;
      } else if (options.ignoreKeyCase) {
        const lower = rk.toLowerCase();
        if (rightLowerSeen.has(lower)) {
          stats.keyCaseCollisions += 1;
        }
        rightLowerSeen.add(lower);
        const candidate = leftLowerMap.get(lower);
        if (candidate && !leftCollisions.has(lower) && !consumedLeftKeys.has(candidate)) {
          targetLeftKey = candidate;
          if (candidate !== rk) {
            stats.ignoredKeyCaseCount += 1;
          }
        }
      }

      if (targetLeftKey !== undefined) {
        consumedLeftKeys.add(targetLeftKey);
        const aligned = alignJsonPair(left[targetLeftKey], right[rk], options, stats);
        leftAligned[targetLeftKey] = aligned.leftAligned;
        rightRawAligned[targetLeftKey] = aligned.rightAligned;
      } else {
        rightRawAligned[rk] = sortJsonKeysDeep(right[rk], options.ignoreKeyCase);
      }
    }

    // 补齐左侧未被右侧匹配到的 key
    for (const lk of leftKeys) {
      if (!consumedLeftKeys.has(lk)) {
        leftAligned[lk] = sortJsonKeysDeep(left[lk], options.ignoreKeyCase);
      }
    }

    // 最终再按排序规则重排一次，确保输出键序完全一致
    const finalLeft: Record<string, unknown> = {};
    for (const k of Object.keys(leftAligned).sort((a, b) =>
      compareStrings(a, b, options.ignoreKeyCase),
    )) {
      finalLeft[k] = leftAligned[k];
    }

    const finalRight: Record<string, unknown> = {};
    for (const k of Object.keys(rightRawAligned).sort((a, b) =>
      compareStrings(a, b, options.ignoreKeyCase),
    )) {
      finalRight[k] = rightRawAligned[k];
    }

    return { leftAligned: finalLeft, rightAligned: finalRight };
  }

  // 2. Array vs Array
  if (Array.isArray(left) && Array.isArray(right)) {
    const leftArr: unknown[] = [];
    const rightArr: unknown[] = [];
    const minLen = Math.min(left.length, right.length);
    for (let i = 0; i < minLen; i++) {
      const aligned = alignJsonPair(left[i], right[i], options, stats);
      leftArr.push(aligned.leftAligned);
      rightArr.push(aligned.rightAligned);
    }
    for (let i = minLen; i < left.length; i++) {
      leftArr.push(sortJsonKeysDeep(left[i], options.ignoreKeyCase));
    }
    for (let i = minLen; i < right.length; i++) {
      rightArr.push(sortJsonKeysDeep(right[i], options.ignoreKeyCase));
    }
    return { leftAligned: leftArr, rightAligned: rightArr };
  }

  // 3. 非同构容器：各自排序
  if (isPlainObject(left) || Array.isArray(left) || isPlainObject(right) || Array.isArray(right)) {
    return {
      leftAligned: sortJsonKeysDeep(left, options.ignoreKeyCase),
      rightAligned: sortJsonKeysDeep(right, options.ignoreKeyCase),
    };
  }

  // 4. 叶子基本类型
  const kind = matchPrimitives(left, right, options);
  if (kind === 'valueCase') {
    stats.ignoredValueCaseCount += 1;
    return { leftAligned: left, rightAligned: left };
  }
  if (kind === 'looseType') {
    stats.ignoredTypeCount += 1;
    return { leftAligned: left, rightAligned: left };
  }
  return { leftAligned: left, rightAligned: right };
}

/**
 * 解析并规范化两侧 JSON，执行 Key 排序与语义等价对齐。
 */
export function prepareJsonDiff(
  leftRaw: string,
  rightRaw: string,
  options: JsonDiffOptions,
): JsonDiffPrepared {
  let leftParsed: unknown;
  let leftError: string | null = null;
  let rightParsed: unknown;
  let rightError: string | null = null;

  try {
    leftParsed = JSON.parse(leftRaw.trim() === '' ? 'null' : leftRaw);
  } catch (err) {
    leftError = err instanceof Error ? err.message : String(err);
  }

  try {
    rightParsed = JSON.parse(rightRaw.trim() === '' ? 'null' : rightRaw);
  } catch (err) {
    rightError = err instanceof Error ? err.message : String(err);
  }

  if (leftError !== null || rightError !== null) {
    return { ok: false, leftError, rightError };
  }

  const stats: JsonDiffStats = {
    ignoredTypeCount: 0,
    ignoredValueCaseCount: 0,
    ignoredKeyCaseCount: 0,
    keyCaseCollisions: 0,
  };

  const { leftAligned, rightAligned } = alignJsonPair(leftParsed, rightParsed, options, stats);
  return {
    ok: true,
    leftDisplay: JSON.stringify(leftAligned, null, 2),
    rightDisplay: JSON.stringify(rightAligned, null, 2),
    stats,
  };
}

/**
 * 普通文本比对预处理：支持忽略大小写时的逐行对齐（避免整篇转小写破坏可读性）。
 */
export function prepareTextDiff(
  leftRaw: string,
  rightRaw: string,
  options: TextDiffOptions,
): TextDiffPrepared {
  if (!options.ignoreCase) {
    return {
      leftDisplay: leftRaw,
      rightDisplay: rightRaw,
      ignoredCaseCount: 0,
    };
  }

  const leftLines = leftRaw.split(/\r?\n/);
  const rightLines = rightRaw.split(/\r?\n/);

  const normalize = (line: string) =>
    (options.ignoreTrimWhitespace ? line.trim() : line).toLowerCase();

  // 行数适中时使用 LCS 对齐，否则退化为同索引行对齐以保证交互流畅
  const MAX_LCS_LINES = 2500;
  let ignoredCaseCount = 0;
  const rightOut = [...rightLines];

  if (leftLines.length <= MAX_LCS_LINES && rightLines.length <= MAX_LCS_LINES) {
    const n = leftLines.length;
    const m = rightLines.length;
    const normLeft = leftLines.map(normalize);
    const normRight = rightLines.map(normalize);

    // 滚动或扁平 Uint32Array DP 表
    const cols = m + 1;
    const dp = new Uint32Array((n + 1) * cols);
    for (let i = n - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = m - 1; j >= 0; j--) {
        if (normLeft[i] === normRight[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (normLeft[i] === normRight[j]) {
        if (leftLines[i] !== rightLines[j]) {
          rightOut[j] = leftLines[i];
          ignoredCaseCount += 1;
        }
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        i += 1;
      } else {
        j += 1;
      }
    }
  } else {
    const minLen = Math.min(leftLines.length, rightLines.length);
    for (let i = 0; i < minLen; i++) {
      if (normalize(leftLines[i]) === normalize(rightLines[i]) && leftLines[i] !== rightLines[i]) {
        rightOut[i] = leftLines[i];
        ignoredCaseCount += 1;
      }
    }
  }

  return {
    leftDisplay: leftLines.join('\n'),
    rightDisplay: rightOut.join('\n'),
    ignoredCaseCount,
  };
}

/** 判断文本是否看起来像 JSON（用于自动提示或模式推荐） */
export function looksLikeJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}
