import {
  DashboardState,
  bitable,
  dashboard,
  type ICategory,
  type IData,
  type IDataCondition,
  type IDataRange,
  type IDashboardTheme,
} from '@lark-base-open/js-sdk';
import type {
  CellValue,
  HostApi,
  HostTheme,
  LocalField,
  LocalRecord,
  LocalTable,
  PluginConfig,
  PluginState,
  RollupKey,
  TableMeta,
} from './types';
import { buildCondition, buildDefaultConfig, createRow, parseCustomConfig, serializeConfig } from './config';
import { mockHost, LIGHT_THEME } from './mock';

/** 文本段、选项、人员等结构化单元格统一取可读文本 */
function segmentText(item: unknown): string {
  if (item === null || item === undefined) return '';
  if (typeof item === 'string') return item;
  if (typeof item === 'number') return String(item);
  if (typeof item === 'boolean') return item ? '是' : '否';
  if (typeof item === 'object') {
    const record = item as Record<string, unknown>;
    if (typeof record.text === 'string') return record.text;
    if (typeof record.name === 'string') return record.name;
  }
  return '';
}

/**
 * 把 SDK 的单元格值归一化成 number | string | null：
 * 数值/日期保持 number（日期是毫秒时间戳），文本/选项/人员/公式转成字符串。
 */
function cellToValue(cell: unknown): CellValue {
  if (cell === null || cell === undefined) return null;
  if (typeof cell === 'number') return Number.isFinite(cell) ? cell : null;
  if (typeof cell === 'string') return cell;
  if (typeof cell === 'boolean') return cell ? '是' : '否';
  if (Array.isArray(cell)) {
    const parts = cell.map(segmentText).filter(part => part !== '');
    return parts.length ? parts.join(',') : null;
  }
  const text = segmentText(cell);
  return text || null;
}

const STATE_MAP: Record<string, PluginState> = {
  [DashboardState.Create]: 'Create',
  [DashboardState.Config]: 'Config',
  [DashboardState.View]: 'View',
  [DashboardState.FullScreen]: 'FullScreen',
};

/** 宿主里 state 一定有值；浏览器里读不到或抛错就当本地预览 */
function readHostState(): PluginState | null {
  try {
    const state = dashboard.state;
    return state ? STATE_MAP[state] ?? null : null;
  } catch {
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('host-probe-timeout')), ms);
    promise.then(
      value => {
        window.clearTimeout(timer);
        resolve(value);
      },
      error => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function toHostTheme(theme: IDashboardTheme): HostTheme {
  const dark = String(theme.theme).toUpperCase() === 'DARK';
  return {
    dark,
    bgColor: theme.chartBgColor || (dark ? '#1c1f23' : '#ffffff'),
    textColor: theme.labelColorTokenList?.[0] ?? (dark ? '#e8eaed' : '#1f2329'),
    subTextColor: dark ? '#9aa0a6' : '#646a73',
    palette: theme.themePalette?.length ? theme.themePalette : LIGHT_THEME.palette,
  };
}

class SdkHost implements HostApi {
  readonly isMock = false;

  readonly state: PluginState;

  /** 数据范围缓存，构建 dataCondition 时要用 viewName */
  private rangeCache = new Map<string, IDataRange[]>();

  constructor(state: PluginState) {
    this.state = state;
  }

  async getTableList(): Promise<TableMeta[]> {
    /*
     * 优先用 getTableMetaList：一次调用就带回全部表的 id 和表名，不用再对每张表
     * 单独发 getName（N+1）。市场插件里 getName 会走宿主代理的 OpenAPI，应用未发布时
     * 会被拒（currently in creation status）；getTableMetaList 由宿主本地返回，不受影响。
     */
    try {
      const metas = await withTimeout(bitable.base.getTableMetaList(), 5000);
      if (metas?.length) {
        return metas.map(meta => ({ id: meta.id, name: meta.name || meta.id }));
      }
    } catch (error) {
      console.warn('[插件] getTableMetaList 不可用，回退 getTableList：', error);
    }
    const tables = await withTimeout(bitable.base.getTableList(), 5000);
    return withTimeout(
      Promise.all(tables.map(async table => ({ id: table.id, name: await table.getName() }))),
      5000,
    );
  }

  async getFieldList(tableId: string, viewId?: string): Promise<ICategory[]> {
    /*
     * 飞书发布规范：拉字段列表要用 View 模块，保证返回顺序和视图里看到的一致。
     * 但仪表盘插件里 View 模块不一定可用（实测会卡住/抛错），所以加超时兜底：
     * 拿不到就退回 dashboard.getCategories，宁可顺序不保证，也不能让整页卡在「正在读取数据」。
     */
    try {
      const table = await withTimeout(bitable.base.getTable(tableId), 3000);
      const views = await withTimeout(table.getViewList(), 3000);
      const view = (viewId ? views.find(item => item.id === viewId) : undefined) ?? views[0];
      if (view && typeof view.getFieldMetaList === 'function') {
        const metas = await withTimeout(view.getFieldMetaList(), 3000);
        if (metas?.length) {
          return metas.map(meta => ({ fieldId: meta.id, fieldName: meta.name, fieldType: meta.type }));
        }
      }
    } catch (error) {
      console.warn('[插件] View 模块字段列表不可用，回退 getCategories：', error);
    }
    return dashboard.getCategories(tableId);
  }

  async getTableDataRange(tableId: string): Promise<IDataRange[]> {
    const ranges = await withTimeout(dashboard.getTableDataRange(tableId), 5000);
    this.rangeCache.set(tableId, ranges);
    return ranges;
  }

  async getConfig(): Promise<PluginConfig | null> {
    // 创建状态下数据还没落库，宿主会拒绝 getConfig，这里直接兜住避免误调
    if (this.state === 'Create') return null;
    const raw = await withTimeout(dashboard.getConfig(), 5000);
    const parsed = parseCustomConfig(raw.customConfig);
    const condition = raw.dataConditions?.[0];

    // 正常情况：customConfig 在、表也没换，直接用
    if (parsed && (!condition?.tableId || condition.tableId === parsed.tableId)) return parsed;

    /*
     * 副本场景：仪表盘或多维表格被复制后，宿主会按自己的记录重写 dataConditions
     * 里的表 id / 字段 id，而 customConfig 是我们自己存的，里面还是旧 id。
     * 这时只信 dataConditions —— 它是宿主亲手写的，字段 id 一定对新表有效。
     */
    if (!condition?.tableId) return parsed;
    try {
      return await this.recoverConfig(condition, parsed);
    } catch {
      // 复原失败就退回原配置，至少不比现在更糟
      return parsed;
    }
  }

  /**
   * 用 dataConditions 重建配置。series / groups 里的字段 id 是宿主写的，对新表有效，
   * 纯展示类的设置（标题、小数位、单位、配色、进度条区间）从旧配置里搬过来。
   */
  private async recoverConfig(
    condition: IDataCondition,
    previous: PluginConfig | null,
  ): Promise<PluginConfig | null> {
    const viewId =
      condition.dataRange && 'viewId' in condition.dataRange ? condition.dataRange.viewId : '';
    const fields = await this.getFieldList(condition.tableId, viewId);
    if (!fields.length) return previous;

    const exists = (fieldId: string) => fields.some(field => field.fieldId === fieldId);

    // 先要一份一定能出数的默认配置做底
    const base = buildDefaultConfig(condition.tableId, fields);
    base.viewId = viewId;

    const series = Array.isArray(condition.series) ? condition.series.filter(item => exists(item.fieldId)) : [];
    if (series.length) {
      base.rows = series.map(item => createRow(item.fieldId));
      // 聚合方式是全局的，取第一个指标的就行
      base.rollup = (series[0].rollup as RollupKey) ?? base.rollup;
    }

    const groups = (condition.groups ?? []).map(group => group.fieldId).filter(exists);
    // 没分组就留着默认的行维度，别把表格搞成空的
    if (groups.length) {
      base.groupFieldId = groups[0];
      base.displayFieldIds = groups.slice(1, 3);
    }

    if (!previous) return base;

    // 只搬和字段 id 无关的设置
    return {
      ...base,
      layout: groups.length ? 'horizontal' : previous.layout,
      title: previous.title,
      decimals: previous.decimals,
      ratioDecimals: previous.ratioDecimals,
      unit: previous.unit,
      showBar: previous.showBar,
      showTotal: previous.showTotal,
      sortByRatio: previous.sortByRatio,
      sortOrder: previous.sortOrder,
      negativeRed: previous.negativeRed,
      accent: previous.accent,
      ratioBar: previous.ratioBar,
      distribution: { ...previous.distribution, rowId: '' },
      columnWidths: {},
      baseRowId: '',
      sortRowId: '',
      filterFieldIds: [],
    };
  }

  async saveConfig(config: PluginConfig): Promise<boolean> {
    const condition = buildCondition(config, await this.rangesOf(config.tableId));
    return dashboard.saveConfig({
      dataConditions: [condition],
      customConfig: serializeConfig(config),
    });
  }

  async getPreviewData(config: PluginConfig): Promise<IData> {
    const ranges = await this.rangesOf(config.tableId);
    try {
      return await dashboard.getPreviewData(buildCondition(config, ranges));
    } catch (error) {
      // 仪表盘分组维度有上限，超了会被宿主拒绝；逐级砍掉展示列再试
      for (const count of [1, 0]) {
        if (config.displayFieldIds.length <= count) continue;
        try {
          const fallback = { ...config, displayFieldIds: config.displayFieldIds.slice(0, count) };
          return await dashboard.getPreviewData(buildCondition(fallback, ranges));
        } catch {
          // 继续降级
        }
      }
      throw error;
    }
  }

  async getData(): Promise<IData> {
    // 创建状态与配置状态不允许调用 getData，展示态 / 全屏态才取
    if (this.state === 'Create' || this.state === 'Config') return [];
    return dashboard.getData();
  }

  /**
   * 自己读记录：仪表盘切片器不会传给插件，只能自己筛。
   * 分页拉全量（单页上限 200），按 viewId 拉能顺带继承视图自带的筛选。
   */
  async loadLocalTable(tableId: string, viewId: string): Promise<LocalTable> {
    // 每一页都设超时：卡住时让 App 收到 error，而不是无限停在「正在读取数据」
    const table = await withTimeout(bitable.base.getTable(tableId), 5000);
    // 字段顺序沿用 View 模块的口径，和配置面板里的下拉保持一致
    const fields: LocalField[] = (await this.getFieldList(tableId, viewId)).map(meta => ({
      fieldId: meta.fieldId,
      fieldName: meta.fieldName,
      fieldType: meta.fieldType,
    }));

    const records: LocalRecord[] = [];
    let pageToken: string | undefined;

    // 上限 500 页 = 10 万行，正常 SKU 明细远远用不到，纯粹防死循环
    for (let page = 0; page < 500; page += 1) {
      const result = await withTimeout(
        table.getRecords({
          pageSize: 200,
          pageToken,
          ...(viewId ? { viewId } : {}),
        }),
        10000,
      );

      result.records.forEach(record => {
        const values: Record<string, CellValue> = {};
        fields.forEach(field => {
          values[field.fieldId] = cellToValue(record.fields[field.fieldId]);
        });
        records.push({ id: record.recordId, values });
      });

      if (!result.hasMore || !result.pageToken) break;
      pageToken = result.pageToken;
    }

    return { fields, records };
  }

  async setRendered(): Promise<boolean> {
    return dashboard.setRendered();
  }

  async getTheme(): Promise<HostTheme> {
    return toHostTheme(await dashboard.getTheme());
  }

  onDataChange(cb: (data: IData) => void): () => void {
    return dashboard.onDataChange(({ data }) => cb(data));
  }

  onConfigChange(cb: (config: PluginConfig | null) => void): () => void {
    return dashboard.onConfigChange(({ data }) => cb(parseCustomConfig(data.customConfig)));
  }

  onThemeChange(cb: (theme: HostTheme) => void): () => void {
    return dashboard.onThemeChange(({ data }) => cb(toHostTheme(data)));
  }

  private async rangesOf(tableId: string): Promise<IDataRange[]> {
    const cached = this.rangeCache.get(tableId);
    if (cached) return cached;
    return this.getTableDataRange(tableId);
  }
}

/**
 * 把宿主返回的英文错误归到可翻译的类别上。
 * 最常见的 `currently in creation status` 是开放平台应用还没发布，
 * 不是插件故障——原样显示英文会让人误判成代码 bug。
 */
export type HostErrorKey = 'err.appNotPublished' | 'err.hostTimeout' | 'err.noPermission';

export function classifyHostError(message: string): HostErrorKey | null {
  const m = (message || '').toLowerCase();
  if (m.includes('currently in creation status')) return 'err.appNotPublished';
  if (m.includes('host-probe-timeout') || m.includes('timeout') || m.includes('timed out')) {
    return 'err.hostTimeout';
  }
  if (
    m.includes('permission') ||
    m.includes('forbidden') ||
    m.includes('denied') ||
    m.includes('1061045') ||
    m.includes('1254')
  ) {
    return 'err.noPermission';
  }
  return null;
}

let resolved: HostApi | null = null;
let pending: Promise<HostApi> | null = null;

/**
 * 判断当前是不是真的跑在飞书仪表盘里。
 * 显式 ?mock= → 本地预览；否则在 iframe 里且能读到 dashboard.state 就认为是真宿主，
 * 不再用表列表做探针 —— 探针失败会静默落到 Mock，把真实报错藏起来，
 * 用户看到的反而是演示数据，问题更难定位。
 */
export function resolveHost(): Promise<HostApi> {
  if (resolved) return Promise.resolve(resolved);
  if (pending) return pending;

  pending = (async () => {
    const forcedMock = new URLSearchParams(window.location.search).has('mock');
    const inFrame = window.self !== window.top;
    const state = forcedMock ? null : readHostState();

    if (state && inFrame) {
      resolved = new SdkHost(state);
      return resolved;
    }
    resolved = mockHost;
    return resolved;
  })();

  return pending;
}
