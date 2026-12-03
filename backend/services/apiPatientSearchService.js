/**
 * API 藥局病患查詢服務（取代直接讀取 CO01M / CO01E / CO03L DBF）
 * 透過內部網路呼叫 anchia-api 的 /api/clinic/pharmacy/* 端點，
 * 並沿用既有的 parsePrescriptionFromVisit / enrichPrescriptionStatus 處方與慢箋計算規則，
 * 對前端維持 100% 相同的回應結構。
 */

const {
  calculateAge,
  formatROCDate,
  formatADDate,
  isValidRocDate,
  normalizeBirthDateQuery
} = require('../utils/dateConverter');
const {
  parsePrescriptionFromVisit,
  enrichPrescriptionStatus
} = require('./patientSearchService');

const MAX_RECENT_PRESCRIPTIONS = 5;

function normalizePhone(str) {
  if (!str) return '';
  return String(str).replace(/[\s\-()]/g, '');
}

/**
 * 將單一病患的 co03l 就診陣列整理為用藥摘要（與 DBF 版邏輯完全一致）
 */
function summarizePatientVisits(visits = []) {
  if (!Array.isArray(visits) || visits.length === 0) {
    return null;
  }

  const summary = {
    lastVisitSortKey: '',
    lastVisitDateRoc: '',
    lastVisitTime: '',
    lastVisitHasMedication: false,
    lastMedication: null,
    latestMedicationEnd: null,
    recentPrescriptions: []
  };

  for (const row of visits) {
    const visitDate = (row.date || '').trim();
    if (!isValidRocDate(visitDate)) continue;

    const visitTime = (row.time || '').trim() || '000000';
    const dayQty = Number(row.dayqty) || 0;
    const visitSortKey = `${visitDate}${visitTime}`;

    if (visitSortKey > summary.lastVisitSortKey || (visitSortKey === summary.lastVisitSortKey && dayQty > 0)) {
      summary.lastVisitSortKey = visitSortKey;
      summary.lastVisitDateRoc = visitDate;
      summary.lastVisitTime = visitTime;
      summary.lastVisitHasMedication = dayQty > 0;
    }

    if (dayQty <= 0) continue;

    const rx = parsePrescriptionFromVisit({
      visitDate,
      visitTime,
      dayQty,
      lcs: (row.lcs || '').trim(),
      lldtt: (row.lldtt || '').trim(),
      lldcn: (row.lldcn || '').trim(),
      ltype: (row.ltype || '').trim(),
      lpid: (row.lpid || '').trim(),
      diagnosisCode: (row.labno || '').trim(),
      diagnosisName: (row.labdt || '').trim()
    });
    if (!rx) continue;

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

    summary.recentPrescriptions.push(rx);
  }

  summary.recentPrescriptions.sort((a, b) =>
    `${b.visitDateRoc}${b.visitTime}`.localeCompare(`${a.visitDateRoc}${a.visitTime}`) ||
    b.endDateRoc.localeCompare(a.endDateRoc)
  );
  if (summary.recentPrescriptions.length > MAX_RECENT_PRESCRIPTIONS) {
    summary.recentPrescriptions.length = MAX_RECENT_PRESCRIPTIONS;
  }

  return summary;
}

function normalizePatientRecord(raw) {
  const genderCode = (raw.msex || '').trim();
  const gender = genderCode === '1' ? '男' : genderCode === '0' ? '女' : '';
  const birthDateRoc = (raw.mbirthdt || '').trim();
  const firstVisitDateRoc = (raw.mbegdt || '').trim();
  const lastCaseDateRoc = (raw.mlcasedate || '').trim();
  const name = (raw.mname || '').trim();
  const phone1 = (raw.mtelh || '').trim();
  const phone2 = (raw.mrec || '').trim();
  const phoneOther = (raw.mtelo || '').trim();

  return {
    patientId: (raw.kcstmr || '').trim(),
    idNumber: (raw.mpersonid || '').trim().toUpperCase(),
    name,
    genderCode,
    gender,
    birthDateRoc,
    birthDateFormatted: isValidRocDate(birthDateRoc) ? formatROCDate(birthDateRoc) : '',
    birthDateAd: formatADDate(birthDateRoc),
    phone1,
    phone2,
    phoneOther,
    address: (raw.maddr || '').trim(),
    remark: (raw.mremark || '').trim(),
    firstVisitDateRoc: isValidRocDate(firstVisitDateRoc) ? firstVisitDateRoc : '',
    firstVisitDateFormatted: isValidRocDate(firstVisitDateRoc) ? formatROCDate(firstVisitDateRoc) : '',
    lastCaseDateRoc: isValidRocDate(lastCaseDateRoc) ? lastCaseDateRoc : '',
    lastCaseDateFormatted: isValidRocDate(lastCaseDateRoc) ? formatROCDate(lastCaseDateRoc) : '',
    _nameLower: name.toLowerCase(),
    _phone1Norm: normalizePhone(phone1),
    _phone2Norm: normalizePhone(phone2),
    _phoneOtherNorm: normalizePhone(phoneOther)
  };
}

function computeSearchRank(p, { mode, query, queryUpper, queryLower, queryPhone, paddedPatientId, normalizedBirthRoc }) {
  if (mode === 'id') {
    if (p.idNumber === queryUpper) return 1;
    if (p.idNumber.startsWith(queryUpper)) return 2;
    if (p.idNumber.includes(queryUpper)) return 3;
    return 999;
  }
  if (mode === 'patientId') {
    if (p.patientId === queryUpper || (paddedPatientId && p.patientId === paddedPatientId)) return 1;
    if (p.patientId.startsWith(queryUpper)) return 2;
    if (p.patientId.includes(queryUpper)) return 3;
    return 999;
  }
  if (mode === 'name') {
    if (p._nameLower === queryLower) return 1;
    if (p._nameLower.startsWith(queryLower)) return 2;
    if (p._nameLower.includes(queryLower)) return 3;
    return 999;
  }
  if (mode === 'phone') {
    if (!queryPhone) return 999;
    if (p._phone1Norm === queryPhone || p._phone2Norm === queryPhone || p._phoneOtherNorm === queryPhone) return 1;
    if (p._phone1Norm.startsWith(queryPhone) || p._phone2Norm.startsWith(queryPhone)) return 2;
    if (p._phone1Norm.includes(queryPhone) || p._phone2Norm.includes(queryPhone) || p._phoneOtherNorm.includes(queryPhone)) return 3;
    return 999;
  }
  if (mode === 'birthDate') {
    if (normalizedBirthRoc && p.birthDateRoc === normalizedBirthRoc) return 1;
    if (p.birthDateRoc.includes(query.replace(/[-/.]/g, '')) || p.birthDateAd.includes(query)) return 2;
    return 999;
  }

  // auto 智慧搜尋
  if (p.idNumber && p.idNumber === queryUpper) return 1;
  if (p.patientId && (p.patientId === queryUpper || (paddedPatientId && p.patientId === paddedPatientId))) return 2;
  if (p._nameLower === queryLower) return 3;
  if (normalizedBirthRoc && p.birthDateRoc === normalizedBirthRoc) return 4;
  if (queryPhone.length >= 6 && (p._phone1Norm === queryPhone || p._phone2Norm === queryPhone)) return 5;
  if (
    (p.idNumber && p.idNumber.startsWith(queryUpper)) ||
    (p._nameLower && p._nameLower.startsWith(queryLower)) ||
    (queryPhone.length >= 4 && (p._phone1Norm.startsWith(queryPhone) || p._phone2Norm.startsWith(queryPhone)))
  ) {
    return 6;
  }
  if (
    (p.idNumber && p.idNumber.includes(queryUpper)) ||
    (p._nameLower && p._nameLower.includes(queryLower)) ||
    (p.patientId && p.patientId.includes(queryUpper)) ||
    (queryPhone.length >= 4 && (p._phone1Norm.includes(queryPhone) || p._phone2Norm.includes(queryPhone) || p._phoneOtherNorm.includes(queryPhone)))
  ) {
    return 7;
  }
  return 999;
}

class ApiPatientSearchService {
  constructor(options = {}) {
    this.apiBaseUrl = String(options.apiBaseUrl || 'http://anchia-api:5367').replace(/\/+$/, '');
    this.apiKey = options.apiKey || '';
    this.timeoutMs = options.timeoutMs || 10000;
    this.fetchImpl = options.fetchImpl || global.fetch;
    this.lastMeta = {
      source: 'anchia-api',
      co01mAvailable: false,
      co01eAvailable: false,
      co03lAvailable: false,
      co01mUpdatedAt: null,
      co03lUpdatedAt: null,
      indexedPatients: 0,
      indexedPatientsWithVisits: 0,
      totalVisitRecords: 0
    };
  }

  async _requestJson(pathname) {
    const url = `${this.apiBaseUrl}${pathname}`;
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
      const payload = await response.json().catch(() => null);
      return { status: response.status, ok: response.ok, payload };
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureIndexFresh() {
    const { ok, status, payload } = await this._requestJson('/api/clinic/pharmacy/meta');
    if (!ok || !payload || payload.success === false) {
      throw new Error((payload && payload.error) || `anchia-api 回傳 HTTP ${status}`);
    }
    if (payload.meta) {
      this.lastMeta = payload.meta;
    }
    return this.lastMeta;
  }

  _formatPatientResponse(patient, medSummary, co03lAvailable, referenceDate = new Date()) {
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

    const lastVisitDateRoc = (medSummary && medSummary.lastVisitDateRoc) || patient.lastCaseDateRoc;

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
        available: Boolean(co03lAvailable),
        primaryEnd: primaryMedicationEnd,
        lastMedication,
        latestMedicationEnd,
        hasLongerActivePrescription,
        recentPrescriptions
      }
    };
  }

  async searchPatients(rawQuery, options = {}) {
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

    const params = new URLSearchParams({
      q: query,
      mode,
      limit: String(limit)
    });

    const { ok, status, payload } = await this._requestJson(`/api/clinic/pharmacy/search?${params.toString()}`);
    if (!ok || !payload || payload.success === false) {
      throw new Error((payload && payload.error) || `anchia-api 搜尋失敗 (HTTP ${status})`);
    }

    if (payload.meta) {
      this.lastMeta = payload.meta;
    }

    const rawPatients = Array.isArray(payload.patients) ? payload.patients : [];
    const visitsByPatient = payload.visitsByPatient || {};
    const co03lAvailable = this.lastMeta.co03lAvailable !== false;

    const queryUpper = query.toUpperCase();
    const queryLower = query.toLowerCase();
    const queryPhone = normalizePhone(query);
    const isNumericOnly = /^\d+$/.test(query);
    const paddedPatientId = isNumericOnly && query.length <= 7 ? query.padStart(7, '0') : null;
    const normalizedBirthRoc = normalizeBirthDateQuery(query);

    const ranked = rawPatients.map((raw) => {
      const patient = normalizePatientRecord(raw);
      const medSummary = summarizePatientVisits(visitsByPatient[patient.patientId] || []);
      const rank = computeSearchRank(patient, {
        mode,
        query,
        queryUpper,
        queryLower,
        queryPhone,
        paddedPatientId,
        normalizedBirthRoc
      });
      const lastVisitSort = (medSummary && medSummary.lastVisitDateRoc) || patient.lastCaseDateRoc || '';
      return { patient, medSummary, rank, lastVisitSort };
    });

    ranked.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.lastVisitSort !== b.lastVisitSort) return b.lastVisitSort.localeCompare(a.lastVisitSort);
      return a.patient.patientId.localeCompare(b.patient.patientId);
    });

    const totalMatches = Number.isFinite(payload.totalMatches) ? payload.totalMatches : ranked.length;
    const sliced = ranked.slice(0, limit);
    const results = sliced.map((item) =>
      this._formatPatientResponse(item.patient, item.medSummary, co03lAvailable, referenceDate)
    );

    return {
      query,
      mode,
      totalMatches,
      truncated: Boolean(payload.truncated) || totalMatches > limit,
      results,
      meta: this.getMetaSnapshot()
    };
  }

  async getPatientByIdentifier(identifier, referenceDate = new Date()) {
    if (!identifier) return null;

    const { ok, status, payload } = await this._requestJson(
      `/api/clinic/pharmacy/patient/${encodeURIComponent(String(identifier).trim())}`
    );

    if (status === 404) {
      return null;
    }

    if (!ok || !payload || payload.success === false || !payload.patient) {
      throw new Error((payload && payload.error) || `anchia-api 查詢失敗 (HTTP ${status})`);
    }

    if (payload.meta) {
      this.lastMeta = payload.meta;
    }

    const patient = normalizePatientRecord(payload.patient);
    const medSummary = summarizePatientVisits(payload.visits || []);
    return this._formatPatientResponse(patient, medSummary, this.lastMeta.co03lAvailable !== false, referenceDate);
  }

  getMetaSnapshot() {
    return { ...this.lastMeta };
  }
}

module.exports = {
  ApiPatientSearchService,
  summarizePatientVisits
};
