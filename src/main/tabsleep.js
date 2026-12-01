'use strict';

// Sleeping tabs (like Chrome's Memory Saver and Edge's sleeping tabs): a tab
// left in the background for `tabSleepMinutes` gives its memory back. Its page
// process is stopped, but the tab keeps its id, title, icon and back/forward
// history (they live in the main process), and the page loads again when the
// tab is selected (KittyWindow.switchTab). Electron can't discard a tab the way
// Chrome does, so this ends the page's renderer (forcefullyCrashRenderer), and
// only when nothing else in use lives in that process.

const { ipcMain, webContents } = require('electron');
const { registry } = require('./registry');
const { data } = require('./data');

const SWEEP_EVERY = 60 * 1000;

/** Why a background tab must stay awake, or null if it may sleep. */
function mustStayAwake(kwin, tab, cutoff) {
  const wc = tab.view.webContents;
  if (wc.isDestroyed() || tab.sleeping || tab.pendingUrl) return 'asleep';
  if (kwin.activeId === tab.id) return 'on screen';
  if ((tab.lastActive || 0) > cutoff) return 'recent';
  if (wc.isCurrentlyAudible()) return 'audio'; // music, a call, a video playing
  if (tab.edited) return 'form'; // something typed that a reload would lose
  if (tab.pendingLogin || tab.passwordOffer) return 'password';
  if (wc.isDevToolsOpened() || wc.isLoading() || !wc.getURL()) return 'busy';
  return null;
}

function framePids(wc) {
  try {
    return wc.mainFrame.framesInSubtree.map((frame) => frame.osProcessId);
  } catch {
    return [wc.getOSProcessId()];
  }
}

/** Where the page was scrolled to, so it comes back there (KittyWindow.switchTab). */
async function scrollOf(wc) {
  const timeout = new Promise((resolve) => setTimeout(resolve, 1000, null));
  const read = wc.executeJavaScript('[scrollX, scrollY]', false).catch(() => null);
  return Promise.race([read, timeout]);
}

async function sweep() {
  const minutes = data.settings.get('tabSleepMinutes');
  if (!minutes) return;
  const cutoff = Date.now() - minutes * 60 * 1000;

  const sleepy = new Map(); // webContents id → { kwin, tab }
  for (const kwin of registry.windows) {
    for (const tab of kwin.tabs.values()) {
      if (!mustStayAwake(kwin, tab, cutoff)) sleepy.set(tab.view.webContents.id, { kwin, tab });
    }
  }
  if (sleepy.size === 0) return;

  // A process can be shared (a same-site iframe in another tab, the interface,
  // an extension): it's only stopped if every frame in it is a sleepy tab's.
  const inUse = new Set();
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed() || sleepy.has(wc.id)) continue;
    for (const pid of framePids(wc)) inUse.add(pid);
  }

  const ready = [];
  for (const entry of sleepy.values()) {
    const pid = entry.tab.view.webContents.getOSProcessId();
    if (pid && !inUse.has(pid)) ready.push({ ...entry, pid });
  }
  for (const entry of ready) entry.scroll = await scrollOf(entry.tab.view.webContents);

  // Checked again after the wait: a tab selected in the meantime keeps its
  // whole process awake, along with any tab sharing it.
  const awake = new Set();
  for (const { kwin, tab, pid } of ready) {
    const wc = tab.view.webContents;
    if (wc.isDestroyed() || kwin.activeId === tab.id || wc.getOSProcessId() !== pid) awake.add(pid);
  }
  const stopped = new Set();
  for (const { kwin, tab, pid, scroll } of ready) {
    if (awake.has(pid)) continue;
    tab.sleepScroll = scroll;
    tab.sleeping = true;
    if (!stopped.has(pid)) {
      stopped.add(pid); // tabs sharing a process sleep together
      tab.view.webContents.forcefullyCrashRenderer();
    }
    kwin.sendState();
  }
}

function start() {
  ipcMain.on('page:edited', (event) => {
    const found = registry.tabByWebContentsId(event.sender.id);
    if (found) found.tab.edited = true;
  });
  let sweeping = false;
  setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    sweep()
      .catch(() => {})
      .finally(() => {
        sweeping = false;
      });
  }, SWEEP_EVERY).unref?.();
}

module.exports = { start, sweep };
