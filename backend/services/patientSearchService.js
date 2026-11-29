/**
 * 藥局病患基本資料與用藥結束日期查詢服務
 *
 * 資料來源（展望 HIS DBF）：
 * - CO01M.DBF：病患基本資料主檔（KCSTMR, MPERSONID, MNAME, MSEX, MBIRTHDT, MTELH, MREC, MTELO, MADDR, MREMARK）
 * - CO01E.DBF：病患備註延伸段（必須與 CO01M.MREMARK raw bytes 串接後一次 Big5 解碼，避免段界切斷中文字）
 * - CO03L.DBF：就診紀錄檔（DATE, TIME, DAYQTY, LCS, LLDTT, LLDCN, LTYPE, LPID, LABNO, LABDT）
 *
 * 最後一次用藥結束日期計算依據（對照展望報表 VST_050.INT / VST_170.INT 與實機 105,104 筆驗證）：
 * - 只計入實際有開藥之就診紀錄（DAYQTY > 0）
 * - 慢性病連續處方箋判斷：LTYPE 為空 且 LLDTT 為 '2' 或 '3' 且 DAYQTY >= 21（排除同療程 LTYPE='3'、預保二階 LTYPE='2' 與居家醫療 LLDTT='Z'）
 * - 總給藥天數：慢箋 = DAYQTY × LLDTT（例：28天 × 3次 = 84天）；一般/自費/居家單次處方 = DAYQTY
 * - 用藥結束日：ADD_DT(DATE, totalDays)（與展望系統 VST_050/VST_170 到期日/下次調劑日慣例一致）
 * - 同時追蹤「最近一次開藥紀錄 (lastMedication)」與「最晚用藥結束紀錄 (latestMedicationEnd)」，
 *   避免病患持有 84 天慢箋期間中途開立 3 天短期藥時誤判用藥已結束。
 */

const fs = require('fs');
const {
  resolveDbfPath,
  forEachDbfRecord,
  readAsciiField,
  readBig5Field,
  readRawFieldBuffer,
  decodeBig5Buffer
} = require('../utils/dbfParser');
const {
  calculateAge,
  formatROCDate,
  formatADDate,
  isValidRocDate,
  addDaysToRoc,
  diffDaysFromToday,
  normalizeBirthDateQuery
} = require('../utils/dateConverter');

const MAX_RECENT_PRESCRIPTIONS = 5;

const IDENTITY_MAP = {
  A: '健保',
  '1': '重大傷病',
  '3': '福保',
  '4': '榮民',
  '9': '其他',
  '': '自費'
};

const CASE_TYPE_MAP = {
  '04': '慢性病',
  '09': '一般門診',
  E1: '慢性病方案',
  D4: '特定治療',
  B7: '一般/特定',
  A3: '預防保健',
  D2: '預防保健'
};

/**
 * 解析單筆 CO03L 就診紀錄的處方天數與慢箋資訊
 */
function parsePrescriptionFromVisit({ visitDate, visitTime, dayQty, lcs, lldtt, lldcn, ltype, lpid, diagnosisCode, diagnosisName }) {
  const isChronicRefill = ltype === '' && (lldtt === '2' || lldtt === '3') && dayQty >= 21;
  const refillCount = isChronicRefill ? parseInt(lldtt, 10) : 1;
  const isHomeCare = lldtt === 'Z';
  const totalDays = dayQty * refillCount;

  const singleEnd = addDaysToRoc(visitDate, dayQty);
  const fullEnd = addDaysToRoc(visitDate, totalDays);
  if (!singleEnd || !fullEnd) {
    return null;
  }

  let prescriptionTypeLabel = '一般處方';
  if (isChronicRefill) {
    prescriptionTypeLabel = `慢箋 ${refillCount} 次`;
  } else if (isHomeCare) {
    prescriptionTypeLabel = '居家醫療';
  } else if (lpid === '') {
    prescriptionTypeLabel = '自費處方';
  } else if (dayQty >= 28) {
    prescriptionTypeLabel = '單次慢病處方';
  }

  const caseTypeLabel = isHomeCare
    ? '居家醫療'
    : (CASE_TYPE_MAP[lcs] || lcs || '');

  return {
    visitDateRoc: visitDate,
    visitDateFormatted: formatROCDate(visitDate),
    visitDateAd: formatADDate(visitDate),
    visitTime,
    dayQty,
    refillCount,
    totalDays,
    isChronicRefill,
    isHomeCare,
    prescriptionTypeLabel,
    singleEndDateRoc: singleEnd.rocDate,
    singleEndDateFormatted: singleEnd.formattedRoc,
    singleEndDateAd: singleEnd.formattedAd,
    endDateRoc: fullEnd.rocDate,
    endDateFormatted: fullEnd.formattedRoc,
    endDateAd: fullEnd.formattedAd,
    caseType: lcs,
    caseTypeLabel,
    identityCode: lpid,
    identityLabel: IDENTITY_MAP[lpid] || '其他',
    diagnosisCode,
    diagnosisName
  };
}

/**
 * 計算慢性病連續處方箋的各次預計用藥區間（於查詢輸出時即時展開，節省常駐記憶體）
 */
function buildRefillSchedule(prescription) {
  if (!prescription || !prescription.isChronicRefill) {
    return [];
  }
  const schedule = [];
  for (let i = 0; i < prescription.refillCount; i++) {
    const segStart = addDaysToRoc(prescription.visitDateRoc, i * prescription.dayQty);
    const segEnd = addDaysToRoc(prescription.visitDateRoc, (i + 1) * prescription.dayQty);
    if (segStart && segEnd) {
      schedule.push({
        refillIndex: i + 1,
        days: prescription.dayQty,
        startDateRoc: segStart.rocDate,
        startDateFormatted: segStart.formattedRoc,
        startDateAd: segStart.formattedAd,
        endDateRoc: segEnd.rocDate,
        endDateFormatted: segEnd.formattedRoc,
        endDateAd: segEnd.formattedAd
      });
    }
  }
  return schedule;
}

/**
 * 依今天日期為處方物件補上剩餘天數、狀態標籤與慢箋領藥區間（查詢時即時計算，不因跨日過期）
 */
function enrichPrescriptionStatus(prescription, referenceDate = new Date()) {
  if (!prescription) return null;
  const remainingDays = diffDaysFromToday(prescription.endDateRoc, referenceDate);
  let status = 'unknown';
  let statusText = '無法判定';

  if (remainingDays !== null) {
    if (remainingDays > 7) {
      status = 'active';
      statusText = `用藥中（尚餘 ${remainingDays} 天）`;
    } else if (remainingDays > 0) {
      status = 'expiring_soon';
      statusText = `即將用完（剩餘 ${remainingDays} 天）`;
    } else if (remainingDays === 0) {
      status = 'due_today';
      statusText = '今日到期';
    } else {
      status = 'expired';
      statusText = `已結束 ${Math.abs(remainingDays)} 天`;
    }
  }

  const singleRemainingDays = prescription.isChronicRefill
    ? diffDaysFromToday(prescription.singleEndDateRoc, referenceDate)
    : remainingDays;

  return {
    ...prescription,
    refillSchedule: buildRefillSchedule(prescription),
    remainingDays,
    singleRemainingDays,
    status,
    statusText
  };
}

function getFileSignature(resolvedPath) {
  if (!resolvedPath) return null;
  try {
    const stat = fs.statSync(resolvedPath);
    return {
      path: resolvedPath,
      signature: `${stat.mtimeMs}:${stat.size}`,
      updatedAt: stat.mtime.toISOString(),
      sizeBytes: stat.size
    };
  } catch {
    return null;
  }
}

function normalizePhone(str) {
  if (!str) return '';
  return str.replace(/[\s\-()]/g, '');
}

class PatientSearchService {
  constructor(options = {}) {
    this.patientDbfPath = options.patientDbfPath;
    this.patientRemarkDbfPath = options.patientRemarkDbfPath;
    this.visitDbfPath = options.visitDbfPath;
    this.statCheckIntervalMs = options.statCheckIntervalMs ?? 2000;

    // 病患索引快取
    this.patientCache = {
      co01mSig: null,
      co01eSig: null,
      co01mUpdatedAt: null,
      co01eUpdatedAt: null,
      patients: [],
      byPatientId: new Map(),
      byIdNumber: new Map()
    };

    // 用藥 / 就診摘要索引快取（來自 CO03L.DBF）
    this.medicationCache = {
      co03lSig: null,
      co03lUpdatedAt: null,
      available: false,
      totalVisitRecords: 0,
      byPatientId: new Map()
    };

    this.lastStatCheckAt = 0;
    this.inflightEnsure = null;
  }

  /**
   * 確保索引已載入且與磁碟上的 DBF 同步（具併發去重與檔案 mtime+size 檢查）
   */
  async ensureIndexFresh(force = false) {
    const now = Date.now();
    if (!force && this.patientCache.patients.length > 0 && (now - this.lastStatCheckAt < this.statCheckIntervalMs)) {
      return;
    }

    if (this.inflightEnsure) {
      return this.inflightEnsure;
    }

    this.inflightEnsure = Promise.resolve().then(() => {
      try {
        this._refreshIfChanged(force);
        this.lastStatCheckAt = Date.now();
      } finally {
        this.inflightEnsure = null;
      }
    });

    return this.inflightEnsure;
  }

  _refreshIfChanged(force) {
    const co01mResolved = resolveDbfPath(this.patientDbfPath);
    const co01eResolved = resolveDbfPath(this.patientRemarkDbfPath);
    const co03lResolved = resolveDbfPath(this.visitDbfPath);

    const co01mInfo = getFileSignature(co01mResolved);
    const co01eInfo = getFileSignature(co01eResolved);
    const co03lInfo = getFileSignature(co03lResolved);

    if (!co01mInfo) {
      throw new Error(`找不到病患主檔 CO01M.DBF（路徑: ${this.patientDbfPath}）`);
    }

    const co01mChanged = force || co01mInfo.signature !== this.patientCache.co01mSig;
    const co01eSig = co01eInfo ? co01eInfo.signature : null;
    const co01eChanged = force || co01eSig !== this.patientCache.co01eSig;

    if (co01mChanged || co01eChanged) {
      this._loadPatients(co01mInfo, co01eInfo);
    }

    const co03lSig = co03lInfo ? co03lInfo.signature : null;
    const co03lChanged = force || co03lSig !== this.medicationCache.co03lSig;
    if (co03lChanged) {
      if (co03lInfo) {
        this._loadMedications(co03lInfo);
      } else {
        this.medicationCache = {
          co03lSig: null,
          co03lUpdatedAt: null,
          available: false,
          totalVisitRecords: 0,
          byPatientId: new Map()
        };
      }
    }
  }

  /**
   * 讀取 CO01E.DBF（備註延伸段）與 CO01M.DBF（病患主檔）
   */
  _loadPatients(co01mInfo, co01eInfo) {
    const startMs = Date.now();

    // 1. 先載入 CO01E 備註延伸段的 raw bytes（依 recno 順序保存）
    const remarkExtByPatient = new Map();
    if (co01eInfo) {
      try {
        forEachDbfRecord(co01eInfo.path, (rec, _idx, fields) => {
          const kc = readAsciiField(rec, fields.KCSTMR);
          if (!kc) return;
          const rawBuf = readRawFieldBuffer(rec, fields.MREMARK);
          if (!remarkExtByPatient.has(kc)) {
            remarkExtByPatient.set(kc, []);
          }
          remarkExtByPatient.get(kc).push(rawBuf);
        }, { chunkRecords: 1024 });
      } catch (err) {
        console.warn('讀取 CO01E.DBF 失敗（將僅使用 CO01M.MREMARK 首段）:', err.message);
      }
    }

    // 2. 載入 CO01M 主檔
    const patients = [];
    const byPatientId = new Map();
    const byIdNumber = new Map();

    forEachDbfRecord(co01mInfo.path, (rec, _idx, fields) => {
      const patientId = readAsciiField(rec, fields.KCSTMR);
      const name = readBig5Field(rec, fields.MNAME);
      const idNumber = readAsciiField(rec, fields.MPERSONID).toUpperCase();

      if (!patientId && !name && !idNumber) {
        return;
      }

      const genderCode = readAsciiField(rec, fields.MSEX);
      const gender = genderCode === '1' ? '男' : genderCode === '0' ? '女' : '';
      const birthDateRoc = readAsciiField(rec, fields.MBIRTHDT);
      const phone1 = readAsciiField(rec, fields.MTELH);
      const phone2 = readAsciiField(rec, fields.MREC);
      const phoneOther = readAsciiField(rec, fields.MTELO);
      const address = readBig5Field(rec, fields.MADDR);
      const firstVisitDateRoc = readAsciiField(rec, fields.MBEGDT);
      const lastCaseDateRoc = readAsciiField(rec, fields.MLCASEDATE);

      // 依 vision-database Gotcha 28：先串接 CO01M.MREMARK (60B) + CO01E.MREMARK (250B×N) raw bytes 再一次 Big5 解碼
      const headRemarkBuf = readRawFieldBuffer(rec, fields.MREMARK);
      const extBuffers = patientId ? remarkExtByPatient.get(patientId) : null;
      const remark = extBuffers && extBuffers.length > 0
        ? decodeBig5Buffer(Buffer.concat([headRemarkBuf, ...extBuffers]))
        : decodeBig5Buffer(headRemarkBuf);

      const patient = {
        patientId,
        idNumber,
        name,
        genderCode,
        gender,
        birthDateRoc,
        birthDateFormatted: isValidRocDate(birthDateRoc) ? formatROCDate(birthDateRoc) : '',
        birthDateAd: formatADDate(birthDateRoc),
        phone1,
        phone2,
        phoneOther,
        address,
        remark,
        firstVisitDateRoc: isValidRocDate(firstVisitDateRoc) ? firstVisitDateRoc : '',
        firstVisitDateFormatted: isValidRocDate(firstVisitDateRoc) ? formatROCDate(firstVisitDateRoc) : '',
        lastCaseDateRoc: isValidRocDate(lastCaseDateRoc) ? lastCaseDateRoc : '',
        lastCaseDateFormatted: isValidRocDate(lastCaseDateRoc) ? formatROCDate(lastCaseDateRoc) : '',
        // 預先正規化搜尋輔助鍵（不輸出到 API）
        _nameLower: name.toLowerCase(),
        _phone1Norm: normalizePhone(phone1),
        _phone2Norm: normalizePhone(phone2),
        _phoneOtherNorm: normalizePhone(phoneOther)
      };

      patients.push(patient);
      if (patientId) byPatientId.set(patientId, patient);
      if (idNumber) byIdNumber.set(idNumber, patient);
    }, { chunkRecords: 2048 });

    this.patientCache = {
      co01mSig: co01mInfo.signature,
      co01eSig: co01eInfo ? co01eInfo.signature : null,
      co01mUpdatedAt: co01mInfo.updatedAt,
      co01eUpdatedAt: co01eInfo ? co01eInfo.updatedAt : null,
      patients,
      byPatientId,
      byIdNumber
    };

    console.log(`✓ 病患索引載入完成: ${patients.length} 筆（耗時 ${Date.now() - startMs}ms）`);
  }

  /**
   * 讀取 CO03L.DBF（分塊串流），為每位病患建立用藥結束日期與近期開藥摘要
   */
  _loadMedications(co03lInfo) {
    const startMs = Date.now();
    const byPatientId = new Map();
    let totalVisitRecords = 0;

    forEachDbfRecord(co03lInfo.path, (rec, _idx, fields) => {
      const patientId = readAsciiField(rec, fields.KCSTMR);
      const visitDate = readAsciiField(rec, fields.DATE);
      if (!patientId || !isValidRocDate(visitDate)) {
        return;
      }

      totalVisitRecords++;
      const visitTime = readAsciiField(rec, fields.TIME) || '000000';
      const dayQty = parseInt(readAsciiField(rec, fields.DAYQTY), 10) || 0;
      const visitSortKey = `${visitDate}${visitTime}`;

      let summary = byPatientId.get(patientId);
      if (!summary) {
        summary = {
          lastVisitSortKey: '',
          lastVisitDateRoc: '',
          lastVisitTime: '',
          lastVisitHasMedication: false,
          lastMedication: null,
          latestMedicationEnd: null,
          recentPrescriptions: []
        };
        byPatientId.set(patientId, summary);
      }

      // 更新最近一次就診（含未開藥之抽血／疫苗／檢查）
      if (visitSortKey > summary.lastVisitSortKey || (visitSortKey === summary.lastVisitSortKey && dayQty > 0)) {
        summary.lastVisitSortKey = visitSortKey;
        summary.lastVisitDateRoc = visitDate;
        summary.lastVisitTime = visitTime;
        summary.lastVisitHasMedication = dayQty > 0;
      }

      if (dayQty <= 0) {
        return;
      }

      const lcs = readAsciiField(rec, fields.LCS);
      const lldtt = readAsciiField(rec, fields.LLDTT);
      const lldcn = readAsciiField(rec, fields.LLDCN);
      const ltype = readAsciiField(rec, fields.LTYPE);
      const lpid = readAsciiField(rec, fields.LPID);
      const diagnosisCode = readAsciiField(rec, fields.LABNO);
      const diagnosisName = readBig5Field(rec, fields.LABDT);

      const rx = parsePrescriptionFromVisit({
        visitDate,
        visitTime,
        dayQty,
        lcs,
        lldtt,
        lldcn,
        ltype,
        lpid,
        diagnosisCode,
        diagnosisName
      });
      if (!rx) return;

      // 1. 更新「最近一次開藥紀錄」（以就診日期為主；同日有多筆時優先結束日較晚者，如健保慢箋勝過同日短期藥）
      if (!summary.lastMedication) {
        summary.lastMedication = rx;
      } else {
        const cur = summary.lastMedication;
        const isNewerDate = rx.visitDateRoc > cur.visitDateRoc;
        const isSameDateBetter = rx.visitDateRoc === cur.visitDateRoc && (
          rx.endDateRoc > cur.endDateRoc ||
          (rx.endDateRoc === cur.endDateRoc && rx.visitTime > cur.visitTime) ||
          (rx.endDateRoc === cur.endDateRoc && rx.visitTime === cur.visitTime && rx.totalDays > cur.totalDays)
        );
        if (isNewerDate || isSameDateBetter) {
          summary.lastMedication = rx;
        }
      }

      // 2. 更新「最晚用藥結束紀錄」（涵蓋慢箋跨 84/90 天期間中途加開短期感冒藥的情境）
      if (!summary.latestMedicationEnd) {
        summary.latestMedicationEnd = rx;
      } else {
        const curEnd = summary.latestMedicationEnd;
        const isLaterEnd = rx.endDateRoc > curEnd.endDateRoc;
        const isSameEndNewer = rx.endDateRoc === curEnd.endDateRoc && (
          rx.visitDateRoc > curEnd.visitDateRoc ||
          (rx.visitDateRoc === curEnd.visitDateRoc && rx.totalDays > curEnd.totalDays)
        );
        if (isLaterEnd || isSameEndNewer) {
          summary.latestMedicationEnd = rx;
        }
      }

      // 3. 維護最近 N 筆開藥紀錄（依 visitDate + visitTime 降冪）
      summary.recentPrescriptions.push(rx);
      if (summary.recentPrescriptions.length > MAX_RECENT_PRESCRIPTIONS * 2) {
        summary.recentPrescriptions.sort((a, b) =>
          `${b.visitDateRoc}${b.visitTime}`.localeCompare(`${a.visitDateRoc}${a.visitTime}`) ||
          b.endDateRoc.localeCompare(a.endDateRoc)
        );
        summary.recentPrescriptions.length = MAX_RECENT_PRESCRIPTIONS;
      }
    }, { chunkRecords: 2048 });

    // 整理每位病患的 recentPrescriptions 最終排序與長度
    for (const summary of byPatientId.values()) {
      summary.recentPrescriptions.sort((a, b) =>
        `${b.visitDateRoc}${b.visitTime}`.localeCompare(`${a.visitDateRoc}${a.visitTime}`) ||
        b.endDateRoc.localeCompare(a.endDateRoc)
      );
      if (summary.recentPrescriptions.length > MAX_RECENT_PRESCRIPTIONS) {
        summary.recentPrescriptions.length = MAX_RECENT_PRESCRIPTIONS;
      }
    }

    this.medicationCache = {
      co03lSig: co03lInfo.signature,
      co03lUpdatedAt: co03lInfo.updatedAt,
      available: true,
      totalVisitRecords,
      byPatientId
    };

    console.log(`✓ 用藥摘要索引載入完成: 掃描 ${totalVisitRecords} 筆就診，涵蓋 ${byPatientId.size} 位病患（耗時 ${Date.now() - startMs}ms）`);
  }

  /**
   * 組合對外輸出的單一病患完整資料（含即時計算之年齡與用藥剩餘天數）
   */
  _formatPatientResponse(patient, referenceDate = new Date()) {
    const medSummary = this.medicationCache.byPatientId.get(patient.patientId) || null;
    const lastMedication = medSummary ? enrichPrescriptionStatus(medSummary.lastMedication, referenceDate) : null;
    const latestMedicationEnd = medSummary ? enrichPrescriptionStatus(medSummary.latestMedicationEnd, referenceDate) : null;

    const hasLongerActivePrescription = Boolean(
      lastMedication &&
      latestMedicationEnd &&
      latestMedicationEnd.endDateRoc > lastMedication.endDateRoc
    );

    const primaryMedicationEnd = hasLongerActivePrescription
      ? latestMedicationEnd
      : lastMedication;

    const recentPrescriptions = medSummary
      ? medSummary.recentPrescriptions.map((rx) => enrichPrescriptionStatus(rx, referenceDate))
      : [];

    const lastVisitDateRoc = medSummary ? medSummary.lastVisitDateRoc : patient.lastCaseDateRoc;

    return {
      patientId: patient.patientId,
      idNumber: patient.idNumber,
      name: patient.name,
      gender: patient.gender,
      birthDateRoc: patient.birthDateRoc,
      birthDateFormatted: patient.birthDateFormatted,
      birthDateAd: patient.birthDateAd,
      age: calculateAge(patient.birthDateRoc),
      phone1: patient.phone1,
      phone2: patient.phone2,
      phoneOther: patient.phoneOther,
      address: patient.address,
      remark: patient.remark,
      firstVisitDateRoc: patient.firstVisitDateRoc,
      firstVisitDateFormatted: patient.firstVisitDateFormatted,
      lastVisitDateRoc: lastVisitDateRoc || '',
      lastVisitDateFormatted: isValidRocDate(lastVisitDateRoc) ? formatROCDate(lastVisitDateRoc) : '',
      lastVisitDateAd: formatADDate(lastVisitDateRoc),
      lastVisitHasMedication: medSummary ? medSummary.lastVisitHasMedication : false,
      medication: {
        available: this.medicationCache.available,
        primaryEnd: primaryMedicationEnd,
        lastMedication,
        latestMedicationEnd,
        hasLongerActivePrescription,
        recentPrescriptions
      }
    };
  }

  /**
   * 查詢病患（支援自動智慧比對或指定欄位比對）
   */
  async searchPatients(rawQuery, options = {}) {
    await this.ensureIndexFresh();

    const query = (rawQuery || '').trim();
    const mode = options.mode || 'auto';
    const limit = Math.min(Math.max(parseInt(options.limit, 10) || 50, 1), 100);
    const referenceDate = options.referenceDate || new Date();

    if (!query) {
      return {
        query: '',
        mode,
        totalMatches: 0,
        truncated: false,
        results: [],
        meta: this.getMetaSnapshot()
      };
    }

    const queryUpper = query.toUpperCase();
    const queryLower = query.toLowerCase();
    const queryPhone = normalizePhone(query);
    const isNumericOnly = /^\d+$/.test(query);
    const paddedPatientId = isNumericOnly && query.length <= 7 ? query.padStart(7, '0') : null;
    const normalizedBirthRoc = normalizeBirthDateQuery(query);

    const matched = [];

    for (const p of this.patientCache.patients) {
      let rank = 999;

      if (mode === 'id') {
        if (p.idNumber === queryUpper) rank = 1;
        else if (p.idNumber.startsWith(queryUpper)) rank = 2;
        else if (p.idNumber.includes(queryUpper)) rank = 3;
      } else if (mode === 'patientId') {
        if (p.patientId === queryUpper || (paddedPatientId && p.patientId === paddedPatientId)) rank = 1;
        else if (p.patientId.startsWith(queryUpper)) rank = 2;
        else if (p.patientId.includes(queryUpper)) rank = 3;
      } else if (mode === 'name') {
        if (p._nameLower === queryLower) rank = 1;
        else if (p._nameLower.startsWith(queryLower)) rank = 2;
        else if (p._nameLower.includes(queryLower)) rank = 3;
      } else if (mode === 'phone') {
        if (queryPhone) {
          if (p._phone1Norm === queryPhone || p._phone2Norm === queryPhone || p._phoneOtherNorm === queryPhone) rank = 1;
          else if (p._phone1Norm.startsWith(queryPhone) || p._phone2Norm.startsWith(queryPhone)) rank = 2;
          else if (p._phone1Norm.includes(queryPhone) || p._phone2Norm.includes(queryPhone) || p._phoneOtherNorm.includes(queryPhone)) rank = 3;
        }
      } else if (mode === 'birthDate') {
        if (normalizedBirthRoc && p.birthDateRoc === normalizedBirthRoc) rank = 1;
        else if (p.birthDateRoc.includes(query.replace(/[-/.]/g, '')) || p.birthDateAd.includes(query)) rank = 2;
      } else {
        // auto 智慧搜尋
        if (p.idNumber && p.idNumber === queryUpper) {
          rank = 1;
        } else if (p.patientId && (p.patientId === queryUpper || (paddedPatientId && p.patientId === paddedPatientId))) {
          rank = 2;
        } else if (p._nameLower === queryLower) {
          rank = 3;
        } else if (normalizedBirthRoc && p.birthDateRoc === normalizedBirthRoc) {
          rank = 4;
        } else if (queryPhone.length >= 6 && (p._phone1Norm === queryPhone || p._phone2Norm === queryPhone)) {
          rank = 5;
        } else if (
          (p.idNumber && p.idNumber.startsWith(queryUpper)) ||
          (p._nameLower && p._nameLower.startsWith(queryLower)) ||
          (queryPhone.length >= 4 && (p._phone1Norm.startsWith(queryPhone) || p._phone2Norm.startsWith(queryPhone)))
        ) {
          rank = 6;
        } else if (
          (p.idNumber && p.idNumber.includes(queryUpper)) ||
          (p._nameLower && p._nameLower.includes(queryLower)) ||
          (p.patientId && p.patientId.includes(queryUpper)) ||
          (queryPhone.length >= 4 && (p._phone1Norm.includes(queryPhone) || p._phone2Norm.includes(queryPhone) || p._phoneOtherNorm.includes(queryPhone)))
        ) {
          rank = 7;
        }
      }

      if (rank < 999) {
        const med = this.medicationCache.byPatientId.get(p.patientId);
        const lastVisitSort = med ? med.lastVisitDateRoc : p.lastCaseDateRoc;
        matched.push({ patient: p, rank, lastVisitSort: lastVisitSort || '' });
      }
    }

    matched.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.lastVisitSort !== b.lastVisitSort) return b.lastVisitSort.localeCompare(a.lastVisitSort);
      return a.patient.patientId.localeCompare(b.patient.patientId);
    });

    const totalMatches = matched.length;
    const sliced = matched.slice(0, limit);
    const results = sliced.map((item) => this._formatPatientResponse(item.patient, referenceDate));

    return {
      query,
      mode,
      totalMatches,
      truncated: totalMatches > limit,
      results,
      meta: this.getMetaSnapshot()
    };
  }

  /**
   * 依病歷號或身分證精準取得單一病患資料
   */
  async getPatientByIdentifier(identifier, referenceDate = new Date()) {
    await this.ensureIndexFresh();
    if (!identifier) return null;

    const key = String(identifier).trim().toUpperCase();
    let patient = this.patientCache.byIdNumber.get(key) || this.patientCache.byPatientId.get(key);
    if (!patient && /^\d{1,7}$/.test(key)) {
      patient = this.patientCache.byPatientId.get(key.padStart(7, '0'));
    }

    return patient ? this._formatPatientResponse(patient, referenceDate) : null;
  }

  /**
   * 取得資料來源狀態摘要（供健康檢查與藥局頁面狀態列使用）
   */
  getMetaSnapshot() {
    return {
      co01mAvailable: Boolean(this.patientCache.co01mSig),
      co01eAvailable: Boolean(this.patientCache.co01eSig),
      co03lAvailable: this.medicationCache.available,
      co01mUpdatedAt: this.patientCache.co01mUpdatedAt,
      co03lUpdatedAt: this.medicationCache.co03lUpdatedAt,
      indexedPatients: this.patientCache.patients.length,
      indexedPatientsWithVisits: this.medicationCache.byPatientId.size,
      totalVisitRecords: this.medicationCache.totalVisitRecords
    };
  }
}

module.exports = {
  PatientSearchService,
  parsePrescriptionFromVisit,
  enrichPrescriptionStatus
};
