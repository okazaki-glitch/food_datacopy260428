/***** 設定 *********************************************/

const APP_VERSION = '1.1.2';

// コピー元フォルダ（最大2つまで）
const SOURCE_FOLDER_IDS = [
  '1PCaWo_E1HkDKT1kPqgxwH8kMauu3PV5o', // ←置き換え
  '1E5xapvYJ_zaoWgoDJUKhwWpBWnhYd3So'  // ←置き換え
];

// 親フォルダ名（空ならマイドライブ直下）
const DEST_PARENT_FOLDER_NAME = ''; // 例: '2025_春_情報A'

// 一度に処理するタスク数。多数同時実行時のDrive負荷を抑えるため小さめにする。
const TASK_CHUNK_SIZE = 4;

// Drive操作1回あたりの短期リトライ設定
const RETRY_MAX = 4;
const RETRY_BASE_MS = 500;
const RETRY_MAX_WAIT_MS = 8000;

// タスク単位の長期リトライ設定。混雑時は同じタスクを後続リクエストで再試行する。
const TASK_RETRY_MAX = 12;
const TASK_RETRY_BASE_MS = 3000;
const TASK_RETRY_MAX_WAIT_MS = 60000;

// 同一ユーザー内の二重実行と、分割保存中の読み取りを防ぐ。
const LOCK_WAIT_MS = 5000;

// PropertiesServiceの1プロパティ上限を避けるため、ジョブ状態を分割保存する。
const PROPERTY_CHUNK_SIZE = 8000;

// 保存するログは直近分だけにして、状態データの肥大化を防ぐ。
const LOG_LIMIT = 80;
const LOG_RESPONSE_LIMIT = 40;

/***** ここから下は基本的に編集不要 *********************/

function doGet() {
  const html = HtmlService.createTemplateFromFile('page').evaluate()
    .setTitle(`教材コピー v${APP_VERSION}（進捗表示つき）`)
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  return html;
}

/**
 * クライアントの「コピー開始」から最初に呼ばれる。
 * 1) タスク列（キュー）を組み立て、2) 進捗をUserPropertiesに保存し、3) jobIdを返す。
 */
function startCopyJob() {
  const lock = LockService.getUserLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    throw new Error('別のコピー処理を準備中です。数秒後にもう一度実行してください。');
  }

  try {
    const userProps = PropertiesService.getUserProperties();
    const jobId = Utilities.getUuid();
    const userRoot = DriveApp.getRootFolder();

    let parentFolderId = userRoot.getId();
    const parentFolderName = DEST_PARENT_FOLDER_NAME && DEST_PARENT_FOLDER_NAME.trim()
      ? DEST_PARENT_FOLDER_NAME.trim()
      : '';

    const queue = [];

    if (parentFolderName) {
      pushTask_(queue, {
        type: 'mkdir_root',
        name: parentFolderName,
        destParentId: parentFolderId
      });
    }

    SOURCE_FOLDER_IDS.forEach((id, idx) => {
      if (!id || !String(id).trim()) {
        pushTask_(queue, {
          type: 'log',
          message: `フォルダID ${idx + 1} が未設定のためスキップしました。`
        });
        return;
      }

      const sourceId = String(id).trim();

      try {
        const src = doWithRetry_(() => DriveApp.getFolderById(sourceId));
        pushTask_(queue, {
          type: 'mkdir_source_root',
          srcId: sourceId,
          destParentId: '__PARENT__'
        });

        const bfs = [{ folder: src, parentKey: sourceId }];

        while (bfs.length) {
          const current = bfs.shift();
          const folder = current.folder;
          const parentKey = current.parentKey;

          const subFolders = doWithRetry_(() => folder.getFolders());
          while (subFolders.hasNext()) {
            const sub = subFolders.next();
            pushTask_(queue, {
              type: 'mkdir',
              srcId: sub.getId(),
              destParentId: parentKey
            });
            bfs.push({ folder: sub, parentKey: sub.getId() });
          }

          const files = doWithRetry_(() => folder.getFiles());
          while (files.hasNext()) {
            const file = files.next();
            pushTask_(queue, {
              type: 'copy',
              srcId: file.getId(),
              destParentId: parentKey
            });
          }
        }

        pushTask_(queue, {
          type: 'verify_source_root',
          srcId: sourceId
        });
      } catch (e) {
        pushTask_(queue, {
          type: 'log',
          message: `参照不可または権限不足のためスキップしました: ${sourceId}（${errorMessage_(e)}）`
        });
      }
    });

    const state = {
      jobId,
      status: 'running',
      total: queue.length,
      done: 0,
      startedAt: Date.now(),
      lastMsg: '',
      logs: [],
      logSeq: 0,
      queue,
      idMap: {},
      parentFolderId,
      createdParentName: '',
      nextRunAt: 0,
      errorMsg: ''
    };

    saveState_(userProps, jobKey_(jobId), state);
    return { jobId, total: state.total, version: APP_VERSION };
  } finally {
    lock.releaseLock();
  }
}

/**
 * チャンク実行：最大TASK_CHUNK_SIZE件のタスクを消化し、進捗を返す。
 * 失敗したタスクは捨てず、同じタスクを時間を置いて再試行する。
 */
function processNext(jobId, afterLogSeq) {
  const lock = LockService.getUserLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    return {
      status: 'running',
      retryAfterMs: 3000,
      error: '別の処理が実行中です。数秒後に自動で再試行します。'
    };
  }

  try {
    const userProps = PropertiesService.getUserProperties();
    const key = jobKey_(jobId);
    const state = loadState_(userProps, key);
    if (!state) {
      return { error: 'ジョブが見つかりません。ページを更新してやり直してください。' };
    }

    normalizeState_(state);
    if (state.status !== 'running') {
      return summarize_(state, afterLogSeq);
    }

    const now = Date.now();
    if (state.nextRunAt && state.nextRunAt > now) {
      return summarize_(state, afterLogSeq);
    }

    let processed = 0;
    while (processed < TASK_CHUNK_SIZE && state.queue.length > 0 && state.status === 'running') {
      const task = state.queue[0];
      if (task.notBefore && task.notBefore > Date.now()) {
        state.nextRunAt = task.notBefore;
        break;
      }

      try {
        runTask_(state, task);
        state.queue.shift();
        state.done++;
        state.nextRunAt = 0;
        processed++;
      } catch (err) {
        registerTaskFailure_(state, task, err);
        break;
      }
    }

    if (state.status === 'running' && state.queue.length === 0) {
      state.status = 'done';
      state.done = state.total;
      pushLog_(state, 'コピーと検証が完了しました。');
    }

    saveState_(userProps, key, state);
    return summarize_(state, afterLogSeq);
  } finally {
    lock.releaseLock();
  }
}

/** 進捗照会（UI更新に使用）。 */
function getProgress(jobId, afterLogSeq) {
  const lock = LockService.getUserLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    return {
      status: 'running',
      retryAfterMs: 3000,
      error: '別の処理が実行中です。数秒後に自動で再試行します。'
    };
  }

  try {
    const raw = loadState_(PropertiesService.getUserProperties(), jobKey_(jobId));
    if (!raw) {
      return { error: 'ジョブが見つかりません。' };
    }
    normalizeState_(raw);
    return summarize_(raw, afterLogSeq);
  } finally {
    lock.releaseLock();
  }
}

/** UI表示用のサマリー */
function summarize_(state, afterLogSeq) {
  const percent = state.total === 0 ? 100 : Math.floor((state.done / state.total) * 100);
  const retryAfterMs = getRetryAfterMs_(state);
  return {
    jobId: state.jobId,
    status: state.status,
    total: state.total,
    done: state.done,
    percent,
    lastMsg: state.lastMsg,
    logs: logsSince_(state, afterLogSeq),
    logSeq: state.logSeq || 0,
    createdParentName: state.createdParentName || '',
    retryAfterMs,
    errorMsg: state.errorMsg || '',
    version: APP_VERSION
  };
}

/** 単一タスクを実行 */
function runTask_(state, task) {
  switch (task.type) {
    case 'log': {
      pushLog_(state, task.message);
      return;
    }
    case 'mkdir_root': {
      const parent = doWithRetry_(() => DriveApp.getFolderById(state.parentFolderId));
      const dest = ensureFolderForTask_(parent, task, task.name);
      state.parentFolderId = dest.getId();
      state.createdParentName = task.destName;
      pushLog_(state, `親フォルダ「${task.destName}」を作成しました。`);
      return;
    }
    case 'mkdir_source_root': {
      const src = doWithRetry_(() => DriveApp.getFolderById(task.srcId));
      const parent = doWithRetry_(() => DriveApp.getFolderById(state.parentFolderId));
      const dest = ensureFolderForTask_(parent, task, src.getName());
      state.idMap[task.srcId] = dest.getId();
      pushLog_(state, `フォルダ作成: ${task.destName}`);
      return;
    }
    case 'mkdir': {
      const parentDestId = state.idMap[task.destParentId];
      if (!parentDestId) {
        throw new Error('親フォルダの解決に失敗しました。');
      }
      const srcFolder = doWithRetry_(() => DriveApp.getFolderById(task.srcId));
      const parentDest = doWithRetry_(() => DriveApp.getFolderById(parentDestId));
      const dest = ensureFolderForTask_(parentDest, task, srcFolder.getName());
      state.idMap[task.srcId] = dest.getId();
      pushLog_(state, `フォルダ作成: ${task.destName}`);
      return;
    }
    case 'copy': {
      const parentDestId = state.idMap[task.destParentId];
      if (!parentDestId) {
        throw new Error('親フォルダの解決に失敗しました。');
      }
      const parentDest = doWithRetry_(() => DriveApp.getFolderById(parentDestId));
      const file = doWithRetry_(() => DriveApp.getFileById(task.srcId));
      copyFileToFolder_(state, file, parentDest, file.getName(), task);
      pushLog_(state, `コピー: ${task.destName}`);
      return;
    }
    case 'verify_source_root': {
      const result = verifyAndRepairSource_(state, task.srcId);
      const sourceName = task.name || safeGetFolderName_(task.srcId) || task.srcId;
      if (result.repairedFolders || result.repairedFiles) {
        pushLog_(state, `検証で不足を補修: ${sourceName}（フォルダ${result.repairedFolders}件、ファイル${result.repairedFiles}件）`);
      } else {
        pushLog_(state, `検証OK: ${sourceName}`);
      }
      return;
    }
    default:
      throw new Error('未知のタスクタイプ: ' + task.type);
  }
}

/** 失敗したタスクはキュー先頭に残し、時間を置いて再試行する。 */
function registerTaskFailure_(state, task, err) {
  const attempts = (task.attempts || 0) + 1;
  task.attempts = attempts;

  const label = taskLabel_(task);
  const message = errorMessage_(err);

  if (attempts >= TASK_RETRY_MAX) {
    state.status = 'failed';
    state.errorMsg = `コピーを完了できませんでした: ${label} - ${message}`;
    pushLog_(state, `失敗: ${label} - ${message}`);
    return;
  }

  const waitMs = calculateTaskRetryDelay_(attempts);
  task.notBefore = Date.now() + waitMs;
  state.nextRunAt = task.notBefore;
  pushLog_(state, `再試行待機 (${attempts}/${TASK_RETRY_MAX}): ${label} - ${message}`);
}

/** コピー後に不足がないか確認し、不足フォルダと不足ファイルを補修する。 */
function verifyAndRepairSource_(state, sourceRootId) {
  const result = {
    checkedFolders: 0,
    checkedFiles: 0,
    repairedFolders: 0,
    repairedFiles: 0
  };

  const srcRoot = doWithRetry_(() => DriveApp.getFolderById(sourceRootId));
  let destRoot = getFolderByIdOrNull_(state.idMap[sourceRootId]);

  if (!destRoot) {
    const parent = doWithRetry_(() => DriveApp.getFolderById(state.parentFolderId));
    const repairTask = {
      type: 'mkdir_source_root',
      srcId: sourceRootId,
      name: srcRoot.getName(),
      taskNo: `verify-root-${sourceRootId}`
    };
    destRoot = ensureFolderForTask_(parent, repairTask, srcRoot.getName());
    state.idMap[sourceRootId] = destRoot.getId();
    result.repairedFolders++;
  }

  const stack = [{ srcId: sourceRootId, destId: destRoot.getId() }];
  while (stack.length) {
    const item = stack.pop();
    const srcFolder = doWithRetry_(() => DriveApp.getFolderById(item.srcId));
    const destFolder = doWithRetry_(() => DriveApp.getFolderById(item.destId));
    result.checkedFolders++;

    const subFolders = doWithRetry_(() => srcFolder.getFolders());
    while (subFolders.hasNext()) {
      const sub = subFolders.next();
      let subDest = getFolderByIdOrNull_(state.idMap[sub.getId()]);

      if (!subDest) {
        const repairTask = {
          type: 'mkdir',
          srcId: sub.getId(),
          destParentId: item.srcId,
          taskNo: `verify-folder-${sub.getId()}`
        };
        subDest = ensureFolderForTask_(destFolder, repairTask, sub.getName());
        state.idMap[sub.getId()] = subDest.getId();
        result.repairedFolders++;
      }

      stack.push({ srcId: sub.getId(), destId: subDest.getId() });
    }

    const destFileCounts = countFilesByName_(destFolder);
    const files = doWithRetry_(() => srcFolder.getFiles());
    while (files.hasNext()) {
      const sourceFile = files.next();
      const fileName = sourceFile.getName();
      result.checkedFiles++;

      if (destFileCounts[fileName] && destFileCounts[fileName] > 0) {
        destFileCounts[fileName]--;
        continue;
      }

      const repairTask = {
        type: 'copy',
        srcId: sourceFile.getId(),
        destParentId: item.srcId,
        taskNo: `verify-file-${sourceFile.getId()}`
      };
      copyFileToFolder_(state, sourceFile, destFolder, fileName, repairTask);
      result.repairedFiles++;
    }
  }

  return result;
}

/** フォルダ作成はリトライ時に同じ名前を再利用し、重複作成を抑える。 */
function ensureFolderForTask_(parentFolder, task, baseName) {
  if (!task.destName) {
    task.destName = generateNonConflictName_(parentFolder, baseName);
  }

  const existingById = getFolderByIdOrNull_(task.createdDestId);
  if (existingById) {
    return existingById;
  }

  const existingByName = getFirstFolderByName_(parentFolder, task.destName);
  if (existingByName) {
    task.createdDestId = existingByName.getId();
    return existingByName;
  }

  const dest = doWithRetry_(() => parentFolder.createFolder(task.destName));
  task.createdDestId = dest.getId();
  return dest;
}

/** ファイルコピーは一時名で作成してから正式名に変更し、再試行時の重複を抑える。 */
function copyFileToFolder_(state, sourceFile, destFolder, finalName, task) {
  task.destName = finalName;
  if (!task.tempName) {
    task.tempName = makeTempFileName_(state.jobId, task.taskNo || task.srcId);
  }

  let copied = getFileByIdOrNull_(task.copiedDestId);
  if (!copied) {
    copied = getFirstFileByName_(destFolder, task.tempName);
  }

  if (!copied) {
    copied = doWithRetry_(() => sourceFile.makeCopy(task.tempName, destFolder));
    task.copiedDestId = copied.getId();
  }

  if (copied.getName() !== finalName) {
    doWithRetry_(() => copied.setName(finalName));
  }

  task.copiedDestId = copied.getId();
  return copied;
}

/** Drive操作の短期リトライ（指数バックオフ＋ジッター） */
function doWithRetry_(fn) {
  let lastErr = null;
  for (let i = 0; i < RETRY_MAX; i++) {
    try {
      return fn();
    } catch (e) {
      lastErr = e;
      const wait = Math.min(RETRY_MAX_WAIT_MS, RETRY_BASE_MS * Math.pow(2, i))
        + Math.floor(Math.random() * 300);
      Utilities.sleep(wait);
    }
  }
  throw lastErr || new Error('不明なエラー');
}

/** 安全にフォルダ名を取得（参照不可ならnull） */
function safeGetFolderName_(id) {
  try {
    return doWithRetry_(() => DriveApp.getFolderById(id).getName());
  } catch (e) {
    return null;
  }
}

/** 同名衝突を避けるために "(2)", "(3)" を付ける */
function generateNonConflictName_(parentFolder, baseName) {
  let name = baseName;
  let n = 2;
  while (folderExistsInParent_(parentFolder, name)) {
    name = `${baseName} (${n++})`;
  }
  return name;
}

function folderExistsInParent_(parentFolder, name) {
  return !!getFirstFolderByName_(parentFolder, name);
}

function getFirstFolderByName_(parentFolder, name) {
  try {
    return doWithRetry_(() => {
      const it = parentFolder.getFoldersByName(name);
      return it.hasNext() ? it.next() : null;
    });
  } catch (e) {
    return null;
  }
}

function getFirstFileByName_(parentFolder, name) {
  try {
    return doWithRetry_(() => {
      const it = parentFolder.getFilesByName(name);
      return it.hasNext() ? it.next() : null;
    });
  } catch (e) {
    return null;
  }
}

function getFolderByIdOrNull_(id) {
  if (!id) return null;
  try {
    return doWithRetry_(() => DriveApp.getFolderById(id));
  } catch (e) {
    return null;
  }
}

function getFileByIdOrNull_(id) {
  if (!id) return null;
  try {
    return doWithRetry_(() => DriveApp.getFileById(id));
  } catch (e) {
    return null;
  }
}

function countFilesByName_(folder) {
  const counts = {};
  const files = doWithRetry_(() => folder.getFiles());
  while (files.hasNext()) {
    const file = files.next();
    const name = file.getName();
    counts[name] = (counts[name] || 0) + 1;
  }
  return counts;
}

function pushTask_(queue, task) {
  task.taskNo = queue.length + 1;
  queue.push(task);
}

function pushLog_(state, message) {
  const text = String(message || '');
  state.logSeq = (state.logSeq || 0) + 1;
  state.logs = state.logs || [];
  state.logs.push({ seq: state.logSeq, message: text });
  if (state.logs.length > LOG_LIMIT) {
    state.logs = state.logs.slice(-LOG_LIMIT);
  }
  state.lastMsg = text;
}

function logsSince_(state, afterLogSeq) {
  const after = Number(afterLogSeq) || 0;
  const logs = (state.logs || []).map((entry, idx) => normalizeLogEntry_(entry, idx));
  return logs.filter(log => log.seq > after).slice(-LOG_RESPONSE_LIMIT);
}

function normalizeLogEntry_(entry, idx) {
  if (entry && typeof entry === 'object') {
    return {
      seq: Number(entry.seq) || (idx + 1),
      message: String(entry.message || '')
    };
  }
  return {
    seq: idx + 1,
    message: String(entry || '')
  };
}

function normalizeState_(state) {
  state.status = state.status || 'running';
  state.queue = Array.isArray(state.queue) ? state.queue : [];
  state.logs = Array.isArray(state.logs) ? state.logs : [];
  state.idMap = state.idMap || {};
  state.logSeq = Number(state.logSeq) || 0;
  state.done = Number(state.done) || 0;
  state.total = Number(state.total) || state.queue.length;
  state.nextRunAt = Number(state.nextRunAt) || 0;
  state.errorMsg = state.errorMsg || '';

  // 旧形式のidxを持つジョブが残っていた場合は、未処理キューに変換する。
  if (typeof state.idx === 'number' && state.idx > 0) {
    state.queue = state.queue.slice(state.idx);
    delete state.idx;
  }
}

function calculateTaskRetryDelay_(attempts) {
  const wait = Math.min(TASK_RETRY_MAX_WAIT_MS, TASK_RETRY_BASE_MS * Math.pow(2, Math.max(0, attempts - 1)));
  return wait + Math.floor(Math.random() * 1000);
}

function getRetryAfterMs_(state) {
  const now = Date.now();
  const wait = state.nextRunAt && state.nextRunAt > now ? state.nextRunAt - now : 0;
  return Math.max(0, wait);
}

function makeTempFileName_(jobId, key) {
  return `__copying_${jobId}_${key}__`;
}

function taskLabel_(task) {
  return task.destName || task.name || task.srcId || task.type;
}

function errorMessage_(err) {
  if (!err) return '不明なエラー';
  return err.message ? String(err.message) : String(err);
}

/** 進捗保持キー */
function jobKey_(jobId) {
  return `copyjob:${jobId}`;
}

function chunkCountKey_(key) {
  return `${key}:chunks`;
}

function chunkPartKey_(key, index) {
  return `${key}:part:${index}`;
}

function saveState_(props, key, state) {
  normalizeState_(state);
  if (state.logs.length > LOG_LIMIT) {
    state.logs = state.logs.slice(-LOG_LIMIT);
  }

  const json = JSON.stringify(state);
  const oldCount = Number(props.getProperty(chunkCountKey_(key))) || 0;
  const newCount = Math.max(1, Math.ceil(json.length / PROPERTY_CHUNK_SIZE));
  const values = {};

  for (let i = 0; i < newCount; i++) {
    values[chunkPartKey_(key, i)] = json.slice(i * PROPERTY_CHUNK_SIZE, (i + 1) * PROPERTY_CHUNK_SIZE);
  }
  values[chunkCountKey_(key)] = String(newCount);

  props.setProperties(values, false);
  props.deleteProperty(key);

  for (let i = newCount; i < oldCount; i++) {
    props.deleteProperty(chunkPartKey_(key, i));
  }
}

function loadState_(props, key) {
  const count = Number(props.getProperty(chunkCountKey_(key))) || 0;
  if (count > 0) {
    const parts = [];
    for (let i = 0; i < count; i++) {
      const part = props.getProperty(chunkPartKey_(key, i));
      if (part === null) {
        throw new Error('ジョブ状態の読み取りに失敗しました。');
      }
      parts.push(part);
    }
    return JSON.parse(parts.join(''));
  }

  const raw = props.getProperty(key);
  return raw ? JSON.parse(raw) : null;
}

/** HTMLテンプレートから呼ぶユーティリティ（表示用） */
function getSourceFolderNames() {
  return SOURCE_FOLDER_IDS.map(id => {
    try {
      return doWithRetry_(() => DriveApp.getFolderById(id).getName());
    } catch (e) {
      return `ID: ${id}（参照不可）`;
    }
  });
}
