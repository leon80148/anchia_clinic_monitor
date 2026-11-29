/**
 * 藥局病患查詢與最後一次用藥結束日期 單元與整合測試
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const iconv = require('iconv-lite');

const {
  addDaysToRoc,
  diffDaysFromToday,
  normalizeBirthDateQuery,
  formatADDate
} = require('../utils/dateConverter');
const {
  PatientSearchService,
  parsePrescriptionFromVisit,
  enrichPrescriptionStatus
} = require('../services/patientSearchService');

/**
 * 產生標準 dBase III/VFP 相容二進位 DBF 測試檔（支援 Big5 編碼與刪除旗標）
 */
function writeSyntheticDbf(filePath, fieldDefs, rows) {
  const headerSize = 32 + fieldDefs.length * 32 + 1;
  const recordSize = 1 + fieldDefs.reduce((sum, f) => sum + f.length, 0);
  const totalSize = headerSize + rows.length * recordSize + 1;
  const buf = Buffer.alloc(totalSize, 0x20);

  // Header 32 bytes
  buf[0] = 0x03;
  buf[1] = 26;
  buf[2] = 11;
  buf[3] = 30;
  buf.writeUInt32LE(rows.length, 4);
  buf.writeUInt16LE(headerSize, 8);
  buf.writeUInt16LE(recordSize, 10);

  // Field descriptors
  fieldDefs.forEach((f, idx) => {
    const pos = 32 + idx * 32;
    buf.fill(0, pos, pos + 32);
    Buffer.from(f.name, 'ascii').copy(buf, pos, 0, Math.min(f.name.length, 11));
    buf[pos + 11] = (f.type || 'C').charCodeAt(0);
    buf[pos + 16] = f.length;
    buf[pos + 17] = f.decimals || 0;
  });
  buf[headerSize - 1] = 0x0D;

  // Records
  rows.forEach((row, rIdx) => {
    const recStart = headerSize + rIdx * recordSize;
    buf[recStart] = row._deleted ? 0x2A : 0x20;
    let offset = 1;
    for (const f of fieldDefs) {
      const val = row[f.name];
      if (Buffer.isBuffer(val)) {
        val.copy(buf, recStart + offset, 0, Math.min(val.length, f.length));
      } else if (val !== undefined && val !== null) {
        const encoded = f.encoding === 'big5'
          ? iconv.encode(String(val), 'big5')
          : Buffer.from(String(val), 'ascii');
        encoded.copy(buf, recStart + offset, 0, Math.min(encoded.length, f.length));
      }
      offset += f.length;
    }
  });

  buf[totalSize - 1] = 0x1A;
  fs.writeFileSync(filePath, buf);
}

test('dateConverter: addDaysToRoc handles leap years, year rollover, and 84-day chronic refills', () => {
  // 2024 (民國 113) 為閏年
  assert.deepEqual(addDaysToRoc('1130228', 1), {
    rocDate: '1130229',
    formattedRoc: '113/02/29',
    formattedAd: '2024-02-29'
  });
  assert.deepEqual(addDaysToRoc('1130229', 1), {
    rocDate: '1130301',
    formattedRoc: '113/03/01',
    formattedAd: '2024-03-01'
  });

  // 實機案例驗證：115/08/04 + 84 天 = 115/10/27
  assert.deepEqual(addDaysToRoc('1150804', 84), {
    rocDate: '1151027',
    formattedRoc: '115/10/27',
    formattedAd: '2026-10-27'
  });

  // 跨年：115/10/27 + 84 天 = 116/01/19 (2027-01-19)
  assert.deepEqual(addDaysToRoc('1151027', 84), {
    rocDate: '1160119',
    formattedRoc: '116/01/19',
    formattedAd: '2027-01-19'
  });

  assert.equal(addDaysToRoc('invalid', 10), null);
  assert.equal(formatADDate('0761015'), '1987-10-15');
});

test('dateConverter: diffDaysFromToday and normalizeBirthDateQuery', () => {
  const ref = new Date(2026, 10, 30, 12, 0, 0); // 2026-11-30 = 115/11/30
  assert.equal(diffDaysFromToday('1151130', ref), 0);
  assert.equal(diffDaysFromToday('1151205', ref), 5);
  assert.equal(diffDaysFromToday('1151120', ref), -10);

  assert.equal(normalizeBirthDateQuery('1987-10-15'), '0761015');
  assert.equal(normalizeBirthDateQuery('1987/10/15'), '0761015');
  assert.equal(normalizeBirthDateQuery('19871015'), '0761015');
  assert.equal(normalizeBirthDateQuery('076/10/15'), '0761015');
  assert.equal(normalizeBirthDateQuery('761015'), '0761015');
  assert.equal(normalizeBirthDateQuery('0761015'), '0761015');
  assert.equal(normalizeBirthDateQuery('not-a-date'), null);
});

test('parsePrescriptionFromVisit distinguishes chronic refills, same-course therapy, home care, and self-pay', () => {
  // 1. 健保慢箋 3 次 × 28 天 = 84 天
  const chronic3 = parsePrescriptionFromVisit({
    visitDate: '1151027',
    visitTime: '100000',
    dayQty: 28,
    lcs: '04',
    lldtt: '3',
    lldcn: '1',
    ltype: '',
    lpid: 'A',
    diagnosisCode: 'I10',
    diagnosisName: '本態性高血壓'
  });
  assert.equal(chronic3.isChronicRefill, true);
  assert.equal(chronic3.refillCount, 3);
  assert.equal(chronic3.totalDays, 84);
  assert.equal(chronic3.singleEndDateRoc, '1151124');
  assert.equal(chronic3.endDateRoc, '1160119');

  const refForSchedule = new Date(2026, 10, 30, 12, 0, 0);
  const enrichedChronic3 = enrichPrescriptionStatus(chronic3, refForSchedule);
  assert.equal(enrichedChronic3.refillSchedule.length, 3);
  assert.equal(enrichedChronic3.refillSchedule[2].endDateRoc, '1160119');

  // 2. 同療程（LTYPE='3'、LLDTT='2'、DAYQTY=3）不可誤判為慢箋
  const sameCourse = parsePrescriptionFromVisit({
    visitDate: '1151120',
    visitTime: '090000',
    dayQty: 3,
    lcs: '09',
    lldtt: '2',
    lldcn: '1',
    ltype: '3',
    lpid: 'A',
    diagnosisCode: 'L0390',
    diagnosisName: '蜂窩性組織炎'
  });
  assert.equal(sameCourse.isChronicRefill, false);
  assert.equal(sameCourse.refillCount, 1);
  assert.equal(sameCourse.totalDays, 3);
  assert.equal(sameCourse.endDateRoc, '1151123');

  // 3. 居家醫療（LLDTT='Z'）為單次處方，不乘次數
  const homeCare = parsePrescriptionFromVisit({
    visitDate: '1151120',
    visitTime: '100000',
    dayQty: 28,
    lcs: 'E1',
    lldtt: 'Z',
    lldcn: '1',
    ltype: '',
    lpid: 'A',
    diagnosisCode: 'I110',
    diagnosisName: '心臟衰竭'
  });
  assert.equal(homeCare.isChronicRefill, false);
  assert.equal(homeCare.isHomeCare, true);
  assert.equal(homeCare.totalDays, 28);
  assert.equal(homeCare.endDateRoc, '1151218');

  // 4. 自費長天期 84 天處方
  const selfPay = parsePrescriptionFromVisit({
    visitDate: '1151101',
    visitTime: '110000',
    dayQty: 84,
    lcs: '09',
    lldtt: '',
    lldcn: '',
    ltype: '',
    lpid: '',
    diagnosisCode: 'E663',
    diagnosisName: '體重控制'
  });
  assert.equal(selfPay.isChronicRefill, false);
  assert.equal(selfPay.totalDays, 84);
  assert.equal(selfPay.prescriptionTypeLabel, '自費處方');

  // 5. 狀態分類
  const ref = new Date(2026, 10, 30, 12, 0, 0); // 115/11/30
  assert.equal(enrichPrescriptionStatus(chronic3, ref).status, 'active');
  assert.equal(enrichPrescriptionStatus(sameCourse, ref).status, 'expired');
  const soon = parsePrescriptionFromVisit({
    visitDate: '1151128', visitTime: '090000', dayQty: 5, lcs: '09', lldtt: '', lldcn: '', ltype: '', lpid: 'A', diagnosisCode: 'J069', diagnosisName: '感冒'
  });
  assert.equal(enrichPrescriptionStatus(soon, ref).status, 'expiring_soon');
  const todayDue = parsePrescriptionFromVisit({
    visitDate: '1151127', visitTime: '090000', dayQty: 3, lcs: '09', lldtt: '', lldcn: '', ltype: '', lpid: 'A', diagnosisCode: 'J069', diagnosisName: '感冒'
  });
  assert.equal(enrichPrescriptionStatus(todayDue, ref).status, 'due_today');
});

test('PatientSearchService: end-to-end DBF parsing, Big5 CO01E split-char remark, chronic+acute overlap, and search modes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clinic-monitor-test-'));
  try {
    const co01mPath = path.join(tmpDir, 'CO01M.DBF');
    const co01ePath = path.join(tmpDir, 'CO01E.DBF');
    const co03lPath = path.join(tmpDir, 'CO03L.DBF');

    // 構造跨越 60 bytes 邊界切半一個 Big5 中文字的備註（驗證 Gotcha 28）
    const longRemarkText = 'A'.repeat(59) + '青黴素過敏請勿給藥並注意腎功能';
    const longRemarkBytes = iconv.encode(longRemarkText, 'big5');
    const remarkHead = longRemarkBytes.subarray(0, 60); // 第 60 byte 為「青」的高位元組
    const remarkTail = longRemarkBytes.subarray(60);    // 第 1 byte 為「青」的低位元組

    const co01mFields = [
      { name: 'KCSTMR', length: 7 },
      { name: 'MNAME', length: 10, encoding: 'big5' },
      { name: 'MSEX', length: 1 },
      { name: 'MBIRTHDT', length: 7 },
      { name: 'MTELH', length: 10 },
      { name: 'MPERSONID', length: 10 },
      { name: 'MBEGDT', length: 7 },
      { name: 'MLCASEDATE', length: 7 },
      { name: 'MREC', length: 12 },
      { name: 'MADDR', length: 100, encoding: 'big5' },
      { name: 'MREMARK', length: 60 },
      { name: 'MTELO', length: 10 }
    ];

    writeSyntheticDbf(co01mPath, co01mFields, [
      {
        KCSTMR: '0000042',
        MNAME: '王小明',
        MSEX: '1',
        MBIRTHDT: '0761015',
        MTELH: '0223456789',
        MPERSONID: 'A123456789',
        MBEGDT: '1120801',
        MLCASEDATE: '1151128',
        MREC: '0912345678',
        MADDR: '台北市大安區仁愛路四段100號',
        MREMARK: remarkHead,
        MTELO: ''
      },
      {
        KCSTMR: '0000099',
        MNAME: '林美華',
        MSEX: '0',
        MBIRTHDT: '0650312',
        MTELH: '0988777666',
        MPERSONID: 'B234567890',
        MBEGDT: '1130105',
        MLCASEDATE: '1151125',
        MREC: '',
        MADDR: '新北市板橋區文化路一段50號',
        MREMARK: iconv.encode('一般備註', 'big5'),
        MTELO: ''
      },
      {
        _deleted: true,
        KCSTMR: '0000100',
        MNAME: '已刪除病患',
        MSEX: '1',
        MBIRTHDT: '0700101',
        MTELH: '0900000000',
        MPERSONID: 'C111111111',
        MBEGDT: '1130101',
        MLCASEDATE: '1150101',
        MREC: '',
        MADDR: '',
        MREMARK: Buffer.alloc(0),
        MTELO: ''
      }
    ]);

    writeSyntheticDbf(co01ePath, [
      { name: 'KCSTMR', length: 11 },
      { name: 'MREMARK', length: 250 }
    ], [
      { KCSTMR: '0000042', MREMARK: remarkTail }
    ]);

    const co03lFields = [
      { name: 'KCSTMR', length: 7 },
      { name: 'DATE', length: 7 },
      { name: 'TIME', length: 6 },
      { name: 'LPID', length: 1 },
      { name: 'DAYQTY', length: 2, type: 'N' },
      { name: 'LABNO', length: 9 },
      { name: 'LABDT', length: 40, encoding: 'big5' },
      { name: 'LTYPE', length: 2 },
      { name: 'LCS', length: 2 },
      { name: 'LLDTT', length: 1 },
      { name: 'LLDCN', length: 1 }
    ];

    writeSyntheticDbf(co03lPath, co03lFields, [
      // 王小明：115/10/27 開 28×3=84 天慢箋（結束日 116/01/19）
      { KCSTMR: '0000042', DATE: '1151027', TIME: '093000', LPID: 'A', DAYQTY: '28', LABNO: 'I10', LABDT: '本態性高血壓', LTYPE: '', LCS: '04', LLDTT: '3', LLDCN: '1' },
      // 王小明：115/11/20 中途來看感冒開 3 天藥（結束日 115/11/23）
      { KCSTMR: '0000042', DATE: '1151120', TIME: '150000', LPID: 'A', DAYQTY: '3', LABNO: 'J069', LABDT: '急性上呼吸道感染', LTYPE: '', LCS: '09', LLDTT: '', LLDCN: '' },
      // 王小明：115/11/28 來抽血無開藥（DAYQTY=0）
      { KCSTMR: '0000042', DATE: '1151128', TIME: '083000', LPID: 'A', DAYQTY: '0', LABNO: 'I10', LABDT: '抽血追蹤', LTYPE: '', LCS: '04', LLDTT: '', LLDCN: '' },
      // 已刪除的就診紀錄（應忽略）
      { _deleted: true, KCSTMR: '0000042', DATE: '1151129', TIME: '100000', LPID: 'A', DAYQTY: '90', LABNO: 'I10', LABDT: '刪除', LTYPE: '', LCS: '04', LLDTT: '', LLDCN: '' },
      // 林美華：僅有抽血無開藥
      { KCSTMR: '0000099', DATE: '1151125', TIME: '101000', LPID: '9', DAYQTY: '0', LABNO: 'Z23', LABDT: '疫苗接種', LTYPE: '', LCS: 'D2', LLDTT: '', LLDCN: '' }
    ]);

    const service = new PatientSearchService({
      patientDbfPath: co01mPath,
      patientRemarkDbfPath: co01ePath,
      visitDbfPath: co03lPath,
      statCheckIntervalMs: 0
    });

    const refDate = new Date(2026, 10, 30, 12, 0, 0); // 115/11/30

    // 1. 身分證（小寫）查詢
    const resId = await service.searchPatients('a123456789', { referenceDate: refDate });
    assert.equal(resId.totalMatches, 1);
    const pt = resId.results[0];
    assert.equal(pt.patientId, '0000042');
    assert.equal(pt.name, '王小明');
    assert.equal(pt.gender, '男');
    assert.equal(pt.phone1, '0223456789');
    assert.equal(pt.phone2, '0912345678');
    assert.equal(pt.address, '台北市大安區仁愛路四段100號');
    // 驗證跨 60B 段界之 Big5 備註未出現亂碼字元
    assert.equal(pt.remark, longRemarkText);
    assert.equal(pt.remark.includes('\uFFFD'), false);

    // 驗證最近就診日 vs 最後開藥日 vs 最晚用藥結束日
    assert.equal(pt.lastVisitDateRoc, '1151128');
    assert.equal(pt.lastVisitHasMedication, false);
    assert.equal(pt.medication.hasLongerActivePrescription, true);
    assert.equal(pt.medication.lastMedication.visitDateRoc, '1151120');
    assert.equal(pt.medication.lastMedication.endDateRoc, '1151123');
    assert.equal(pt.medication.latestMedicationEnd.visitDateRoc, '1151027');
    assert.equal(pt.medication.latestMedicationEnd.endDateRoc, '1160119');
    assert.equal(pt.medication.primaryEnd.endDateRoc, '1160119');
    assert.equal(pt.medication.primaryEnd.status, 'active');
    assert.equal(pt.medication.primaryEnd.remainingDays, 50);
    assert.equal(pt.medication.recentPrescriptions.length, 2);

    // 2. 簡短病歷號自動補零查詢
    const resPid = await service.searchPatients('42', { referenceDate: refDate });
    assert.equal(resPid.results[0].patientId, '0000042');

    // 3. 含連字號電話查詢
    const resPhone = await service.searchPatients('0912-345-678', { referenceDate: refDate });
    assert.equal(resPhone.totalMatches, 1);
    assert.equal(resPhone.results[0].patientId, '0000042');

    // 4. 西元生日查詢
    const resBirth = await service.searchPatients('1987-10-15', { referenceDate: refDate });
    assert.equal(resBirth.totalMatches, 1);
    assert.equal(resBirth.results[0].patientId, '0000042');

    // 5. 已刪除病患不會出現
    const resDeleted = await service.searchPatients('C111111111', { referenceDate: refDate });
    assert.equal(resDeleted.totalMatches, 0);

    // 6. 無開藥病患（林美華）
    const resNoMed = await service.searchPatients('林美華', { referenceDate: refDate });
    assert.equal(resNoMed.totalMatches, 1);
    assert.equal(resNoMed.results[0].medication.primaryEnd, null);
    assert.equal(resNoMed.results[0].lastVisitDateRoc, '1151125');

    // 7. 單一病患直接查詢（自動補零）
    const single = await service.getPatientByIdentifier('42', refDate);
    assert.equal(single.idNumber, 'A123456789');

    // 8. 缺少 CO03L.DBF 時應優雅降級，仍可查基本資料
    const fallbackService = new PatientSearchService({
      patientDbfPath: co01mPath,
      patientRemarkDbfPath: path.join(tmpDir, 'MISSING_CO01E.DBF'),
      visitDbfPath: path.join(tmpDir, 'MISSING_CO03L.DBF')
    });
    const fallbackRes = await fallbackService.searchPatients('B234567890', { referenceDate: refDate });
    assert.equal(fallbackRes.totalMatches, 1);
    assert.equal(fallbackRes.results[0].medication.available, false);
    assert.equal(fallbackRes.results[0].medication.primaryEnd, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
