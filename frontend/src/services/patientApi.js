/**
 * 藥局病患查詢 REST API 客戶端
 * 生產環境（Docker / 區網）自動使用同源相對路徑，支援任意區網 IP 與埠號
 */

function getApiBaseUrl() {
  if (import.meta.env.MODE === 'production') {
    return '';
  }
  return import.meta.env.VITE_SERVER_URL || '';
}

async function parseJsonResponse(response) {
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`伺服器回應格式錯誤 (HTTP ${response.status})`);
  }

  if (!response.ok || (payload && payload.success === false)) {
    throw new Error((payload && payload.error) || `請求失敗 (HTTP ${response.status})`);
  }

  return payload;
}

/**
 * 搜尋病患基本資料與最後用藥結束日期
 */
export async function searchPatients({ q, mode = 'auto', limit = 50, signal } = {}) {
  const params = new URLSearchParams();
  params.set('q', q || '');
  params.set('mode', mode);
  params.set('limit', String(limit));

  const url = `${getApiBaseUrl()}/api/patients/search?${params.toString()}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal
  });

  return parseJsonResponse(response);
}

/**
 * 依病歷號或身分證精準取得單一病患資料
 */
export async function fetchPatientById(identifier, signal) {
  const url = `${getApiBaseUrl()}/api/patients/${encodeURIComponent(identifier)}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal
  });

  return parseJsonResponse(response);
}

/**
 * 取得藥局查詢資料庫狀態（CO01M / CO03L 最後更新時間與筆數）
 */
export async function fetchPatientMeta(signal) {
  const url = `${getApiBaseUrl()}/api/patients/meta`;
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal
  });

  return parseJsonResponse(response);
}
