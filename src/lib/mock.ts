import { FieldType, SourceType, type ICategory, type IData, type IDataRange } from '@lark-base-open/js-sdk';
import type {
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
import { buildDefaultConfig, parseCustomConfig } from './config';
import { collectMetrics } from './table';

/* ------------------------------------------------------------------ *
 * 本地 Mock 宿主
 *
 * 不在飞书里打开时，用一份结构、量级都贴近真实「SKU 日报」的假数据
 * 模拟宿主，方便本地调 UI。字段名、类目树、门店成本率均按真实表校准：
 *   228 个 SKU / 6 个店铺 / 5 个一级类目 / 成交金额均值 833
 *   成本率 33%、费用率 54%、毛利率 12.7%，约 27% 的行毛利额为负
 *
 * 访问 ?mock=config / view / fullscreen 切换状态。
 * ------------------------------------------------------------------ */

const TABLES: TableMeta[] = [{ id: 'tbl_sku_daily', name: 'SKU日报' }];

const FIELDS: ICategory[] = [
  { fieldId: 'fld_skuid', fieldName: 'SKUID', fieldType: FieldType.Text },
  { fieldId: 'fld_cat1', fieldName: '一级类目', fieldType: FieldType.Text },
  { fieldId: 'fld_cat2', fieldName: '二级类目', fieldType: FieldType.Text },
  { fieldId: 'fld_cat3', fieldName: '三级类目', fieldType: FieldType.Text },
  { fieldId: 'fld_shop', fieldName: '店铺名称', fieldType: FieldType.SingleSelect },
  { fieldId: 'fld_date', fieldName: '统计日期', fieldType: FieldType.DateTime },
  { fieldId: 'fld_gmv', fieldName: '成交金额', fieldType: FieldType.Number },
  { fieldId: 'fld_order', fieldName: '下单金额', fieldType: FieldType.Number },
  { fieldId: 'fld_cost', fieldName: '货物成本', fieldType: FieldType.Number },
  { fieldId: 'fld_gross', fieldName: '毛利额', fieldType: FieldType.Number },
  { fieldId: 'fld_ship', fieldName: '配送费', fieldType: FieldType.Number },
  { fieldId: 'fld_storage', fieldName: '仓储费', fieldType: FieldType.Number },
  { fieldId: 'fld_loss', fieldName: '折损费', fieldType: FieldType.Number },
  { fieldId: 'fld_ad', fieldName: '推广费', fieldType: FieldType.Number },
  { fieldId: 'fld_bill', fieldName: '账单费用', fieldType: FieldType.Number },
  { fieldId: 'fld_tax', fieldName: '税费', fieldType: FieldType.Number },
];

/** 门店：名称、成交金额权重、成本率（按真实数据校准） */
const SHOPS = [
  { name: '摩兰德（Mitcmolard）家用电器旗舰店', weight: 0.566, costRate: 0.297 },
  { name: '旭辉家居日用专营店', weight: 0.191, costRate: 0.422 },
  { name: '摩兰德（Mitcmolard）家居旗舰店', weight: 0.18, costRate: 0.332 },
  { name: '摩兰德 MITCMOLARD生活电器旗舰店', weight: 0.041, costRate: 0.368 },
  { name: '摩兰德家纺万弈专卖店', weight: 0.016, costRate: 0.463 },
  { name: '茂鑫家用电器专营店', weight: 0.006, costRate: 0.257 },
];

/** 类目树：一级 → 二级 → 三级，权重按真实分布 */
const CATEGORY_TREE: { name: string; weight: number; children: { name: string; leaves: string[] }[] }[] = [
  {
    name: '家用电器',
    weight: 0.445,
    children: [
      { name: '厨房小电', leaves: ['养生壶', '电磁炉/电陶炉', '电饭煲', '空气炸锅'] },
      { name: '生活电器', leaves: ['加湿器', '空气净化器', '电风扇'] },
    ],
  },
  {
    name: '床上用品',
    weight: 0.222,
    children: [
      { name: '床品套件', leaves: ['四件套', '被套'] },
      { name: '床帘/蚊帐', leaves: ['床帘', '蚊帐'] },
    ],
  },
  {
    name: '灯饰照明',
    weight: 0.19,
    children: [
      { name: '台灯', leaves: ['护眼台灯', '装饰台灯'] },
      { name: '吸顶灯', leaves: ['客厅灯', '卧室灯'] },
    ],
  },
  {
    name: '生活日用',
    weight: 0.101,
    children: [
      { name: '收纳', leaves: ['收纳箱', '挂钩'] },
      { name: '清洁', leaves: ['拖把', '垃圾桶'] },
    ],
  },
  {
    name: '厨具',
    weight: 0.042,
    children: [
      { name: '锅具', leaves: ['炒锅', '汤锅'] },
      { name: '餐具', leaves: ['碗碟套装'] },
    ],
  },
];

const MONTHS = ['2026-11', '2026-12'];

interface MockRecord {
  fld_skuid: string;
  fld_cat1: string;
  fld_cat2: string;
  fld_cat3: string;
  fld_shop: string;
  fld_date: string;
  fld_month: string;
  fld_gmv: number;
  fld_order: number;
  fld_cost: number;
  fld_gross: number;
  fld_ship: number;
  fld_storage: number;
  fld_loss: number;
  fld_ad: number;
  fld_bill: number;
  fld_tax: number;
}

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function dateList(): string[] {
  const list: string[] = [];
  const start = new Date('2026-11-20T00:00:00+08:00');
  const end = new Date('2026-12-11T00:00:00+08:00');
  for (let cursor = new Date(start); cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
    list.push(
      `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(
        cursor.getDate(),
      ).padStart(2, '0')}`,
    );
  }
  return list;
}

interface SkuMaster {
  skuid: string;
  cat1: string;
  cat2: string;
  cat3: string;
  shop: string;
  baseGmv: number;
  costRate: number;
  feeRate: number;
}

const SKU_COUNT = 228;

const SKUS: SkuMaster[] = (() => {
  const rand = mulberry32(20261212);
  const skus: SkuMaster[] = [];

  const pickShop = (): (typeof SHOPS)[number] => {
    const r = rand();
    let acc = 0;
    for (const shop of SHOPS) {
      acc += shop.weight;
      if (r <= acc) return shop;
    }
    return SHOPS[0];
  };

  for (let index = 0; index < SKU_COUNT; index += 1) {
    const catRoll = rand();
    let acc = 0;
    let cat = CATEGORY_TREE[0];
    for (const item of CATEGORY_TREE) {
      acc += item.weight;
      if (catRoll <= acc) {
        cat = item;
        break;
      }
    }
    const sub = cat.children[Math.floor(rand() * cat.children.length)];
    const leaf = sub.leaves[Math.floor(rand() * sub.leaves.length)];
    const shop = pickShop();

    skus.push({
      skuid: `10${Math.floor(200000000000 + rand() * 799999999999)}`,
      cat1: cat.name,
      cat2: sub.name,
      cat3: leaf,
      shop: shop.name,
      // 长尾分布：少数 SKU 撑起大部分成交金额
      baseGmv: Math.round(40 + Math.pow(rand(), 3) * 2600),
      costRate: shop.costRate + (rand() - 0.5) * 0.1,
      feeRate: 0.52 + (rand() - 0.5) * 0.08,
    });
  }

  return skus;
})();

const RECORDS: MockRecord[] = (() => {
  const rand = mulberry32(778899);
  const days = dateList();
  const records: MockRecord[] = [];

  days.forEach(day => {
    const weekday = new Date(`${day}T00:00:00+08:00`).getDay();
    const dayFactor = weekday === 0 || weekday === 6 ? 1.18 : 1;
    const isPromo = day === '2026-12-12' || day === '2026-11-11';

    SKUS.forEach(sku => {
      // 真实数据里约一半 SKU-日没有记录
      if (rand() > 0.52) return;

      const gmv = Math.round(sku.baseGmv * dayFactor * (0.55 + rand() * 0.95) * (isPromo ? 2.2 : 1));
      const cost = Math.round(gmv * sku.costRate);
      const ship = Math.round(gmv * 0.06);
      const storage = Math.round(gmv * 0.02);
      const loss = Math.round(gmv * 0.01);
      const ad = Math.round(gmv * (sku.feeRate - 0.19));
      const bill = Math.round(gmv * 0.1);
      const tax = Math.round(gmv * 0.02);
      const gross = gmv - cost - ship - storage - loss - ad - bill - tax;

      records.push({
        fld_skuid: sku.skuid,
        fld_cat1: sku.cat1,
        fld_cat2: sku.cat2,
        fld_cat3: sku.cat3,
        fld_shop: sku.shop,
        fld_date: day,
        fld_month: day.slice(0, 7),
        fld_gmv: gmv,
        fld_order: Math.round(gmv * (0.96 + rand() * 0.06)),
        fld_cost: cost,
        fld_gross: gross,
        fld_ship: ship,
        fld_storage: storage,
        fld_loss: loss,
        fld_ad: ad,
        fld_bill: bill,
        fld_tax: tax,
      });
    });
  });

  return records;
})();

type Slicer = Record<string, string[]>;

export interface SlicerDef {
  fieldId: string;
  label: string;
  options: string[];
}

const SLICERS: SlicerDef[] = [
  { fieldId: 'fld_month', label: '时间', options: MONTHS },
  { fieldId: 'fld_shop', label: '店铺', options: SHOPS.map(shop => shop.name) },
  { fieldId: 'fld_cat1', label: '一级类目', options: CATEGORY_TREE.map(item => item.name) },
];

function matchesSlicer(record: MockRecord, slicer: Slicer): boolean {
  return SLICERS.every(({ fieldId }) => {
    const picked = slicer[fieldId];
    if (!picked || picked.length === 0) return true;
    return picked.includes(String((record as unknown as Record<string, unknown>)[fieldId]));
  });
}

function fieldName(fieldId: string): string {
  return FIELDS.find(field => field.fieldId === fieldId)?.fieldName ?? fieldId;
}

function fieldValue(record: MockRecord, fieldId: string): string {
  const value = (record as unknown as Record<string, unknown>)[fieldId];
  return value === undefined || value === null ? '空' : String(value);
}

function rollupValue(records: MockRecord[], fieldId: string, rollup: RollupKey): number {
  const values = records
    .map(record => Number((record as unknown as Record<string, unknown>)[fieldId]))
    .filter(value => Number.isFinite(value));
  if (!values.length) return 0;
  switch (rollup) {
    case 'AVERAGE':
      return values.reduce((sum, value) => sum + value, 0) / values.length;
    case 'MAX':
      return Math.max(...values);
    case 'MIN':
      return Math.min(...values);
    default:
      return values.reduce((sum, value) => sum + value, 0);
  }
}

function groupRecords(
  records: MockRecord[],
  fieldIds: string[],
): { head: string[]; list: MockRecord[] }[] {
  const map = new Map<string, { head: string[]; list: MockRecord[] }>();
  records.forEach(record => {
    const head = fieldIds.map(fieldId => fieldValue(record, fieldId));
    const key = head.join('\u0001');
    const bucket = map.get(key);
    if (bucket) bucket.list.push(record);
    else map.set(key, { head, list: [record] });
  });
  return [...map.values()];
}

/** 与真实宿主保持同样的返回结构：行首是各分组维度的值，后面跟每个指标 */
function aggregate(config: PluginConfig, slicer: Slicer): IData {
  const records = RECORDS.filter(record => matchesSlicer(record, slicer));
  const metrics = collectMetrics(config.rows, config.rollup);
  const groupFieldIds =
    config.layout === 'horizontal'
      ? [config.groupFieldId, ...config.displayFieldIds].filter(
          (fieldId, index, list) => Boolean(fieldId) && list.indexOf(fieldId) === index,
        )
      : [];

  const toCells = (list: MockRecord[], groupKey: string) =>
    metrics.map(metric => ({
      value: rollupValue(list, metric.fieldId, metric.rollup),
      text: fieldName(metric.fieldId),
      groupKey,
    }));

  if (!groupFieldIds.length) {
    return [toCells(records, '汇总')];
  }

  return groupRecords(records, groupFieldIds).map(({ head, list }) => [
    ...head.map(value => ({ value, text: value, groupKey: value })),
    ...toCells(list, head[0]),
  ]);
}

const STORAGE_KEY = 'ratio-table-mock-config';

function readUrlState(): PluginState {
  const raw = new URLSearchParams(window.location.search).get('mock');
  // 注意 FullScreen 的 S 是大写，不能靠首字母大写拼
  const map: Record<string, PluginState> = {
    create: 'Create',
    config: 'Config',
    view: 'View',
    fullscreen: 'FullScreen',
  };
  return map[raw ?? ''] ?? 'View';
}

class MockControls {
  state: PluginState = readUrlState();
  slicer: Slicer = {};
  slicers = SLICERS;
  private listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(): void {
    this.listeners.forEach(listener => listener());
  }

  setState(state: PluginState): void {
    this.state = state;
    this.emit();
  }

  toggleSlicer(fieldId: string, value: string): void {
    const current = this.slicer[fieldId] ?? [];
    this.slicer = {
      ...this.slicer,
      [fieldId]: current.includes(value) ? current.filter(item => item !== value) : [...current, value],
    };
    this.emit();
  }

  resetSlicer(): void {
    this.slicer = {};
    this.emit();
  }
}

export const mockControls = new MockControls();

class MockHost implements HostApi {
  readonly isMock = true;

  private config: PluginConfig | null = null;

  private dataListeners = new Set<(data: IData) => void>();

  private configListeners = new Set<(config: PluginConfig | null) => void>();

  constructor() {
    mockControls.subscribe(() => {
      const current = this.currentConfig();
      if (current) {
        this.dataListeners.forEach(listener => listener(aggregate(current, mockControls.slicer)));
      }
    });
  }

  get state(): PluginState {
    return mockControls.state;
  }

  private currentConfig(): PluginConfig | null {
    if (this.config) return this.config;
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) {
      try {
        this.config = parseCustomConfig({ ratioTable: JSON.parse(stored) });
      } catch {
        this.config = null;
      }
    }
    if (!this.config) {
      this.config = buildDefaultConfig(TABLES[0].id, FIELDS);
    }
    return this.config;
  }

  async getTableList(): Promise<TableMeta[]> {
    return TABLES;
  }

  async getFieldList(): Promise<ICategory[]> {
    // 本地预览没有真实视图，直接按 FIELDS 的声明顺序返回
    return FIELDS;
  }

  async getTableDataRange(): Promise<IDataRange[]> {
    return [
      { type: SourceType.ALL },
      { type: SourceType.VIEW, viewId: 'viw_valid', viewName: '剔除零成交' },
    ];
  }

  async getConfig(): Promise<PluginConfig | null> {
    return this.currentConfig();
  }

  async saveConfig(config: PluginConfig): Promise<boolean> {
    this.config = config;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    this.configListeners.forEach(listener => listener(config));
    this.dataListeners.forEach(listener => listener(aggregate(config, mockControls.slicer)));
    return true;
  }

  async getPreviewData(config: PluginConfig): Promise<IData> {
    return aggregate(config, mockControls.slicer);
  }

  async getData(): Promise<IData> {
    const config = this.currentConfig();
    return config ? aggregate(config, mockControls.slicer) : [];
  }

  /** 本地预览也走「自己读记录」这条路，保证和真实宿主同一套聚合逻辑 */
  async loadLocalTable(_tableId: string, _viewId: string): Promise<LocalTable> {
    const fields: LocalField[] = FIELDS.map(field => ({
      fieldId: field.fieldId,
      fieldName: field.fieldName,
      fieldType: field.fieldType,
    }));

    const records: LocalRecord[] = RECORDS.map((record, index) => ({
      id: `rec_${index}`,
      values: {
        fld_skuid: record.fld_skuid,
        fld_cat1: record.fld_cat1,
        fld_cat2: record.fld_cat2,
        fld_cat3: record.fld_cat3,
        fld_shop: record.fld_shop,
        fld_date: Date.parse(`${record.fld_date}T00:00:00+08:00`),
        fld_gmv: record.fld_gmv,
        fld_order: record.fld_order,
        fld_cost: record.fld_cost,
        fld_gross: record.fld_gross,
        fld_ship: record.fld_ship,
        fld_storage: record.fld_storage,
        fld_loss: record.fld_loss,
        fld_ad: record.fld_ad,
        fld_bill: record.fld_bill,
        fld_tax: record.fld_tax,
      },
    }));

    return { fields, records };
  }

  async setRendered(): Promise<boolean> {
    return true;
  }

  async getTheme(): Promise<HostTheme> {
    const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
    return dark ? DARK_THEME : LIGHT_THEME;
  }

  onDataChange(cb: (data: IData) => void): () => void {
    this.dataListeners.add(cb);
    return () => this.dataListeners.delete(cb);
  }

  onConfigChange(cb: (config: PluginConfig | null) => void): () => void {
    this.configListeners.add(cb);
    return () => this.configListeners.delete(cb);
  }

  onThemeChange(): () => void {
    return () => undefined;
  }
}

export const LIGHT_THEME: HostTheme = {
  dark: false,
  bgColor: '#ffffff',
  textColor: '#1f2329',
  subTextColor: '#646a73',
  palette: ['#3370FF', '#14C9C9', '#FF7D00', '#F53F3F', '#7816FF', '#00B42A'],
};

export const DARK_THEME: HostTheme = {
  dark: true,
  bgColor: '#1c1f23',
  textColor: '#e8eaed',
  subTextColor: '#9aa0a6',
  palette: ['#4E83FD', '#2DD4D4', '#FF9A45', '#FF6B6B', '#A56BFF', '#3FCB5B'],
};

export const mockHost = new MockHost();
