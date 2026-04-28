/***** 設定 *********************************************/

// コピー元フォルダ（最大2つまで）
const SOURCE_FOLDER_IDS = [
  '1PCaWo_E1HkDKT1kPqgxwH8kMauu3PV5o', // ←置き換え
  '1E5xapvYJ_zaoWgoDJUKhwWpBWnhYd3So'  // ←置き換え
];

// 親フォルダ名（空ならマイドライブ直下）
const DEST_PARENT_FOLDER_NAME = ''; // 例: '2025_春_情報A'

// 一度に処理するタスク数（混雑時は5〜15程度が安全）
const TASK_CHUNK_SIZE = 10;

// リトライ共通設定（ネットワーク遅延/一時的エラー対策）
const RETRY_MAX = 5;
const RETRY_BASE_MS = 400; // 指数バックオフの基点

/***** ここから下は基本的に編集不要 *********************/

function doGet() {
  const html = HtmlService.createTemplateFromFile('page').evaluate()
    .setTitle('教材コピー v1.1.1（進捗表示つき）')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  return html;
}

/**
 * クライアントの「コピー開始」から最初に呼ばれる。
 * 1) タスク列（キュー）を組み立て、2) 進捗をUserPropertiesに保存し、3) jobIdを返す。
 */
function startCopyJob() {
  const userProps = PropertiesService.getUserProperties();
  const jobId = Utilities.getUuid();
  const userRoot = DriveApp.getRootFolder();

  // 親フォルダ（任意）作成タスク
  let parentFolderId = userRoot.getId();
  let parentFolderNameMsg = '';
  if (DEST_PARENT_FOLDER_NAME && DEST_PARENT_FOLDER_NAME.trim()) {
    parentFolderNameMsg = DEST_PARENT_FOLDER_NAME.trim();
  }

  // タスク生成用の作業領域
  /** queue要素のshape:
   * {type: 'mkdir'|'copy'|'mkdir_root'|'mkdir_source_root'|'log', srcId?: string, name?: string, destParentId?: string}
   */
  const queue = [];

  // 1) 親フォルダ作成：指定があれば最初にmkdirタスク
  if (parentFolderNameMsg) {
    const safeName = generateNonConflictName_(userRoot, parentFolderNameMsg);
    queue.push({
      type: 'mkdir_root',
      name: safeName,
      destParentId: parentFolderId
    });
  }

  // 2) SOURCEごとに「ルートフォルダ作成 → 中身のコピー」タスクを積む
  SOURCE_FOLDER_IDS.forEach((id, idx) => {
    if (!id || !String(id).trim()) {
      queue.push({ type: 'log', message: `⚠️ フォルダID ${idx + 1} が未設定のためスキップしました。` });
      return;
    }
    const srcName = safeGetFolderName_(id) || `ID: ${id}（参照不可）`;
    // コピー先のルート（mkdir）
    queue.push({
      type: 'mkdir_source_root',
      srcId: id,
      name: srcName,
      destParentId: '__PARENT__'
    });

    // BFSで中身をタスク化
    try {
      const src = DriveApp.getFolderById(id);
      const bfs = [{ folder: src, parentKey: id }];

      while (bfs.length) {
        const { folder, parentKey } = bfs.shift();

        // サブフォルダ（先にmkdir）
        const subFolders = folder.getFolders();
        while (subFolders.hasNext()) {
          const sub = subFolders.next();
          queue.push({
            type: 'mkdir',
            srcId: sub.getId(),
            name: sub.getName(),
            destParentId: parentKey
          });
          bfs.push({ folder: sub, parentKey: sub.getId() });
        }

        // ファイル（次にcopy）
        const files = folder.getFiles();
        while (files.hasNext()) {
          const f = files.next();
          queue.push({
            type: 'copy',
            srcId: f.getId(),
            name: f.getName(),
            destParentId: parentKey
          });
        }
      }
    } catch (e) {
      queue.push({ type: 'log', message: `⚠️ 参照不可または権限不足: ${srcName}` });
    }
  });

  // 初期ステートを保存
  const state = {
    jobId,
    status: 'running',
    total: queue.length,
    done: 0,
    idx: 0,
    startedAt: Date.now(),
    lastMsg: '',
    logs: [],
    queue,
    // フォルダIDの写像: {srcFolderId: destFolderId}
    idMap: {},
    // 実際の親フォルダID（mkdir_rootを実行してから確定）
    parentFolderId,
    createdParentName: '' // 表示用
  };

  userProps.setProperty(jobKey_(jobId), JSON.stringify(state));
  return { jobId, total: state.total };
}

/**
 * チャンク実行：最大TASK_CHUNK_SIZE件のタスクを消化し、進捗を返す。
 * クライアント側はこれをポーリング呼び出しする。
 */
function processNext(jobId) {
  const userProps = PropertiesService.getUserProperties();
  const key = jobKey_(jobId);
  const raw = userProps.getProperty(key);
  if (!raw) {
    return { error: 'ジョブが見つかりません。ページを更新してやり直してください。' };
  }
  const state = JSON.parse(raw);
  if (state.status !== 'running') {
    return summarize_(state);
  }

  const take = Math.min(TASK_CHUNK_SIZE, state.total - state.idx);
  for (let i = 0; i < take; i++) {
    const task = state.queue[state.idx++];
    try {
      runTask_(state, task);
      state.done++;
    } catch (err) {
      const message = `❌ 失敗: ${task.name || task.srcId || task.type} - ${err && err.message ? err.message : err}`;
      state.logs.push(message);
      state.lastMsg = message;
    }
  }

  if (state.idx >= state.total) {
    state.status = 'done';
    state.lastMsg = '🎉 コピーが完了しました。';
  }

  userProps.setProperty(key, JSON.stringify(state));
  return summarize_(state);
}

/** 進捗照会（UI更新に使用）。 */
function getProgress(jobId) {
  const raw = PropertiesService.getUserProperties().getProperty(jobKey_(jobId));
  if (!raw) {
    return { error: 'ジョブが見つかりません。' };
  }
  const state = JSON.parse(raw);
  return summarize_(state);
}

/** UI表示用のサマリー */
function summarize_(state) {
  const percent = state.total === 0 ? 100 : Math.floor((state.done / state.total) * 100);
  return {
    jobId: state.jobId,
    status: state.status,
    total: state.total,
    done: state.done,
    percent,
    lastMsg: state.lastMsg,
    logsTail: state.logs.slice(-10),
    createdParentName: state.createdParentName || ''
  };
}

/** 単一タスクを実行 */
function runTask_(state, task) {
  switch (task.type) {
    case 'log': {
      state.logs.push(task.message);
      state.lastMsg = task.message;
      return;
    }
    case 'mkdir_root': {
      const parent = DriveApp.getFolderById(state.parentFolderId);
      const name = generateNonConflictName_(parent, task.name);
      const dest = doWithRetry_(() => parent.createFolder(name));
      state.parentFolderId = dest.getId();
      state.createdParentName = name;
      const msg = `親フォルダ「${name}」を作成しました。`;
      state.logs.push(msg);
      state.lastMsg = msg;
      return;
    }
    case 'mkdir_source_root': {
      const src = DriveApp.getFolderById(task.srcId);
      const parent = DriveApp.getFolderById(state.parentFolderId);
      const safeName = generateNonConflictName_(parent, src.getName());
      const dest = doWithRetry_(() => parent.createFolder(safeName));
      state.idMap[task.srcId] = dest.getId();
      const msg = `📁 「${src.getName()}」のコピー先「${safeName}」を作成。`;
      state.logs.push(msg);
      state.lastMsg = msg;
      return;
    }
    case 'mkdir': {
      const parentDestId = state.idMap[task.destParentId];
      if (!parentDestId) throw new Error('親フォルダの解決に失敗（mkdir）。');
      const parentDest = DriveApp.getFolderById(parentDestId);
      const safeName = generateNonConflictName_(parentDest, task.name);
      const dest = doWithRetry_(() => parentDest.createFolder(safeName));
      state.idMap[task.srcId] = dest.getId();
      state.lastMsg = `📁 フォルダ作成: ${safeName}`;
      return;
    }
    case 'copy': {
      const parentDestId = state.idMap[task.destParentId];
      if (!parentDestId) throw new Error('親フォルダの解決に失敗（copy）。');
      const parentDest = DriveApp.getFolderById(parentDestId);
      const file = DriveApp.getFileById(task.srcId);
      doWithRetry_(() => file.makeCopy(file.getName(), parentDest));
      state.lastMsg = `📄 コピー: ${file.getName()}`;
      return;
    }
    default:
      throw new Error('未知のタスクタイプ: ' + task.type);
  }
}

/** リトライ（指数バックオフ＋ジッター） */
function doWithRetry_(fn) {
  let lastErr = null;
  for (let i = 0; i < RETRY_MAX; i++) {
    try {
      return fn();
    } catch (e) {
      lastErr = e;
      const wait = RETRY_BASE_MS * Math.pow(2, i) + Math.floor(Math.random() * 200);
      Utilities.sleep(wait);
    }
  }
  throw lastErr || new Error('不明なエラー');
}

/** 安全にフォルダ名を取得（参照不可ならnull） */
function safeGetFolderName_(id) {
  try {
    return DriveApp.getFolderById(id).getName();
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
  const it = parentFolder.getFoldersByName(name);
  return it.hasNext();
}

/** 進捗保持キー */
function jobKey_(jobId) {
  return `copyjob:${jobId}`;
}

/** HTMLテンプレートから呼ぶユーティリティ（表示用） */
function getSourceFolderNames() {
  return SOURCE_FOLDER_IDS.map(id => {
    try {
      return DriveApp.getFolderById(id).getName();
    } catch (e) {
      return `ID: ${id}（参照不可）`;
    }
  });
}