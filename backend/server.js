/**
 * 門診狀態一覽表系統 - 後端主程式
 * 整合 Express、Socket.io、DBF 讀取、檔案監控與藥局病患查詢 API
 */

const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');

// 載入配置
const config = require('./config/default');

// 載入服務
const DBFReader = require('./services/dbfReader');
const DBFWatcher = require('./services/dbfWatcher');
const { ApiQueueReader, ApiQueueWatcher } = require('./services/apiQueueReader');
const SocketService = require('./services/socketService');
const { PatientSearchService } = require('./services/patientSearchService');
const { ApiPatientSearchService } = require('./services/apiPatientSearchService');

// 建立 Express 應用
const app = express();
const httpServer = createServer(app);

// 建立 Socket.io 伺服器
const io = new Server(httpServer, {
  cors: {
    origin: config.corsOrigin,
    methods: ['GET', 'POST']
  }
});

// 中介軟體與基礎安全標頭
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(cors({ origin: config.corsOrigin }));
app.use(express.json());

const useApiSource = config.dataSource !== 'dbf';

// 初始化服務
console.log('=================================');
console.log('門診狀態一覽表系統 - 後端啟動中');
console.log('=================================');
console.log(`環境: ${config.nodeEnv}`);
console.log(`資料來源模式: ${useApiSource ? 'API (anchia-api)' : 'DBF (legacy)'}`);
if (useApiSource) {
  console.log(`API 位址: ${config.apiBaseUrl}`);
  console.log(`API 輪詢間隔: ${config.apiPollInterval}ms`);
} else {
  console.log(`DBF 檔案 (候診): ${config.dbfFilePath}`);
  console.log(`DBF 檔案 (病患): ${config.patientDbfPath}`);
  console.log(`DBF 檔案 (就診): ${config.visitDbfPath}`);
  console.log(`監控間隔: ${config.watchInterval}ms`);
}
console.log(`監聽位址: ${config.host || '0.0.0.0 (dual-stack)'}:${config.port}`);
console.log('=================================');

// 建立候診資料讀取器與監控器
const dbfReader = useApiSource
  ? new ApiQueueReader({
      apiBaseUrl: config.apiBaseUrl,
      apiKey: config.apiKey,
      timeoutMs: config.apiTimeoutMs
    })
  : new DBFReader(config.dbfFilePath);

// 建立藥局病患與用藥結束日期查詢服務
const patientSearchService = useApiSource
  ? new ApiPatientSearchService({
      apiBaseUrl: config.apiBaseUrl,
      apiKey: config.apiKey,
      timeoutMs: config.apiTimeoutMs
    })
  : new PatientSearchService({
      patientDbfPath: config.patientDbfPath,
      patientRemarkDbfPath: config.patientRemarkDbfPath,
      visitDbfPath: config.visitDbfPath
    });

// 建立 Socket.io 服務
const socketService = new SocketService(io, dbfReader);
socketService.initialize();

// 建立資料變更監控器（API 輪詢或 DBF 檔案監控）
const dbfWatcher = useApiSource
  ? new ApiQueueWatcher(dbfReader, { interval: config.apiPollInterval })
  : new DBFWatcher(config.dbfFilePath, { interval: config.watchInterval });

// 健康檢查端點
app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    dataSource: useApiSource ? 'api' : 'dbf',
    apiBaseUrl: useApiSource ? config.apiBaseUrl : undefined,
    dbfPath: useApiSource ? undefined : config.dbfFilePath,
    connectedClients: socketService ? socketService.getConnectedCount() : 0,
    patientLookup: patientSearchService.getMetaSnapshot()
  });
});

// 藥局查詢資料來源狀態端點
app.get('/api/patients/meta', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    await patientSearchService.ensureIndexFresh();
    res.json({
      success: true,
      meta: patientSearchService.getMetaSnapshot(),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('讀取病患查詢狀態失敗:', error.message);
    res.status(503).json({
      success: false,
      error: error.message
    });
  }
});

// 藥局病患基本資料與最後用藥結束日期搜尋端點
const ALLOWED_SEARCH_MODES = new Set(['auto', 'id', 'name', 'patientId', 'phone', 'birthDate']);

app.get('/api/patients/search', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const requestedMode = typeof req.query.mode === 'string' ? req.query.mode : 'auto';
    const mode = ALLOWED_SEARCH_MODES.has(requestedMode) ? requestedMode : 'auto';
    const limit = parseInt(req.query.limit, 10) || 50;

    if (!q.trim()) {
      return res.status(400).json({
        success: false,
        error: '請輸入查詢條件（身分證字號、姓名、病歷號、電話或生日）'
      });
    }

    const data = await patientSearchService.searchPatients(q, { mode, limit });
    res.json({
      success: true,
      ...data,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('病患查詢失敗:', error.message);
    res.status(500).json({
      success: false,
      error: '查詢病患資料失敗，請確認資料庫檔案狀態'
    });
  }
});

// 單一病患精準查詢（支援病歷號或身分證字號）
app.get('/api/patients/:identifier', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const patient = await patientSearchService.getPatientByIdentifier(req.params.identifier);
    if (!patient) {
      return res.status(404).json({
        success: false,
        error: '查無此病患資料'
      });
    }
    res.json({
      success: true,
      data: patient,
      meta: patientSearchService.getMetaSnapshot(),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('單一病患查詢失敗:', error.message);
    res.status(500).json({
      success: false,
      error: '查詢病患資料失敗'
    });
  }
});

// 未知的 /api/* 路由一律回傳 JSON 404，避免落入 SPA index.html
app.all('/api/*', (req, res) => {
  res.status(404).json({
    success: false,
    error: 'API 端點不存在'
  });
});

// 靜態檔案服務（生產環境）
if (config.nodeEnv === 'production') {
  const publicPath = path.join(__dirname, 'public');
  app.use(express.static(publicPath));

  app.get('*', (req, res) => {
    res.sendFile(path.join(publicPath, 'index.html'));
  });
}

// 監控器事件處理
dbfWatcher.on('ready', () => {
  console.log('✓ 檔案監控就緒');
});

dbfWatcher.on('fileChanged', async (eventMeta = {}) => {
  console.log('→ 資料變更，觸發資料推送');

  try {
    // 僅在尚未預先抓好快取時清除快取，避免重複呼叫 API
    if (!eventMeta.preserveCache) {
      dbfReader.clearCache();
    }

    // 廣播更新給所有客戶端
    await socketService.broadcastData();
    console.log('✓ 資料推送完成');
  } catch (error) {
    console.error('✗ 資料推送失敗:', error.message);
  }
});

dbfWatcher.on('error', (error) => {
  console.error('✗ 檔案監控錯誤:', error.message);
});

// 啟動檔案監控
dbfWatcher.start();

// 啟動時非同步預熱藥局查詢索引（不阻塞伺服器啟動）
patientSearchService.ensureIndexFresh(true).catch((error) => {
  console.warn('⚠ 病患查詢索引預熱失敗（將於查詢時重試）:', error.message);
});

// 錯誤處理
process.on('uncaughtException', (error) => {
  console.error('未捕獲的異常:', error);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('未處理的 Promise 拒絕:', reason);
});

// 優雅關閉
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

function shutdown() {
  console.log('\n正在關閉伺服器...');

  // 停止檔案監控
  dbfWatcher.stop();

  // 關閉 HTTP 伺服器
  httpServer.close(() => {
    console.log('伺服器已關閉');
    process.exit(0);
  });

  // 強制關閉（10 秒後）
  setTimeout(() => {
    console.error('強制關閉伺服器');
    process.exit(1);
  }, 10000);
}

// 啟動伺服器（預設雙協定監聽全介面，供區網 IPv4 與本機 IPv4/IPv6 使用）
const onListening = () => {
  console.log('=================================');
  console.log(`✓ 伺服器運行於: http://${config.host || '0.0.0.0'}:${config.port}`);
  console.log('=================================\n');
};

if (config.host) {
  httpServer.listen(config.port, config.host, onListening);
} else {
  httpServer.listen(config.port, onListening);
}
