/**
 * 民國年日期轉換工具
 * 處理民國年與西元年的轉換，以及年齡計算
 */

/**
 * 民國年轉西元年
 * @param {string} rocDate - 民國年日期 YYYMMDD (例: 1141210 = 民國114年12月10日)
 * @returns {Date} JavaScript Date 物件
 * @throws {Error} 如果日期格式無效
 */
function rocToAd(rocDate) {
  if (!rocDate || typeof rocDate !== 'string') {
    throw new Error(`Invalid ROC date: ${rocDate}`);
  }

  // 移除空白並檢查長度
  const dateStr = rocDate.trim();
  if (dateStr.length !== 7) {
    throw new Error(`Invalid ROC date format: ${rocDate}. Expected 7 digits (YYYMMDD)`);
  }

  // 解析民國年、月、日
  const rocYear = parseInt(dateStr.substring(0, 3), 10);
  const month = parseInt(dateStr.substring(3, 5), 10);
  const day = parseInt(dateStr.substring(5, 7), 10);

  // 基本驗證
  if (isNaN(rocYear) || isNaN(month) || isNaN(day)) {
    throw new Error(`Invalid date values in: ${rocDate}`);
  }

  // 轉換為西元年
  const adYear = rocYear + 1911;

  // 建立 Date 物件（month 從 0 開始）
  const date = new Date(adYear, month - 1, day);

  // 驗證日期有效性（處理如 2 月 30 日等無效日期）
  if (
    date.getFullYear() !== adYear ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    throw new Error(`Invalid date: ${rocDate} (Year: ${adYear}, Month: ${month}, Day: ${day})`);
  }

  return date;
}

/**
 * 計算年齡
 * @param {string} birthRocDate - 生日（民國年 YYYMMDD）
 * @returns {number|null} 年齡，如果無效則返回 null
 */
function calculateAge(birthRocDate) {
  if (!birthRocDate || typeof birthRocDate !== 'string') {
    return null;
  }

  const trimmed = birthRocDate.trim();
  if (trimmed === '' || trimmed === '0000000') {
    return null;
  }

  try {
    const birthDate = rocToAd(trimmed);
    const today = new Date();

    // 計算年齡
    let age = today.getFullYear() - birthDate.getFullYear();
    const monthDiff = today.getMonth() - birthDate.getMonth();

    // 未滿週歲需減一
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
      age--;
    }

    // 年齡合理性檢查（0-150 歲）
    if (age < 0 || age > 150) {
      console.warn(`Calculated age ${age} seems invalid for birthdate: ${birthRocDate}`);
      return null;
    }

    return age;
  } catch (error) {
    console.error(`Failed to calculate age for ${birthRocDate}:`, error.message);
    return null;
  }
}

/**
 * 時間格式轉換 HHMMSS → HH:MM
 * @param {string} time - HHMMSS 格式 (例: 140530)
 * @returns {string} HH:MM 格式 (例: 14:05)
 */
function formatTime(time) {
  if (!time || typeof time !== 'string') {
    return '--:--';
  }

  const trimmed = time.trim();
  if (trimmed.length !== 6) {
    return '--:--';
  }

  const hour = trimmed.substring(0, 2);
  const minute = trimmed.substring(2, 4);

  // 驗證時間有效性
  const h = parseInt(hour, 10);
  const m = parseInt(minute, 10);

  if (isNaN(h) || isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return '--:--';
  }

  return `${hour}:${minute}`;
}

/**
 * 取得今日民國年日期
 * @returns {string} YYYMMDD 格式
 */
function getTodayROC() {
  const today = new Date();
  const rocYear = today.getFullYear() - 1911;
  const month = String(today.getMonth() + 1).padStart(2, '0');
  const day = String(today.getDate()).padStart(2, '0');

  return `${String(rocYear).padStart(3, '0')}${month}${day}`;
}

/**
 * 民國年日期轉顯示格式
 * @param {string} rocDate - 民國年日期 YYYMMDD
 * @returns {string} 顯示格式 (例: 114/12/10)
 */
function formatROCDate(rocDate) {
  if (!rocDate || typeof rocDate !== 'string' || rocDate.trim().length !== 7) {
    return '';
  }

  const dateStr = rocDate.trim();
  const year = dateStr.substring(0, 3);
  const month = dateStr.substring(3, 5);
  const day = dateStr.substring(5, 7);

  return `${year}/${month}/${day}`;
}

/**
 * 檢查是否為合法的 7 位民國年日期
 * @param {string} rocDate - 民國年日期 YYYMMDD
 * @returns {boolean}
 */
function isValidRocDate(rocDate) {
  if (!rocDate || typeof rocDate !== 'string') {
    return false;
  }
  const trimmed = rocDate.trim();
  if (!/^\d{7}$/.test(trimmed) || trimmed === '0000000') {
    return false;
  }
  try {
    rocToAd(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * 西元 Date 轉 7 位民國年日期（使用 UTC 欄位以避免時區偏移）
 * @param {Date} utcDate - UTC Date 物件
 * @returns {string} YYYMMDD
 */
function utcDateToRoc(utcDate) {
  const rocYear = utcDate.getUTCFullYear() - 1911;
  if (rocYear < 0 || rocYear > 999) {
    return '';
  }
  const month = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(utcDate.getUTCDate()).padStart(2, '0');
  return `${String(rocYear).padStart(3, '0')}${month}${day}`;
}

/**
 * 民國年日期轉西元 YYYY-MM-DD
 * @param {string} rocDate - 民國年日期 YYYMMDD
 * @returns {string} YYYY-MM-DD，無效時回傳空字串
 */
function formatADDate(rocDate) {
  if (!isValidRocDate(rocDate)) {
    return '';
  }
  const trimmed = rocDate.trim();
  const adYear = parseInt(trimmed.substring(0, 3), 10) + 1911;
  const month = trimmed.substring(3, 5);
  const day = trimmed.substring(5, 7);
  return `${adYear}-${month}-${day}`;
}

/**
 * 民國年日期加減天數（對應展望系統 ADD_DT(DATE, DAYS) 慣例）
 * @param {string} rocDate - 民國年日期 YYYMMDD
 * @param {number} days - 天數（可為正、零或負整數）
 * @returns {{ rocDate: string, formattedRoc: string, formattedAd: string }|null}
 */
function addDaysToRoc(rocDate, days) {
  if (!isValidRocDate(rocDate) || !Number.isFinite(days)) {
    return null;
  }
  const trimmed = rocDate.trim();
  const adYear = parseInt(trimmed.substring(0, 3), 10) + 1911;
  const month = parseInt(trimmed.substring(3, 5), 10);
  const day = parseInt(trimmed.substring(5, 7), 10);

  const utcDate = new Date(Date.UTC(adYear, month - 1, day + Math.trunc(days)));
  const resultRoc = utcDateToRoc(utcDate);
  if (!resultRoc) {
    return null;
  }

  const outYear = utcDate.getUTCFullYear();
  const outMonth = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
  const outDay = String(utcDate.getUTCDate()).padStart(2, '0');

  return {
    rocDate: resultRoc,
    formattedRoc: formatROCDate(resultRoc),
    formattedAd: `${outYear}-${outMonth}-${outDay}`
  };
}

/**
 * 計算目標民國年日期距離今天（本地日曆日）的相差天數
 * 正數：尚未到期（剩餘天數）；0：今日到期；負數：已過期天數
 * @param {string} rocDate - 目標民國年日期 YYYMMDD
 * @param {Date} [referenceDate=new Date()] - 基準日期（本地時區）
 * @returns {number|null}
 */
function diffDaysFromToday(rocDate, referenceDate = new Date()) {
  if (!isValidRocDate(rocDate)) {
    return null;
  }
  const trimmed = rocDate.trim();
  const adYear = parseInt(trimmed.substring(0, 3), 10) + 1911;
  const month = parseInt(trimmed.substring(3, 5), 10);
  const day = parseInt(trimmed.substring(5, 7), 10);

  const targetUtcMs = Date.UTC(adYear, month - 1, day);
  const todayUtcMs = Date.UTC(
    referenceDate.getFullYear(),
    referenceDate.getMonth(),
    referenceDate.getDate()
  );

  return Math.round((targetUtcMs - todayUtcMs) / 86400000);
}

/**
 * 嘗試將使用者輸入的生日（西元或民國）正規化為 7 碼民國年字串，無法解析時回傳 null
 * 例: 1987-10-15 / 1987/10/15 / 19871015 / 076/10/15 / 761015 -> 0761015
 * @param {string} input
 * @returns {string|null}
 */
function normalizeBirthDateQuery(input) {
  if (!input || typeof input !== 'string') {
    return null;
  }
  const cleaned = input.trim();

  // 西元 YYYY-MM-DD 或 YYYY/MM/DD
  const adSepMatch = cleaned.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (adSepMatch) {
    const rocYear = parseInt(adSepMatch[1], 10) - 1911;
    if (rocYear >= 0 && rocYear <= 999) {
      const candidate = `${String(rocYear).padStart(3, '0')}${adSepMatch[2].padStart(2, '0')}${adSepMatch[3].padStart(2, '0')}`;
      return isValidRocDate(candidate) ? candidate : null;
    }
  }

  // 民國 YYY/MM/DD 或 YY/MM/DD
  const rocSepMatch = cleaned.match(/^(\d{2,3})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (rocSepMatch) {
    const candidate = `${rocSepMatch[1].padStart(3, '0')}${rocSepMatch[2].padStart(2, '0')}${rocSepMatch[3].padStart(2, '0')}`;
    return isValidRocDate(candidate) ? candidate : null;
  }

  // 純 8 碼西元 YYYYMMDD
  if (/^(19|20)\d{6}$/.test(cleaned)) {
    const rocYear = parseInt(cleaned.substring(0, 4), 10) - 1911;
    if (rocYear >= 0 && rocYear <= 999) {
      const candidate = `${String(rocYear).padStart(3, '0')}${cleaned.substring(4, 8)}`;
      return isValidRocDate(candidate) ? candidate : null;
    }
  }

  // 純 6 碼民國 YYMMDD（補零成 0YYMMDD）
  if (/^\d{6}$/.test(cleaned)) {
    const candidate = `0${cleaned}`;
    if (isValidRocDate(candidate)) {
      return candidate;
    }
  }

  // 純 7 碼民國 YYYMMDD
  if (/^\d{7}$/.test(cleaned) && isValidRocDate(cleaned)) {
    return cleaned;
  }

  return null;
}

module.exports = {
  rocToAd,
  calculateAge,
  formatTime,
  getTodayROC,
  formatROCDate,
  isValidRocDate,
  formatADDate,
  addDaysToRoc,
  diffDaysFromToday,
  normalizeBirthDateQuery
};
