/**
 * API 候診資料讀取與輪詢服務（取代直接讀取 CO05T.DBF）
 * 透過內部網路呼叫 anchia-api 的 GET /api/clinic/today-queue，
 * 輸出格式與舊版 DBFReader / DBFWatcher 完全相容。
 */

const crypto = require('crypto');
const EventEmitter = require('events');
const { calculateAge } = require('../utils/dateConverter');

function parseStatus(statusCode) {
  if (statusCode === '1') {
    return 'I';
  }
  return statusCode || '';
}

function parseIdentity(identityCode) {
  if (!identityCode) return '自費';
  const code = String(identityCode).trim();
  const identityMap = {
    A: '健保',
    '9': '其他',
    '': '自費'
  };
  return identityMap[code] || '其他';
}

function parseSession(sessionCode) {
  if (!sessionCode) return '';
  const code = String(sessionCode).trim();
  const sessionMap = {
    S: '早',
    T: '午',
    U: '晚'
  };
  return sessionMap[code] || code;
}

function mapQueueRowToPatient(row) {
  const rawStatus = (row.tsts || '').trim();
  const birthDate = (row.tbirthdt || '').trim();
  return {
    patientId: (row.kcstmr || '').trim(),
    queueNumber: (row.tartime || '').trim(),
    name: (row.tname || '').trim(),
    age: calculateAge(birthDate),
    birthDate,
    idNumber: (row.tidno || '').trim().toUpperCase(),
    identity: parseIdentity(row.lm),
    status: parseStatus(rawStatus),
    session: parseSession(row.tsec),
    beginTime: (row.tbegtime || '').trim(),
    completeTime: (row.tendtime || '').trim(),
    visitDate: (row.tdate || '').trim(),
    visitTime: (row.troom || '').trim(),
    _rawStatus: rawStatus
  };
}

class ApiQueueReader {
  constructor(options = {}) {
    this.apiBaseUrl = String(options.apiBaseUrl || 'http://anchia-api:5367').replace(/\/+$/, '');
    this.apiKey = options.apiKey || '';
    this.timeoutMs = options.timeoutMs || 8000;
    this.fetchImpl = options.fetchImpl || global.fetch;
    this.cache = null;
    this.cacheTime = null;
    this.cacheDuration = options.cacheDuration ?? 2000;
    this.lastSyncedAt = null;
  }

  async getData() {
    const now = Date.now();
    if (this.cache && this.cacheTime && (now - this.cacheTime < this.cacheDuration)) {
      return this.cache;
    }
    return this.fetchFresh();
  }

  async fetchFresh() {
    const url = `${this.apiBaseUrl}/api/clinic/today-queue`;
    const headers = { Accept: 'application/json' };
    if (this.apiKey) {
      headers['X-API-Key'] = this.apiKey;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`anchia-api /api/clinic/today-queue 回傳 HTTP ${response.status}`);
      }

      const payload = await response.json();
      if (!payload || payload.success === false) {
        throw new Error((payload && payload.error) || 'anchia-api 回傳無效資料');
      }

      const rows = Array.isArray(payload.data) ? payload.data : [];
      const patients = rows.map(mapQueueRowToPatient);
      const data = {
        patients,
        timestamp: payload.timestamp || new Date().toISOString(),
        syncedAt: payload.syncedAt || null
      };

      this.cache = data;
      this.cacheTime = Date.now();
      this.lastSyncedAt = data.syncedAt;
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  clearCache() {
    this.cache = null;
    this.cacheTime = null;
  }
}

class ApiQueueWatcher extends EventEmitter {
  constructor(queueReader, options = {}) {
    super();
    this.queueReader = queueReader;
    this.pollInterval = options.interval || 5000;
    this.timer = null;
    this.isWatching = false;
    this.lastSignature = null;
    this.inFlight = false;
  }

  start() {
    if (this.timer) return;
    console.log(`開始輪詢 anchia-api 候診狀態（間隔 ${this.pollInterval}ms）`);
    this.isWatching = true;
    this.emit('ready');

    // 立即輪詢一次
    this._poll(true);

    this.timer = setInterval(() => {
      this._poll(false);
    }, this.pollInterval);
  }

  async _poll(isInitial) {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const data = await this.queueReader.fetchFresh();
      const signature = crypto
        .createHash('sha256')
        .update(JSON.stringify(data.patients))
        .digest('hex');

      if (isInitial || signature !== this.lastSignature) {
        this.lastSignature = signature;
        this.emit('fileChanged', { preserveCache: true });
      }
    } catch (error) {
      this.emit('error', error);
    } finally {
      this.inFlight = false;
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.isWatching) {
      this.isWatching = false;
      this.emit('stopped');
    }
  }

  isActive() {
    return this.isWatching;
  }

  triggerChange() {
    this.emit('fileChanged', { preserveCache: false });
  }
}

module.exports = {
  ApiQueueReader,
  ApiQueueWatcher,
  mapQueueRowToPatient
};
