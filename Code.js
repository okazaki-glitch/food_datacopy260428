/***** 設定 *********************************************/

const APP_VERSION = '1.1.3';

// コピー元フォルダ（最大2つまで）
const SOURCE_FOLDER_IDS = [
  '1PCaWo_E1HkDKT1kPqgxwH8kMauu3PV5o', // ←置き換え
  '1E5xapvYJ_zaoWgoDJUKhwWpBWnhYd3So'  // ←置き換え
];

// 親フォルダ名（空ならマイドライブ直下）
const DEST_PARENT_FOLDER_NAME = ''; // 例: '2025_春_情報A'

// 一度に処理する作業数。多数同時実行時のDrive負荷を抑えるため小さめにする。
const TASK_CHUNK_SIZE = 4;

// Drive操作1回あたりの短期リトライ設定
const RETRY_MAX = 4;
const RETRY_BASE_MS = 500;
const RETRY_MAX_WAIT_MS = 8000;

// 作業単位の長期リトライ設定。混雑時は同じ作業を後続リクエストで再試行する。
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
 * 大量のキューは保存せず、現在位置だけを小さく保存して容量超過を避ける。
 */
function startCopyJob() {
  const lock = LockService.getUserLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    throw new Error('別のコピー処理を準備中です。数秒後にもう一度実行してください。');
  }

  try {
    const userProps = PropertiesService.getUserProperties();
    cleanupJobProperties_(userProps);

    const jobId = Utilities.getUuid();
    const sourceIds = SOURCE_FOLDER_IDS
      .map(id => String(id || '').trim())
      .filter(id => !!id);

    const parentFolderName = DEST_PARENT_FOLDER_NAME && DEST_PARENT_FOLDER_NAME.trim()
      ? DEST_PARENT_FOLDER_NAME.trim()
      : '';

    const state = {
      jobId,
      status: 'running',
      startedAt: Date.now(),
      total: sourceIds.length + (parentFolderName ? 1 : 0),
      done: 0,
      sourceIndex: 0,
      sources: sourceIds.map(id => ({ srcId: id, started: false, done: false })),
      stack: [],
      verifyStarted: false,
      verifyStack: [],
      idMap: {},
      parentRequestedName: parentFolderName,
      parentReady: !parentFolderName,
      parentFolderId: DriveApp.getRootFolder().getId(),
      createdParentName: '',
      lastMsg: '',
      logs: [],
      logSeq: 0,
      nextRunAt: 0,
      retry: null,
      errorMsg: ''
    };

    if (SOURCE_FOLDER_IDS.length !== sourceIds.length) {
      pushLog_(state, '未設定のコピー元フォルダIDをスキップしました。');
    }

    saveState_(userProps, jobKey_(jobId), state);
    return { jobId, total: state.total, version: APP_VERSION };
  } finally {
    lock.releaseLock();
  }
}

/**
 * チャンク実行：最大TASK_CHUNK_SIZE件の作業を進め、進捗を返す。
 * 失敗した作業は破棄せず、同じ位置から時間を置いて再試行する。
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
    let guard = 0;
    while (processed < TASK_CHUNK_SIZE && state.status === 'running' && guard < 100) {
      guard++;
      if (state.nextRunAt && state.nextRunAt > Date.now()) {
        break;
      }

      try {
        const result = processOneAction_(state);
        if (result.finished) {
          break;
        }
        if (!result.worked) {
          continue;
        }

        state.total += result.totalDelta || 0;
        state.done++;
        state.retry = null;
        state.nextRunAt = 0;
        processed++;
      } catch (err) {
        registerStepFailure_(state, err);
        break;
      }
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
    const state = loadState_(PropertiesService.getUserProperties(), jobKey_(jobId));
    if (!state) {
      return { error: 'ジョブが見つかりません。' };
    }
    normalizeState_(state);
    return summarize_(state, afterLogSeq);
  } finally {
    lock.releaseLock();
  }
}

/** 1作業だけ進める。実作業がなかった場合はworked=falseを返す。 */
function processOneAction_(state) {
  if (!state.parentReady) {
    return createRequestedParent_(state);
  }

  if (state.sourceIndex < state.sources.length) {
    const source = state.sources[state.sourceIndex];
    if (!source.started) {
      return createSourceRoot_(state, source);
    }

    if (state.stack.length > 0) {
      return processCopyStackStep_(state);
    }

    source.done = true;
    state.sourceIndex++;
    return { worked: false };
  }

  if (!state.verifyStarted) {
    startVerification_(state);
    return { worked: false };
  }

  if (state.verifyStack.length > 0) {
    return processVerifyStackStep_(state);
  }

  state.status = 'done';
  state.done = Math.max(state.done, state.total);
  pushLog_(state, 'コピーと検証が完了しました。');
  return { worked: false, finished: true };
}

function createRequestedParent_(state) {
  state.activeLabel = `親フォルダ: ${state.parentRequestedName}`;
  const root = doWithRetry_(() => DriveApp.getRootFolder());
  if (!state.parentDestName) {
    state.parentDestName = generateNonConflictName_(root, state.parentRequestedName);
  }
  const dest = ensureNamedFolder_(root, state.parentDestName);
  state.parentFolderId = dest.getId();
  state.createdParentName = state.parentDestName;
  state.parentReady = true;
  pushLog_(state, `親フォルダ「${state.parentDestName}」を作成しました。`);
  return { worked: true };
}

function createSourceRoot_(state, source) {
  state.activeLabel = `コピー先ルート作成: ${source.srcId}`;
  const src = doWithRetry_(() => DriveApp.getFolderById(source.srcId));
  const parent = doWithRetry_(() => DriveApp.getFolderById(state.parentFolderId));

  if (!source.destName) {
    source.destName = generateNonConflictName_(parent, src.getName());
  }

  const dest = ensureNamedFolder_(parent, source.destName);
  state.idMap[source.srcId] = dest.getId();
  source.destId = dest.getId();
  source.started = true;
  state.stack.push(newFolderWork_(source.srcId, dest.getId()));
  pushLog_(state, `フォルダ作成: ${source.destName}`);

  // ルートフォルダはコピー作業として初期totalに含めているため、検証作業分だけ加算する。
  return { worked: true, totalDelta: 1 };
}

function processCopyStackStep_(state) {
  const item = state.stack[state.stack.length - 1];

  if (item.phase === 'folders') {
    const iterator = getFolderIterator_(item.srcId, item.folderToken);
    if (iterator.hasNext()) {
      const sub = iterator.next();
      item.folderToken = getContinuationToken_(iterator);

      state.activeLabel = `フォルダ作成: ${sub.getName()}`;
      const parentDest = doWithRetry_(() => DriveApp.getFolderById(item.destId));
      const subDest = ensureNamedFolder_(parentDest, sub.getName());
      state.idMap[sub.getId()] = subDest.getId();
      state.stack.push(newFolderWork_(sub.getId(), subDest.getId()));
      pushLog_(state, `フォルダ作成: ${sub.getName()}`);

      // サブフォルダのコピー作業1件と検証作業1件を追加する。
      return { worked: true, totalDelta: 2 };
    }

    item.phase = 'files';
    item.folderToken = '';
    return { worked: false };
  }

  if (item.phase === 'files') {
    const iterator = getFileIterator_(item.srcId, item.fileToken);
    if (iterator.hasNext()) {
      const file = iterator.next();
      item.fileToken = getContinuationToken_(iterator);

      state.activeLabel = `コピー: ${file.getName()}`;
      const destFolder = doWithRetry_(() => DriveApp.getFolderById(item.destId));
      copyFileToFolder_(state, file, destFolder, file.getName(), file.getId(), true);
      pushLog_(state, `コピー: ${file.getName()}`);
      return { worked: true, totalDelta: 1 };
    }

    state.stack.pop();
    return { worked: false };
  }

  throw new Error('未知のコピー状態です。');
}

function startVerification_(state) {
  state.verifyStarted = true;
  state.verifyStack = [];

  for (let i = state.sources.length - 1; i >= 0; i--) {
    const source = state.sources[i];
    const destId = state.idMap[source.srcId];
    if (source.started && destId) {
      state.verifyStack.push(newFolderWork_(source.srcId, destId));
    }
  }

  pushLog_(state, 'コピー後の欠損チェックを開始しました。');
}

function processVerifyStackStep_(state) {
  const item = state.verifyStack[state.verifyStack.length - 1];

  if (item.phase === 'folders') {
    const iterator = getFolderIterator_(item.srcId, item.folderToken);
    if (iterator.hasNext()) {
      const sub = iterator.next();
      item.folderToken = getContinuationToken_(iterator);

      const parentDest = doWithRetry_(() => DriveApp.getFolderById(item.destId));
      let subDest = getFolderByIdOrNull_(state.idMap[sub.getId()]);
      if (!subDest) {
        state.activeLabel = `不足フォルダ補修: ${sub.getName()}`;
        subDest = ensureNamedFolder_(parentDest, sub.getName());
        state.idMap[sub.getId()] = subDest.getId();
        pushLog_(state, `不足フォルダを補修: ${sub.getName()}`);
      }

      state.verifyStack.push(newFolderWork_(sub.getId(), subDest.getId()));
      return { worked: false };
    }

    item.phase = 'files';
    item.folderToken = '';
    return { worked: false };
  }

  if (item.phase === 'files') {
    state.activeLabel = `欠損チェック: ${item.srcId}`;
    const srcFolder = doWithRetry_(() => DriveApp.getFolderById(item.srcId));
    const destFolder = doWithRetry_(() => DriveApp.getFolderById(item.destId));
    const repaired = repairMissingFilesInFolder_(state, srcFolder, destFolder);
    if (repaired > 0) {
      pushLog_(state, `不足ファイルを補修: ${srcFolder.getName()}（${repaired}件）`);
    } else {
      pushLog_(state, `検証OK: ${srcFolder.getName()}`);
    }
    state.verifyStack.pop();
    return { worked: true };
  }

  throw new Error('未知の検証状態です。');
}

function newFolderWork_(srcId, destId) {
  return {
    srcId,
    destId,
    phase: 'folders',
    folderToken: '',
    fileToken: ''
  };
}

/** 失敗した作業は同じ位置のまま、時間を置いて再試行する。 */
function registerStepFailure_(state, err) {
  const retry = state.retry || { attempts: 0 };
  retry.attempts++;
  retry.lastError = errorMessage_(err);
  retry.label = state.activeLabel || '現在の作業';
  state.retry = retry;

  if (retry.attempts >= TASK_RETRY_MAX) {
    state.status = 'failed';
    state.errorMsg = `コピーを完了できませんでした: ${retry.label} - ${retry.lastError}`;
    pushLog_(state, `失敗: ${retry.label} - ${retry.lastError}`);
    return;
  }

  const waitMs = calculateTaskRetryDelay_(retry.attempts);
  state.nextRunAt = Date.now() + waitMs;
  pushLog_(state, `再試行待機 (${retry.attempts}/${TASK_RETRY_MAX}): ${retry.label} - ${retry.lastError}`);
}

/** フォルダ名で既存確認してから作成する。再試行時の重複作成を抑える。 */
function ensureNamedFolder_(parentFolder, name) {
  const existing = getFirstFolderByName_(parentFolder, name);
  if (existing) {
    return existing;
  }
  return doWithRetry_(() => parentFolder.createFolder(name));
}

/**
 * ファイルコピーは一時名で作成してから正式名に変更する。
 * 通常コピーでは正式名が既にあればコピー済みとみなし、再試行時の重複を抑える。
 */
function copyFileToFolder_(state, sourceFile, destFolder, finalName, tempKey, skipIfFinalExists) {
  if (skipIfFinalExists) {
    const existingFinal = getFirstFileByName_(destFolder, finalName);
    if (existingFinal) {
      return existingFinal;
    }
  }

  const tempName = makeTempFileName_(state.jobId, tempKey || sourceFile.getId());
  let copied = getFirstFileByName_(destFolder, tempName);
  if (!copied) {
    copied = doWithRetry_(() => sourceFile.makeCopy(tempName, destFolder));
  }

  if (copied.getName() !== finalName) {
    doWithRetry_(() => copied.setName(finalName));
  }
  return copied;
}

/** コピー先のファイル数を名前単位で照合し、不足分だけ補修する。 */
function repairMissingFilesInFolder_(state, srcFolder, destFolder) {
  const sourceFilesByName = Object.create(null);
  const sourceFiles = doWithRetry_(() => srcFolder.getFiles());
  while (sourceFiles.hasNext()) {
    const file = sourceFiles.next();
    const name = file.getName();
    if (!sourceFilesByName[name]) {
      sourceFilesByName[name] = [];
    }
    sourceFilesByName[name].push(file);
  }

  const destCounts = countFilesByName_(destFolder);
  let repaired = 0;

  Object.keys(sourceFilesByName).forEach(name => {
    const files = sourceFilesByName[name];
    const missing = files.length - (destCounts[name] || 0);
    if (missing <= 0) {
      return;
    }

    for (let i = 0; i < missing; i++) {
      const file = files[files.length - 1 - i];
      copyFileToFolder_(state, file, destFolder, name, `repair-${file.getId()}-${i}`, false);
      repaired++;
    }
  });

  return repaired;
}

function getFolderIterator_(folderId, token) {
  return doWithRetry_(() => {
    if (token) {
      return DriveApp.continueFolderIterator(token);
    }
    return DriveApp.getFolderById(folderId).getFolders();
  });
}

function getFileIterator_(folderId, token) {
  return doWithRetry_(() => {
    if (token) {
      return DriveApp.continueFileIterator(token);
    }
    return DriveApp.getFolderById(folderId).getFiles();
  });
}

function getContinuationToken_(iterator) {
  try {
    return iterator.getContinuationToken();
  } catch (e) {
    return '';
  }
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

/** 安全にフォルダ名を取得（参照不可ならID表示） */
function safeGetFolderName_(id) {
  try {
    return doWithRetry_(() => DriveApp.getFolderById(id).getName());
  } catch (e) {
    return `ID: ${id}（参照不可）`;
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

function countFilesByName_(folder) {
  const counts = Object.create(null);
  const files = doWithRetry_(() => folder.getFiles());
  while (files.hasNext()) {
    const file = files.next();
    const name = file.getName();
    counts[name] = (counts[name] || 0) + 1;
  }
  return counts;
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
  state.total = Number(state.total) || 0;
  state.done = Number(state.done) || 0;
  state.sourceIndex = Number(state.sourceIndex) || 0;
  state.sources = Array.isArray(state.sources) ? state.sources : [];
  state.stack = Array.isArray(state.stack) ? state.stack : [];
  state.verifyStarted = !!state.verifyStarted;
  state.verifyStack = Array.isArray(state.verifyStack) ? state.verifyStack : [];
  state.idMap = state.idMap || {};
  state.parentReady = state.parentReady !== false;
  state.parentFolderId = state.parentFolderId || DriveApp.getRootFolder().getId();
  state.createdParentName = state.createdParentName || '';
  state.logs = Array.isArray(state.logs) ? state.logs : [];
  state.logSeq = Number(state.logSeq) || 0;
  state.nextRunAt = Number(state.nextRunAt) || 0;
  state.retry = state.retry || null;
  state.errorMsg = state.errorMsg || '';
}

/** UI表示用のサマリー */
function summarize_(state, afterLogSeq) {
  let percent = 0;
  if (state.status === 'done') {
    percent = 100;
  } else if (state.total > 0) {
    percent = Math.min(99, Math.floor((state.done / state.total) * 100));
  }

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
    retryAfterMs: getRetryAfterMs_(state),
    errorMsg: state.errorMsg || '',
    version: APP_VERSION
  };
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

/** 古いジョブ状態を削除し、PropertiesServiceの総容量超過を避ける。 */
function cleanupJobProperties_(props) {
  const all = props.getProperties();
  Object.keys(all).forEach(key => {
    if (key.indexOf('copyjob:') === 0) {
      props.deleteProperty(key);
    }
  });
}

/** HTMLテンプレートから呼ぶユーティリティ（表示用） */
function getSourceFolderNames() {
  return SOURCE_FOLDER_IDS.map(id => safeGetFolderName_(id));
}
