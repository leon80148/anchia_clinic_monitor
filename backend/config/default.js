/**
 * 預設配置
 */

const path = require('path');
require('dotenv').config();

const dbfFilePath = process.env.DBF_FILE_PATH || 'D:/programing/github/anchia_clinic_monitor/data/CO05T.DBF';
const dbfDir = process.env.DBF_DIR || path.dirname(dbfFilePath);

module.exports = {
  // DBF 檔案路徑（本日門診狀態）
  dbfFilePath,

  // DBF 資料目錄（同目錄含 CO01M.DBF、CO01E.DBF、CO03L.DBF）
  dbfDir,

  // 病患基本資料主檔（CO01M.DBF）
  patientDbfPath: process.env.PATIENT_DBF_PATH || path.join(dbfDir, 'CO01M.DBF'),

  // 病患備註延伸檔（CO01E.DBF）
  patientRemarkDbfPath: process.env.PATIENT_REMARK_DBF_PATH || path.join(dbfDir, 'CO01E.DBF'),

  // 就診紀錄檔（CO03L.DBF，用於計算最後一次用藥結束日期）
  visitDbfPath: process.env.VISIT_DBF_PATH || path.join(dbfDir, 'CO03L.DBF'),

  // 檔案監控間隔（毫秒）
  watchInterval: parseInt(process.env.WATCH_INTERVAL, 10) || 3000,

  // 伺服器監聽位址（預設空字串 = Node.js 雙協定監聽 IPv4/IPv6 全介面，供區網與本機使用）
  host: process.env.HOST || '',

  // 伺服器埠號
  port: parseInt(process.env.PORT, 10) || 3001,

  // CORS 設定
  corsOrigin: process.env.CORS_ORIGIN || '*',

  // Node 環境
  nodeEnv: process.env.NODE_ENV || 'development',

  // 預設設定
  defaults: {
    privacyMode: process.env.DEFAULT_PRIVACY_MODE === 'true',
    showCancelled: process.env.DEFAULT_SHOW_CANCELLED === 'true'
  }
};
