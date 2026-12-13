'use client';

import {
  createContext,
  memo,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Braces,
  ChevronDown,
  Clipboard,
  Gauge,
  LayoutDashboard,
  Languages,
  Link2,
  ListTree,
  Menu,
  X,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Network,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
  WifiOff,
  XCircle,
  Zap,
} from 'lucide-react';
import { TrafficPanel, formatSpeed } from './traffic-panel';
import { api } from './api';
import { usePolling } from './use-polling';
import { ComponentUpdates, useUpdateChecks } from './component-updates';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Toaster, toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import { NodeSpeedDialog, type SpeedReport } from './node-speed-dialog';
import {
  UI_LANGUAGES,
  translateUiText,
  type UiLanguage,
  useDocumentLocale,
} from './i18n';

type View = 'overview' | 'groups' | 'nodes' | 'health' | 'events' | 'settings';
type Mode = 'load_balance' | 'fallback' | 'latency_best' | 'fixed';

type ProxyNode = {
  id: string;
  groupId: string;
  name: string;
  protocol: string;
  server: string;
  serverPort: number;
  sourceType: 'link' | 'manual' | 'json';
  adapterPort: number;
  weight: number;
  priority: number;
  enabled: boolean;
  healthStatus: 'healthy' | 'unhealthy' | 'unknown';
  latencyMs: number | null;
  lastError: string | null;
  lastCheckedAt: string | null;
};

export type ProxyGroup = {
  id: string;
  name: string;
  regionCode: string;
  listenHost: string;
  listenPort: number;
  mode: Mode;
  algorithm: 'leastconn' | 'roundrobin' | 'random';
  selectedNodeId: string | null;
  enabled: boolean;
  probeUrls: string[];
  probeInterval: number;
  probeTimeout: number;
  fallThreshold: number;
  riseThreshold: number;
  latencyTolerance: number;
  stats: {
    healthy: number;
    total: number;
    configured: number;
    connections: number;
    throughputMbps: number;
    speedInMbps: number;
    speedOutMbps: number;
    bytesIn: number;
    bytesOut: number;
    totalConnections: number;
  };
  nodes: ProxyNode[];
};

type RelayEvent = {
  id: number;
  groupId: string | null;
  nodeId: string | null;
  severity: string;
  type: string;
  message: string;
  createdAt: string;
};

type RuntimeLog = {
  id: number;
  source: string;
  level: string;
  message: string;
  createdAt: string;
};
type AppSettings = {
  metricsSampleIntervalSeconds: number;
  metricsRetentionDays: number;
  logLevel: 'debug' | 'info' | 'warning' | 'error';
  logRetentionDays: number;
  uiLanguage: UiLanguage;
};
type ProbeNodeResult = ProxyNode & {
  probe: {
    ok: boolean;
    statusCode: number | null;
    latencyMs: number | null;
    url: string;
    error: string | null;
  };
  successCount?: number;
  failureCount?: number;
};
type ProbeReport = {
  groupId: string;
  groupName: string;
  durationMs: number;
  probeUrl: string;
  results: ProbeNodeResult[];
};

type MaintenanceTask = {
  lastSuccess: string | null;
  failures: number;
  error: string | null;
};

type AppState = {
  engine: {
    maintenance?: { cleanup: MaintenanceTask; backup: MaintenanceTask };
    status: string;
    mode: string;
    haproxy: boolean;
    xray: boolean;
    balancer: string | null;
    version: string | null;
    haproxyVersion?: string | null;
    startedAt: string | null;
    lastError: string | null;
  };
  groups: ProxyGroup[];
  recentEvents: RelayEvent[];
  runtimeLogs: RuntimeLog[];
  overviewErrors: RuntimeLog[];
  settings: AppSettings;
};

type GroupDraft = {
  name: string;
  regionCode: string;
  listenHost: string;
  listenPort: number;
  mode: Mode;
  algorithm: 'leastconn' | 'roundrobin' | 'random';
  selectedNodeId?: string | null;
  enabled?: boolean;
  probeUrls: string[];
  probeInterval: number;
  probeTimeout: number;
  fallThreshold: number;
  riseThreshold: number;
  latencyTolerance: number;
};

type NodeSource = 'manual' | 'json' | 'link';
type ManualNodeConfig = {
  protocol: 'vless' | 'vmess' | 'ss' | 'trojan' | 'hysteria2' | 'socks';
  server: string;
  serverPort: number;
  uuid: string;
  password: string;
  username: string;
  method: string;
  encryption: string;
  flow: string;
  network: 'tcp' | 'ws' | 'grpc' | 'httpupgrade' | 'xhttp';
  security: 'none' | 'tls' | 'reality';
  sni: string;
  fingerprint: string;
  pinnedPeerCertSha256: string;
  xhttpMode: string;
  xhttpExtra: string;
  spiderX: string;
  realityPublicKey: string;
  realityShortId: string;
  path: string;
  host: string;
  serviceName: string;
  upMbps: number;
  downMbps: number;
  obfs: string;
  obfsPassword: string;
};

type NodeDraft = {
  sourceType: NodeSource;
  name: string;
  weight: number;
  priority: number;
  enabled: boolean;
  uri: string;
  json: string;
  manual: ManualNodeConfig;
};

const modeLabels: Record<Mode, string> = {
  load_balance: '负载均衡',
  fallback: '故障回退',
  latency_best: '延迟优选',
  fixed: '指定节点',
};

const modeDescriptions: Record<Mode, string> = {
  load_balance: '在健康节点之间分配连接',
  fallback: '主节点故障后按优先级切换',
  latency_best: '选择延迟最低的健康节点',
  fixed: '固定使用手动指定的节点',
};

const emptyGroup: GroupDraft = {
  name: '',
  regionCode: '',
  listenHost: '0.0.0.0',
  listenPort: 4488,
  mode: 'load_balance',
  algorithm: 'leastconn',
  probeUrls: ['https://www.gstatic.com/generate_204'],
  probeInterval: 15,
  probeTimeout: 6,
  fallThreshold: 2,
  riseThreshold: 2,
  latencyTolerance: 100,
};

const emptyNode: NodeDraft = {
  sourceType: 'manual',
  name: '',
  weight: 5,
  priority: 1,
  enabled: true,
  uri: '',
  json: JSON.stringify(
    {
      tag: 'custom-out',
      protocol: 'vless',
      settings: {
        address: 'proxy.example.com',
        port: 443,
        id: '',
        encryption: 'none',
      },
      streamSettings: { network: 'tcp', security: 'tls' },
    },
    null,
    2,
  ),
  manual: {
    protocol: 'vless',
    server: '',
    serverPort: 443,
    uuid: '',
    password: '',
    username: '',
    method: 'aes-256-gcm',
    encryption: 'none',
    flow: '',
    network: 'tcp',
    security: 'tls',
    sni: '',
    fingerprint: 'chrome',
    pinnedPeerCertSha256: '',
    xhttpMode: 'auto',
    xhttpExtra: '',
    spiderX: '/',
    realityPublicKey: '',
    realityShortId: '',
    path: '/',
    host: '',
    serviceName: '',
    upMbps: 0,
    downMbps: 0,
    obfs: '',
    obfsPassword: '',
  },
};

const navItems: { id: View; label: string; icon: typeof LayoutDashboard }[] = [
  { id: 'overview', label: '总览', icon: LayoutDashboard },
  { id: 'groups', label: '代理组', icon: ListTree },
  { id: 'nodes', label: '全部节点', icon: Network },
  { id: 'health', label: '健康检测', icon: ShieldCheck },
  { id: 'events', label: '运行日志', icon: Activity },
  { id: 'settings', label: '系统设置', icon: SlidersHorizontal },
];

function toDraft(group: ProxyGroup): GroupDraft {
  return {
    name: group.name,
    regionCode: group.regionCode,
    listenHost: group.listenHost,
    listenPort: group.listenPort,
    mode: group.mode,
    algorithm: group.algorithm,
    selectedNodeId: group.selectedNodeId,
    enabled: group.enabled,
    probeUrls: group.probeUrls,
    probeInterval: group.probeInterval,
    probeTimeout: group.probeTimeout,
    fallThreshold: group.fallThreshold,
    riseThreshold: group.riseThreshold,
    latencyTolerance: group.latencyTolerance,
  };
}

function nodePayload(draft: NodeDraft) {
  const common = {
    sourceType: draft.sourceType,
    name: draft.name,
    weight: draft.weight,
    priority: draft.priority,
    enabled: draft.enabled,
  };
  if (draft.sourceType === 'manual')
    return { ...common, manual: { ...draft.manual, allowInsecure: false } };
  if (draft.sourceType === 'json') return { ...common, json: draft.json };
  return { ...common, uri: draft.uri };
}

const timeFormats = new Map<string, Intl.DateTimeFormat>();
function formatTime(value: string | null, language?: string) {
  if (!value) return '尚未检测';
  const locale =
    language ??
    (typeof document === 'undefined' ? 'en' : document.documentElement.lang);
  let formatter = timeFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    timeFormats.set(locale, formatter);
  }
  return formatter.format(new Date(value));
}

function StatusDot({ status }: { status: ProxyNode['healthStatus'] }) {
  return (
    <span
      className={cn(
        'size-2 rounded-full',
        status === 'healthy'
          ? 'bg-emerald-500'
          : status === 'unhealthy'
            ? 'bg-rose-500'
            : 'bg-slate-300',
      )}
    />
  );
}

function SelectField({
  value,
  onChange,
  children,
  className,
  tone = 'light',
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
  className?: string;
  tone?: 'light' | 'dark';
  label?: string;
}) {
  return (
    <div className="relative w-full">
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={cn(
          'h-9 w-full appearance-none rounded-lg border border-input bg-background px-3 pr-9 text-sm outline-none focus:border-ring focus:ring-2 focus:ring-ring/20',
          tone === 'dark' &&
            'border-slate-600 bg-slate-900 text-slate-100 [color-scheme:dark] [&>option]:bg-slate-900 [&>option]:text-slate-100',
          className,
        )}
      >
        {children}
      </select>
      <ChevronDown
        className={cn(
          'pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-slate-400',
          tone === 'dark' && 'text-slate-300',
        )}
      />
    </div>
  );
}

export default function KitsuneGateDashboard() {
  const [state, setState] = useState<AppState | null>(null);
  const updates = useUpdateChecks();
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [view, setView] = useState<View>('overview');
  const [loading, setLoading] = useState(true);
  const [disconnected, setDisconnected] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [groupSearch, setGroupSearch] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [newGroup, setNewGroup] = useState<GroupDraft>(emptyGroup);
  const [details, setDetails] = useState<{
    id: string | null;
    open: boolean;
    tab?: 'nodes' | 'health';
  }>({
    id: null,
    open: false,
  });
  const [groupDraft, setGroupDraft] = useState<GroupDraft | null>(null);
  const [addNodeOpen, setAddNodeOpen] = useState(false);
  const [nodeDraft, setNodeDraft] = useState<NodeDraft>(emptyNode);
  const [editNodeId, setEditNodeId] = useState<string | null>(null);
  const [editNodeOpen, setEditNodeOpen] = useState(false);
  const [checkOpen, setCheckOpen] = useState(false);
  const [speedNode, setSpeedNode] = useState<ProxyNode | null>(null);
  const [checkRunning, setCheckRunning] = useState(false);
  const [checkTitle, setCheckTitle] = useState('节点健康检测');
  const [checkReports, setCheckReports] = useState<ProbeReport[]>([]);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [configPreview, setConfigPreview] = useState<{
    haproxy: string;
    xray: string;
  } | null>(null);

  useDocumentLocale(state?.settings.uiLanguage ?? 'en', Boolean(state));
  const language = state?.settings.uiLanguage ?? 'en';
  const t = useCallback(
    (value: string) => translateUiText(value, language),
    [language],
  );

  const includeEvents = view === 'events';
  const pollState = useCallback(
    async (signal: AbortSignal, manual: boolean) => {
      if (manual) setLoading(true);
      try {
        const next = await api<AppState>(
          '/state?view=dashboard' + (includeEvents ? '&events=1' : ''),
          { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) },
        );
        if (signal.aborted) return;
        setState(next);
        setDisconnected(false);
      } catch {
        if (!signal.aborted) setDisconnected(true);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [includeEvents],
  );
  const loadState = usePolling(
    pollState,
    (state?.settings.metricsSampleIntervalSeconds ?? 2) * 1000,
  );

  useEffect(() => {
    if (!menuOpen) return;
    function dismiss(event: PointerEvent | KeyboardEvent) {
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Escape') return;
        document
          .querySelector<HTMLButtonElement>('[aria-controls="navigation"]')
          ?.focus();
      } else if (
        event.target instanceof Element &&
        event.target.closest('aside')
      )
        return;
      setMenuOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismiss);
    };
  }, [menuOpen]);

  function navigate(next: View) {
    setMenuOpen(false);
    setView(next);
    window.scrollTo(0, 0);
  }

  const selectedGroup =
    state?.groups.find((group) => group.id === details.id) ?? null;
  const rememberedNodeId =
    selectedGroup?.nodes.find((node) => node.id === groupDraft?.selectedNodeId)
      ?.id ?? null;
  // The API lists nodes in priority order, lowest number first.
  const fixedNodeId =
    groupDraft?.mode === 'fixed'
      ? (rememberedNodeId ??
        selectedGroup?.nodes.find((node) => node.enabled)?.id ??
        null)
      : null;
  const probeDraftChanged = Boolean(
    groupDraft &&
    selectedGroup &&
    (groupDraft.probeTimeout !== selectedGroup.probeTimeout ||
      groupDraft.probeInterval !== selectedGroup.probeInterval ||
      groupDraft.latencyTolerance !== selectedGroup.latencyTolerance ||
      groupDraft.riseThreshold !== selectedGroup.riseThreshold ||
      groupDraft.fallThreshold !== selectedGroup.fallThreshold ||
      JSON.stringify(groupDraft.probeUrls) !==
        JSON.stringify(selectedGroup.probeUrls)),
  );
  const allNodes = useMemo(
    () =>
      state?.groups.flatMap((group) =>
        group.nodes.map((node) => ({ node, group })),
      ) ?? [],
    [state],
  );
  const enabledNodes = allNodes.filter(({ node }) => node.enabled);
  const totalNodes = enabledNodes.length;
  const healthy = enabledNodes.filter(
    ({ node }) => node.healthStatus === 'healthy',
  );
  const measured = healthy.filter(({ node }) => node.latencyMs !== null);
  const avgLatency = measured.length
    ? Math.round(
        measured.reduce((sum, { node }) => sum + (node.latencyMs ?? 0), 0) /
          measured.length,
      )
    : null;
  const enabledGroups =
    state?.groups.filter((group) => group.enabled).length ?? 0;
  const filteredGroups =
    state?.groups.filter((group) =>
      matches(
        groupSearch,
        group.name,
        group.regionCode,
        group.listenHost,
        group.listenPort,
      ),
    ) ?? [];

  function openDetails(group: ProxyGroup, tab: 'nodes' | 'health' = 'nodes') {
    setDetails({ id: group.id, open: true, tab });
    setGroupDraft(toDraft(group));
    setConfigPreview(null);
  }

  function closeDetails() {
    setDetails((current) => ({ ...current, open: false }));
  }

  async function mutate(
    label: string,
    path: string,
    init: RequestInit,
    success: string,
  ) {
    setBusy(label);
    try {
      await api(path, init);
      await loadState();
      toast.add({ title: success, type: 'success' });
      return true;
    } catch (error) {
      toast.add({
        title: '操作失败',
        description: error instanceof Error ? error.message : '未知错误',
        type: 'error',
      });
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function createGroup() {
    const ok = await mutate(
      'create',
      '/groups',
      { method: 'POST', body: JSON.stringify(newGroup) },
      '代理组已创建',
    );
    if (ok) {
      setCreateOpen(false);
      setNewGroup({
        ...emptyGroup,
        listenPort: emptyGroup.listenPort + (state?.groups.length ?? 0) * 1000,
      });
    }
  }

  async function saveGroup() {
    if (!selectedGroup || !groupDraft) return;
    const updatedDraft = {
      ...groupDraft,
      selectedNodeId:
        groupDraft.mode === 'fixed' ? fixedNodeId : rememberedNodeId,
    };
    const ok = await mutate(
      'save-group',
      `/groups/${selectedGroup.id}`,
      { method: 'PUT', body: JSON.stringify(updatedDraft) },
      '代理组设置已保存',
    );
    if (ok)
      setGroupDraft((draft) => (draft === groupDraft ? updatedDraft : draft));
  }

  async function deleteGroup(group: ProxyGroup) {
    if (!window.confirm(t(`确定删除“${group.name}”及其全部节点吗？`))) return;
    const ok = await mutate(
      `delete-${group.id}`,
      `/groups/${group.id}`,
      { method: 'DELETE' },
      '代理组已删除',
    );
    if (ok) closeDetails();
  }

  async function addNode() {
    if (!selectedGroup) return;
    const ok = await mutate(
      'add-node',
      `/groups/${selectedGroup.id}/nodes`,
      { method: 'POST', body: JSON.stringify(nodePayload(nodeDraft)) },
      '节点已添加并重载真实引擎',
    );
    if (ok) {
      setAddNodeOpen(false);
      setNodeDraft(emptyNode);
    }
  }

  async function testGroup(group: ProxyGroup, draft?: GroupDraft) {
    setCheckTitle(`${group.name} · 真实链路检测`);
    setCheckOpen(true);
    setCheckRunning(true);
    setCheckReports([]);
    setCheckError(null);
    try {
      const report = await api<ProbeReport>(`/groups/${group.id}/test`, {
        method: 'POST',
        body: draft
          ? JSON.stringify({
              draft: {
                probeUrls: draft.probeUrls,
                probeTimeout: draft.probeTimeout,
              },
            })
          : undefined,
      });
      setCheckReports([report]);
      await loadState();
    } catch (error) {
      setCheckError(error instanceof Error ? error.message : '检测失败');
    } finally {
      setCheckRunning(false);
    }
  }

  async function testNode(node: ProxyNode) {
    setCheckTitle(`${node.name} · 真实链路检测`);
    setCheckOpen(true);
    setCheckRunning(true);
    setCheckReports([]);
    setCheckError(null);
    try {
      const result = await api<ProbeNodeResult>(`/nodes/${node.id}/test`, {
        method: 'POST',
      });
      setCheckReports([
        {
          groupId: node.groupId,
          groupName: node.name,
          durationMs: Math.round(result.probe.latencyMs ?? 0),
          probeUrl: result.probe.url,
          results: [result],
        },
      ]);
      await loadState();
    } catch (error) {
      setCheckError(error instanceof Error ? error.message : '检测失败');
    } finally {
      setCheckRunning(false);
    }
  }

  async function testAllGroups() {
    setCheckTitle('全部代理组 · 真实链路检测');
    setCheckOpen(true);
    setCheckRunning(true);
    setCheckReports([]);
    setCheckError(null);
    try {
      const result = await api<{ groups: ProbeReport[] }>('/groups/test-all', {
        method: 'POST',
      });
      setCheckReports(result.groups);
      await loadState();
    } catch (error) {
      setCheckError(error instanceof Error ? error.message : '检测失败');
    } finally {
      setCheckRunning(false);
    }
  }

  async function openEditNode(node: ProxyNode) {
    setBusy(`edit-${node.id}`);
    try {
      const config = await api<Partial<NodeDraft> & { sourceType: NodeSource }>(
        `/nodes/${node.id}/config`,
      );
      setNodeDraft({
        ...emptyNode,
        ...config,
        manual: { ...emptyNode.manual, ...config.manual },
        json: config.json ?? emptyNode.json,
        uri: config.uri ?? '',
      });
      setEditNodeId(node.id);
      setEditNodeOpen(true);
    } catch (error) {
      toast.add({
        title: '无法读取节点配置',
        description: error instanceof Error ? error.message : '未知错误',
        type: 'error',
      });
    } finally {
      setBusy(null);
    }
  }

  async function saveNode() {
    if (!editNodeId) return;
    const ok = await mutate(
      'save-node',
      `/nodes/${editNodeId}`,
      { method: 'PUT', body: JSON.stringify(nodePayload(nodeDraft)) },
      '节点配置已保存并重载真实引擎',
    );
    if (ok) {
      setEditNodeOpen(false);
      setEditNodeId(null);
      setNodeDraft(emptyNode);
    }
  }

  async function loadPreview() {
    setBusy('preview');
    try {
      setConfigPreview(await api('/engine/preview'));
    } catch (error) {
      toast.add({
        title: '配置生成失败',
        description: error instanceof Error ? error.message : '未知错误',
        type: 'error',
      });
    } finally {
      setBusy(null);
    }
  }

  if (!state && disconnected) {
    return (
      <main className="grid min-h-dvh place-items-center">
        <div role="alert" className="panel grid justify-items-center gap-4 p-8">
          <WifiOff className="text-rose-600" />
          <h1 className="font-semibold">无法连接本地服务</h1>
          <Button onClick={loadState} disabled={loading}>
            重试
          </Button>
        </div>
      </main>
    );
  }
  if (!state) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-muted-foreground">
        <Loader2 className="mr-2 size-5 animate-spin" />
        Connecting to KitsuneGate…
      </div>
    );
  }

  const running = state.engine.status === 'running' && !disconnected;
  const engineLabel = disconnected
    ? '连接中断'
    : running
      ? '引擎运行中'
      : '引擎异常';
  return (
    <Toaster>
      <div
        data-localized-root
        className="min-h-dvh lg:grid lg:grid-cols-[216px_minmax(0,1fr)] xl:grid-cols-[232px_minmax(0,1fr)]"
      >
        <aside className="relative z-30 flex items-center justify-between bg-[#111c31] px-4 py-3 text-white lg:sticky lg:top-0 lg:h-dvh lg:flex-col lg:items-stretch lg:justify-start lg:overflow-y-auto lg:py-6">
          <div className="flex items-center gap-2.5 lg:px-2">
            <span
              aria-hidden="true"
              className="size-8 bg-contain bg-center bg-no-repeat lg:size-10"
              style={{ backgroundImage: "url('/kitsunegate-mark.svg?v=p1')" }}
            />
            <span className="text-lg font-semibold tracking-tight">
              KitsuneGate
            </span>
          </div>
          <span className="ml-auto mr-3 flex items-center gap-2 text-xs text-slate-300 lg:hidden">
            <i
              className={cn(
                'size-2 rounded-full',
                running ? 'bg-emerald-400' : 'bg-rose-400',
              )}
            />
            <span className="hidden min-[370px]:inline">{engineLabel}</span>
          </span>
          <button
            type="button"
            className="grid size-9 place-items-center rounded-lg hover:bg-white/10 lg:hidden"
            aria-controls="navigation"
            aria-expanded={menuOpen}
            aria-label="导航"
            onClick={() => setMenuOpen(!menuOpen)}
          >
            {menuOpen ? <X size={20} /> : <Menu size={20} />}
          </button>
          <nav
            id="navigation"
            className={cn(
              'absolute inset-x-0 top-full grid-cols-2 gap-1 bg-[#111c31] px-3 pb-4 shadow-xl lg:static lg:mt-10 lg:grid lg:grid-cols-1 lg:gap-1.5 lg:p-0 lg:shadow-none',
              menuOpen ? 'grid' : 'hidden',
            )}
          >
            {navItems.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                aria-current={view === id ? 'page' : undefined}
                onClick={() => navigate(id)}
                className={cn(
                  'flex min-h-11 items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm font-medium transition-colors',
                  view === id
                    ? 'bg-[#294368] text-white [&_svg]:text-[#94cbff]'
                    : 'text-[#b6c3d9] hover:bg-white/5 hover:text-white',
                )}
              >
                <Icon className="size-[18px] shrink-0" />
                {label}
              </button>
            ))}
          </nav>
          <div className="mt-auto hidden pt-8 lg:block">
            <div className="space-y-2 border-t border-white/10 px-2 pt-5">
              <div className="flex items-center gap-2.5 text-sm font-medium">
                <i
                  className={cn(
                    'size-2 rounded-full',
                    running ? 'bg-emerald-400' : 'bg-rose-400',
                  )}
                />
                {engineLabel}
              </div>
              <div
                className="text-xs leading-5 text-slate-400"
                title={state.engine.version ?? ''}
              >
                {state.engine.version?.split(' ').slice(0, 2).join(' ') ||
                  'Xray'}{' '}
                ·{' '}
                <span>
                  {state.engine.balancer === 'builtin'
                    ? 'KitsuneGate 内置均衡器'
                    : 'HAProxy'}
                </span>
              </div>
              <p className="text-xs text-slate-400">{`每 ${state.settings.metricsSampleIntervalSeconds}s 采样`}</p>
            </div>
          </div>
        </aside>

        <main className="mx-auto w-full min-w-0 max-w-[1720px] px-3 py-4 sm:px-6 sm:py-6 xl:px-9 xl:py-8">
          <header className="mb-5 flex flex-wrap items-center justify-between gap-3 sm:mb-6">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-xl font-semibold tracking-tight sm:text-[26px]">
                {navItems.find((item) => item.id === view)?.label}
              </h1>
              {view === 'overview' && (
                <span className="hidden border-l pl-3 text-sm text-muted-foreground sm:block">
                  {`${enabledGroups} 个监听端口已启用`}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                aria-label="刷新"
                title="刷新"
                onClick={() => {
                  void loadState();
                  setHistoryRefresh((n) => n + 1);
                }}
                disabled={loading}
              >
                <RefreshCw
                  className={cn('size-4', loading && 'animate-spin')}
                />
                <span className="hidden sm:inline">刷新</span>
              </Button>
              {(view === 'overview' ||
                view === 'groups' ||
                view === 'nodes') && (
                <Button
                  onClick={() => setCreateOpen(true)}
                  aria-label="新建代理组"
                  title="新建代理组"
                >
                  <Plus className="size-4" />
                  <span className="hidden sm:inline">新建代理组</span>
                  <span className="hidden min-[370px]:inline sm:hidden">
                    新建
                  </span>
                </Button>
              )}
            </div>
          </header>
          {!running && (
            <div
              role="alert"
              className="mb-4 flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"
            >
              <AlertTriangle className="size-4 shrink-0" />
              <strong>{engineLabel}</strong>
              <span className="min-w-0 break-all">
                {disconnected
                  ? '当前显示上次成功获取的数据'
                  : state.engine.lastError}
              </span>
            </div>
          )}

          {state?.engine.maintenance && (
            <MaintenanceStatus
              tasks={state.engine.maintenance}
              showHealthy={view === 'settings'}
              language={state.settings.uiLanguage}
            />
          )}

          {view === 'overview' && state && (
            <OverviewDashboard
              state={state}
              healthyNodes={healthy.length}
              totalNodes={totalNodes}
              avgLatency={avgLatency}
              historyRefresh={historyRefresh}
              onLogs={() => navigate('events')}
              onReload={() =>
                void mutate(
                  'engine-reload',
                  '/engine/reload',
                  { method: 'POST' },
                  '真实引擎已重载',
                )
              }
            />
          )}

          {view === 'groups' && (
            <section>
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <FilterInput
                  value={groupSearch}
                  onChange={setGroupSearch}
                  placeholder="搜索代理组或端口"
                />
                <span className="text-xs text-muted-foreground">
                  {`${filteredGroups.length} 条结果`}
                </span>
              </div>
              {!filteredGroups.length && (
                <Empty
                  icon={ListTree}
                  title="没有匹配的代理组"
                  detail={groupSearch ? '请尝试其他关键词' : '新建代理组'}
                />
              )}
              <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                {filteredGroups.map((group) => (
                  <GroupCard
                    key={group.id}
                    group={group}
                    busy={busy}
                    onDetails={openDetails}
                    onTest={testGroup}
                    onToggle={() =>
                      void mutate(
                        `toggle-${group.id}`,
                        `/groups/${group.id}`,
                        {
                          method: 'PUT',
                          body: JSON.stringify({ enabled: !group.enabled }),
                        },
                        group.enabled ? '代理组已停用' : '代理组已启用',
                      )
                    }
                  />
                ))}
              </div>
            </section>
          )}

          {view === 'nodes' && (
            <NodesTable
              rows={allNodes}
              busy={busy}
              onEdit={(node) => void openEditNode(node)}
              onTest={(node) => void testNode(node)}
              onSpeed={setSpeedNode}
              onToggle={(node) =>
                void mutate(
                  `node-toggle-${node.id}`,
                  `/nodes/${node.id}`,
                  {
                    method: 'PUT',
                    body: JSON.stringify({ enabled: !node.enabled }),
                  },
                  node.enabled ? '节点已停用' : '节点已启用',
                )
              }
            />
          )}

          {view === 'health' && (
            <HealthCenter
              groups={state?.groups ?? []}
              running={checkRunning}
              onTestAll={() => void testAllGroups()}
              onOpen={(group) => openDetails(group, 'health')}
            />
          )}

          {view === 'events' && (
            <EventList
              events={state?.recentEvents ?? []}
              logs={state.runtimeLogs}
              refreshId={historyRefresh}
              language={language}
              groups={state?.groups ?? []}
            />
          )}

          {view === 'settings' && (
            <ComponentUpdates engine={state.engine} updates={updates} language={language} />
          )}

          {view === 'settings' && state && (
            <SettingsPanel
              settings={state.settings}
              onSaved={() => loadState()}
            />
          )}
        </main>

        <Dialog open={createOpen} onOpenChange={setCreateOpen}>
          <DialogContent className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>新建代理组</DialogTitle>
              <DialogDescription>
                每个代理组对应一个本地监听端口，后续可添加任意数量的代理节点。
              </DialogDescription>
            </DialogHeader>
            <GroupForm draft={newGroup} onChange={setNewGroup} compact />
            <DialogFooter>
              <Button variant="outline" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button
                onClick={() => void createGroup()}
                disabled={busy === 'create'}
              >
                {busy === 'create' && <Loader2 className="animate-spin" />}
                创建代理组
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Sheet
          open={details.open}
          onOpenChange={(open) => !open && closeDetails()}
          onOpenChangeComplete={(open) => {
            if (!open)
              setDetails((current) =>
                current.open ? current : { id: null, open: false },
              );
          }}
        >
          <SheetContent className="overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
            {selectedGroup && groupDraft && (
              <>
                <SheetHeader className="border-b pr-12">
                  <div className="flex items-center gap-3">
                    <div className="hidden size-8 shrink-0 items-center justify-center rounded-lg sm:flex bg-blue-50 font-semibold text-blue-700">
                      {selectedGroup.regionCode}
                    </div>
                    <div>
                      <SheetTitle translate="no" className="break-all">
                        {selectedGroup.name}
                      </SheetTitle>
                      <SheetDescription>
                        {selectedGroup.listenHost}:{selectedGroup.listenPort} ·{' '}
                        {modeLabels[selectedGroup.mode]}
                      </SheetDescription>
                    </div>
                  </div>
                </SheetHeader>
                <Tabs
                  key={selectedGroup.id}
                  defaultValue={details.tab}
                  className="min-w-0 px-3 pb-8 sm:px-5"
                >
                  <TabsList className="mt-1 grid w-full grid-cols-4">
                    <TabsTrigger value="nodes">节点</TabsTrigger>
                    <TabsTrigger value="settings">策略</TabsTrigger>
                    <TabsTrigger value="health">检测</TabsTrigger>
                    <TabsTrigger
                      value="config"
                      onClick={() => void loadPreview()}
                    >
                      <span className="hidden sm:inline">配置</span>
                      <span className="sm:hidden">配置文件</span>
                    </TabsTrigger>
                  </TabsList>
                  <TabsContent value="nodes" className="mt-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="font-medium">节点列表</p>
                        <p className="text-xs text-muted-foreground">
                          节点凭据与完整配置加密保存在本机
                        </p>
                      </div>
                      <Button
                        size="sm"
                        onClick={() => {
                          setNodeDraft(emptyNode);
                          setAddNodeOpen(true);
                        }}
                      >
                        <Plus />
                        添加节点
                      </Button>
                    </div>
                    <DeferredNodeActions key={selectedGroup.id}>
                      <PagedRows rows={selectedGroup.nodes} size={12}>
                        {(node) => (
                          <NodeRow
                            key={node.id}
                            node={node}
                            language={language}
                            selectable={
                              groupDraft.mode === 'fixed' && node.enabled
                            }
                            selected={fixedNodeId === node.id}
                            busy={busy}
                            onSelect={() =>
                              setGroupDraft({
                                ...groupDraft,
                                selectedNodeId: node.id,
                              })
                            }
                            onEdit={() => void openEditNode(node)}
                            onToggle={() =>
                              void mutate(
                                `node-toggle-${node.id}`,
                                `/nodes/${node.id}`,
                                {
                                  method: 'PUT',
                                  body: JSON.stringify({
                                    enabled: !node.enabled,
                                  }),
                                },
                                node.enabled ? '节点已停用' : '节点已启用',
                              )
                            }
                            onTest={() => void testNode(node)}
                            onSpeed={() => setSpeedNode(node)}
                            canMeasure={selectedGroup.enabled && node.enabled}
                            onDelete={() => {
                              if (
                                window.confirm(
                                  t(`确定删除节点“${node.name}”吗？`),
                                )
                              )
                                void mutate(
                                  `node-delete-${node.id}`,
                                  `/nodes/${node.id}`,
                                  { method: 'DELETE' },
                                  '节点已删除',
                                );
                            }}
                          />
                        )}
                      </PagedRows>
                    </DeferredNodeActions>
                    {!selectedGroup.nodes.length && (
                      <Empty
                        icon={Network}
                        title="尚无节点"
                        detail="可用基础表单、出站 JSON 或分享链接添加代理节点。"
                      />
                    )}
                    {groupDraft.mode === 'fixed' && (
                      <Button
                        className="w-full"
                        variant="outline"
                        onClick={() => void saveGroup()}
                      >
                        <Save />
                        保存节点选择
                      </Button>
                    )}
                  </TabsContent>
                  <TabsContent value="settings" className="mt-4 space-y-4">
                    <GroupForm draft={groupDraft} onChange={setGroupDraft} />
                    <Button
                      className="w-full"
                      onClick={() => void saveGroup()}
                      disabled={busy === 'save-group'}
                    >
                      <Save />
                      保存策略设置
                    </Button>
                    <Button
                      className="w-full"
                      variant="destructive"
                      onClick={() => void deleteGroup(selectedGroup)}
                    >
                      <Trash2 />
                      删除整个代理组
                    </Button>
                  </TabsContent>
                  <TabsContent value="health" className="mt-4 space-y-4">
                    <HealthForm draft={groupDraft} onChange={setGroupDraft} />
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Button
                        variant="outline"
                        onClick={() =>
                          void testGroup(
                            selectedGroup,
                            probeDraftChanged ? groupDraft : undefined,
                          )
                        }
                      >
                        <Play />
                        {probeDraftChanged ? '草稿试测' : '立即真实检测'}
                      </Button>
                      <Button onClick={() => void saveGroup()}>
                        <Save />
                        保存检测设置
                      </Button>
                    </div>
                  </TabsContent>
                  <TabsContent value="config" className="mt-4 space-y-4">
                    <ConfigPreview
                      preview={configPreview}
                      loading={busy === 'preview'}
                      onReload={loadPreview}
                    />
                  </TabsContent>
                </Tabs>
              </>
            )}
          </SheetContent>
        </Sheet>

        <Dialog open={addNodeOpen} onOpenChange={setAddNodeOpen}>
          <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-3xl">
            <DialogHeader>
              <DialogTitle>添加代理节点</DialogTitle>
              <DialogDescription>
                支持基础配置、出站 JSON 和分享链接；敏感字段都会加密保存。
              </DialogDescription>
            </DialogHeader>
            <NodeEditor draft={nodeDraft} onChange={setNodeDraft} />
            <DialogFooter className="sticky bottom-0 -mx-4 -mb-4 border-t bg-popover px-4 py-3">
              <Button variant="outline" onClick={() => setAddNodeOpen(false)}>
                取消
              </Button>
              <Button
                onClick={() => void addNode()}
                disabled={busy === 'add-node'}
              >
                {busy === 'add-node' && <Loader2 className="animate-spin" />}
                添加节点
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {speedNode && (
          <NodeSpeedDialog
            key={speedNode.id}
            name={speedNode.name}
            t={t}
            onClose={() => setSpeedNode(null)}
            measure={(options, signal) =>
              api<SpeedReport>(`/nodes/${speedNode.id}/speedtest`, {
                method: 'POST',
                body: JSON.stringify(options),
                signal,
              })
            }
          />
        )}
        <Dialog open={editNodeOpen} onOpenChange={setEditNodeOpen}>
          <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-3xl">
            <DialogHeader>
              <DialogTitle>修改代理节点</DialogTitle>
              <DialogDescription>
                可切换配置来源并修改完整凭据；保存后会校验并平滑重载真实引擎。
              </DialogDescription>
            </DialogHeader>
            <NodeEditor draft={nodeDraft} onChange={setNodeDraft} editing />
            <DialogFooter className="sticky bottom-0 -mx-4 -mb-4 border-t bg-popover px-4 py-3">
              <Button variant="outline" onClick={() => setEditNodeOpen(false)}>
                取消
              </Button>
              <Button
                onClick={() => void saveNode()}
                disabled={busy === 'save-node'}
              >
                {busy === 'save-node' && <Loader2 className="animate-spin" />}
                保存并重载
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog
          open={checkOpen}
          onOpenChange={(open) => !checkRunning && setCheckOpen(open)}
        >
          <DialogContent className="sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle>{checkTitle}</DialogTitle>
              <DialogDescription>
                {
                  '请求会通过每个节点自己的 Xray SOCKS 适配端口访问检测地址，不再使用模拟结果。'
                }
              </DialogDescription>
            </DialogHeader>
            <ProbeResultPanel
              running={checkRunning}
              reports={checkReports}
              error={checkError}
            />
            <DialogFooter>
              <Button
                onClick={() => setCheckOpen(false)}
                disabled={checkRunning}
              >
                关闭
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </Toaster>
  );
}

function NodeEditor({
  draft,
  onChange,
  editing = false,
}: {
  draft: NodeDraft;
  onChange: (draft: NodeDraft) => void;
  editing?: boolean;
}) {
  const manual = draft.manual;
  const updateManual = (values: Partial<ManualNodeConfig>) =>
    onChange({ ...draft, manual: { ...manual, ...values } });
  const hasTransport = manual.protocol !== 'hysteria2';
  const hasTls = hasTransport || manual.protocol === 'hysteria2';

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-[1fr_120px_120px]">
        <Field label="节点名称">
          <Input
            value={draft.name}
            onChange={(event) =>
              onChange({ ...draft, name: event.target.value })
            }
            placeholder="例如 US · CN2 05（JSON 标签可自动补全）"
          />
        </Field>
        <Field label="负载权重">
          <Input
            type="number"
            min={1}
            max={256}
            value={draft.weight}
            onChange={(event) =>
              onChange({ ...draft, weight: Number(event.target.value) })
            }
          />
        </Field>
        <Field label="故障优先级">
          <Input
            type="number"
            min={1}
            value={draft.priority}
            onChange={(event) =>
              onChange({ ...draft, priority: Number(event.target.value) })
            }
          />
        </Field>
      </div>
      {editing && (
        <div className="flex items-center justify-between rounded-xl border bg-slate-50 px-4 py-3">
          <div>
            <p className="text-sm font-medium">启用此节点</p>
            <p className="text-xs text-muted-foreground">
              停用后不会参与检测、选路和连接分配
            </p>
          </div>
          <Switch
            aria-label="启用此节点"
            checked={draft.enabled}
            onCheckedChange={(enabled) => onChange({ ...draft, enabled })}
          />
        </div>
      )}
      <Tabs
        value={draft.sourceType}
        onValueChange={(value) =>
          onChange({ ...draft, sourceType: value as NodeSource })
        }
      >
        <TabsList className="grid w-full grid-cols-3">
          <TabsTrigger value="manual">
            <SlidersHorizontal />
            基础配置
          </TabsTrigger>
          <TabsTrigger value="json">
            <Braces />
            JSON
          </TabsTrigger>
          <TabsTrigger value="link">
            <Link2 />
            分享链接
          </TabsTrigger>
        </TabsList>
        <TabsContent value="manual" className="mt-4 space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="协议">
              <SelectField
                value={manual.protocol}
                onChange={(value) =>
                  updateManual({
                    protocol: value as ManualNodeConfig['protocol'],
                    serverPort:
                      value === 'ss' ? 8388 : value === 'socks' ? 1080 : 443,
                    network: 'tcp',
                    encryption: value === 'vmess' ? 'auto' : 'none',
                    security: ['ss', 'socks'].includes(value) ? 'none' : 'tls',
                  })
                }
              >
                <option value="vless">VLESS</option>
                <option value="vmess">VMess</option>
                <option value="ss">Shadowsocks</option>
                <option value="trojan">Trojan</option>
                <option value="hysteria2">Hysteria2</option>
                <option value="socks">SOCKS5</option>
              </SelectField>
            </Field>
            <Field label="服务器地址">
              <Input
                value={manual.server}
                onChange={(event) =>
                  updateManual({ server: event.target.value })
                }
                placeholder="proxy.example.com"
              />
            </Field>
            <Field label="端口">
              <Input
                type="number"
                min={1}
                max={65535}
                value={manual.serverPort}
                onChange={(event) =>
                  updateManual({ serverPort: Number(event.target.value) })
                }
              />
            </Field>
          </div>

          {['vless', 'vmess'].includes(manual.protocol) && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="UUID">
                <Input
                  value={manual.uuid}
                  onChange={(event) =>
                    updateManual({ uuid: event.target.value })
                  }
                  placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                />
              </Field>
              {manual.protocol === 'vless' ? (
                <Field label="Flow">
                  <SelectField
                    value={manual.flow}
                    onChange={(value) => updateManual({ flow: value })}
                  >
                    <option value="">无</option>
                    <option value="xtls-rprx-vision">xtls-rprx-vision</option>
                  </SelectField>
                </Field>
              ) : (
                <Field label="加密方式">
                  <SelectField
                    value={manual.encryption}
                    onChange={(value) => updateManual({ encryption: value })}
                  >
                    <option value="auto">auto</option>

                    <option value="aes-128-gcm">aes-128-gcm</option>
                    <option value="chacha20-poly1305">chacha20-poly1305</option>
                  </SelectField>
                </Field>
              )}
            </div>
          )}
          {manual.protocol === 'ss' && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="加密方式">
                <SelectField
                  value={manual.method}
                  onChange={(value) => updateManual({ method: value })}
                >
                  <option value="aes-256-gcm">aes-256-gcm</option>
                  <option value="aes-128-gcm">aes-128-gcm</option>
                  <option value="chacha20-ietf-poly1305">
                    chacha20-ietf-poly1305
                  </option>
                  <option value="2022-blake3-aes-128-gcm">
                    2022-blake3-aes-128-gcm
                  </option>
                  <option value="2022-blake3-aes-256-gcm">
                    2022-blake3-aes-256-gcm
                  </option>
                </SelectField>
              </Field>
              <Field label="密码">
                <Input
                  type="password"
                  value={manual.password}
                  onChange={(event) =>
                    updateManual({ password: event.target.value })
                  }
                />
              </Field>
            </div>
          )}
          {['trojan', 'hysteria2'].includes(manual.protocol) && (
            <Field label="密码">
              <Input
                type="password"
                value={manual.password}
                onChange={(event) =>
                  updateManual({ password: event.target.value })
                }
              />
            </Field>
          )}
          {manual.protocol === 'socks' && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="用户名（可选）">
                <Input
                  value={manual.username}
                  onChange={(event) =>
                    updateManual({ username: event.target.value })
                  }
                />
              </Field>
              <Field label="密码（可选）">
                <Input
                  type="password"
                  value={manual.password}
                  onChange={(event) =>
                    updateManual({ password: event.target.value })
                  }
                />
              </Field>
            </div>
          )}

          {hasTransport && (
            <section className="rounded-xl border bg-slate-50/70 p-4">
              <div className="mb-4">
                <p className="text-sm font-medium">传输与安全</p>
                <p className="text-xs text-muted-foreground">
                  只显示当前协议和传输方式需要的字段
                </p>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="传输方式">
                  <SelectField
                    value={manual.network}
                    onChange={(value) =>
                      updateManual({
                        network: value as ManualNodeConfig['network'],
                      })
                    }
                  >
                    <option value="tcp">RAW / TCP</option>
                    <option value="ws">WebSocket</option>
                    <option value="grpc">gRPC</option>
                    <option value="httpupgrade">HTTPUpgrade</option>
                    <option value="xhttp">XHTTP</option>
                  </SelectField>
                </Field>
                <Field label="安全">
                  <SelectField
                    value={manual.security}
                    onChange={(value) =>
                      updateManual({
                        security: value as ManualNodeConfig['security'],
                      })
                    }
                  >
                    <option value="none">无</option>
                    <option value="tls">TLS</option>
                    <option value="reality">Reality</option>
                  </SelectField>
                </Field>
              </div>
              {['ws', 'httpupgrade', 'xhttp'].includes(manual.network) && (
                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  <Field label="路径">
                    <Input
                      value={manual.path}
                      onChange={(event) =>
                        updateManual({ path: event.target.value })
                      }
                      placeholder="/proxy"
                    />
                  </Field>
                  <Field label="Host">
                    <Input
                      value={manual.host}
                      onChange={(event) =>
                        updateManual({ host: event.target.value })
                      }
                    />
                  </Field>
                </div>
              )}
              {manual.network === 'xhttp' && (
                <div className="mt-4 space-y-3">
                  <Field label="XHTTP 模式">
                    <SelectField
                      value={manual.xhttpMode}
                      onChange={(xhttpMode) => updateManual({ xhttpMode })}
                    >
                      {['auto', 'packet-up', 'stream-up', 'stream-one'].map(
                        (mode) => (
                          <option key={mode} value={mode}>
                            {mode}
                          </option>
                        ),
                      )}
                    </SelectField>
                  </Field>
                  <Field label="XHTTP 扩展参数（JSON）">
                    <textarea
                      className="min-h-20 w-full rounded-lg border bg-white p-2 font-mono text-xs"
                      spellCheck={false}
                      placeholder='{"xPaddingBytes":"100-1000"}'
                      value={manual.xhttpExtra}
                      onChange={(event) =>
                        updateManual({ xhttpExtra: event.target.value })
                      }
                    />
                  </Field>
                </div>
              )}
              {manual.network === 'grpc' && (
                <div className="mt-4">
                  <Field label="gRPC Service Name">
                    <Input
                      value={manual.serviceName}
                      onChange={(event) =>
                        updateManual({ serviceName: event.target.value })
                      }
                    />
                  </Field>
                </div>
              )}
            </section>
          )}

          {hasTls &&
            (manual.security !== 'none' || manual.protocol === 'hysteria2') && (
              <section className="rounded-xl border bg-slate-50/70 p-4">
                <p className="mb-4 text-sm font-medium">
                  TLS {manual.security === 'reality' ? '/ Reality' : ''}
                </p>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="SNI">
                    <Input
                      value={manual.sni}
                      onChange={(event) =>
                        updateManual({ sni: event.target.value })
                      }
                      placeholder="默认使用服务器地址"
                    />
                  </Field>
                  {manual.protocol !== 'hysteria2' && (
                    <Field label="浏览器指纹">
                      <SelectField
                        value={manual.fingerprint}
                        onChange={(value) =>
                          updateManual({ fingerprint: value })
                        }
                      >
                        <option value="chrome">Chrome</option>
                        <option value="firefox">Firefox</option>
                        <option value="safari">Safari</option>
                        <option value="edge">Edge</option>
                        <option value="">Xray default</option>
                      </SelectField>
                    </Field>
                  )}
                </div>
                {manual.security === 'tls' && (
                  <Field label="证书 SHA-256 指纹（可选）">
                    <Input
                      value={manual.pinnedPeerCertSha256}
                      onChange={(e) =>
                        updateManual({ pinnedPeerCertSha256: e.target.value })
                      }
                    />
                  </Field>
                )}
                {manual.security === 'reality' && (
                  <div className="mt-4 grid gap-4 sm:grid-cols-2">
                    <Field label="Reality 公钥">
                      <Input
                        value={manual.realityPublicKey}
                        onChange={(event) =>
                          updateManual({ realityPublicKey: event.target.value })
                        }
                      />
                    </Field>
                    <Field label="SpiderX">
                      <Input
                        value={manual.spiderX}
                        onChange={(e) =>
                          updateManual({ spiderX: e.target.value })
                        }
                        placeholder="/"
                      />
                    </Field>
                    <Field label="Short ID">
                      <Input
                        value={manual.realityShortId}
                        onChange={(event) =>
                          updateManual({ realityShortId: event.target.value })
                        }
                      />
                    </Field>
                  </div>
                )}
              </section>
            )}

          {manual.protocol === 'hysteria2' && (
            <section className="rounded-xl border bg-slate-50/70 p-4">
              <p className="mb-4 text-sm font-medium">Hysteria2 参数</p>
              <div className="grid gap-4 sm:grid-cols-2">
                <NumberField
                  label="上行 Mbps（0 为自动）"
                  value={manual.upMbps}
                  min={0}
                  onChange={(value) => updateManual({ upMbps: value })}
                />
                <NumberField
                  label="下行 Mbps（0 为自动）"
                  value={manual.downMbps}
                  min={0}
                  onChange={(value) => updateManual({ downMbps: value })}
                />
                <Field label="混淆">
                  <SelectField
                    value={manual.obfs}
                    onChange={(value) => updateManual({ obfs: value })}
                  >
                    <option value="">无</option>
                    <option value="salamander">Salamander</option>
                  </SelectField>
                </Field>
                {manual.obfs && (
                  <Field label="混淆密码">
                    <Input
                      type="password"
                      value={manual.obfsPassword}
                      onChange={(event) =>
                        updateManual({ obfsPassword: event.target.value })
                      }
                    />
                  </Field>
                )}
              </div>
            </section>
          )}
        </TabsContent>
        <TabsContent value="json" className="mt-4 space-y-3">
          <div className="rounded-xl border border-blue-200 bg-blue-50 p-3 text-xs leading-5 text-blue-800">
            导入一个 Xray 或 3x-ui 出站。旧版 sing-box JSON
            会在保存时检查兼容性。
          </div>
          <Field label="出站 JSON">
            <textarea
              value={draft.json}
              onChange={(event) =>
                onChange({ ...draft, json: event.target.value })
              }
              spellCheck={false}
              className="min-h-80 w-full rounded-xl border border-input bg-[#0b1426] p-4 font-mono text-xs leading-5 text-slate-100 outline-none focus:border-ring focus:ring-2 focus:ring-ring/20"
            />
          </Field>
        </TabsContent>
        <TabsContent value="link" className="mt-4 space-y-3">
          <div className="rounded-xl border border-blue-200 bg-blue-50 p-3 text-xs leading-5 text-blue-800">
            支持 VLESS、VMess、Shadowsocks、Trojan、Hysteria2 与 SOCKS
            分享链接，名称留空时优先使用链接中的备注。
          </div>
          <Field label="分享链接">
            <textarea
              value={draft.uri}
              onChange={(event) =>
                onChange({ ...draft, uri: event.target.value })
              }
              className="min-h-36 w-full rounded-xl border border-input bg-background p-3 font-mono text-xs leading-5 outline-none focus:border-ring focus:ring-2 focus:ring-ring/20"
              placeholder="vless://... / vmess://... / ss://... / trojan://..."
            />
          </Field>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Metric({
  icon: Icon,
  label,
  value,
  detail,
  tone,
}: {
  icon: typeof Activity;
  label: string;
  value: string;
  detail: ReactNode;
  tone: 'blue' | 'emerald' | 'violet' | 'amber';
}) {
  const colors = {
    blue: 'bg-blue-50 text-blue-600',
    emerald: 'bg-emerald-50 text-emerald-600',
    violet: 'bg-violet-50 text-violet-600',
    amber: 'bg-amber-50 text-amber-600',
  };
  return (
    <article className="panel min-w-0 p-3 sm:p-4 xl:px-5">
      <div className="flex items-center gap-2.5">
        <div
          className={cn(
            'grid size-7 shrink-0 place-items-center rounded-lg',
            colors[tone],
          )}
        >
          <Icon className="size-4" />
        </div>
        <p className="text-[13px] font-medium text-slate-600">{label}</p>
      </div>
      <p className="my-1.5 break-words text-[17px] font-semibold tracking-tight tabular-nums min-[370px]:text-xl sm:text-2xl xl:text-[28px]">
        {value}
      </p>
      <div className="text-[11px] leading-4 text-muted-foreground tabular-nums sm:text-xs sm:leading-5">
        {detail}
      </div>
    </article>
  );
}

function OverviewDashboard({
  state,
  healthyNodes,
  totalNodes,
  avgLatency,
  historyRefresh,
  onLogs,
  onReload,
}: {
  state: AppState;
  healthyNodes: number;
  totalNodes: number;
  avgLatency: number | null;
  historyRefresh: number;
  onLogs: () => void;
  onReload: () => void;
}) {
  const speedIn = state.groups.reduce(
    (sum, group) => sum + group.stats.speedInMbps,
    0,
  );
  const speedOut = state.groups.reduce(
    (sum, group) => sum + group.stats.speedOutMbps,
    0,
  );
  const traffic = speedIn + speedOut;
  const { engine } = state;
  const cleanup = engine.maintenance?.cleanup;
  const errors = state.overviewErrors ?? [];
  return (
    <section className="min-w-0 space-y-4 sm:space-y-5">
      <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4 sm:gap-4">
        <Metric
          icon={TrendingUp}
          label="实时吞吐"
          value={formatSpeed(traffic)}
          detail={
            <span className="flex flex-wrap gap-x-2">
              <span>↓ {formatSpeed(speedOut)}</span>
              <span>↑ {formatSpeed(speedIn)}</span>
            </span>
          }
          tone="blue"
        />
        <Metric
          icon={ShieldCheck}
          label="健康节点"
          value={`${healthyNodes}/${totalNodes}`}
          detail={`${totalNodes ? Math.round((healthyNodes / totalNodes) * 100) : 0}% 可用`}
          tone="emerald"
        />
        <Metric
          icon={Gauge}
          label="平均延迟"
          value={avgLatency !== null ? `${avgLatency} ms` : '—'}
          detail="真实 HTTP 探测"
          tone="violet"
        />
        <Metric
          icon={Activity}
          label="活动连接"
          value={`${state.groups.reduce((sum, group) => sum + group.stats.connections, 0)}`}
          detail={`累计 ${state.groups.reduce((sum, group) => sum + group.stats.totalConnections, 0)} 次`}
          tone="amber"
        />
      </div>
      <TrafficPanel
        refreshId={historyRefresh}
        groups={state.groups}
        language={state.settings.uiLanguage}
        interval={state.settings.metricsSampleIntervalSeconds}
      />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <span className="lg:hidden">
          {engine.version?.split(' ').slice(0, 2).join(' ') || 'Xray'} ·{' '}
          <span>
            {engine.balancer === 'builtin'
              ? 'KitsuneGate 内置均衡器'
              : 'HAProxy'}
          </span>
        </span>
        {cleanup?.lastSuccess && !cleanup.error && (
          <span className="flex items-center gap-1.5">
            <CheckCircle2 className="size-4 text-emerald-600" />
            最近清理{' '}
            <time>
              {formatTime(cleanup.lastSuccess, state.settings.uiLanguage)}
            </time>
          </span>
        )}
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onLogs}>
            <ListTree />
            运行日志
          </Button>
          <Button variant="outline" size="sm" onClick={onReload}>
            <RefreshCw />
            重载引擎
          </Button>
        </div>
      </div>
      {errors.length > 0 && (
        <article className="rounded-2xl border border-rose-100 bg-rose-50/60 p-5">
          <div className="flex items-center gap-2 text-sm font-semibold text-rose-800">
            <AlertTriangle className="size-4" />
            本次启动后近一小时的错误
          </div>
          <div className="mt-3 grid gap-2 lg:grid-cols-2">
            {errors.map((log) => (
              <div key={log.id} className="rounded-xl bg-white/80 p-3">
                <p className="line-clamp-2 text-xs text-rose-800">
                  {log.message}
                </p>
                <p className="mt-1 text-[11px] text-rose-500">
                  {log.source} · {formatTime(log.createdAt)}
                </p>
              </div>
            ))}
          </div>
        </article>
      )}
    </section>
  );
}

function ProbeResultPanel({
  running,
  reports,
  error,
}: {
  running: boolean;
  reports: ProbeReport[];
  error: string | null;
}) {
  const results = reports.flatMap((report) => report.results);
  const passed = results.filter((result) => result.probe.ok).length;
  if (running)
    return (
      <div className="overflow-hidden rounded-2xl border bg-[#0d1c36] p-6 text-white">
        <div className="flex items-center gap-4">
          <div className="relative flex size-14 items-center justify-center">
            <span className="absolute inset-0 animate-ping rounded-full bg-blue-400/20" />
            <Loader2 className="size-8 animate-spin text-blue-400" />
          </div>
          <div>
            <p className="font-semibold">正在建立真实代理隧道</p>
            <p className="mt-1 text-xs text-slate-400">
              SOCKS5 握手 → 远端代理 → TLS → HTTP 响应
            </p>
          </div>
        </div>
        <div className="mt-6 grid grid-cols-4 gap-2">
          {['连接适配端口', '代理握手', '访问检测地址', '记录选路状态'].map(
            (step, index) => (
              <div key={step}>
                <div
                  className={cn(
                    'h-1.5 rounded-full',
                    index < 3 ? 'animate-pulse bg-blue-400' : 'bg-white/10',
                  )}
                />
                <p className="mt-2 text-[10px] text-slate-400">{step}</p>
              </div>
            ),
          )}
        </div>
      </div>
    );
  if (error)
    return (
      <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5">
        <div className="flex items-center gap-2 font-semibold text-rose-800">
          <XCircle className="size-5" />
          检测请求失败
        </div>
        <p className="mt-2 text-sm text-rose-700">{error}</p>
      </div>
    );
  if (!results.length)
    return (
      <Empty
        icon={WifiOff}
        title="没有可检测节点"
        detail="请先启用至少一个真实代理节点。"
      />
    );
  return (
    <div className="space-y-4">
      <div
        className={cn(
          'rounded-2xl p-5 text-white',
          passed === results.length
            ? 'bg-emerald-600'
            : passed
              ? 'bg-amber-500'
              : 'bg-rose-600',
        )}
      >
        <p className="text-sm opacity-80">检测完成</p>
        <div className="mt-1 flex items-end justify-between">
          <p className="text-3xl font-semibold">
            {passed} / {results.length} 通过
          </p>
          <p className="text-sm">
            耗时 {reports.reduce((sum, report) => sum + report.durationMs, 0)}{' '}
            ms
          </p>
        </div>
      </div>
      <div className="max-h-[420px] space-y-2 overflow-auto">
        {reports.map((report) => (
          <section key={report.groupId} className="rounded-xl border p-3">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <p translate="no" className="break-all text-sm font-medium">
                  {report.groupName}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {report.probeUrl}
                </p>
              </div>
              <span className="text-xs text-muted-foreground">
                {report.durationMs} ms
              </span>
            </div>
            <div className="space-y-2">
              {!report.results.length && (
                <p className="text-xs text-muted-foreground">没有可检测节点</p>
              )}
              {report.results.map((result) => (
                <div
                  key={result.id}
                  className={cn(
                    'rounded-lg border px-3 py-2',
                    result.probe.ok
                      ? 'border-emerald-100 bg-emerald-50'
                      : 'border-rose-100 bg-rose-50',
                  )}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      {result.probe.ok ? (
                        <CheckCircle2 className="size-4 text-emerald-600" />
                      ) : (
                        <XCircle className="size-4 text-rose-600" />
                      )}
                      <span
                        translate="no"
                        className="break-all text-sm font-medium"
                      >
                        {result.name}
                      </span>
                    </div>
                    <span
                      className={cn(
                        'text-sm font-semibold',
                        result.probe.ok ? 'text-emerald-700' : 'text-rose-700',
                      )}
                    >
                      {result.probe.latencyMs !== null
                        ? `${Math.round(result.probe.latencyMs)} ms`
                        : '失败'}
                    </span>
                  </div>
                  <p
                    className={cn(
                      'mt-1 pl-6 text-xs',
                      result.probe.ok ? 'text-emerald-700' : 'text-rose-700',
                    )}
                  >
                    <span className="block break-all">{result.probe.url}</span>
                    {result.successCount === undefined &&
                    result.failureCount === undefined
                      ? result.probe.error || `HTTP ${result.probe.statusCode}`
                      : result.probe.ok
                        ? `HTTP ${result.probe.statusCode} · 连续成功 ${result.successCount ?? 0} 次`
                        : `${result.probe.error} · 连续失败 ${result.failureCount ?? 0} 次`}
                  </p>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function GroupCard({
  group,
  busy,
  onDetails,
  onTest,
  onToggle,
}: {
  group: ProxyGroup;
  busy: string | null;
  onDetails: (group: ProxyGroup) => void;
  onTest: (group: ProxyGroup) => void;
  onToggle: () => void;
}) {
  const ratio = group.stats.total
    ? (group.stats.healthy / group.stats.total) * 100
    : 0;
  return (
    <article
      className={cn(
        'pool-card overflow-hidden',
        !group.enabled && 'opacity-65',
      )}
    >
      <div className="flex items-center justify-between gap-2 p-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-sm font-semibold text-blue-700">
            {group.regionCode}
          </div>
          <div className="min-w-0">
            <h3
              translate="no"
              title={group.name}
              className="truncate font-semibold"
            >
              {group.name}
            </h3>
            <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
              {group.listenHost}:{group.listenPort}
            </p>
          </div>
        </div>
        <Switch
          checked={group.enabled}
          onCheckedChange={onToggle}
          disabled={busy === 'toggle-' + group.id}
          aria-label="启用代理组"
        />
      </div>
      <div className="grid grid-cols-3 border-y bg-slate-50/70 px-2 py-3 text-center tabular-nums">
        <div>
          <p className="text-sm font-semibold">
            {group.stats.healthy}/{group.stats.total}
          </p>
          <p className="text-[11px] text-muted-foreground">健康节点</p>
        </div>
        <div className="border-x">
          <p className="text-sm font-semibold">{group.stats.connections}</p>
          <p className="text-[11px] text-muted-foreground">活动连接</p>
        </div>
        <div>
          <p className="text-sm font-semibold">{group.stats.throughputMbps}</p>
          <p className="text-[11px] text-muted-foreground">Mbps</p>
        </div>
      </div>
      <div className="space-y-3 p-4">
        <div className="flex items-center justify-between text-xs">
          <span
            title={modeDescriptions[group.mode]}
            className="text-muted-foreground"
          >
            {modeLabels[group.mode]}
          </span>
          <span className="font-medium">{Math.round(ratio)}%</span>
        </div>
        <div className="h-1 overflow-hidden rounded-full bg-slate-100">
          <div
            className={cn(
              'h-full rounded-full',
              ratio >= 75 ? 'bg-emerald-500' : 'bg-amber-500',
            )}
            style={{ width: `${ratio}%` }}
          />
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            className="flex-1"
            onClick={() => onTest(group)}
            disabled={busy === `test-${group.id}`}
          >
            <Play />
            检测
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="flex-1 text-primary"
            onClick={() => onDetails(group)}
          >
            管理
            <ArrowRight />
          </Button>
        </div>
      </div>
    </article>
  );
}

function GroupForm({
  draft,
  onChange,
  compact = false,
}: {
  draft: GroupDraft;
  onChange: (draft: GroupDraft) => void;
  compact?: boolean;
}) {
  const modeHelp =
    draft.mode === 'load_balance'
      ? `负载均衡使用“${draft.algorithm === 'leastconn' ? '加权最少连接' : draft.algorithm === 'roundrobin' ? '加权轮询' : '按权重随机'}”算法。`
      : draft.mode === 'fallback'
        ? '按节点“故障优先级”从小到大选择，主节点失败达到阈值后自动回退。'
        : draft.mode === 'latency_best'
          ? '其他节点连续两次快于当前节点且超过延迟容差时切换，两次切换至少间隔 60 秒。当前节点不可用时立即改选。'
          : '只使用节点页中手动选定的节点；选定节点不可用时连接会明确失败。';
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="代理组名称">
        <Input
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
          placeholder="例如 香港代理"
        />
      </Field>
      <Field label="地区代码">
        <Input
          value={draft.regionCode}
          onChange={(e) =>
            onChange({ ...draft, regionCode: e.target.value.toUpperCase() })
          }
          placeholder="HK"
          maxLength={4}
        />
      </Field>
      <Field label="监听地址">
        <Input
          value={draft.listenHost}
          onChange={(e) => onChange({ ...draft, listenHost: e.target.value })}
        />
      </Field>
      <Field label="监听端口">
        <Input
          type="number"
          min={1}
          max={65535}
          value={draft.listenPort}
          onChange={(e) =>
            onChange({ ...draft, listenPort: Number(e.target.value) })
          }
        />
      </Field>
      <Field label="运行模式">
        <SelectField
          value={draft.mode}
          onChange={(value) => onChange({ ...draft, mode: value as Mode })}
        >
          <option value="load_balance">负载均衡</option>
          <option value="fallback">故障回退</option>
          <option value="latency_best">延迟优选</option>
          <option value="fixed">指定节点</option>
        </SelectField>
      </Field>
      {draft.mode === 'load_balance' ? (
        <Field label="均衡算法">
          <SelectField
            value={draft.algorithm}
            onChange={(value) =>
              onChange({
                ...draft,
                algorithm: value as GroupDraft['algorithm'],
              })
            }
          >
            <option value="leastconn">加权最少连接</option>
            <option value="roundrobin">加权轮询</option>
            <option value="random">按权重随机</option>
          </SelectField>
        </Field>
      ) : (
        <div className="rounded-xl border border-dashed bg-slate-50 px-3 py-2">
          <p className="text-xs font-medium text-slate-700">
            {modeLabels[draft.mode]}专用策略
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            此模式不使用均衡算法
          </p>
        </div>
      )}
      {!compact && (
        <div className="sm:col-span-2 rounded-xl border border-blue-100 bg-blue-50 p-3 text-xs leading-5 text-blue-800">
          <Zap className="mr-1 inline size-3.5 text-blue-500" />
          {modeHelp}
        </div>
      )}
    </div>
  );
}

function HealthForm({
  draft,
  onChange,
}: {
  draft: GroupDraft;
  onChange: (draft: GroupDraft) => void;
}) {
  return (
    <>
      <Field label="检测地址（每行一个）">
        <span className="text-xs text-muted-foreground">
          按顺序检测，任一地址成功即通过。可添加独立的备用地址。
        </span>
        <span className="text-xs text-muted-foreground">
          <span>可选预期 HTTP 状态码，例如</span>{' '}
          <code>https://example.org/check 204</code>
        </span>
        <textarea
          value={draft.probeUrls.join('\n')}
          onChange={(e) =>
            onChange({ ...draft, probeUrls: e.target.value.split('\n') })
          }
          className="min-h-24 w-full rounded-lg border border-input bg-background p-3 text-sm outline-none focus:border-ring focus:ring-2 focus:ring-ring/20"
        />
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <NumberField
          label="检测间隔（秒）"
          value={draft.probeInterval}
          onChange={(value) => onChange({ ...draft, probeInterval: value })}
        />
        <NumberField
          label="超时（秒）"
          value={draft.probeTimeout}
          onChange={(value) => onChange({ ...draft, probeTimeout: value })}
        />
        <NumberField
          label="连续失败阈值"
          value={draft.fallThreshold}
          onChange={(value) => onChange({ ...draft, fallThreshold: value })}
        />
        <NumberField
          label="连续恢复阈值"
          value={draft.riseThreshold}
          onChange={(value) => onChange({ ...draft, riseThreshold: value })}
        />
        {draft.mode === 'latency_best' && (
          <NumberField
            label="延迟切换容差（ms）"
            value={draft.latencyTolerance}
            onChange={(value) =>
              onChange({ ...draft, latencyTolerance: value })
            }
          />
        )}
      </div>
      <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs leading-5 text-emerald-800">
        {
          '检测会经节点独立的 Xray SOCKS 适配端口发起真实 HTTP/HTTPS 请求。失败与恢复阈值用于抑制偶发网络抖动。'
        }
      </div>
    </>
  );
}

function NumberField({
  label,
  value,
  min = 1,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  onChange: (value: number) => void;
}) {
  return (
    <Field label={label}>
      <Input
        type="number"
        min={min}
        max={max}
        required
        aria-invalid={
          !Number.isInteger(value) ||
          value < min ||
          (max !== undefined && value > max)
        }
        value={value === 0 && min > 0 ? '' : value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </Field>
  );
}
function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <Label className="grid min-w-0 grid-cols-1 gap-2 leading-5">
      <span>{label}</span>
      {children}
    </Label>
  );
}

const NodeActionsReady = createContext(false);

function DeferredNodeActions({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    // Give the browser a frame for node names and the current selection.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() =>
        startTransition(() => setReady(true)),
      );
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <NodeActionsReady.Provider value={ready}>
      {children}
    </NodeActionsReady.Provider>
  );
}

function NodeActionBar({ children }: { children: ReactNode }) {
  const ready = useContext(NodeActionsReady);
  return (
    <div className="mt-3 grid min-h-15 grid-cols-2 gap-1 sm:flex sm:min-h-7 sm:flex-wrap sm:justify-end">
      {ready && children}
    </div>
  );
}

function NodeRow({
  node,
  language,
  selectable,
  selected,
  busy,
  onSelect,
  onEdit,
  onToggle,
  onTest,
  onSpeed,
  canMeasure,
  onDelete,
}: {
  node: ProxyNode;
  language: UiLanguage;
  selectable: boolean;
  selected: boolean;
  busy: string | null;
  onSelect: () => void;
  onEdit: () => void;
  onToggle: () => void;
  onTest: () => void;
  onSpeed: () => void;
  canMeasure: boolean;
  onDelete: () => void;
}) {
  const sourceLabel =
    node.sourceType === 'manual'
      ? '基础配置'
      : node.sourceType === 'json'
        ? 'JSON'
        : '分享链接';
  return (
    <div
      className={cn(
        'rounded-xl border p-3 transition',
        selected ? 'border-blue-300 bg-blue-50/50' : 'bg-white',
        !node.enabled && 'opacity-65',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <button
          className="min-w-0 flex-1 text-left"
          disabled={!selectable}
          aria-pressed={selectable ? selected : undefined}
          onClick={onSelect}
        >
          <div className="flex flex-wrap items-center gap-2">
            <StatusDot status={node.healthStatus} />
            <span
              translate="no"
              title={node.name}
              className="truncate text-sm font-medium"
            >
              {node.name}
            </span>
            <Badge variant="outline" className="bg-white text-[10px]">
              {sourceLabel}
            </Badge>
            {selected && <Badge className="bg-blue-600">已选择</Badge>}
          </div>
          <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
            {node.protocol.toUpperCase()} · {node.server}:{node.serverPort}
            {' · '}
            <span>适配端口</span> {node.adapterPort}
          </p>
          <p
            className={cn(
              'mt-1 text-[11px]',
              node.lastError ? 'text-rose-600' : 'text-muted-foreground',
            )}
          >
            {node.latencyMs !== null
              ? `${node.latencyMs} ms`
              : node.lastError || '等待真实检测'}{' '}
            · <span>权重</span> {node.weight} · <span>优先级</span>{' '}
            {node.priority}
          </p>
        </button>
        <Switch
          checked={node.enabled}
          onCheckedChange={onToggle}
          aria-label={translateUiText('启用此节点', language)}
          disabled={busy === 'node-toggle-' + node.id}
        />
      </div>
      <NodeActionBar>
        <Button
          variant="ghost"
          size="sm"
          onClick={onEdit}
          disabled={busy === `edit-${node.id}`}
        >
          <Pencil />
          修改
        </Button>
        <Button variant="ghost" size="sm" onClick={onTest}>
          <Play />
          真实检测
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={!canMeasure}
          onClick={onSpeed}
        >
          <Gauge />
          节点测速
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="text-destructive hover:text-destructive"
          onClick={onDelete}
        >
          <Trash2 />
          删除
        </Button>
      </NodeActionBar>
    </div>
  );
}

function matches(query: string, ...fields: (string | number)[]) {
  const term = query.trim().toLowerCase();
  return (
    !term || fields.some((value) => String(value).toLowerCase().includes(term))
  );
}

function FilterInput({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <div className="relative w-full sm:max-w-xs">
      <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
      <Input
        type="search"
        className="h-9 bg-white pl-9"
        placeholder={placeholder}
        aria-label={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function PagedRows<T>({
  rows,
  size,
  children,
}: {
  rows: T[];
  size: number;
  children: (row: T) => ReactNode;
}) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(rows.length / size);
  const current = Math.max(0, Math.min(page, pages - 1));
  return (
    <>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 px-4 py-2 text-xs tabular-nums">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="上一页"
            disabled={!current}
            onClick={() => setPage(current - 1)}
          >
            <ChevronLeft />
          </Button>
          <span aria-live="polite">
            {current + 1} / {pages}
          </span>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="下一页"
            disabled={current + 1 >= pages}
            onClick={() => setPage(current + 1)}
          >
            <ChevronRight />
          </Button>
        </div>
      )}
      {rows.slice(current * size, (current + 1) * size).map(children)}
    </>
  );
}

function NodesTable({
  rows,
  busy,
  onEdit,
  onTest,
  onSpeed,
  onToggle,
}: {
  rows: { node: ProxyNode; group: ProxyGroup }[];
  busy: string | null;
  onEdit: (node: ProxyNode) => void;
  onTest: (node: ProxyNode) => void;
  onSpeed: (node: ProxyNode) => void;
  onToggle: (node: ProxyNode) => void;
}) {
  const [search, setSearch] = useState('');
  const filtered = rows.filter(({ group, node }) =>
    matches(
      search,
      group.name,
      group.regionCode,
      group.listenPort,
      node.name,
      node.protocol,
      node.server,
      node.serverPort,
    ),
  );
  return (
    <section>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <FilterInput
          value={search}
          onChange={setSearch}
          placeholder="搜索节点、代理组或地址"
        />
        <span className="text-xs text-muted-foreground">{`${filtered.length} 条结果`}</span>
      </div>
      <div className="panel divide-y">
        {!filtered.length && (
          <Empty
            icon={Network}
            title="没有匹配的节点"
            detail={search ? '请尝试其他关键词' : '请在代理组内添加节点'}
          />
        )}
        <PagedRows rows={filtered} size={25} key={search}>
          {({ node, group }) => (
            <div
              key={node.id}
              className="grid grid-cols-[minmax(0,1fr)_minmax(0,.9fr)] items-center gap-2 px-3 py-3 hover:bg-slate-50 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(75px,.65fr)_auto] md:gap-4 md:px-5"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <StatusDot status={node.healthStatus} />
                  <span
                    className="truncate text-sm font-medium"
                    translate="no"
                    title={node.name}
                  >
                    {node.name}
                  </span>
                </div>
                <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
                  {node.server}:{node.serverPort}
                </p>
              </div>
              <div>
                <p
                  className="truncate text-sm"
                  translate="no"
                  title={group.name}
                >
                  {group.name}
                </p>
                <p className="text-xs text-muted-foreground">
                  :{group.listenPort}
                </p>
              </div>
              <div>
                <p
                  className={cn(
                    'text-sm font-medium',
                    node.healthStatus === 'unhealthy' && 'text-rose-600',
                  )}
                >
                  {node.latencyMs !== null
                    ? `${node.latencyMs} ms`
                    : node.healthStatus === 'unhealthy'
                      ? '检测失败'
                      : '待检测'}
                </p>
                <p className="text-xs text-muted-foreground">
                  {node.protocol.toUpperCase()}
                </p>
              </div>
              <div className="flex items-center justify-end gap-1">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  title="修改"
                  onClick={() => onEdit(node)}
                  disabled={busy === `edit-${node.id}`}
                >
                  <Pencil />
                  <span className="sr-only">修改</span>
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  title="真实检测"
                  onClick={() => onTest(node)}
                >
                  <Play />
                  <span className="sr-only">真实检测</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!group.enabled || !node.enabled}
                  title="节点测速"
                  aria-label="节点测速"
                  className="max-md:size-7 max-md:p-0"
                  onClick={() => onSpeed(node)}
                >
                  <Gauge />
                  <span className="hidden md:inline">节点测速</span>
                </Button>
                <Switch
                  aria-label="启用此节点"
                  disabled={busy === 'node-toggle-' + node.id}
                  checked={node.enabled}
                  onCheckedChange={() => onToggle(node)}
                />
              </div>
            </div>
          )}
        </PagedRows>
      </div>
    </section>
  );
}

function HealthCenter({
  groups,
  running,
  onTestAll,
  onOpen,
}: {
  groups: ProxyGroup[];
  running: boolean;
  onTestAll: () => void;
  onOpen: (group: ProxyGroup) => void;
}) {
  const nodes = groups
    .flatMap((group) => group.nodes)
    .filter((node) => node.enabled);
  const healthy = nodes.filter(
    (node) => node.healthStatus === 'healthy',
  ).length;
  const unknown = nodes.filter(
    (node) => node.healthStatus === 'unknown',
  ).length;
  const percent = nodes.length ? Math.round((healthy / nodes.length) * 100) : 0;
  return (
    <section className="space-y-4">
      <div className="panel p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">{`全局健康度 ${percent}%`}</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              真实 HTTP/HTTPS 探测
            </p>
          </div>
          <Button onClick={onTestAll} disabled={running}>
            {running ? <Loader2 className="animate-spin" /> : <Play />}检测全部
          </Button>
        </div>
        <div className="mt-4 flex h-1.5 overflow-hidden rounded-full bg-slate-100">
          <div className="bg-emerald-500" style={{ width: percent + '%' }} />
          <div
            className="bg-rose-500"
            style={{
              width:
                ((nodes.length - healthy - unknown) / (nodes.length || 1)) *
                  100 +
                '%',
            }}
          />
          <div
            className="bg-amber-400"
            style={{ width: (unknown / (nodes.length || 1)) * 100 + '%' }}
          />
        </div>
        <div className="mt-4 grid grid-cols-3 gap-3">
          <div>
            <strong className="text-xl text-emerald-700">{healthy}</strong>
            <p className="text-xs text-muted-foreground">健康节点</p>
          </div>
          <div>
            <strong className="text-xl text-rose-700">
              {nodes.length - healthy - unknown}
            </strong>
            <p className="text-xs text-muted-foreground">确认故障</p>
          </div>
          <div>
            <strong className="text-xl text-amber-700">{unknown}</strong>
            <p className="text-xs text-muted-foreground">阈值观察中</p>
          </div>
        </div>
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        {groups.map((group) => {
          const active = group.nodes.filter((node) => node.enabled);
          const lastCheck =
            active
              .map((node) => node.lastCheckedAt)
              .filter(Boolean)
              .sort((a, b) => String(a).localeCompare(String(b)))
              .at(-1) ?? null;
          return (
            <article key={group.id} className="panel min-w-0 p-4 sm:p-5">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex size-11 items-center justify-center rounded-xl bg-blue-50 font-bold text-blue-700">
                    {group.regionCode}
                  </div>
                  <div className="min-w-0">
                    <p
                      translate="no"
                      title={group.name}
                      className="truncate font-semibold"
                    >
                      {group.name}
                    </p>
                    <p
                      className="truncate text-xs text-muted-foreground"
                      title={group.probeUrls.join('\n')}
                    >
                      {group.probeUrls[0]}
                    </p>
                  </div>
                </div>
                <Button variant="ghost" size="sm" onClick={() => onOpen(group)}>
                  设置
                  <ArrowRight />
                </Button>
              </div>
              <div className="mt-5 flex items-end justify-between">
                <div>
                  <p className="text-3xl font-semibold tracking-tight">
                    {group.stats.healthy}
                    <span className="text-base font-normal text-muted-foreground">
                      {' '}
                      / {active.length}
                    </span>
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {`每 ${group.probeInterval}s · 超时 ${group.probeTimeout}s · 失败 ${group.fallThreshold} 次下线`}
                  </p>
                </div>
                <p className="text-xs text-muted-foreground">
                  {formatTime(lastCheck)}
                </p>
              </div>
              <div className="mt-4 space-y-2">
                {active.map((node) => (
                  <div
                    key={node.id}
                    className="grid grid-cols-[1fr_70px] items-center gap-3"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <StatusDot status={node.healthStatus} />
                      <span
                        translate="no"
                        title={node.name}
                        className="truncate text-sm"
                      >
                        {node.name}
                      </span>
                    </div>
                    <span
                      className={cn(
                        'text-right text-xs font-medium',
                        node.healthStatus === 'unhealthy' && 'text-rose-600',
                      )}
                    >
                      {node.latencyMs !== null
                        ? `${node.latencyMs} ms`
                        : node.healthStatus === 'unhealthy'
                          ? '失败'
                          : '待确认'}
                    </span>
                  </div>
                ))}
                {!active.length && (
                  <p className="rounded-lg bg-slate-50 py-4 text-center text-xs text-muted-foreground">
                    没有启用节点
                  </p>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

const EventList = memo(function EventList({
  events,
  logs,
  groups,
  refreshId,
  language,
}: {
  refreshId: number;
  language: UiLanguage;
  events: RelayEvent[];
  logs: RuntimeLog[];
  groups: ProxyGroup[];
}) {
  const [level, setLevel] = useState('all');
  const [source, setSource] = useState('all');
  const [search, setSearch] = useState('');
  const [filteredLogs, setFilteredLogs] = useState(logs);
  const [loadingLogs, setLoadingLogs] = useState(false);

  const [tab, setTab] = useState('logs');
  const [failed, setFailed] = useState(false);
  // Polling deserializes a new array every tick. Request retained logs only
  // when its head changes, a filter changes, or the user explicitly refreshes.
  const revision = logs[0]?.id;
  useEffect(() => {
    if (tab !== 'logs') return;
    const controller = new AbortController();
    let timer = window.setTimeout(load, 220);
    async function load() {
      setLoadingLogs(true);
      try {
        const params = new URLSearchParams({
          level,
          source,
          search,
          limit: '500',
        });
        const result = await api<{ logs: RuntimeLog[] }>(`/logs?${params}`, {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15000),
          ]),
        });
        if (!controller.signal.aborted) {
          setFilteredLogs(result.logs);
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) {
          setFailed(true);
          timer = window.setTimeout(load, 5000);
        }
      } finally {
        if (!controller.signal.aborted) setLoadingLogs(false);
      }
    }
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [level, source, search, revision, refreshId, tab]);

  return (
    <section>
      <Tabs value={tab} onValueChange={(value) => setTab(String(value))}>
        <TabsList>
          <TabsTrigger value="logs">核心运行日志</TabsTrigger>
          <TabsTrigger value="events">配置与检测事件</TabsTrigger>
        </TabsList>
        <TabsContent
          value="logs"
          className="mt-2 overflow-hidden rounded-xl border bg-[#111c31] text-slate-200"
        >
          <div className="border-b border-white/10 p-5 text-white">
            <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
              <div>
                <h2 className="font-semibold">实时运行日志</h2>
                <p className="text-xs text-slate-400">
                  按进程来源、等级和关键字检索已保留的日志
                </p>
              </div>
              <Badge className="w-fit bg-emerald-500/15 text-emerald-300">
                {loadingLogs ? '查询中…' : `${filteredLogs.length} 条结果`}
              </Badge>
            </div>
            <div className="mt-4 grid gap-2 sm:grid-cols-[160px_160px_1fr]">
              <SelectField
                label="全部来源"
                value={source}
                onChange={setSource}
                tone="dark"
              >
                <option value="all">全部来源</option>
                <option value="xray">代理核心 · Xray</option>
                <option value="sing-box">sing-box (legacy)</option>
                <option value="haproxy">HAProxy</option>
                <option value="api">管理 API</option>
                <option value="engine">运行管理器</option>
                <option value="balancer">内置均衡器</option>
              </SelectField>
              <SelectField
                label="全部等级"
                value={level}
                onChange={setLevel}
                tone="dark"
              >
                <option value="all">全部等级</option>
                <option value="debug">DEBUG</option>
                <option value="info">INFO</option>
                <option value="warning">WARNING</option>
                <option value="error">ERROR</option>
              </SelectField>
              <div className="relative">
                <Search className="absolute top-2.5 left-3 size-4 text-slate-500" />
                <Input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="搜索错误、节点名、端口或消息内容"
                  className="border-white/10 bg-white/5 pl-9 text-slate-100 placeholder:text-slate-500"
                />
              </div>
            </div>
          </div>
          {failed && (
            <p role="alert" className="px-5 py-2 text-sm text-amber-300">
              日志更新失败，正在重试
            </p>
          )}
          <div className="divide-y divide-white/10">
            <PagedRows
              rows={filteredLogs}
              size={50}
              key={JSON.stringify([source, level, search])}
            >
              {(log) => (
                <div
                  key={log.id}
                  className="grid gap-2 px-5 py-3 font-mono text-xs sm:grid-cols-[70px_90px_1fr_135px]"
                >
                  <span
                    className={cn(
                      'font-semibold uppercase',
                      log.level === 'error'
                        ? 'text-rose-400'
                        : log.level === 'warning'
                          ? 'text-amber-300'
                          : log.level === 'debug'
                            ? 'text-violet-300'
                            : 'text-emerald-400',
                    )}
                  >
                    {log.level}
                  </span>
                  <span className="text-blue-300">{log.source}</span>
                  <span translate="no" className="break-all text-slate-200">
                    {log.message}
                  </span>
                  <span className="text-right text-slate-400">
                    {formatTime(log.createdAt, language)}
                  </span>
                </div>
              )}
            </PagedRows>
            {!filteredLogs.length && !loadingLogs && (
              <Empty
                icon={Activity}
                title="没有匹配日志"
                detail="调整来源、等级或搜索关键字后重试。"
              />
            )}
          </div>
        </TabsContent>
        <TabsContent
          value="events"
          className="mt-4 overflow-hidden rounded-2xl border bg-white shadow-sm"
        >
          <div className="border-b px-5 py-4">
            <h2 className="font-semibold">配置与检测事件</h2>
            <p className="text-xs text-muted-foreground">
              用户操作、真实探测结果和状态变化
            </p>
          </div>
          <div className="divide-y">
            {events.map((event) => {
              const group = groups.find((item) => item.id === event.groupId);
              return (
                <div key={event.id} className="flex gap-3 px-5 py-4">
                  <div
                    className={cn(
                      'mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full',
                      event.severity === 'error'
                        ? 'bg-rose-50 text-rose-600'
                        : event.severity === 'success'
                          ? 'bg-emerald-50 text-emerald-600'
                          : 'bg-blue-50 text-blue-600',
                    )}
                  >
                    {event.severity === 'error' ? (
                      <AlertTriangle className="size-4" />
                    ) : (
                      <Activity className="size-4" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p translate="no" className="break-all text-sm">
                      {event.message}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {group ? (
                        <span translate="no">{group.name}</span>
                      ) : (
                        '系统'
                      )}{' '}
                      · {formatTime(event.createdAt, language)}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </TabsContent>
      </Tabs>
    </section>
  );
});

function MaintenanceStatus({
  tasks,
  showHealthy,
  language,
}: {
  tasks: NonNullable<AppState['engine']['maintenance']>;
  showHealthy: boolean;
  language: UiLanguage;
}) {
  const rows = (['cleanup', 'backup'] as const).filter(
    (key) => showHealthy || tasks[key].error,
  );
  if (!rows.length) return null;
  return (
    <section className="panel mb-4 grid gap-3 p-5 text-sm sm:grid-cols-2">
      <h2 className="col-span-full flex items-center gap-2 font-semibold">
        <ShieldCheck className="size-4" />
        数据库维护
      </h2>
      {rows.map((key) => {
        const task = tasks[key];
        return (
          <div key={key}>
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <span>{key === 'cleanup' ? '上次成功清理' : '最近有效备份'}</span>
              <span className="text-muted-foreground">
                {task.lastSuccess
                  ? new Date(task.lastSuccess).toLocaleString(language)
                  : '暂无记录'}
              </span>
            </div>
            {task.error && (
              <div
                role="alert"
                className="mt-1 flex items-start gap-2 break-all text-red-600"
              >
                <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                <span>连续失败次数</span>
                <span>{task.failures}</span>
                <span>{task.error}</span>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

function SettingsPanel({
  settings,
  onSaved,
}: {
  settings: AppSettings;
  onSaved: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(settings);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<'saved' | { error: string } | null>(
    null,
  );
  const valid = [
    [draft.metricsSampleIntervalSeconds, 60],
    [draft.metricsRetentionDays, 30],
    [draft.logRetentionDays, 90],
  ].every(
    ([value, max]) => Number.isInteger(value) && value >= 1 && value <= max,
  );

  async function save() {
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await api<AppSettings>('/settings', {
        method: 'PUT',
        body: JSON.stringify(draft),
      });
      setDraft(saved);
      await onSaved();
      setFeedback('saved');
    } catch (error) {
      setFeedback({
        error: error instanceof Error ? error.message : '未知错误',
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-4">
      <fieldset
        className="grid min-w-0 gap-4 xl:grid-cols-3"
        disabled={saving}
        onChange={() => setFeedback(null)}
      >
        <article className="panel p-5">
          <div className="flex items-start gap-3 xl:min-h-16">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600">
              <TrendingUp className="size-5" />
            </div>
            <div>
              <h3 className="font-semibold">流量监控</h3>
              <p className="text-xs text-muted-foreground">
                控制 HAProxy 统计套接字的读取频率与历史数据容量
              </p>
            </div>
          </div>
          <div className="mt-6 space-y-5">
            <NumberField
              label="采样间隔（秒）"
              value={draft.metricsSampleIntervalSeconds}
              min={1}
              max={60}
              onChange={(value) =>
                setDraft({ ...draft, metricsSampleIntervalSeconds: value })
              }
            />
            <p className="-mt-3 text-xs leading-5 text-muted-foreground">
              支持 1–60 秒。1 秒最接近实时，但会增加 SQLite 写入和 HAProxy
              管理套接字负载。
            </p>
            <NumberField
              label="流量明细保留天数"
              value={draft.metricsRetentionDays}
              min={1}
              max={30}
              onChange={(value) =>
                setDraft({ ...draft, metricsRetentionDays: value })
              }
            />
            <p className="-mt-3 text-xs leading-5 text-muted-foreground">
              支持 1–30 天，趋势图按所选时段自动调整聚合粒度。
            </p>
          </div>
        </article>
        <article className="panel p-5">
          <div className="flex items-start gap-3 xl:min-h-16">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-violet-50 text-violet-600">
              <Activity className="size-5" />
            </div>
            <div>
              <h3 className="font-semibold">运行日志</h3>
              <p className="text-xs text-muted-foreground">
                统一控制面板、代理核心和 HAProxy 的日志留存
              </p>
            </div>
          </div>
          <div className="mt-6 space-y-5">
            <Field label="最低记录等级">
              <SelectField
                value={draft.logLevel}
                onChange={(value) =>
                  setDraft({
                    ...draft,
                    logLevel: value as AppSettings['logLevel'],
                  })
                }
              >
                <option value="debug">Debug · 诊断明细</option>
                <option value="info">Info · 日常运行</option>
                <option value="warning">Warning · 警告及错误</option>
                <option value="error">Error · 仅错误</option>
              </SelectField>
            </Field>
            <p className="-mt-3 text-xs leading-5 text-muted-foreground">
              该等级同时应用到 Xray 输出和 KitsuneGate 日志入库过滤。
            </p>
            <NumberField
              label="日志保留天数"
              value={draft.logRetentionDays}
              min={1}
              max={90}
              onChange={(value) =>
                setDraft({ ...draft, logRetentionDays: value })
              }
            />
            <p className="-mt-3 text-xs leading-5 text-muted-foreground">
              支持 1–90 天，后台每分钟清理过期记录。
            </p>
          </div>
        </article>
        <article className="panel p-5">
          <div className="flex items-start gap-3 xl:min-h-16">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
              <Languages className="size-5" />
            </div>
            <div>
              <h3 className="font-semibold">语言与区域</h3>
              <p className="text-xs text-muted-foreground">
                选择管理面板的显示语言
              </p>
            </div>
          </div>
          <div className="mt-6 space-y-5">
            <Field label="界面语言">
              <SelectField
                value={draft.uiLanguage}
                onChange={(value) =>
                  setDraft({ ...draft, uiLanguage: value as UiLanguage })
                }
              >
                {UI_LANGUAGES.map((language) => (
                  <option key={language.value} value={language.value}>
                    {language.nativeLabel}
                  </option>
                ))}
              </SelectField>
            </Field>
            <p className="-mt-3 text-xs leading-5 text-muted-foreground">
              语言设置会保存在服务器上，并应用到所有浏览器。
            </p>
          </div>
        </article>
      </fieldset>
      <div className="panel flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
        <div
          className="min-w-0 wrap-anywhere"
          role={feedback && feedback !== 'saved' ? 'alert' : 'status'}
        >
          {feedback === 'saved' ? (
            <>
              <p className="flex items-center gap-1.5 text-sm font-medium text-emerald-700">
                <CheckCircle2 className="size-4" aria-hidden="true" />
                系统设置已保存
              </p>
              <p className="text-xs text-muted-foreground">
                采样调度、日志等级和界面语言已经实时生效。
              </p>
            </>
          ) : feedback ? (
            <>
              <p className="text-sm font-medium text-destructive">保存失败</p>
              <p className="text-xs text-destructive">{feedback.error}</p>
            </>
          ) : (
            <>
              <p className="text-sm font-medium">当前预计刷新延迟</p>
              <p className="text-xs text-muted-foreground">
                页面刷新会跟随采样间隔，最低约 1 秒。
              </p>
            </>
          )}
        </div>
        <Button onClick={() => void save()} disabled={saving || !valid}>
          {saving ? <Loader2 className="animate-spin" /> : <Save />}保存并应用
        </Button>
      </div>
    </section>
  );
}

function ConfigPreview({
  preview,
  loading,
  onReload,
}: {
  preview: { haproxy: string; xray: string } | null;
  loading: boolean;
  onReload: () => void;
}) {
  const [kind, setKind] = useState<'haproxy' | 'xray'>('haproxy');
  const activeKind = preview?.haproxy ? kind : 'xray';
  const content = preview?.[activeKind] ?? '';
  async function copy() {
    await navigator.clipboard.writeText(content);
    toast.add({ title: '配置已复制', type: 'success' });
  }
  if (loading && !preview)
    return (
      <div className="flex min-h-56 items-center justify-center text-sm text-muted-foreground">
        <Loader2 className="mr-2 size-4 animate-spin" />
        正在生成配置...
      </div>
    );
  return (
    <>
      <div className="flex items-center justify-between">
        <div className="flex rounded-lg bg-slate-100 p-1">
          <button
            disabled={!preview?.haproxy}
            onClick={() => setKind('haproxy')}
            className={cn(
              'rounded-md px-3 py-1.5 text-xs',
              activeKind === 'haproxy' && 'bg-white font-medium shadow-sm',
            )}
          >
            HAProxy
          </button>
          <button
            onClick={() => setKind('xray')}
            className={cn(
              'rounded-md px-3 py-1.5 text-xs',
              activeKind === 'xray' && 'bg-white font-medium shadow-sm',
            )}
          >
            Xray
          </button>
        </div>
        <div className="flex gap-1">
          <Button
            variant="ghost"
            size="sm"
            aria-label="刷新"
            onClick={onReload}
          >
            <RefreshCw />
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void copy()}
            disabled={!content}
          >
            <Clipboard />
            复制
          </Button>
        </div>
      </div>
      <pre className="max-h-[460px] overflow-auto rounded-xl bg-[#0b1426] p-4 text-[11px] leading-5 text-slate-200">
        <code>{content || '暂无配置'}</code>
      </pre>
    </>
  );
}

function Empty({
  icon: Icon,
  title,
  detail,
}: {
  icon: typeof Activity;
  title: string;
  detail: string;
}) {
  return (
    <div className="flex min-h-44 flex-col items-center justify-center p-8 text-center">
      <div className="flex size-11 items-center justify-center rounded-full bg-slate-100 text-slate-500">
        <Icon className="size-5" />
      </div>
      <p className="mt-3 text-sm font-medium">{title}</p>
      <p className="mt-1 max-w-sm text-xs leading-5 text-muted-foreground">
        {detail}
      </p>
    </div>
  );
}
