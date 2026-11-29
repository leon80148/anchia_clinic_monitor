/**
 * 通用 DBF 動態標頭解析與分塊串流讀取工具
 * 支援 Visual FoxPro (0x30) 與標準 dBase DBF，避免一次載入大檔佔用過多記憶體
 */

const fs = require('fs');
const path = require('path');
const iconv = require('iconv-lite');

/**
 * 依路徑解析 DBF 檔案（若於 Linux 容器掛載 Windows 目錄遇大小寫不一致，進行不區分大小寫比對）
 * @param {string} filePath - 目標 DBF 路徑
 * @returns {string|null} 實際存在的檔案路徑，找不到回傳 null
 */
function resolveDbfPath(filePath) {
  if (!filePath) return null;
  if (fs.existsSync(filePath)) {
    return filePath;
  }

  const dir = path.dirname(filePath);
  const targetLower = path.basename(filePath).toLowerCase();
  if (!fs.existsSync(dir)) {
    return null;
  }

  try {
    const entries = fs.readdirSync(dir);
    const matched = entries.find((entry) => entry.toLowerCase() === targetLower);
    return matched ? path.join(dir, matched) : null;
  } catch {
    return null;
  }
}

/**
 * 解析 DBF 標頭與欄位位移表
 * @param {number} fd - 已開啟的檔案描述子
 * @returns {{ recordCount: number, headerSize: number, recordSize: number, fields: Record<string, { name: string, type: string, offset: number, length: number, decimals: number }> }}
 */
function parseDbfHeader(fd) {
  const baseHeader = Buffer.alloc(32);
  const bytesRead = fs.readSync(fd, baseHeader, 0, 32, 0);
  if (bytesRead < 32) {
    throw new Error('DBF 標頭長度不足 32 bytes');
  }

  const recordCount = baseHeader.readUInt32LE(4);
  const headerSize = baseHeader.readUInt16LE(8);
  const recordSize = baseHeader.readUInt16LE(10);

  if (headerSize < 33 || recordSize <= 0) {
    throw new Error(`無效的 DBF 標頭參數 (headerSize=${headerSize}, recordSize=${recordSize})`);
  }

  const fullHeader = Buffer.alloc(headerSize);
  fs.readSync(fd, fullHeader, 0, headerSize, 0);

  const fields = {};
  let offset = 1; // offset 0 為刪除旗標 (' ' 或 '*')
  for (let pos = 32; pos + 32 <= headerSize; pos += 32) {
    if (fullHeader[pos] === 0x0D) {
      break;
    }
    const rawName = fullHeader.subarray(pos, pos + 11);
    const zeroIdx = rawName.indexOf(0);
    const name = (zeroIdx >= 0 ? rawName.subarray(0, zeroIdx) : rawName)
      .toString('ascii')
      .trim()
      .toUpperCase();
    const type = String.fromCharCode(fullHeader[pos + 11]);
    const length = fullHeader[pos + 16];
    const decimals = fullHeader[pos + 17];

    if (name && length > 0) {
      fields[name] = { name, type, offset, length, decimals };
    }
    offset += length;
  }

  return { recordCount, headerSize, recordSize, fields };
}

/**
 * 以分塊串流方式逐筆走訪 DBF 非刪除記錄
 * @param {string} filePath - DBF 檔案路徑
 * @param {(recordBuf: Buffer, recordIndex: number, fields: Object) => void} onRecord - 每筆記錄回呼
 * @param {{ chunkRecords?: number }} [options]
 * @returns {{ recordCount: number, scannedRecords: number, fields: Object }}
 */
function forEachDbfRecord(filePath, onRecord, options = {}) {
  const chunkRecords = options.chunkRecords || 2048;
  const fd = fs.openSync(filePath, 'r');

  try {
    const header = parseDbfHeader(fd);
    const { recordCount, headerSize, recordSize, fields } = header;

    if (recordCount === 0) {
      return { recordCount: 0, scannedRecords: 0, fields };
    }

    const chunkBuffer = Buffer.allocUnsafe(chunkRecords * recordSize);
    let processed = 0;
    let scannedRecords = 0;
    let fileOffset = headerSize;

    while (processed < recordCount) {
      const toReadRecords = Math.min(chunkRecords, recordCount - processed);
      const bytesToRead = toReadRecords * recordSize;
      const bytesRead = fs.readSync(fd, chunkBuffer, 0, bytesToRead, fileOffset);
      if (bytesRead < recordSize) {
        break;
      }

      const actualRecords = Math.floor(bytesRead / recordSize);
      let reachedEof = false;

      for (let i = 0; i < actualRecords; i++) {
        const recStart = i * recordSize;
        const deleteFlag = chunkBuffer[recStart];

        // 0x1A 為 dBase EOF 標記
        if (deleteFlag === 0x1A) {
          reachedEof = true;
          break;
        }

        // 0x2A ('*') 為已刪除記錄
        if (deleteFlag === 0x2A) {
          continue;
        }

        const recordView = chunkBuffer.subarray(recStart, recStart + recordSize);
        onRecord(recordView, processed + i, fields);
        scannedRecords++;
      }

      if (reachedEof) {
        break;
      }

      processed += actualRecords;
      fileOffset += actualRecords * recordSize;
    }

    return { recordCount, scannedRecords, fields };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 讀取 ASCII 欄位（去掉 NUL 與前後空白）
 */
function readAsciiField(recordBuf, field) {
  if (!field) return '';
  const slice = recordBuf.subarray(field.offset, field.offset + field.length);
  const zeroIdx = slice.indexOf(0);
  const clean = zeroIdx >= 0 ? slice.subarray(0, zeroIdx) : slice;
  return clean.toString('ascii').trim();
}

/**
 * 讀取 Big5 欄位（去掉 NUL 並以 Big5 解碼）
 */
function readBig5Field(recordBuf, field) {
  if (!field) return '';
  const slice = recordBuf.subarray(field.offset, field.offset + field.length);
  return iconv.decode(slice, 'big5').replace(/\0/g, '').trim();
}

/**
 * 複製欄位的原始 bytes（用於跨段 Big5 串接如 CO01M.MREMARK + CO01E.MREMARK）
 */
function readRawFieldBuffer(recordBuf, field) {
  if (!field) return Buffer.alloc(0);
  return Buffer.from(recordBuf.subarray(field.offset, field.offset + field.length));
}

/**
 * 將已串接的原始 bytes 一次以 Big5 解碼
 */
function decodeBig5Buffer(buffer) {
  if (!buffer || buffer.length === 0) return '';
  return iconv.decode(buffer, 'big5').replace(/\0/g, '').trim();
}

module.exports = {
  resolveDbfPath,
  parseDbfHeader,
  forEachDbfRecord,
  readAsciiField,
  readBig5Field,
  readRawFieldBuffer,
  decodeBig5Buffer
};
