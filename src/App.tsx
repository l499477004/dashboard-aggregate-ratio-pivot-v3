import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CSSProperties } from 'react';
import type { ICategory, IData, IDataRange } from '@lark-base-open/js-sdk';
import { classifyHostError, resolveHost } from './lib/host';
import { LIGHT_THEME, mockControls } from './lib/mock';
import { buildDefaultConfig } from './lib/config';
import { EMPTY_FILTER, aggregateLocal, filterRecords, isFilterableField, pickDateField, pickFilterFields } from './lib/local';
import { computeDistribution, computePivot, computeTable } from './lib/table';
import type {
  FilterState,
  HostApi,
  HostTheme,
  LocalField,
  LocalTable,
  PluginConfig,
  PluginState,
  SortOrder,
  SortState,
  TableMeta,
} from './lib/types';
import { MetricTable } from './components/MetricTable';
import { PivotTable } from './components/PivotTable';
import { ConfigPanel } from './components/ConfigPanel';
import { FilterBar } from './components/FilterBar';
import { DevBar } from './components/DevBar';
import './styles.css';

export default function App() {
  const { t } = useTranslation();
  // 宿主错误先归类再翻译，避免把平台侧报错原样甩给用户
  const describeError = (message: string) => {
    const key = classifyHostError(message);
    return key ? t(key) : message;
  };
  const [api, setApi] = useState<HostApi | null>(null);
  const [state, setState] = useState<PluginState>('View');
  const [theme, setTheme] = useState<HostTheme>(LIGHT_THEME);
  const [config, setConfig] = useState<PluginConfig | null>(null);
  const [tables, setTables] = useState<TableMeta[]>([]);
  const [categories, setCategories] = useState<ICategory[]>([]);
  const [ranges, setRanges] = useState<IDataRange[]>([]);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  /* 自己读回来的原始记录，筛选和汇总都在本地做 */
  const [localTable, setLocalTable] = useState<LocalTable | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  /* 初始化失败时把原因直接显示在页面上，别只留一个无限转圈 */
  const [initError, setInitError] = useState('');
  const [reloadSeq, setReloadSeq] = useState(0);
  /* 读记录失败时的兜底：退回宿主汇总（不支持筛选） */
  const [fallback, setFallback] = useState<IData>([]);
  /* 配置态（含创建态）的宿主预览数据，来自 dashboard.getPreviewData */
  const [preview, setPreview] = useState<IData | null>(null);
  /* 筛选是组件上的交互，只在当前会话有效，不写进配置 */
  const [filterState, setFilterState] = useState<FilterState>(EMPTY_FILTER);
  /* 点表头排序时的临时覆盖：undefined 表示用配置里的默认排序 */
  const [sortOverride, setSortOverride] = useState<SortState | null | undefined>(undefined);

  const isConfigState = state === 'Create' || state === 'Config';

  /* 先确认跑在飞书里还是本地预览 */
  useEffect(() => {
    let alive = true;
    resolveHost().then(next => {
      if (!alive) return;
      setState(next.state);
      setApi(next);
    });
    return () => {
      alive = false;
    };
  }, []);

  /* 主题：先取一次，再订阅变更 */
  useEffect(() => {
    if (!api) return;
    let alive = true;
    api.getTheme().then(next => {
      if (alive) setTheme(next);
    });
    const off = api.onThemeChange(next => setTheme(next));
    return () => {
      alive = false;
      off();
    };
  }, [api]);

  /* 初始化：表列表 + 已有配置（没有就生成默认配置） */
  useEffect(() => {
    if (!api) return;
    let alive = true;

    async function init() {
      setReady(false);
      setInitError('');
      // 记下卡在哪一步：getTableList / getConfig / getFieldList，方便对照控制台排查
      let step = 'getTableList';
      try {
        const list = await api!.getTableList();
        if (!alive) return;
        setTables(list);

        /*
         * 创建状态下插件数据还没落库，宿主明确禁止调用 getConfig / getData，
         * 只能直接用第一张表的字段生成默认配置；配置态和展示态才去读已有配置。
         */
        let next: PluginConfig | null = null;
        if (state === 'Create') {
          step = 'getFieldList';
          const fields = await api!.getFieldList(list[0].id);
          next = buildDefaultConfig(list[0].id, fields);
        } else {
          step = 'getConfig';
          next = await api!.getConfig();
          if (!next && list[0]) {
            step = 'getFieldList';
            const fields = await api!.getFieldList(list[0].id);
            next = buildDefaultConfig(list[0].id, fields);
          }
        }
        if (!alive) return;

        if (!next) {
          setConfig(null);
          return;
        }

        setConfig(next);

        // 元数据拿不到也不能卡住首帧：空列表顶多让下拉暂时是空的
        let cats: ICategory[] = [];
        let rng: IDataRange[] = [];
        try {
          [cats, rng] = await Promise.all([
            api!.getFieldList(next.tableId, next.viewId),
            api!.getTableDataRange(next.tableId),
          ]);
        } catch (error) {
          console.warn('[插件] 字段列表/数据范围读取失败：', error);
        }
        if (!alive) return;
        setCategories(cats);
        setRanges(rng);
      } catch (error) {
        const raw = error as { message?: string; code?: number | string; log_id?: string; msg?: string };
        console.error(
          `[插件] 初始化失败（${step}）：`,
          raw?.message ?? error,
          { code: raw?.code, log_id: raw?.log_id, msg: raw?.msg },
        );
        if (alive) {
          setConfig(null);
          setInitError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (alive) setReady(true);
      }
    }

    init();
    return () => {
      alive = false;
    };
  }, [api, state]);

  /**
   * 换视图后字段顺序可能不一样（视图能调字段顺序、能隐藏字段），
   * 配置面板的下拉要跟着重新拉一次，否则还是上一个视图的顺序。
   */
  useEffect(() => {
    if (!api || !config?.tableId) return;
    let alive = true;
    api
      .getFieldList(config.tableId, config.viewId)
      .then(fields => {
        if (alive) setCategories(fields);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [api, config?.tableId, config?.viewId]);

  /**
   * 读记录。只在换表、换视图、手动刷新时重跑 —— 改筛选条件不需要重新拉数据，
   * 直接在内存里过滤，切筛选是瞬时的。
   */
  useEffect(() => {
    if (!api || !config) return;
    let alive = true;

    setLoading(true);
    setLoadError('');
    api
      .loadLocalTable(config.tableId, config.viewId)
      .then(table => {
        if (alive) setLocalTable(table);
      })
      .catch(error => {
        if (!alive) return;
        setLocalTable(null);
        setLoadError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [api, config?.tableId, config?.viewId, reloadSeq]);

  /* 读记录失败时退回宿主汇总，至少还能出数 */
  useEffect(() => {
    if (!loadError || !api || isConfigState) return;
    let alive = true;
    api
      .getData()
      .then(next => {
        if (alive) setFallback(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [loadError, api, isConfigState]);

  /**
   * 配置态 / 创建态的预览数据：按官方指南走 dashboard.getPreviewData。
   * 组件筛选栏是本地交互，宿主算不了，所以有筛选时跳过宿主调用、直接用本地聚合；
   * 宿主预览失败也会回退本地聚合，保证右侧一改配置左侧立刻能刷新。
   */
  const hasLocalFilter = filterState.filters.length > 0 || Boolean(filterState.dateFilter);
  useEffect(() => {
    if (!api || !config || !isConfigState || hasLocalFilter) {
      setPreview(null);
      return;
    }
    let alive = true;
    api
      .getPreviewData(config)
      .then(next => {
        if (alive) setPreview(next);
      })
      .catch(error => {
        console.warn('[插件] getPreviewData 失败，回退本地聚合：', error);
        if (alive) setPreview(null);
      });
    return () => {
      alive = false;
    };
  }, [api, isConfigState, config, hasLocalFilter, reloadSeq]);

  /* 全屏时容器有底色，去掉才能和仪表盘背景融合 */
  useEffect(() => {
    if (state !== 'FullScreen' || !api) return;
    const nodes = [document.documentElement, document.body];
    nodes.forEach(node => node.classList.add('fullscreen-transparent'));
    return () => nodes.forEach(node => node.classList.remove('fullscreen-transparent'));
  }, [api, state]);

  /* Mock 模式下状态切换要同步回 React */
  useEffect(() => {
    if (!api?.isMock) return;
    return mockControls.subscribe(() => setState(mockControls.state));
  }, [api]);

  /* 宿主保存配置后要立刻用新配置重算，否则展示态的卡片会停在旧设置上 */
  useEffect(() => {
    if (!api) return;
    return api.onConfigChange(next => {
      if (next) setConfig(next);
    });
  }, [api]);

  /**
   * 多维表格里的记录变了要重新取数（发布规范明确要求监听 onDataChange）。
   * 宿主给的那份 data 只当「变化信号」用 —— 我们自己的聚合口径和宿主不一样，
   * 拿它当数据会串味；但可以拿它做去重，内容没变就不重取，
   * 免得切片器拖动这类高频回调把整表记录反复拉一遍。
   */
  const lastDataKey = useRef('');
  useEffect(() => {
    if (!api || isConfigState) return;
    return api.onDataChange(next => {
      const key = JSON.stringify(next);
      if (key === lastDataKey.current) return;
      lastDataKey.current = key;
      setReloadSeq(n => n + 1);
    });
  }, [api, isConfigState]);

  /* 换表时旧筛选的字段已经不在了，清空避免筛出空表 */
  useEffect(() => {
    setFilterState(EMPTY_FILTER);
  }, [config?.tableId]);

  const patchConfig = useCallback((patch: Partial<PluginConfig>) => {
    setConfig(prev => (prev ? { ...prev, ...patch } : prev));
  }, []);

  const handleTableChange = useCallback(
    async (tableId: string) => {
      if (!api) return;
      const [cats, rng] = await Promise.all([
        api.getFieldList(tableId),
        api.getTableDataRange(tableId),
      ]);
      setCategories(cats);
      setRanges(rng);
      setConfig(prev => {
        const base = buildDefaultConfig(tableId, cats);
        if (!prev) return base;
        // 换表只重置数据源相关字段，展示样式保留
        return {
          ...base,
          title: prev.title,
          layout: prev.layout,
          decimals: prev.decimals,
          ratioDecimals: prev.ratioDecimals,
          unit: prev.unit,
          showBar: prev.showBar,
          showTotal: prev.showTotal,
          // 排序方向是使用习惯，换表后保留；排序指标是行 id，新表的行 id 全变了，重置
          sortByRatio: prev.sortByRatio,
          sortOrder: prev.sortOrder,
          negativeRed: prev.negativeRed,
          accent: prev.accent,
        };
      });
    },
    [api],
  );

  const handleSave = useCallback(async () => {
    if (!api || !config) return;
    setSaving(true);
    try {
      await api.saveConfig(config);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1800);
    } finally {
      setSaving(false);
    }
  }, [api, config]);

  const fieldNameOf = useCallback(
    (fieldId: string) => categories.find(field => field.fieldId === fieldId)?.fieldName ?? fieldId,
    [categories],
  );

  /* 筛选后还剩多少条，筛选栏要显示 */
  const filteredCount = useMemo(
    () => (localTable ? filterRecords(localTable, filterState).length : 0),
    [localTable, filterState],
  );

  /* 筛选维度：配置了就用配置的顺序，没配置就自动推断 */
  const filterFields = useMemo<LocalField[]>(() => {
    if (!localTable || !config) return [];
    const picked = config.filterFieldIds;
    if (picked.length) {
      return picked
        .map(fieldId => localTable.fields.find(field => field.fieldId === fieldId))
        .filter((field): field is LocalField => Boolean(field) && isFilterableField(field as LocalField));
    }
    return pickFilterFields(localTable, config.groupFieldId);
  }, [localTable, config]);

  const dateField = useMemo(() => (localTable ? pickDateField(localTable) : undefined), [localTable]);

  /* 字段被移出筛选维度后，它上面挂的筛选值不该继续生效 */
  const filterKey = config?.filterFieldIds.join(',') ?? '';
  useEffect(() => {
    if (!config || !config.filterFieldIds.length) return;
    const allowed = new Set(config.filterFieldIds);
    setFilterState(prev => {
      const kept = prev.filters.filter(filter => allowed.has(filter.fieldId));
      return kept.length === prev.filters.length ? prev : { ...prev, filters: kept };
    });
  }, [filterKey]);

  const data = useMemo<IData>(() => {
    if (loadError) return fallback;
    if (!config) return [];
    // 配置态优先用宿主 getPreviewData 的结果；有本地筛选或宿主预览失败时退回本地聚合
    if (isConfigState && preview && !hasLocalFilter) return preview;
    if (!localTable) return [];
    try {
      return aggregateLocal(config, localTable, filterState);
    } catch {
      return [];
    }
  }, [config, localTable, filterState, loadError, fallback, isConfigState, preview, hasLocalFilter]);

  /* 展示态：画完要告诉宿主已渲染，自动化推送才能截到图；数据变了要重新上报 */
  const renderedData = useRef<IData | null>(null);
  useEffect(() => {
    if (!api || isConfigState || !ready) return;
    if (loading && !localTable) return;
    if (!localTable && !loadError) return;
    if (renderedData.current === data) return;
    renderedData.current = data;
    api.setRendered();
  }, [api, isConfigState, ready, loading, localTable, loadError, data]);

  const tableResult = useMemo(
    () => (config && config.layout === 'vertical' ? computeTable(config, data, fieldNameOf) : null),
    [config, data, fieldNameOf],
  );

  /* 排序：配置给默认值，点表头时临时覆盖 */
  const sort = useMemo<SortState | null>(() => {
    if (sortOverride !== undefined) return sortOverride;
    if (!config?.sortByRatio) return null;
    return { rowId: config.sortRowId, order: config.sortOrder };
  }, [sortOverride, config?.sortByRatio, config?.sortRowId, config?.sortOrder]);

  /* 配置里的排序改了、或者换了表，就丢掉临时覆盖 */
  useEffect(() => {
    setSortOverride(undefined);
  }, [config?.tableId, config?.sortByRatio, config?.sortRowId, config?.sortOrder]);

  const pivotResult = useMemo(
    () => (config && config.layout === 'horizontal' ? computePivot(config, data, fieldNameOf, sort) : null),
    [config, data, fieldNameOf, sort],
  );

  const handleSort = useCallback(
    (metricIndex: number, order: SortOrder) => {
      if (!config) return;
      setSortOverride({ rowId: config.rows[metricIndex]?.id ?? '', order });
    },
    [config],
  );

  /* 拖完列宽才写回配置，拖动过程中组件内部只改 DOM */
  const handleWidthsChange = useCallback(
    (columnWidths: Record<string, number>) => {
      patchConfig({ columnWidths });
    },
    [patchConfig],
  );

  const accent = config?.accent ?? '#3370FF';

  /* 全屏展示一律按深色渲染：指南要求全屏状态下插件感知并切换深色模式 */
  const dark = theme.dark || state === 'FullScreen';
  const bgColor = state === 'FullScreen' && !theme.dark ? '#1c1f23' : theme.bgColor;

  /* 主题色带透明度后给选中态、聚焦环用；CSS 里没法从 hex 算 rgba，只能在这里算 */
  const accentTint = useMemo(() => {
    const hex = accent.replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return { weak: 'rgba(51,112,255,0.1)', line: 'rgba(51,112,255,0.3)' };
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return { weak: `rgba(${r}, ${g}, ${b}, 0.1)`, line: `rgba(${r}, ${g}, ${b}, 0.32)` };
  }, [accent]);

  /**
   * 表头、冻结列、合计行必须是实色 —— 半透明底会让滚过去的行透上来，
   * 看起来就是「数据盖住表头」。宿主给的 chartBgColor 可能是 rgba，
   * 这里统一合成到一个实色底上。
   */
  const bgSolid = useMemo(() => {
    const fallback = dark ? '#1c1f23' : '#ffffff';
    const raw = (bgColor || '').trim();
    if (!raw) return fallback;

    const hex6 = raw.match(/^#([0-9a-f]{6})$/i);
    if (hex6) return raw;

    const hex3 = raw.match(/^#([0-9a-f]{3})$/i);
    if (hex3) {
      const [r, g, b] = hex3[1].split('').map(ch => parseInt(ch + ch, 16));
      return `rgb(${r}, ${g}, ${b})`;
    }

    const rgbMatch = raw.match(/rgba?\(([^)]+)\)/i);
    if (rgbMatch) {
      const parts = rgbMatch[1].split(/[,/\s]+/).filter(Boolean).map(Number);
      const [r, g, b] = parts;
      const alpha = parts.length > 3 ? parts[3] : 1;
      if (![r, g, b].every(Number.isFinite)) return fallback;
      if (alpha >= 1) return `rgb(${r}, ${g}, ${b})`;

      // 半透明就按 alpha 合成到兜底色上，得到等价的不透明色
      const baseHex = fallback.replace('#', '');
      const br = parseInt(baseHex.slice(0, 2), 16);
      const bg = parseInt(baseHex.slice(2, 4), 16);
      const bb = parseInt(baseHex.slice(4, 6), 16);
      const mix = (front: number, back: number) => Math.round(front * alpha + back * (1 - alpha));
      return `rgb(${mix(r, br)}, ${mix(g, bg)}, ${mix(b, bb)})`;
    }

    return fallback;
  }, [bgColor, dark]);

  /* 表格下方的区间分布：只在横向布局下有意义 */
  const distribution = useMemo(() => {
    if (!config || !pivotResult || config.layout !== 'horizontal') return null;
    if (!config.distribution.enabled) return null;
    const found = config.rows.findIndex(row => row.id === config.distribution.rowId);
    const metricIndex = found >= 0 ? found : 0;
    const label = pivotResult.metrics[metricIndex]?.label;
    if (!label) return null;
    return {
      label,
      buckets: computeDistribution(pivotResult.rows, metricIndex, config.distribution.bounds),
    };
  }, [config, pivotResult]);

  if (!api) {
    return (
      <div className="app theme-light">
        <main className="stage">
          <div className="placeholder">{t('app.connecting')}</div>
        </main>
      </div>
    );
  }

  const pending = !ready || (loading && !localTable);

  return (
    <div
      className={`app ${dark ? 'theme-dark' : 'theme-light'} ${isConfigState ? 'app-config' : ''}`}
      style={
        {
          '--accent': accent,
          '--accent-weak': accentTint.weak,
          '--accent-line': accentTint.line,
          '--text': theme.textColor,
          '--sub': theme.subTextColor,
          '--bg': bgColor,
          '--bg-solid': bgSolid,
        } as CSSProperties
      }
    >
      <main className="stage">
        {!pending && config && localTable && (
          <FilterBar
            table={localTable}
            state={filterState}
            fields={filterFields}
            dateField={dateField}
            total={localTable.records.length}
            filtered={filteredCount}
            loading={loading}
            error={loadError}
            onChange={setFilterState}
            onReload={() => setReloadSeq(n => n + 1)}
          />
        )}

        {pending ? (
          <div className="placeholder">{t('app.loadingData')}</div>
        ) : !config ? (
          <div className="placeholder">{initError ? describeError(initError) : t('app.noConfig')}</div>
        ) : loadError && !fallback.length ? (
          <div className="placeholder">
            {t('app.loadTableFailed', { error: describeError(loadError) })}
            <br />
            {t('app.loadTableFailedTip')}
          </div>
        ) : config.layout === 'horizontal' && pivotResult ? (
          <PivotTable
            config={config}
            result={pivotResult}
            groupLabel={fieldNameOf(config.groupFieldId) || t('app.groupFallback')}
            displayLabels={config.displayFieldIds.map(fieldNameOf)}
            distribution={distribution}
            onSort={handleSort}
            onWidthsChange={handleWidthsChange}
          />
        ) : tableResult ? (
          <MetricTable config={config} result={tableResult} />
        ) : (
          <div className="placeholder">{t('app.calculating')}</div>
        )}
      </main>

      {isConfigState && (
        <ConfigPanel
          config={config}
          tables={tables}
          categories={categories}
          ranges={ranges}
          saving={saving}
          saved={saved}
          onPatch={patchConfig}
          onTableChange={handleTableChange}
          onSave={handleSave}
        />
      )}

      {api.isMock && <DevBar />}
    </div>
  );
}
