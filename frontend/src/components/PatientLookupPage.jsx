/**
 * 藥局病患基本資料與最後一次用藥結束日期查詢頁面
 * 參考 DS_search_ID 操作習慣，並延伸支援多欄位搜尋、區網共用、慢箋與最後用藥結束日期註記
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  Card,
  Input,
  Button,
  Select,
  Space,
  Row,
  Col,
  Descriptions,
  Tag,
  Table,
  Alert,
  Typography,
  Empty,
  Spin,
  Segmented,
  Tooltip,
  Divider,
  message
} from 'antd';
import {
  SearchOutlined,
  ClearOutlined,
  CopyOutlined,
  MedicineBoxOutlined,
  UserOutlined,
  CalendarOutlined,
  ClockCircleOutlined,
  WarningOutlined,
  CheckCircleOutlined,
  InfoCircleOutlined,
  DatabaseOutlined,
  HistoryOutlined,
  ReloadOutlined
} from '@ant-design/icons';
import { searchPatients, fetchPatientMeta } from '../services/patientApi';

const { Title, Text } = Typography;

const SEARCH_MODES = [
  { value: 'auto', label: '智慧搜尋（全部欄位）' },
  { value: 'id', label: '身分證字號' },
  { value: 'name', label: '姓名' },
  { value: 'patientId', label: '診所病歷號' },
  { value: 'phone', label: '電話' },
  { value: 'birthDate', label: '生日（民國/西元）' }
];

const FONT_SIZE_OPTIONS = [
  { label: '標準', value: 'normal' },
  { label: '大字', value: 'large' },
  { label: '特大', value: 'xlarge' }
];

const STATUS_STYLE_MAP = {
  active: { color: 'success', borderColor: '#52c41a', bgColor: '#f6ffed', icon: <CheckCircleOutlined /> },
  expiring_soon: { color: 'warning', borderColor: '#faad14', bgColor: '#fffbe6', icon: <ClockCircleOutlined /> },
  due_today: { color: 'error', borderColor: '#ff4d4f', bgColor: '#fff2f0', icon: <WarningOutlined /> },
  expired: { color: 'default', borderColor: '#d9d9d9', bgColor: '#fafafa', icon: <CalendarOutlined /> },
  unknown: { color: 'default', borderColor: '#d9d9d9', bgColor: '#fafafa', icon: <InfoCircleOutlined /> }
};

function formatDateTimeTW(isoStr) {
  if (!isoStr) return '-';
  try {
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return isoStr;
    return d.toLocaleString('zh-TW', {
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return isoStr;
  }
}

function buildCopyText(patient) {
  const birthDisplay = patient.birthDateFormatted
    ? `${patient.birthDateFormatted}${patient.birthDateAd ? ` (${patient.birthDateAd})` : ''}${patient.age !== null && patient.age !== undefined ? ` / ${patient.age}歲` : ''}`
    : '-';

  const lines = [
    `診所病歷號: ${patient.patientId || '-'}`,
    `身分證: ${patient.idNumber || '-'}`,
    `姓名: ${patient.name || '-'}${patient.gender ? ` (${patient.gender})` : ''}`,
    `生日: ${birthDisplay}`,
    `電話1: ${patient.phone1 || '-'}`,
    `電話2: ${patient.phone2 || '-'}`,
    `住址: ${patient.address || '-'}`
  ];

  const primary = patient.medication?.primaryEnd;
  if (primary) {
    const rxDesc = primary.isChronicRefill
      ? `${primary.dayQty}天 × ${primary.refillCount}次慢箋 (共${primary.totalDays}天)`
      : `${primary.totalDays}天 (${primary.prescriptionTypeLabel})`;
    lines.push(
      `最後用藥結束日: ${primary.endDateFormatted} (${primary.endDateAd}) [${primary.statusText}]`,
      `對應開藥日: ${primary.visitDateFormatted} (${primary.visitDateAd}) / ${rxDesc}`
    );
  } else if (patient.medication?.available) {
    lines.push('最後用藥結束日: 查無本院開藥紀錄');
  }

  return lines.join('\n');
}

async function copyTextToClipboard(text, successMsg) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      // 區網 HTTP 環境下使用相容備援方案
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      if (!copied) {
        throw new Error('copy command failed');
      }
    }
    message.success(successMsg || '已複製到剪貼簿');
  } catch {
    message.warning('無法自動複製，請手動選取文字複製');
  }
}

function renderMedicationBadge(rx) {
  if (!rx) {
    return <Tag color="default">無開藥紀錄</Tag>;
  }
  const style = STATUS_STYLE_MAP[rx.status] || STATUS_STYLE_MAP.unknown;
  return (
    <Space size={4} wrap>
      <Tag color={style.color} icon={style.icon}>
        {rx.endDateFormatted}
      </Tag>
      <Text type="secondary" style={{ fontSize: '0.85em' }}>
        {rx.statusText}
      </Text>
    </Space>
  );
}

function PatientLookupPage() {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState('auto');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [hasSearched, setHasSearched] = useState(false);
  const [searchResult, setSearchResult] = useState(null);
  const [selectedPatient, setSelectedPatient] = useState(null);
  const [meta, setMeta] = useState(null);
  const [metaLoading, setMetaLoading] = useState(false);
  const [recentLookups, setRecentLookups] = useState([]);
  const [fontScale, setFontScale] = useState(() => {
    try {
      const saved = localStorage.getItem('pharmacyFontSize');
      return ['normal', 'large', 'xlarge'].includes(saved) ? saved : 'large';
    } catch {
      return 'large';
    }
  });

  const inputRef = useRef(null);
  const abortRef = useRef(null);

  const loadMeta = useCallback(async () => {
    setMetaLoading(true);
    try {
      const data = await fetchPatientMeta();
      setMeta(data.meta);
    } catch (err) {
      setError(`無法連線至病患資料庫：${err.message}`);
    } finally {
      setMetaLoading(false);
    }
  }, []);

  useEffect(() => {
    loadMeta();
    // 進入頁面自動聚焦輸入框，方便藥局直接輸入或掃描身分證
    const timer = setTimeout(() => {
      inputRef.current?.focus();
    }, 50);
    return () => {
      clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [loadMeta]);

  const handleFontScaleChange = (value) => {
    setFontScale(value);
    try {
      localStorage.setItem('pharmacyFontSize', value);
    } catch {
      // ignore storage errors
    }
  };

  const pushRecentLookup = useCallback((patient) => {
    if (!patient || !patient.patientId) return;
    setRecentLookups((prev) => {
      const filtered = prev.filter((item) => item.patientId !== patient.patientId);
      return [
        {
          patientId: patient.patientId,
          idNumber: patient.idNumber,
          name: patient.name
        },
        ...filtered
      ].slice(0, 6);
    });
  }, []);

  const executeSearch = useCallback(async (searchText, searchMode = mode) => {
    const trimmed = (searchText || '').trim();
    if (!trimmed) {
      setError('請先輸入身分證字號、姓名、病歷號、電話或生日');
      inputRef.current?.focus();
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    setHasSearched(true);

    try {
      const data = await searchPatients({
        q: trimmed,
        mode: searchMode,
        limit: 50,
        signal: controller.signal
      });
      setSearchResult(data);
      if (data.meta) {
        setMeta(data.meta);
      }

      if (data.results && data.results.length === 1) {
        setSelectedPatient(data.results[0]);
        pushRecentLookup(data.results[0]);
      } else if (
        data.results &&
        data.results.length > 1 &&
        (data.results[0].idNumber === trimmed.toUpperCase() ||
          data.results[0].patientId === trimmed.padStart(7, '0'))
      ) {
        setSelectedPatient(data.results[0]);
        pushRecentLookup(data.results[0]);
      } else {
        setSelectedPatient(null);
      }
    } catch (err) {
      if (err.name === 'AbortError') return;
      setError(err.message || '查詢失敗，請稍後再試');
      setSearchResult(null);
      setSelectedPatient(null);
    } finally {
      setLoading(false);
    }
  }, [mode, pushRecentLookup]);

  const handleClear = useCallback(() => {
    abortRef.current?.abort();
    setQuery('');
    setError(null);
    setHasSearched(false);
    setSearchResult(null);
    setSelectedPatient(null);
    setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
  }, []);

  // 全域 Esc 快捷鍵清除並重新聚焦（藥局連續查多筆病患時超順手）
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        handleClear();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClear]);

  const handleSelectRow = (patient) => {
    setSelectedPatient(patient);
    pushRecentLookup(patient);
  };

  const handleQuickLookup = (item) => {
    const qVal = item.idNumber || item.patientId;
    setQuery(qVal);
    setMode('auto');
    executeSearch(qVal, 'auto');
  };

  const resultListColumns = [
    {
      title: '病歷號',
      dataIndex: 'patientId',
      key: 'patientId',
      width: 105,
      render: (val) => <Text code>{val || '-'}</Text>
    },
    {
      title: '姓名',
      dataIndex: 'name',
      key: 'name',
      width: 110,
      render: (val, rec) => (
        <Space size={4}>
          <Text strong>{val || '-'}</Text>
          {rec.gender && <Tag color={rec.gender === '男' ? 'blue' : 'magenta'}>{rec.gender}</Tag>}
        </Space>
      )
    },
    {
      title: '身分證字號',
      dataIndex: 'idNumber',
      key: 'idNumber',
      width: 130,
      render: (val) => <Text copyable={Boolean(val)}>{val || '-'}</Text>
    },
    {
      title: '生日 / 年齡',
      key: 'birthDate',
      width: 160,
      render: (_, rec) => (
        <span>
          {rec.birthDateFormatted || '-'}
          {rec.age !== null && rec.age !== undefined ? ` (${rec.age}歲)` : ''}
        </span>
      )
    },
    {
      title: '電話',
      key: 'phones',
      width: 150,
      render: (_, rec) => (
        <div>
          {rec.phone1 && <div>{rec.phone1}</div>}
          {rec.phone2 && rec.phone2 !== rec.phone1 && (
            <div style={{ color: '#595959' }}>{rec.phone2}</div>
          )}
          {!rec.phone1 && !rec.phone2 && '-'}
        </div>
      )
    },
    {
      title: '最後用藥結束日',
      key: 'medEnd',
      width: 220,
      render: (_, rec) => renderMedicationBadge(rec.medication?.primaryEnd)
    },
    {
      title: '操作',
      key: 'action',
      width: 90,
      align: 'center',
      render: (_, rec) => (
        <Button
          type={selectedPatient?.patientId === rec.patientId ? 'primary' : 'link'}
          size="small"
          onClick={(e) => {
            e.stopPropagation();
            handleSelectRow(rec);
          }}
        >
          詳情
        </Button>
      )
    }
  ];

  const recentRxColumns = [
    {
      title: '開藥日期',
      key: 'visitDate',
      width: 155,
      render: (_, rx) => (
        <div>
          <Text strong>{rx.visitDateFormatted}</Text>
          <div style={{ fontSize: '12px', color: '#8c8c8c' }}>{rx.visitDateAd}</div>
        </div>
      )
    },
    {
      title: '處方類型 / 天數',
      key: 'days',
      width: 190,
      render: (_, rx) => (
        <Space direction="vertical" size={2}>
          <Space size={4} wrap>
            <Tag color={rx.isChronicRefill ? 'purple' : rx.identityCode === '' ? 'gold' : 'blue'}>
              {rx.prescriptionTypeLabel}
            </Tag>
            <Tag>{rx.identityLabel}</Tag>
          </Space>
          <Text>
            {rx.isChronicRefill
              ? `${rx.dayQty} 天 × ${rx.refillCount} 次 = 共 ${rx.totalDays} 天`
              : `${rx.totalDays} 天`}
          </Text>
        </Space>
      )
    },
    {
      title: '用藥結束日',
      key: 'endDate',
      width: 195,
      render: (_, rx) => (
        <div>
          {renderMedicationBadge(rx)}
          <div style={{ fontSize: '12px', color: '#8c8c8c' }}>西元 {rx.endDateAd}</div>
        </div>
      )
    },
    {
      title: '主診斷',
      key: 'diagnosis',
      render: (_, rx) => (
        <span>
          {rx.diagnosisCode ? <Tag>{rx.diagnosisCode}</Tag> : null}
          {rx.diagnosisName || '-'}
        </span>
      )
    }
  ];

  const renderMedicationCard = (patient) => {
    const med = patient.medication;

    if (!med || !med.available) {
      return (
        <Alert
          type="warning"
          showIcon
          message="無法讀取就診紀錄檔（CO03L.DBF）"
          description="目前僅能顯示病患基本資料，請確認伺服器資料目錄是否包含 CO03L.DBF。"
        />
      );
    }

    const primary = med.primaryEnd;
    const lastMed = med.lastMedication;
    const hasLonger = med.hasLongerActivePrescription;
    const hasNewerNonMedVisit = Boolean(
      patient.lastVisitDateRoc &&
      (!lastMed || patient.lastVisitDateRoc > lastMed.visitDateRoc)
    );

    if (!primary) {
      return (
        <Card
          className="pharmacy-med-card"
          style={{ borderColor: '#d9d9d9', backgroundColor: '#fafafa' }}
        >
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <Space>
              <MedicineBoxOutlined style={{ fontSize: 20, color: '#8c8c8c' }} />
              <Title level={4} style={{ margin: 0 }}>
                最後一次用藥結束日期：查無本院開藥紀錄
              </Title>
            </Space>
            {patient.lastVisitDateFormatted && (
              <Text type="secondary">
                最近一次就診日期：{patient.lastVisitDateFormatted}（{patient.lastVisitDateAd}，未開立處方用藥）
              </Text>
            )}
          </Space>
        </Card>
      );
    }

    const style = STATUS_STYLE_MAP[primary.status] || STATUS_STYLE_MAP.unknown;

    return (
      <Card
        className="pharmacy-med-card"
        style={{
          borderWidth: 2,
          borderColor: style.borderColor,
          backgroundColor: style.bgColor
        }}
      >
        <Row gutter={[16, 12]} align="middle">
          <Col xs={24} md={12}>
            <Space direction="vertical" size={4}>
              <Text type="secondary" strong>
                <MedicineBoxOutlined />{' '}
                {hasLonger ? '最晚用藥結束日期（含進行中慢箋／長天期處方）' : '最後一次用藥結束日期'}
              </Text>
              <Space align="baseline" wrap size={12}>
                <span className="pharmacy-end-date-roc">
                  民國 {primary.endDateFormatted}
                </span>
                <Text type="secondary" className="pharmacy-end-date-ad">
                  （西元 {primary.endDateAd}）
                </Text>
              </Space>
              <div>
                <Tag
                  color={style.color}
                  icon={style.icon}
                  style={{ fontSize: '1em', padding: '4px 10px', marginTop: 4 }}
                >
                  {primary.statusText}
                </Tag>
                {primary.isChronicRefill && (
                  <Tag color="purple" style={{ fontSize: '0.95em', padding: '4px 10px', marginTop: 4 }}>
                    慢性病連續處方箋 {primary.refillCount} 次
                  </Tag>
                )}
              </div>
            </Space>
          </Col>

          <Col xs={24} md={12}>
            <Descriptions size="small" column={1} bordered className="pharmacy-med-summary">
              <Descriptions.Item label="對應開藥日期">
                <Text strong>{primary.visitDateFormatted}</Text>（{primary.visitDateAd}）
              </Descriptions.Item>
              <Descriptions.Item label="給藥天數">
                {primary.isChronicRefill ? (
                  <>
                    <Text strong>{primary.dayQty} 天 × {primary.refillCount} 次 = 共 {primary.totalDays} 天</Text>
                    <div>
                      <Text type="secondary" style={{ fontSize: '0.9em' }}>
                        第 1 次領藥迄 {primary.singleEndDateFormatted}（{primary.singleEndDateAd}）
                      </Text>
                    </div>
                  </>
                ) : (
                  <Text strong>{primary.totalDays} 天（{primary.prescriptionTypeLabel}）</Text>
                )}
              </Descriptions.Item>
              <Descriptions.Item label="身分別 / 案件">
                <Tag color="blue">{primary.identityLabel}</Tag>
                {primary.caseTypeLabel && <Tag>{primary.caseTypeLabel}</Tag>}
              </Descriptions.Item>
              {(primary.diagnosisCode || primary.diagnosisName) && (
                <Descriptions.Item label="主診斷">
                  {primary.diagnosisCode && <Tag>{primary.diagnosisCode}</Tag>}
                  {primary.diagnosisName}
                </Descriptions.Item>
              )}
            </Descriptions>
          </Col>
        </Row>

        {/* 若為慢箋，展開各次預計領藥／用藥區間 */}
        {primary.isChronicRefill && primary.refillSchedule?.length > 0 && (
          <div className="pharmacy-refill-schedule">
            <Text strong style={{ display: 'block', marginBottom: 6 }}>
              慢箋預計用藥區間（共 {primary.refillCount} 次，每次 {primary.dayQty} 天）：
            </Text>
            <Space wrap size={8}>
              {primary.refillSchedule.map((seg) => (
                <Tag key={seg.refillIndex} color="geekblue" style={{ padding: '4px 10px', fontSize: '0.95em' }}>
                  第 {seg.refillIndex} 次：{seg.startDateFormatted} ～ {seg.endDateFormatted}
                </Tag>
              ))}
            </Space>
          </div>
        )}

        {/* 若最近一次開藥比進行中慢箋更晚看診但結束日較早（例如慢箋期間另看感冒開3天藥） */}
        {hasLonger && lastMed && (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 12 }}
            message={
              <span>
                另有較近期開藥紀錄：<strong>{lastMed.visitDateFormatted}</strong> 開立{' '}
                <strong>{lastMed.totalDays} 天</strong>（{lastMed.prescriptionTypeLabel}
                {lastMed.diagnosisName ? `・${lastMed.diagnosisName}` : ''}），該次用藥結束日為{' '}
                <strong>{lastMed.endDateFormatted}</strong>（{lastMed.statusText}）
              </span>
            }
          />
        )}

        {/* 若最近一次來診為未開藥（抽血／疫苗／報告） */}
        {hasNewerNonMedVisit && (
          <div style={{ marginTop: 10 }}>
            <Text type="secondary">
              <InfoCircleOutlined /> 註：病患最近一次就診日為 {patient.lastVisitDateFormatted}（{patient.lastVisitDateAd}），該次未開立處方用藥（如抽血／預防接種）。
            </Text>
          </div>
        )}

        <div className="pharmacy-med-footnote">
          <InfoCircleOutlined /> 計算基準：依展望 HIS <code>CO03L.DBF</code> 與報表 <code>VST_050</code> 慣例，以「開藥日 + 總給藥天數」推算到期日（慢箋依單次天數 × 處方次數）；僅統計本院處方，不含院外或他院用藥。
        </div>
      </Card>
    );
  };

  return (
    <div className={`pharmacy-page font-scale-${fontScale}`}>
      {/* 查詢控制列 */}
      <Card className="pharmacy-search-card" style={{ marginBottom: 16 }}>
        <Row justify="space-between" align="middle" gutter={[12, 12]} style={{ marginBottom: 14 }}>
          <Col>
            <Space align="center" wrap>
              <Title level={4} style={{ margin: 0 }}>
                <UserOutlined /> 藥局病患基本資料查詢
              </Title>
              {meta && (
                <Space size={6} wrap>
                  <Tag icon={<DatabaseOutlined />} color={meta.co01mAvailable ? 'success' : 'error'}>
                    主檔 {meta.indexedPatients?.toLocaleString()} 人
                  </Tag>
                  <Tooltip title={`CO01M 更新：${formatDateTimeTW(meta.co01mUpdatedAt)}｜CO03L 更新：${formatDateTimeTW(meta.co03lUpdatedAt)}`}>
                    <Tag color={meta.co03lAvailable ? 'blue' : 'warning'}>
                      {meta.co03lAvailable
                        ? `用藥紀錄更新：${formatDateTimeTW(meta.co03lUpdatedAt)}`
                        : '未連結 CO03L.DBF'}
                    </Tag>
                  </Tooltip>
                  <Button
                    size="small"
                    type="text"
                    icon={<ReloadOutlined spin={metaLoading} />}
                    onClick={loadMeta}
                    title="重新檢查資料庫更新時間"
                  />
                </Space>
              )}
            </Space>
          </Col>

          <Col>
            <Space>
              <Text type="secondary">字體：</Text>
              <Segmented
                size="small"
                options={FONT_SIZE_OPTIONS}
                value={fontScale}
                onChange={handleFontScaleChange}
              />
            </Space>
          </Col>
        </Row>

        <Row gutter={[10, 10]} align="middle">
          <Col xs={24} sm={8} md={6} lg={5}>
            <Select
              size="large"
              value={mode}
              onChange={(val) => {
                setMode(val);
                inputRef.current?.focus();
              }}
              options={SEARCH_MODES}
              style={{ width: '100%' }}
            />
          </Col>
          <Col xs={24} sm={16} md={12} lg={13}>
            <Input
              ref={inputRef}
              size="large"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onPressEnter={() => executeSearch(query, mode)}
              placeholder="輸入身分證字號、姓名、病歷號、電話或生日，按 Enter 查詢..."
              allowClear
              prefix={<SearchOutlined style={{ color: '#52c41a' }} />}
              autoComplete="off"
              spellCheck={false}
            />
          </Col>
          <Col xs={12} sm={12} md={3} lg={3}>
            <Button
              type="primary"
              size="large"
              icon={<SearchOutlined />}
              loading={loading}
              onClick={() => executeSearch(query, mode)}
              block
            >
              開始查詢
            </Button>
          </Col>
          <Col xs={12} sm={12} md={3} lg={3}>
            <Button
              size="large"
              icon={<ClearOutlined />}
              onClick={handleClear}
              block
            >
              清除 (Esc)
            </Button>
          </Col>
        </Row>

        {/* 本次工作階段快速查詢紀錄（僅存於記憶體，關閉分頁即清除以保護隱私） */}
        {recentLookups.length > 0 && (
          <div className="pharmacy-recent-bar">
            <Space size={6} wrap align="center">
              <Text type="secondary" style={{ fontSize: 13 }}>
                <HistoryOutlined /> 最近查詢：
              </Text>
              {recentLookups.map((item) => (
                <Tag
                  key={item.patientId}
                  style={{ cursor: 'pointer' }}
                  onClick={() => handleQuickLookup(item)}
                >
                  {item.name}（{item.patientId}）
                </Tag>
              ))}
              <Button
                type="link"
                size="small"
                onClick={() => setRecentLookups([])}
                style={{ padding: 0 }}
              >
                清空紀錄
              </Button>
            </Space>
          </div>
        )}
      </Card>

      {/* 錯誤訊息 */}
      {error && (
        <Alert
          type="error"
          showIcon
          closable
          onClose={() => setError(null)}
          message={error}
          style={{ marginBottom: 16 }}
        />
      )}

      {/* 載入中 */}
      {loading && (
        <Card style={{ textAlign: 'center', padding: '40px 0', marginBottom: 16 }}>
          <Spin size="large" tip="正在查詢病患基本資料與用藥紀錄..." />
        </Card>
      )}

      {/* 選中的單一病患完整詳情卡片 */}
      {!loading && selectedPatient && (
        <Card
          className="pharmacy-detail-card"
          style={{ marginBottom: 16 }}
          title={
            <Space wrap size={10}>
              <Title level={3} style={{ margin: 0 }}>
                {selectedPatient.name || '未登錄姓名'}
              </Title>
              {selectedPatient.gender && (
                <Tag color={selectedPatient.gender === '男' ? 'blue' : 'magenta'} style={{ fontSize: '0.95em' }}>
                  {selectedPatient.gender}
                </Tag>
              )}
              {selectedPatient.age !== null && selectedPatient.age !== undefined && (
                <Tag color="cyan" style={{ fontSize: '0.95em' }}>
                  {selectedPatient.age} 歲
                </Tag>
              )}
              <Tag color="green" style={{ fontSize: '0.95em' }}>
                病歷號：{selectedPatient.patientId || '-'}
              </Tag>
            </Space>
          }
          extra={
            <Space wrap>
              <Button
                type="primary"
                ghost
                icon={<CopyOutlined />}
                onClick={() => copyTextToClipboard(buildCopyText(selectedPatient), '已複製病患完整資料')}
              >
                複製全部資料
              </Button>
            </Space>
          }
        >
          {/* 用藥結束日期重點卡片 */}
          <div style={{ marginBottom: 20 }}>
            {renderMedicationCard(selectedPatient)}
          </div>

          {/* 病患基本資料（完整對齊 DS_search_ID 欄位並擴充） */}
          <Descriptions
            bordered
            column={{ xs: 1, sm: 1, md: 2 }}
            className="pharmacy-basic-info"
          >
            <Descriptions.Item label="診所病歷號">
              <Space>
                <Text strong code className="pharmacy-value-text">{selectedPatient.patientId || '-'}</Text>
                {selectedPatient.patientId && (
                  <Button
                    type="text"
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={() => copyTextToClipboard(selectedPatient.patientId, '已複製病歷號')}
                  />
                )}
              </Space>
            </Descriptions.Item>

            <Descriptions.Item label="身分證字號">
              <Space>
                <Text strong className="pharmacy-value-text">{selectedPatient.idNumber || '-'}</Text>
                {selectedPatient.idNumber && (
                  <Button
                    type="text"
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={() => copyTextToClipboard(selectedPatient.idNumber, '已複製身分證字號')}
                  />
                )}
              </Space>
            </Descriptions.Item>

            <Descriptions.Item label="姓名">
              <Text strong className="pharmacy-value-text">{selectedPatient.name || '-'}</Text>
            </Descriptions.Item>

            <Descriptions.Item label="生日">
              <span className="pharmacy-value-text">
                {selectedPatient.birthDateFormatted ? (
                  <>
                    <Text strong>民國 {selectedPatient.birthDateFormatted}</Text>
                    {selectedPatient.birthDateAd && (
                      <Text type="secondary">（西元 {selectedPatient.birthDateAd}）</Text>
                    )}
                    {selectedPatient.age !== null && selectedPatient.age !== undefined && (
                      <Text type="secondary">・{selectedPatient.age} 歲</Text>
                    )}
                  </>
                ) : (
                  '-'
                )}
              </span>
            </Descriptions.Item>

            <Descriptions.Item label="電話 1（MTELH）">
              <Space>
                <Text className="pharmacy-value-text">{selectedPatient.phone1 || '-'}</Text>
                {selectedPatient.phone1 && (
                  <Button
                    type="text"
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={() => copyTextToClipboard(selectedPatient.phone1, '已複製電話 1')}
                  />
                )}
              </Space>
            </Descriptions.Item>

            <Descriptions.Item label="電話 2（MREC）">
              <Space>
                <Text className="pharmacy-value-text">{selectedPatient.phone2 || '-'}</Text>
                {selectedPatient.phone2 && (
                  <Button
                    type="text"
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={() => copyTextToClipboard(selectedPatient.phone2, '已複製電話 2')}
                  />
                )}
              </Space>
            </Descriptions.Item>

            {selectedPatient.phoneOther && (
              <Descriptions.Item label="其他電話" span={2}>
                <Text className="pharmacy-value-text">{selectedPatient.phoneOther}</Text>
              </Descriptions.Item>
            )}

            <Descriptions.Item label="住址" span={2}>
              <Space>
                <Text className="pharmacy-value-text">{selectedPatient.address || '-'}</Text>
                {selectedPatient.address && (
                  <Button
                    type="text"
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={() => copyTextToClipboard(selectedPatient.address, '已複製住址')}
                  />
                )}
              </Space>
            </Descriptions.Item>

            <Descriptions.Item label="建檔日 / 最近就診日" span={2}>
              <Space split="｜" wrap>
                <span>建檔日：{selectedPatient.firstVisitDateFormatted || '-'}</span>
                <span>
                  最近就診日：{selectedPatient.lastVisitDateFormatted || '-'}
                  {selectedPatient.lastVisitDateAd ? `（${selectedPatient.lastVisitDateAd}）` : ''}
                </span>
              </Space>
            </Descriptions.Item>
          </Descriptions>

          {/* 櫃檯完整備註（CO01M + CO01E 合併解碼，有內容時高亮） */}
          {selectedPatient.remark && (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 16 }}
              message="病患備註（櫃檯／過敏／注意事項）"
              description={<div className="pharmacy-remark-text">{selectedPatient.remark}</div>}
            />
          )}

          {/* 近期開藥紀錄表（最多 5 筆） */}
          {selectedPatient.medication?.recentPrescriptions?.length > 0 && (
            <>
              <Divider orientation="left" style={{ marginTop: 22, marginBottom: 12 }}>
                近期開藥紀錄（最近 {selectedPatient.medication.recentPrescriptions.length} 筆）
              </Divider>
              <Table
                columns={recentRxColumns}
                dataSource={selectedPatient.medication.recentPrescriptions}
                rowKey={(rx, idx) => `${rx.visitDateRoc}-${rx.visitTime}-${rx.totalDays}-${idx}`}
                pagination={false}
                size="small"
                bordered
                scroll={{ x: 'max-content' }}
              />
            </>
          )}
        </Card>
      )}

      {/* 多筆搜尋結果清單 */}
      {!loading && searchResult && searchResult.results.length > 1 && (
        <Card
          title={`符合查詢「${searchResult.query}」的病患（共 ${searchResult.totalMatches} 筆）`}
          extra={
            searchResult.truncated && (
              <Tag color="orange">僅顯示前 {searchResult.results.length} 筆，請輸入更精確條件</Tag>
            )
          }
          style={{ marginBottom: 16 }}
        >
          <Table
            columns={resultListColumns}
            dataSource={searchResult.results}
            rowKey="patientId"
            pagination={searchResult.results.length > 15 ? { pageSize: 15, showSizeChanger: false } : false}
            size="middle"
            bordered
            scroll={{ x: 'max-content' }}
            onRow={(record) => ({
              onClick: () => handleSelectRow(record),
              style: { cursor: 'pointer' }
            })}
            rowClassName={(record) =>
              selectedPatient?.patientId === record.patientId ? 'pharmacy-row-selected' : ''
            }
          />
        </Card>
      )}

      {/* 查無資料 */}
      {!loading && hasSearched && searchResult && searchResult.results.length === 0 && (
        <Card>
          <Empty
            description={
              <span>
                查無符合「<Text strong>{searchResult.query}</Text>」的病患資料，請確認身分證字號、姓名、病歷號或電話是否正確。
              </span>
            }
          />
        </Card>
      )}

      {/* 初始操作提示 */}
      {!loading && !hasSearched && (
        <Card className="pharmacy-guide-card">
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              <Space direction="vertical" size={6}>
                <Text strong style={{ fontSize: 16 }}>
                  請於上方輸入身分證字號、姓名、病歷號、電話或生日開始查詢
                </Text>
                <Text type="secondary">
                  支援直接輸入或刷條碼後按 Enter 查詢・按 Esc 快速清除重查・系統將自動註記最後一次用藥結束日期與慢箋區間
                </Text>
              </Space>
            }
          />
        </Card>
      )}
    </div>
  );
}

export default PatientLookupPage;
