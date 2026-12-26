import { Setting } from '../utils/setting';
import iconLogo from '../assets/icon.png';
import { BookmarkInfo, SyncDataInfo, RootBookmarksType, BrowserType } from '../utils/models';
import { createConfiguredBackend } from '../utils/backends';
import { mergeTrees, treeEquals, normalize, countBookmarks, exceedsDeleteThreshold } from '../utils/merge';
import { Bookmarks } from 'wxt/browser';

interface SyncResult {
  ok: boolean;
  message: string;
  localCount?: number;
  remoteCount?: number;
}

interface HistoryEntry {
  ts: number;
  action: string;
  ok: boolean;
  message: string;
  localCount?: number;
  remoteCount?: number;
}

interface BackupEntry {
  ts: number;
  count: number;
  data: string; // SyncDataInfo JSON
}

const AUTO_SYNC_ALARM = 'bookmarkhub-auto-sync';
const CHANGE_SYNC_ALARM = 'bookmarkhub-change-sync';
const MAX_HISTORY = 50;
const MAX_BACKUPS = 10;

export default defineBackground(() => {
  let curBrowserType = BrowserType.CHROME;
  let applying = false; // true while we rewrite the local tree ourselves
  let suppressChangesUntil = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let pendingSync: Promise<SyncResult> | null = null;

  browser.runtime.onInstalled.addListener(() => {
    void setupAutoSync();
    void refreshLocalCount();
  });
  browser.runtime.onStartup?.addListener(() => {
    void setupAutoSync();
  });
  void setupAutoSync();

  // Options are stored via webext-options-sync; re-arm alarms when they change.
  browser.storage.onChanged.addListener(() => {
    void setupAutoSync();
  });

  browser.alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name === AUTO_SYNC_ALARM || alarm.name === CHANGE_SYNC_ALARM) {
      void runSync('auto', false);
    }
  });

  browser.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const handle = async (): Promise<unknown> => {
      switch (msg.name) {
        case 'upload':
          return runExclusive(() => uploadBookmarks(!!msg.force));
        case 'download':
          return runExclusive(() => downloadBookmarks(!!msg.force));
        case 'sync':
          return runSync('manual', !!msg.force);
        case 'removeAll':
          return runExclusive(removeAllBookmarks);
        case 'setting':
          await browser.runtime.openOptionsPage();
          return { ok: true };
        case 'testBackend':
          return testBackend();
        case 'exportData':
          return { ok: true, data: JSON.stringify(await makeSyncData(await getLocalTree()), null, 2) };
        case 'importData':
          return runExclusive(() => importData(String(msg.data ?? '')));
        case 'restoreBackup':
          return runExclusive(() => restoreBackup(Number(msg.ts)));
        case 'getState':
          return getState();
        default:
          return { ok: false, message: `Unknown message: ${msg.name}` };
      }
    };
    handle()
      .then((result) => sendResponse(result))
      .catch((error: any) => sendResponse({ ok: false, message: error?.message ?? String(error) }));
    return true;
  });

  const onLocalChange = () => {
    if (applying || Date.now() < suppressChangesUntil) return;
    browser.action.setBadgeText({ text: '!' });
    browser.action.setBadgeBackgroundColor({ color: '#F00' });
    void refreshLocalCount();
    void scheduleChangeSync();
  };
  browser.bookmarks.onCreated.addListener(onLocalChange);
  browser.bookmarks.onChanged.addListener(onLocalChange);
  browser.bookmarks.onMoved.addListener(onLocalChange);
  browser.bookmarks.onRemoved.addListener(onLocalChange);

  async function scheduleChangeSync() {
    const setting = await Setting.build();
    if (setting.autoSync && setting.syncOnChange && browser.alarms) {
      // Debounce: each new change pushes the one-shot alarm out.
      await browser.alarms.create(CHANGE_SYNC_ALARM, { delayInMinutes: 1 });
    }
  }

  async function setupAutoSync() {
    if (!browser.alarms) return;
    const setting = await Setting.build();
    await browser.alarms.clear(AUTO_SYNC_ALARM);
    if (setting.autoSync) {
      await browser.alarms.create(AUTO_SYNC_ALARM, {
        delayInMinutes: setting.autoSyncInterval,
        periodInMinutes: setting.autoSyncInterval,
      });
    }
  }

  /** Serialize operations that rewrite the local tree or the remote. */
  function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function runSync(source: 'manual' | 'auto', force: boolean): Promise<SyncResult> {
    // Coalesce overlapping sync requests (alarm + manual click, etc.).
    if (pendingSync) return pendingSync;
    pendingSync = runExclusive(() => syncBookmarks(source, force)).finally(() => {
      pendingSync = null;
    });
    return pendingSync;
  }

  // ------------------------------------------------------------- core sync
  async function syncBookmarks(source: 'manual' | 'auto', force: boolean): Promise<SyncResult> {
    const setting = await Setting.build();
    try {
      const backend = createConfiguredBackend(setting);
      const local = await getLocalTree();
      const remoteContent = await backend.get();

      if (remoteContent === null) {
        // First sync against an empty backend: seed it with local.
        await pushTree(setting, local, 'initial sync');
        return finish('sync', true, `Initial upload to ${backend.name}`, local, local, setting, source === 'manual');
      }

      const remote = parseSyncData(remoteContent).bookmarks ?? [];
      const base = await getBaseTree();
      const merged = mergeTrees(local, remote, base);

      if (!force && exceedsDeleteThreshold(countBookmarks(local), countBookmarks(merged), setting.deleteThreshold)) {
        const message =
          `Delete protection: sync would remove more than ${setting.deleteThreshold}% of local bookmarks ` +
          `(${countBookmarks(local)} -> ${countBookmarks(merged)}). Aborted; use force sync if this is intended.`;
        await recordHistory('sync', false, message, local, remote);
        await notify('syncBookmarks', message, true);
        return { ok: false, message };
      }

      if (!treeEquals(merged, local)) {
        await saveBackup(local);
        await applyTree(merged);
      }
      if (!treeEquals(merged, remote)) {
        await pushTree(setting, merged, 'sync');
      } else {
        await setBaseTree(merged);
        await browser.storage.local.set({ remoteCount: countBookmarks(merged) });
      }
      return finish('sync', true, `Synced via ${backend.name}`, merged, merged, setting, source === 'manual');
    } catch (error: any) {
      return fail('sync', error, setting);
    }
  }

  async function uploadBookmarks(force: boolean): Promise<SyncResult> {
    const setting = await Setting.build();
    try {
      const backend = createConfiguredBackend(setting);
      const local = await getLocalTree();
      if (!force) {
        const remoteContent = await backend.get().catch(() => null);
        if (remoteContent !== null) {
          const remote = parseSyncData(remoteContent).bookmarks ?? [];
          if (exceedsDeleteThreshold(countBookmarks(remote), countBookmarks(local), setting.deleteThreshold)) {
            const message =
              `Delete protection: upload would remove more than ${setting.deleteThreshold}% of remote bookmarks ` +
              `(${countBookmarks(remote)} -> ${countBookmarks(local)}). Aborted; use force upload if intended.`;
            await recordHistory('upload', false, message, local, remote);
            await notify('uploadBookmarks', message, true);
            return { ok: false, message };
          }
        }
      }
      await pushTree(setting, local, 'upload');
      return finish('upload', true, `Uploaded to ${backend.name}`, local, local, setting, true);
    } catch (error: any) {
      return fail('upload', error, setting);
    }
  }

  async function downloadBookmarks(force: boolean): Promise<SyncResult> {
    const setting = await Setting.build();
    try {
      const backend = createConfiguredBackend(setting);
      const content = await backend.get();
      if (content === null) throw new Error(`No bookmark data found on ${backend.name}`);
      const remote = parseSyncData(content).bookmarks ?? [];
      const local = await getLocalTree();
      if (!force && exceedsDeleteThreshold(countBookmarks(local), countBookmarks(remote), setting.deleteThreshold)) {
        const message =
          `Delete protection: download would remove more than ${setting.deleteThreshold}% of local bookmarks ` +
          `(${countBookmarks(local)} -> ${countBookmarks(remote)}). Aborted; use force download if intended.`;
        await recordHistory('download', false, message, local, remote);
        await notify('downloadBookmarks', message, true);
        return { ok: false, message };
      }
      await saveBackup(local);
      await applyTree(remote);
      await setBaseTree(remote);
      return finish('download', true, `Downloaded from ${backend.name}`, remote, remote, setting, true);
    } catch (error: any) {
      return fail('download', error, setting);
    }
  }

  async function removeAllBookmarks(): Promise<SyncResult> {
    const setting = await Setting.build();
    try {
      const local = await getLocalTree();
      await saveBackup(local);
      await applyTree([]);
      return finish('removeAll', true, 'Local bookmarks cleared (backup saved)', [], undefined, setting, true);
    } catch (error: any) {
      return fail('removeAll', error, setting);
    }
  }

  async function importData(content: string): Promise<SyncResult> {
    const setting = await Setting.build();
    try {
      const imported = parseSyncData(content).bookmarks ?? [];
      const local = await getLocalTree();
      await saveBackup(local);
      await applyTree(imported);
      return finish('import', true, `Imported ${countBookmarks(imported)} bookmarks`, imported, undefined, setting, true);
    } catch (error: any) {
      return fail('import', error, setting);
    }
  }

  async function restoreBackup(ts: number): Promise<SyncResult> {
    const setting = await Setting.build();
    try {
      const backups = await getBackups();
      const backup = backups.find((b) => b.ts === ts);
      if (!backup) throw new Error('Backup not found');
      const local = await getLocalTree();
      await saveBackup(local);
      const tree = parseSyncData(backup.data).bookmarks ?? [];
      await applyTree(tree);
      return finish('restore', true, `Restored backup from ${new Date(ts).toLocaleString()}`, tree, undefined, setting, true);
    } catch (error: any) {
      return fail('restore', error, setting);
    }
  }

  async function testBackend(): Promise<SyncResult> {
    const setting = await Setting.build();
    try {
      const backend = createConfiguredBackend(setting);
      const content = await backend.get();
      if (content === null) {
        return { ok: true, message: `${backend.name} reachable; no bookmark data stored yet` };
      }
      const remote = parseSyncData(content).bookmarks ?? [];
      await browser.storage.local.set({ remoteCount: countBookmarks(remote) });
      return {
        ok: true,
        message: `${backend.name} reachable; remote has ${countBookmarks(remote)} bookmarks`,
        remoteCount: countBookmarks(remote),
      };
    } catch (error: any) {
      return { ok: false, message: error?.message ?? String(error) };
    }
  }

  // ------------------------------------------------------------ local tree
  async function getLocalTree(): Promise<BookmarkInfo[]> {
    const tree = await browser.bookmarks.getTree();
    curBrowserType = tree?.[0]?.id === 'root________' ? BrowserType.FIREFOX : BrowserType.CHROME;
    return formatBookmarks(tree);
  }

  function formatBookmarks(tree: BookmarkInfo[]): BookmarkInfo[] {
    const root = JSON.parse(JSON.stringify(tree[0])) as BookmarkInfo;
    for (const child of root.children ?? []) {
      switch (child.id) {
        case '1':
        case 'toolbar_____':
          child.title = RootBookmarksType.ToolbarFolder;
          break;
        case 'menu________':
          child.title = RootBookmarksType.MenuFolder;
          break;
        case '2':
        case 'unfiled_____':
          child.title = RootBookmarksType.UnfiledFolder;
          break;
        case '3':
        case 'mobile______':
          child.title = RootBookmarksType.MobileFolder;
          break;
      }
    }
    return normalize(root.children ?? []);
  }

  async function applyTree(tree: BookmarkInfo[]): Promise<void> {
    applying = true;
    try {
      await clearBookmarkTree();
      await createBookmarkTree(JSON.parse(JSON.stringify(tree)) as BookmarkInfo[]);
    } finally {
      applying = false;
      // Bookmark events from our own rewrite can arrive slightly late.
      suppressChangesUntil = Date.now() + 3000;
    }
    await refreshLocalCount();
  }

  async function clearBookmarkTree(): Promise<void> {
    const tree = await browser.bookmarks.getTree();
    curBrowserType = tree?.[0]?.id === 'root________' ? BrowserType.FIREFOX : BrowserType.CHROME;
    const nodes: BookmarkInfo[] = [];
    for (const root of tree[0]?.children ?? []) {
      for (const node of root.children ?? []) nodes.push(node);
    }
    for (const node of nodes) {
      if (node.id) await browser.bookmarks.removeTree(node.id);
    }
  }

  function rootParentId(title: string): string | null {
    if (curBrowserType === BrowserType.FIREFOX) {
      switch (title) {
        case RootBookmarksType.MenuFolder: return 'menu________';
        case RootBookmarksType.ToolbarFolder: return 'toolbar_____';
        case RootBookmarksType.UnfiledFolder: return 'unfiled_____';
        case RootBookmarksType.MobileFolder: return 'mobile______';
        default: return null;
      }
    }
    switch (title) {
      case RootBookmarksType.ToolbarFolder: return '1';
      case RootBookmarksType.UnfiledFolder:
      case RootBookmarksType.MenuFolder: return '2';
      case RootBookmarksType.MobileFolder: return '3';
      default: return null;
    }
  }

  async function createBookmarkTree(nodes: BookmarkInfo[], parentId?: string): Promise<void> {
    for (const node of nodes) {
      const mappedRoot = parentId === undefined ? rootParentId(node.title) : null;
      if (mappedRoot !== null) {
        await createBookmarkTree(node.children ?? [], mappedRoot);
        continue;
      }
      if (!node.url && !node.title && !(node.children?.length)) continue; // separator
      let created: Bookmarks.BookmarkTreeNode | undefined;
      try {
        created = await browser.bookmarks.create({
          parentId: parentId ?? node.parentId,
          title: node.title,
          url: node.url,
        });
      } catch (err) {
        // e.g. chrome:// URLs cannot be created in Firefox; skip the node
        // but keep going so one bad bookmark does not abort the restore.
        console.error('Failed to create bookmark', node.title, node.url, err);
        continue;
      }
      if (created?.id && node.children?.length) {
        await createBookmarkTree(node.children, created.id);
      }
    }
  }

  // -------------------------------------------------------------- payload
  async function makeSyncData(tree: BookmarkInfo[]): Promise<SyncDataInfo> {
    const data = new SyncDataInfo();
    data.version = browser.runtime.getManifest().version;
    data.createDate = Date.now();
    data.bookmarks = normalize(tree);
    data.browser = navigator.userAgent;
    return data;
  }

  function parseSyncData(content: string): SyncDataInfo {
    let parsed: any;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new Error('Remote data is not valid JSON (wrong file, or encryption password mismatch?)');
    }
    if (Array.isArray(parsed)) {
      const data = new SyncDataInfo();
      data.bookmarks = normalize(parsed);
      return data;
    }
    if (!parsed || !Array.isArray(parsed.bookmarks)) {
      throw new Error('Remote data does not contain a bookmark tree');
    }
    parsed.bookmarks = normalize(parsed.bookmarks);
    return parsed as SyncDataInfo;
  }

  async function pushTree(setting: Setting, tree: BookmarkInfo[], action: string): Promise<void> {
    const backend = createConfiguredBackend(setting);
    const data = await makeSyncData(tree);
    const message =
      `BookmarkHub ${action}: ${countBookmarks(tree)} bookmarks ` +
      `at ${new Date(data.createDate).toISOString()}`;
    await backend.put(JSON.stringify(data), message);
    await setBaseTree(tree);
    await browser.storage.local.set({ remoteCount: countBookmarks(tree) });
  }

  // ------------------------------------------------- base / backup / history
  async function getBaseTree(): Promise<BookmarkInfo[] | null> {
    const stored = await browser.storage.local.get('baseBookmarks');
    return (stored.baseBookmarks as BookmarkInfo[] | undefined) ?? null;
  }

  async function setBaseTree(tree: BookmarkInfo[]): Promise<void> {
    await browser.storage.local.set({ baseBookmarks: normalize(tree) });
  }

  async function getBackups(): Promise<BackupEntry[]> {
    const stored = await browser.storage.local.get('backups');
    return (stored.backups as BackupEntry[] | undefined) ?? [];
  }

  async function saveBackup(tree: BookmarkInfo[]): Promise<void> {
    if (countBookmarks(tree) === 0) return;
    const backups = await getBackups();
    const data = JSON.stringify(await makeSyncData(tree));
    if (backups[0]?.data === data) return; // unchanged since last backup
    backups.unshift({ ts: Date.now(), count: countBookmarks(tree), data });
    await browser.storage.local.set({ backups: backups.slice(0, MAX_BACKUPS) });
  }

  async function recordHistory(
    action: string,
    ok: boolean,
    message: string,
    local?: BookmarkInfo[],
    remote?: BookmarkInfo[],
  ): Promise<void> {
    const stored = await browser.storage.local.get('syncHistory');
    const history = (stored.syncHistory as HistoryEntry[] | undefined) ?? [];
    history.unshift({
      ts: Date.now(),
      action,
      ok,
      message,
      localCount: local ? countBookmarks(local) : undefined,
      remoteCount: remote ? countBookmarks(remote) : undefined,
    });
    await browser.storage.local.set({
      syncHistory: history.slice(0, MAX_HISTORY),
      lastSyncAt: Date.now(),
      lastSyncStatus: ok ? 'ok' : 'error',
      lastSyncMessage: message,
    });
  }

  async function getState() {
    const stored = await browser.storage.local.get([
      'localCount', 'remoteCount', 'lastSyncAt', 'lastSyncStatus', 'lastSyncMessage',
      'syncHistory', 'backups',
    ]);
    return {
      ok: true,
      localCount: stored.localCount ?? 0,
      remoteCount: stored.remoteCount ?? 0,
      lastSyncAt: stored.lastSyncAt ?? null,
      lastSyncStatus: stored.lastSyncStatus ?? null,
      lastSyncMessage: stored.lastSyncMessage ?? '',
      history: stored.syncHistory ?? [],
      backups: ((stored.backups as BackupEntry[] | undefined) ?? []).map(({ ts, count }) => ({ ts, count })),
    };
  }

  async function refreshLocalCount() {
    const tree = await getLocalTree().catch(() => [] as BookmarkInfo[]);
    await browser.storage.local.set({ localCount: countBookmarks(tree) });
  }

  // ------------------------------------------------------------- reporting
  async function notify(titleKey: string, message: string, force = false) {
    const setting = await Setting.build();
    if (!force && !setting.enableNotify) return;
    await browser.notifications.create({
      type: 'basic',
      iconUrl: iconLogo,
      title: (browser.i18n.getMessage as (k: string) => string)(titleKey) || 'BookmarkHub',
      message,
    });
  }

  async function finish(
    action: string,
    ok: boolean,
    message: string,
    local: BookmarkInfo[],
    remote: BookmarkInfo[] | undefined,
    setting: Setting,
    notifyUser: boolean,
  ): Promise<SyncResult> {
    await recordHistory(action, ok, message, local, remote);
    await browser.storage.local.set({ localCount: countBookmarks(local) });
    if (remote) await browser.storage.local.set({ remoteCount: countBookmarks(remote) });
    await browser.action.setBadgeText({ text: '' });
    if (notifyUser && setting.enableNotify) {
      const titleKey =
        action === 'upload' ? 'uploadBookmarks'
        : action === 'download' ? 'downloadBookmarks'
        : action === 'removeAll' ? 'removeAllBookmarks'
        : 'syncBookmarks';
      await notify(titleKey, `${browser.i18n.getMessage('success')}: ${message}`);
    }
    return { ok, message, localCount: countBookmarks(local), remoteCount: remote ? countBookmarks(remote) : undefined };
  }

  async function fail(action: string, error: any, _setting: Setting): Promise<SyncResult> {
    const message = error?.message ?? String(error);
    console.error(action, error);
    await recordHistory(action, false, message);
    await browser.action.setBadgeText({ text: '!' });
    await browser.action.setBadgeBackgroundColor({ color: '#F00' });
    await notify('syncBookmarks', `${browser.i18n.getMessage('error')}: ${message}`, true);
    return { ok: false, message };
  }
});
