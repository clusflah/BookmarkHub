import { BookmarkInfo } from './models';

// Three-way merge of bookmark trees.
//
// Node identity within a folder:
//   bookmark -> its URL (title renames are treated as edits, not add+delete)
//   folder   -> its title
// Duplicate URLs in the same folder are kept as separate occurrences and
// matched by order.
//
// Rules, given base = tree at last successful sync:
//   in local and remote          -> merge recursively / keep (local title wins)
//   only local, not in base      -> added locally, keep
//   only local, in base          -> deleted remotely; drop unless locally
//                                   changed since base, then keep (edit wins)
//   only remote                  -> symmetric
// With no base (first sync) this degenerates to a union merge, so nothing
// is deleted on first contact between two devices.

function identity(node: BookmarkInfo): string {
  return node.url ? `b:${node.url}` : `f:${node.title}`;
}

/** Index siblings by identity, preserving duplicates as occurrence lists. */
function indexByIdentity(nodes: BookmarkInfo[]): Map<string, BookmarkInfo[]> {
  const map = new Map<string, BookmarkInfo[]>();
  for (const node of nodes) {
    const key = identity(node);
    const list = map.get(key);
    if (list) list.push(node);
    else map.set(key, [node]);
  }
  return map;
}

function clone(node: BookmarkInfo): BookmarkInfo {
  return JSON.parse(JSON.stringify(node)) as BookmarkInfo;
}

/** Structural equality ignoring volatile browser fields. */
export function treeEquals(a: BookmarkInfo[] | undefined, b: BookmarkInfo[] | undefined): boolean {
  return JSON.stringify(normalize(a ?? [])) === JSON.stringify(normalize(b ?? []));
}

export function normalize(nodes: BookmarkInfo[]): BookmarkInfo[] {
  return nodes.map((n) => {
    const out: BookmarkInfo = { title: n.title } as BookmarkInfo;
    if (n.url) out.url = n.url;
    if (!n.url) out.children = normalize(n.children ?? []);
    return out;
  });
}

function nodeEquals(a: BookmarkInfo, b: BookmarkInfo): boolean {
  return JSON.stringify(normalize([a])) === JSON.stringify(normalize([b]));
}

export function mergeTrees(
  local: BookmarkInfo[],
  remote: BookmarkInfo[],
  base: BookmarkInfo[] | null,
): BookmarkInfo[] {
  return mergeSiblings(local ?? [], remote ?? [], base ?? []);
}

function mergeSiblings(
  local: BookmarkInfo[],
  remote: BookmarkInfo[],
  base: BookmarkInfo[],
): BookmarkInfo[] {
  const remoteById = indexByIdentity(remote);
  const baseById = indexByIdentity(base);
  const consumedRemote = new Map<string, number>();
  const result: BookmarkInfo[] = [];

  const takeRemote = (key: string): BookmarkInfo | undefined => {
    const list = remoteById.get(key);
    if (!list) return undefined;
    const idx = consumedRemote.get(key) ?? 0;
    if (idx >= list.length) return undefined;
    consumedRemote.set(key, idx + 1);
    return list[idx];
  };
  const baseOccurrence = (key: string, occurrence: number): BookmarkInfo | undefined =>
    baseById.get(key)?.[occurrence];

  const localSeen = new Map<string, number>();
  for (const localNode of local) {
    const key = identity(localNode);
    const occurrence = localSeen.get(key) ?? 0;
    localSeen.set(key, occurrence + 1);
    const remoteNode = takeRemote(key);
    const baseNode = baseOccurrence(key, occurrence);

    if (remoteNode) {
      result.push(mergeNode(localNode, remoteNode, baseNode));
    } else if (!baseNode) {
      result.push(clone(localNode)); // added locally
    } else if (!nodeEquals(localNode, baseNode)) {
      result.push(clone(localNode)); // deleted remotely but edited locally: edit wins
    }
    // else: deleted remotely and unchanged locally -> drop
  }

  // Remote-only nodes, in remote order.
  const remoteSeen = new Map<string, number>();
  for (const remoteNode of remote) {
    const key = identity(remoteNode);
    const occurrence = remoteSeen.get(key) ?? 0;
    remoteSeen.set(key, occurrence + 1);
    if (occurrence < (consumedRemote.get(key) ?? 0)) continue; // already merged
    const baseNode = baseOccurrence(key, occurrence);
    if (!baseNode) {
      result.push(clone(remoteNode)); // added remotely
    } else if (!nodeEquals(remoteNode, baseNode)) {
      result.push(clone(remoteNode)); // deleted locally but edited remotely: edit wins
    }
    // else: deleted locally and unchanged remotely -> drop
  }

  return result;
}

function mergeNode(
  local: BookmarkInfo,
  remote: BookmarkInfo,
  base: BookmarkInfo | undefined,
): BookmarkInfo {
  if (local.url || remote.url) {
    // Same URL. Title: prefer the side that changed it since base;
    // if both changed, local wins (this device is the one syncing).
    let title = local.title;
    if (base && local.title === base.title && remote.title !== base.title) {
      title = remote.title;
    }
    return { title, url: local.url ?? remote.url } as BookmarkInfo;
  }
  return {
    title: local.title,
    children: mergeSiblings(local.children ?? [], remote.children ?? [], base?.children ?? []),
  } as BookmarkInfo;
}

export function countBookmarks(nodes: BookmarkInfo[] | undefined): number {
  if (!nodes) return 0;
  let count = 0;
  for (const node of nodes) {
    if (node.url) count += 1;
    else count += countBookmarks(node.children);
  }
  return count;
}

/**
 * Delete-protection check: returns true when applying `next` over
 * `current` would remove more than `thresholdPercent` of bookmarks.
 * A threshold of 0 disables the check; 100 means only a total wipe trips it.
 */
export function exceedsDeleteThreshold(
  currentCount: number,
  nextCount: number,
  thresholdPercent: number,
): boolean {
  if (!thresholdPercent || thresholdPercent <= 0) return false;
  if (currentCount <= 0 || nextCount >= currentCount) return false;
  const removedPercent = ((currentCount - nextCount) / currentCount) * 100;
  return removedPercent > thresholdPercent;
}
