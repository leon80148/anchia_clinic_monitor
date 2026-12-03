/**
 * API 模式候診讀取與藥局查詢服務測試（不需掛載 DBF）
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { ApiQueueReader, ApiQueueWatcher, mapQueueRowToPatient } = require('../services/apiQueueReader');
const { ApiPatientSearchService, summarizePatientVisits } = require('../services/apiPatientSearchService');

test('mapQueueRowToPatient maps anchia-api co05t row to clinic-monitor shape', () => {
  const mapped = mapQueueRowToPatient({
    kcstmr: '0000123',
    tartime: '005',
    tname: '測試病患',
    tbirthdt: '0761015',
    tidno: 'a123456789',
    lm: 'A',
    tsts: '1',
    tsec: 'S',
    tbegtime: '091500',
    tendtime: '',
    tdate: '1151204',
    troom: '0900'
  });

  assert.equal(mapped.patientId, '0000123');
  assert.equal(mapped.queueNumber, '005');
  assert.equal(mapped.idNumber, 'A123456789');
  assert.equal(mapped.identity, '健保');
  assert.equal(mapped.status, 'I');
  assert.equal(mapped.session, '早');
  assert.equal(mapped.beginTime, '091500');
  assert.equal(mapped.visitDate, '1151204');
  assert.equal(mapped.visitTime, '0900');
  assert.equal(mapped._rawStatus, '1');
});

test('ApiQueueReader sends X-API-Key and caches responses', async () => {
  let calls = 0;
  let capturedHeaders = null;
  const mockFetch = async (_url, opts) => {
    calls += 1;
    capturedHeaders = opts.headers;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        date: '1151204',
        count: 1,
        syncedAt: '2026-12-04T01:00:00.000Z',
        timestamp: '2026-12-04T01:00:05.000Z',
        data: [
          { kcstmr: '0000001', tartime: '001', tname: '王測試', tbirthdt: '0700101', tidno: 'B123456789', lm: 'A', tsts: 'A', tsec: 'T', tdate: '1151204' }
        ]
      })
    };
  };

  const reader = new ApiQueueReader({
    apiBaseUrl: 'http://anchia-api:5367',
    apiKey: 'secret-test-key',
    fetchImpl: mockFetch,
    cacheDuration: 5000
  });

  const first = await reader.getData();
  const second = await reader.getData();
  assert.equal(calls, 1);
  assert.equal(capturedHeaders['X-API-Key'], 'secret-test-key');
  assert.equal(first.patients.length, 1);
  assert.equal(second.patients[0].session, '午');
});

test('ApiQueueWatcher only emits fileChanged when queue signature changes', async () => {
  let payloadRows = [{ kcstmr: '0000001', tartime: '001', tname: '甲', tsts: 'A' }];
  const reader = new ApiQueueReader({
    apiBaseUrl: 'http://anchia-api:5367',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: payloadRows })
    })
  });

  const watcher = new ApiQueueWatcher(reader, { interval: 60000 });
  const events = [];
  watcher.on('fileChanged', (meta) => events.push(meta));

  await watcher._poll(true);
  await watcher._poll(false); // same payload -> should NOT emit
  payloadRows = [{ kcstmr: '0000001', tartime: '001', tname: '甲', tsts: '1' }];
  await watcher._poll(false); // status changed -> should emit

  assert.equal(events.length, 2);
  assert.equal(events[0].preserveCache, true);
  watcher.stop();
});

test('ApiPatientSearchService computes chronic refill end date and preserves longer active prescription', async () => {
  const refDate = new Date(2026, 10, 30, 12, 0, 0); // 115/11/30
  const mockFetch = async (url) => {
    assert.ok(url.includes('/api/clinic/pharmacy/search?'));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        query: '測試',
        mode: 'auto',
        totalMatches: 1,
        truncated: false,
        patients: [
          {
            kcstmr: '0000042',
            mpersonid: 'A123456789',
            mname: '林測試',
            msex: '1',
            mbirthdt: '0650510',
            mtelh: '02-12345678',
            mrec: '0912345678',
            mtelo: '',
            maddr: '台北市測試路1號',
            mremark: '完整備註測試',
            mbegdt: '1100101',
            mlcasedate: '1151120'
          }
        ],
        visitsByPatient: {
          '0000042': [
            { kcstmr: '0000042', date: '1151120', time: '093000', dayqty: 3, lcs: '09', lldtt: '', lldcn: '', ltype: '', lpid: 'A', labno: 'J00', labdt: '急性鼻咽炎' },
            { kcstmr: '0000042', date: '1151027', time: '100000', dayqty: 28, lcs: '04', lldtt: '3', lldcn: '1', ltype: '', lpid: 'A', labno: 'I10', labdt: '本態性高血壓' }
          ]
        },
        meta: {
          source: 'anchia-api',
          co01mAvailable: true,
          co01eAvailable: true,
          co03lAvailable: true,
          co01mUpdatedAt: '2026-11-30T01:00:00.000Z',
          co03lUpdatedAt: '2026-11-30T01:00:00.000Z',
          indexedPatients: 12705,
          indexedPatientsWithVisits: 7280,
          totalVisitRecords: 42023
        }
      })
    };
  };

  const svc = new ApiPatientSearchService({
    apiBaseUrl: 'http://anchia-api:5367',
    apiKey: 'secret-test-key',
    fetchImpl: mockFetch
  });

  const res = await svc.searchPatients('測試', { mode: 'auto', referenceDate: refDate });
  assert.equal(res.totalMatches, 1);
  assert.equal(res.results.length, 1);

  const p = res.results[0];
  assert.equal(p.patientId, '0000042');
  assert.equal(p.phone2, '0912345678');
  assert.equal(p.medication.hasLongerActivePrescription, true);
  assert.equal(p.medication.lastMedication.totalDays, 3);
  assert.equal(p.medication.latestMedicationEnd.totalDays, 84);
  assert.equal(p.medication.primaryEnd.endDateRoc, '1160119');
  assert.equal(p.medication.primaryEnd.status, 'active');
  assert.equal(res.meta.source, 'anchia-api');
});

test('summarizePatientVisits returns null for empty visits', () => {
  assert.equal(summarizePatientVisits([]), null);
});
