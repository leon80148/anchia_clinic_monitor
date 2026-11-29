/**
 * 診所候診狀態監控系統 - 主應用元件
 * 整合「候診狀態一覽表」與「藥局病患查詢」兩個頁面，支援區網直接書籤存取 (/ 與 /pharmacy)
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import { Layout, Typography, Space, Button } from 'antd';
import { HeartOutlined, DesktopOutlined, MedicineBoxOutlined } from '@ant-design/icons';
import useClinicStore from './store/useClinicStore';
import socketClient from './services/socketClient';
import ConnectionStatus from './components/ConnectionStatus';
import SettingsPanel from './components/SettingsPanel';
import SessionFilter from './components/SessionFilter';
import StatisticsPanel from './components/StatisticsPanel';
import PatientTable from './components/PatientTable';
import PatientLookupPage from './components/PatientLookupPage';
import './App.css';

const { Header, Content, Footer } = Layout;
const { Title } = Typography;

function resolvePageFromPath(pathname) {
  const normalized = (pathname || '/').toLowerCase();
  if (normalized.startsWith('/pharmacy') || normalized.startsWith('/patients')) {
    return 'pharmacy';
  }
  return 'monitor';
}

function App() {
  const [activePage, setActivePage] = useState(() => resolvePageFromPath(window.location.pathname));

  const {
    patients,
    settings,
    selectedSession,
    connectionStatus,
    updateData,
    updateSettings,
    setSelectedSession,
    updateConnectionStatus,
    setReconnecting,
    setError,
    loadSettings
  } = useClinicStore();

  // 同步瀏覽器上一頁/下一頁與頁面標題
  useEffect(() => {
    const handlePopState = () => {
      setActivePage(resolvePageFromPath(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    document.title = activePage === 'pharmacy'
      ? '藥局病患查詢 - 安家診所'
      : '安家診所候診狀態一覽表';
  }, [activePage]);

  const navigateTo = useCallback((page) => {
    const targetPath = page === 'pharmacy' ? '/pharmacy' : '/';
    if (window.location.pathname !== targetPath) {
      window.history.pushState({ page }, '', targetPath);
    }
    setActivePage(page);
  }, []);

  // 僅於候診監控頁面啟用 WebSocket，避免藥局純查詢終端佔用即時推播連線
  useEffect(() => {
    if (activePage !== 'monitor') {
      return undefined;
    }

    loadSettings();

    const serverUrl = import.meta.env.MODE === 'production'
      ? window.location.origin
      : (import.meta.env.VITE_SERVER_URL || 'http://localhost:3001');

    console.log('🔌 連接到 WebSocket 伺服器:', serverUrl);

    const onClinicData = (data) => updateData(data);
    const onConnectionStatus = (status) => updateConnectionStatus(status);
    const onReconnecting = (info) => setReconnecting(info);
    const onConnectionError = (error) => setError(error.message);

    socketClient.on('clinicData', onClinicData);
    socketClient.on('connectionStatus', onConnectionStatus);
    socketClient.on('reconnecting', onReconnecting);
    socketClient.on('connectionError', onConnectionError);
    socketClient.connect(serverUrl);

    return () => {
      socketClient.off('clinicData', onClinicData);
      socketClient.off('connectionStatus', onConnectionStatus);
      socketClient.off('reconnecting', onReconnecting);
      socketClient.off('connectionError', onConnectionError);
      socketClient.disconnect();
    };
  }, [activePage, loadSettings, updateData, updateConnectionStatus, setReconnecting, setError]);

  // 處理設定變更
  const handleSettingsChange = (newSettings) => {
    const serverSettingChanged =
      newSettings.showCancelled !== settings.showCancelled ||
      newSettings.privacyMode !== settings.privacyMode;
    updateSettings(newSettings);
    if (serverSettingChanged) {
      socketClient.updateSettings(newSettings);
    }
  };

  const monitorFontScale = ['normal', 'large', 'xlarge'].includes(settings.fontSize)
    ? settings.fontSize
    : 'normal';

  // 處理時段變更（使用 useCallback 避免不必要的重渲染）
  const handleSessionChange = useCallback((session) => {
    setSelectedSession(session);
  }, [setSelectedSession]);

  // 使用 useMemo 優化時段篩選計算
  const sessionFilteredPatients = useMemo(() => {
    if (selectedSession && selectedSession !== '全部') {
      return patients.filter(p => p.session === selectedSession);
    }
    return patients;
  }, [patients, selectedSession]);

  // 使用 useMemo 優化統計數字計算
  // 狀態碼：I=看診中, A=候診中, 0=保留, E=預約, H=取消, F=完診
  const filteredStatistics = useMemo(() => {
    return {
      notArrived: sessionFilteredPatients.filter(p => p.status === 'E').length,
      total: sessionFilteredPatients.filter(p => p.status !== 'H').length,
      completed: sessionFilteredPatients.filter(p => p.status === 'F').length,
      waiting: sessionFilteredPatients.filter(p =>
        // 候診中（A）、看診中（I）、保留（0）都算在待診人數中
        p.status === 'A' || p.status === 'I' || p.status === '0'
      ).length
    };
  }, [sessionFilteredPatients]);

  // 狀態排序優先級：看診中 > 保留 > 候診中 > 預約未到 > 已取消 > 已完診
  const statusPriority = {
    'I': 1,  // 看診中 - 最上面
    '0': 2,  // 保留
    'A': 3,  // 候診中
    'E': 4,  // 預約未到
    'H': 5,  // 已取消
    'F': 6   // 已完診 - 最下面
  };

  // 使用 useMemo 優化病患列表篩選和排序
  const filteredPatients = useMemo(() => {
    let result = sessionFilteredPatients;

    if (!settings.showScheduled) {
      result = result.filter(p => p.status !== 'E');
    }

    if (!settings.showCancelled) {
      result = result.filter(p => p.status !== 'H');
    }

    result = [...result].sort((a, b) => {
      const priorityA = statusPriority[a.status] || 99;
      const priorityB = statusPriority[b.status] || 99;
      return priorityA - priorityB;
    });

    return result;
  }, [sessionFilteredPatients, settings.showScheduled, settings.showCancelled]);

  return (
    <Layout className="app-layout">
      <Header className="app-header">
        <div className="app-header-inner">
          <Space className="app-brand" onClick={() => navigateTo('monitor')} style={{ cursor: 'pointer' }}>
            <HeartOutlined style={{ fontSize: '24px', color: '#ffffff' }} />
            <Title level={2} style={{ margin: 0, color: 'white' }}>
              {activePage === 'pharmacy' ? '安家診所・藥局病患查詢' : '安家診所候診狀態一覽表'}
            </Title>
          </Space>

          <Space className="app-nav" size={8}>
            <Button
              type={activePage === 'monitor' ? 'default' : 'text'}
              icon={<DesktopOutlined />}
              className={activePage === 'monitor' ? 'nav-btn nav-btn-active' : 'nav-btn'}
              onClick={() => navigateTo('monitor')}
            >
              候診監控
            </Button>
            <Button
              type={activePage === 'pharmacy' ? 'default' : 'text'}
              icon={<MedicineBoxOutlined />}
              className={activePage === 'pharmacy' ? 'nav-btn nav-btn-active' : 'nav-btn'}
              onClick={() => navigateTo('pharmacy')}
            >
              藥局病患查詢
            </Button>
          </Space>
        </div>
      </Header>

      <Content className="app-content">
        <div className="content-wrapper">
          {activePage === 'pharmacy' ? (
            <PatientLookupPage />
          ) : (
            <div className={`monitor-page font-scale-${monitorFontScale}`}>
              {/* 連線狀態 */}
              <ConnectionStatus connectionStatus={connectionStatus} />

              {/* 時段篩選 */}
              <SessionFilter
                selectedSession={selectedSession}
                onSessionChange={handleSessionChange}
              />

              {/* 設定面板 */}
              <SettingsPanel
                settings={settings}
                onSettingsChange={handleSettingsChange}
              />

              {/* 統計面板（根據時段篩選計算） */}
              <StatisticsPanel statistics={filteredStatistics} />

              {/* 候診列表 */}
              <PatientTable patients={filteredPatients} settings={settings} />
            </div>
          )}
        </div>
      </Content>

      <Footer className="app-footer">
        <Space split="|" wrap>
          <span>安家診所監控與查詢系統 v1.1.0</span>
          <span>區網內部使用</span>
        </Space>
      </Footer>
    </Layout>
  );
}

export default App;
