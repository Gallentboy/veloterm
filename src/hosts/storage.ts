import { getDbHostStore, getDbKv, setDbHostStore, setDbKv } from '@/services/dbStorage';
import { JS_MAX_SAFE_INTEGER } from '@/utils/safeUsize';
import type { GroupNode, HostNode, HostStoreData } from './types';

const COLLAPSED_KEY = 'veloterm:groups:collapsed-ids';
const HOST_ID_SEQ_KEY = 'veloterm:hosts:id-seq';
const GROUP_ID_SEQ_KEY = 'veloterm:hosts:group-id-seq';

function readSeq(key: string): number {
  try {
    const raw = getDbKv(key);
    const n = raw ? Number(raw) : 0;
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeSeq(key: string, next: number): void {
  try {
    setDbKv(key, String(next));
  } catch {
    // 存储失败不阻断创建（下次按现有最大 id 继续推进）
  }
}

/**
 * 数字主键单调递增分配：序列持久化在 app_kv（SQLCipher/本地降级），
 * 删除最高 id 后也不复用，避免历史引用（终端/SFTP 面板状态、
 * `db_connections.ssh_host_id`、跳板机引用等）静默改指新记录。
 * 旧数据无持久化序列时以现有最大 id + 1 初始化；到达 `JS_MAX_SAFE_INTEGER`
 * 自动从 0 循环找空位（保留旧兜底语义）。
 */
export function nextId(records: Array<{ id: number }>, seqKey: string): number {
  const max = records.reduce((acc, record) => Math.max(acc, record.id), 0);
  const saved = readSeq(seqKey);
  let candidate = Math.max(saved, max + 1);
  if (candidate > JS_MAX_SAFE_INTEGER) {
    const used = new Set(records.map((r) => r.id));
    candidate = 0;
    for (let i = 0; i <= JS_MAX_SAFE_INTEGER; i += 1) {
      if (!used.has(i)) {
        candidate = i;
        break;
      }
    }
  }
  writeSeq(seqKey, candidate + 1);
  return candidate;
}

export function nextGroupId(groups: GroupNode[]): number {
  return nextId(groups, GROUP_ID_SEQ_KEY);
}

export function nextHostId(hosts: HostNode[]): number {
  return nextId(hosts, HOST_ID_SEQ_KEY);
}

export function loadHostStore(): HostStoreData {
  return getDbHostStore();
}

export function saveHostStore(data: HostStoreData): void {
  setDbHostStore(data);
}

export function loadCollapsedIds(): number[] {
  try {
    const raw = getDbKv(COLLAPSED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is number => typeof v === 'number') : [];
  } catch {
    return [];
  }
}

export function saveCollapsedIds(ids: number[]): void {
  setDbKv(COLLAPSED_KEY, JSON.stringify(ids));
}

/** 直接子分组（保持插入顺序） */
export function childGroupsOf(groups: GroupNode[], parentId: number | null): GroupNode[] {
  return groups.filter((group) => group.parentId === parentId);
}

/** id 及其全部后代分组 id（删除子树用；visited 防脏数据环路死循环） */
export function subtreeIds(groups: GroupNode[], id: number): number[] {
  const result = [id];
  const visited = new Set<number>([id]);
  const frontier = [id];
  while (frontier.length > 0) {
    const current = frontier.pop()!;
    for (const group of groups) {
      if (group.parentId === current && !visited.has(group.id)) {
        visited.add(group.id);
        result.push(group.id);
        frontier.push(group.id);
      }
    }
  }
  return result;
}

/** 分组选项：带层级路径（如 后端 / 生产 / 华东）；excludeSubtreeOf 排除自身子树防环 */
export function groupPathOptions(
  groups: GroupNode[],
  excludeSubtreeOf?: number | null,
): Array<{ id: number; path: string }> {
  const excluded = excludeSubtreeOf != null ? new Set(subtreeIds(groups, excludeSubtreeOf)) : null;
  const byId = new Map(groups.map((group) => [group.id, group]));
  const pathOf = (group: GroupNode): string => {
    const parts: string[] = [group.name];
    const visited = new Set<number>([group.id]);
    let cursor = group.parentId != null ? byId.get(group.parentId) : undefined;
    while (cursor && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      parts.unshift(cursor.name);
      cursor = cursor.parentId != null ? byId.get(cursor.parentId) : undefined;
    }
    return parts.join(' / ');
  };
  return groups
    .filter((group) => !excluded?.has(group.id))
    .map((group) => ({ id: group.id, path: pathOf(group) }));
}

/**
 * 找出以 id 为跳板机（含多级后代依赖）的全部主机 id，用于在编辑主机时排除自身及依赖自身的主机防环。
 */
export function dependentHostIds(hosts: HostNode[], id: number): number[] {
  const result = [id];
  const frontier = [id];
  while (frontier.length > 0) {
    const current = frontier.pop()!;
    for (const host of hosts) {
      if (host.jumpHostId === current && !result.includes(host.id)) {
        result.push(host.id);
        frontier.push(host.id);
      }
    }
  }
  return result;
}

/**
 * 可选跳板机列表：排除当前编辑的主机自身及其下游跳板依赖链，杜绝跳板环路。
 */
export function jumpHostOptions(
  hosts: HostNode[],
  excludeHostId?: number | null,
): Array<{ id: number; label: string }> {
  const excluded = excludeHostId != null ? new Set(dependentHostIds(hosts, excludeHostId)) : null;
  return hosts
    .filter((host) => !excluded?.has(host.id))
    .map((host) => ({
      id: host.id,
      label: `${host.name} (${host.username || 'root'}@${host.host}:${host.port})`,
    }));
}

/**
 * 解析目标主机的多级跳板机链路（对齐 `warpgate-protocol-ssh::resolve_chain_ids`）：
 * 返回按连接先后顺序排列的前置跳板机数组 `[hop1, hop2, ...]`（不包含目标主机本身）。
 */
export function resolveJumpHostChain(hosts: HostNode[], targetHost: HostNode): HostNode[] {
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const chain: HostNode[] = [];
  const visited = new Set<number>([targetHost.id]);
  let currentJumpId = targetHost.jumpHostId ?? null;

  while (currentJumpId != null) {
    if (visited.has(currentJumpId)) {
      // 检测到跳板环路时安全截断
      break;
    }
    const jumpHost = byId.get(currentJumpId);
    if (!jumpHost) {
      break;
    }
    visited.add(jumpHost.id);
    chain.unshift(jumpHost);
    currentJumpId = jumpHost.jumpHostId ?? null;
  }

  return chain;
}
