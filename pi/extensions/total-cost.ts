/**
 * Total Cost Extension
 *
 * Adds a `/total-cost` command that scans saved pi sessions and retained
 * subagent transcripts. When `PI_CODING_AGENT_SESSION_DIR` or
 * `PI_SUBAGENT_SESSIONS_DIR` is set (such as inside a sandbox), only the
 * configured store(s) are scanned without probing default unsandboxed stores.
 * Outside a sandbox (neither override set), all four stores under
 * `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`) are scanned without
 * double-counting: `sessions`, `subagent-sessions`, `nono-sessions`, and
 * `nono-subagent-sessions`.
 * Shows cumulative LLM cost, message count, and
 * distinct sessions that contributed. By default the cost is also broken down
 * per model, with one extra column per model. In the TUI, Month and Cost stay
 * fixed while Left/Right scroll the remaining columns; Home/End jump to either
 * end.
 *
 * Optional arguments:
 *   - `no-model-breakdown` suppresses the per-model columns and shows totals
 *     only.
 *   - any other word is treated as a model-name filter: only models whose name
 *     contains one of the given substrings are counted, and the cost, message,
 *     and session columns reflect just those models (for example `claude`
 *     restricts the table to Claude models). Filters and `no-model-breakdown`
 *     can be combined.
 *
 * Costs come from `usage.cost.total` on assistant messages and standalone
 * usage entries (including cache warming), attributed to their `model`.
 * Tool-result usage (including classifiers and aggregated nested calls) is
 * counted once in a separate `tools` bucket, without model attribution.
 * Only assistant messages contribute to message counts. Months are bucketed
 * by the entry-level ISO timestamp (UTC).
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from '@earendil-works/pi-coding-agent';
import {DynamicBorder} from '@earendil-works/pi-coding-agent';
import {
  Container,
  Text,
  matchesKey,
  sliceByColumn,
  visibleWidth,
} from '@earendil-works/pi-tui';
import {createHash} from 'node:crypto';
import {readFile, readdir, realpath, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';

import {queueDialog} from './lib/dialog.js';

const UNKNOWN_MODEL = 'unknown';
const TOOL_USAGE_MODEL = 'tools';

const NO_MODEL_BREAKDOWN_FLAG = 'no-model-breakdown';

interface ModelStats {
  cost: number;
  messages: number;
  sessions: Set<string>;
}

interface RawData {
  months: Map<string, Map<string, ModelStats>>; // month -> model -> stats
  files: number;
  skippedFiles: number;
  sources: string[];
}

type ModelFilter = (model: string) => boolean;

interface MonthBucket {
  month: string; // YYYY-MM
  cost: number;
  messages: number;
  sessions: Set<string>;
  modelCost: Map<string, number>;
}

interface Totals {
  cost: number;
  messages: number;
  sessions: number;
  files: number;
  skippedFiles: number;
  sources: string[];
  byMonth: MonthBucket[];
  models: string[]; // model names ordered by total cost, descending
  modelTotals: Map<string, number>;
}

interface SessionStore {
  dir: string;
  includeTopLevel: boolean;
}

function expandTilde(value: string): string {
  if (value === '~') {
    return homedir();
  }
  if (value.startsWith('~/')) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

function getAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  return resolve(
    configured ? expandTilde(configured) : join(homedir(), '.pi', 'agent'),
  );
}

function getSessionStores(): SessionStore[] {
  const sessionOverride = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  const subagentOverride = process.env.PI_SUBAGENT_SESSIONS_DIR?.trim();

  const raw: SessionStore[] = sessionOverride || subagentOverride
    ? [
      ...(sessionOverride
        ? [{dir: resolve(expandTilde(sessionOverride)), includeTopLevel: true}]
        : []),
      ...(subagentOverride
        ? [{
          dir: resolve(expandTilde(subagentOverride)),
          includeTopLevel: false,
        }]
        : []),
    ]
    : (() => {
      const base = getAgentDir();
      return [
        {dir: join(base, 'sessions'), includeTopLevel: false},
        {dir: join(base, 'subagent-sessions'), includeTopLevel: false},
        {dir: join(base, 'nono-sessions'), includeTopLevel: true},
        {dir: join(base, 'nono-subagent-sessions'), includeTopLevel: false},
      ];
    })();

  const merged = new Map<string, SessionStore>();
  for (const store of raw) {
    const existing = merged.get(store.dir);
    if (existing) {
      existing.includeTopLevel = existing.includeTopLevel ||
        store.includeTopLevel;
    } else {
      merged.set(store.dir, {...store});
    }
  }
  return [...merged.values()];
}

function formatSources(sources: string[]): string {
  if (sources.length <= 1) {
    return sources[0] ?? '';
  }
  if (sources.length === 2) {
    return `${sources[0]} and ${sources[1]}`;
  }
  return `${sources.slice(0, -1).join(', ')}, and ${sources.at(-1)}`;
}

async function listSessionFiles(store: SessionStore): Promise<string[]> {
  const result: string[] = [];
  let entries: string[];
  try {
    entries = await readdir(store.dir);
  } catch {
    return result;
  }

  for (const entry of entries) {
    const entryPath = join(store.dir, entry);
    let st;
    try {
      st = await stat(entryPath);
    } catch {
      continue;
    }
    if (st.isFile()) {
      if (store.includeTopLevel && entry.endsWith('.jsonl')) {
        result.push(entryPath);
      }
      continue;
    }
    if (!st.isDirectory()) {
      continue;
    }
    let files: string[];
    try {
      files = await readdir(entryPath);
    } catch {
      continue;
    }
    for (const file of files) {
      if (file.endsWith('.jsonl')) {
        result.push(join(entryPath, file));
      }
    }
  }
  return result;
}

async function canonicalFilePath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return resolve(filePath);
  }
}

function bucketKey(timestamp: string | number | undefined): string | null {
  if (timestamp === undefined || timestamp === null) {
    return null;
  }
  const d = typeof timestamp === 'number'
    ? new Date(timestamp)
    : new Date(timestamp);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

async function collectData(): Promise<RawData> {
  // Only scan the known session layouts, never bus logs or arbitrary task files.
  const stores = getSessionStores();
  const seenFiles = new Set<string>();
  const files: string[] = [];
  for (const store of stores) {
    for (const file of await listSessionFiles(store)) {
      const canonical = await canonicalFilePath(file);
      if (seenFiles.has(canonical)) {
        continue;
      }
      seenFiles.add(canonical);
      files.push(file);
    }
  }

  const months = new Map<string, Map<string, ModelStats>>();
  const seenEntries = new Set<string>();
  let skippedFiles = 0;

  for (const file of files) {
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      skippedFiles++;
      continue;
    }

    const lines = raw.split('\n');
    for (const line of lines) {
      if (!line) {
        continue;
      }
      let entry: any;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // tolerate corrupt/partial trailing lines
      }

      const isUsage = entry?.type === 'usage';
      if (!isUsage && entry?.type !== 'message') {
        continue;
      }
      const record = isUsage ? entry : entry.message;
      const isAssistant = !isUsage && record?.role === 'assistant';
      const isToolResult = !isUsage && record?.role === 'toolResult';
      if (!record || (!isUsage && !isAssistant && !isToolResult)) {
        continue;
      }

      // Pi rolls nested-call usage into the parent tool result. Do not also
      // traverse nestedCalls or tool-specific details: that would count twice.
      const cost = record.usage?.cost?.total;
      if (
        typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0
      ) {
        continue;
      }

      // Prefer entry-level ISO timestamp; fall back to message timestamp (unix ms).
      const month = bucketKey(entry.timestamp) ?? bucketKey(record.timestamp);
      if (!month) {
        continue;
      }

      // Forks copy entry IDs and billing records, but can re-chain parentId
      // when labels are removed. Include the record as well as its short ID
      // so unrelated entries with colliding IDs are not discarded. Legacy
      // entries without IDs cannot be reliably deduplicated.
      let duplicate = false;
      if (typeof entry.id === 'string' && entry.id) {
        const key = createHash('sha256')
          .update(JSON.stringify({...entry, parentId: undefined}))
          .digest('hex');
        duplicate = seenEntries.has(key);
        seenEntries.add(key);
      }

      // A tool result may pool several models, so do not attribute its cost
      // to the surrounding assistant or a model named in tool-specific data.
      const model = isToolResult
        ? TOOL_USAGE_MODEL
        : typeof record.model === 'string' && record.model.trim()
        ? record.model
        : UNKNOWN_MODEL;

      let byModel = months.get(month);
      if (!byModel) {
        byModel = new Map();
        months.set(month, byModel);
      }
      let stats = byModel.get(model);
      if (!stats) {
        stats = {cost: 0, messages: 0, sessions: new Set()};
        byModel.set(model, stats);
      }
      if (!duplicate) {
        stats.cost += cost;
        stats.messages += isAssistant ? 1 : 0;
      }
      // Count saved sessions containing matching usage, including forks,
      // independently of which copy supplied the unique billing record.
      stats.sessions.add(file);
    }
  }

  return {
    months,
    files: files.length,
    skippedFiles,
    sources: stores.map((store) => store.dir),
  };
}

function summarize(raw: RawData, filter: ModelFilter | null): Totals {
  const byMonth: MonthBucket[] = [];
  let totalCost = 0;
  let totalMessages = 0;
  const allSessions = new Set<string>();
  const modelTotals = new Map<string, number>();

  for (const [month, byModel] of raw.months) {
    let cost = 0;
    let messages = 0;
    const sessions = new Set<string>();
    const modelCost = new Map<string, number>();

    for (const [model, stats] of byModel) {
      if (filter && !filter(model)) {
        continue;
      }
      cost += stats.cost;
      messages += stats.messages;
      for (const file of stats.sessions) {
        sessions.add(file);
      }
      modelCost.set(model, stats.cost);
      modelTotals.set(model, (modelTotals.get(model) ?? 0) + stats.cost);
    }

    if (modelCost.size === 0) {
      continue; // no models matched the filter this month
    }

    byMonth.push({month, cost, messages, sessions, modelCost});
    totalCost += cost;
    totalMessages += messages;
    for (const file of sessions) {
      allSessions.add(file);
    }
  }

  byMonth.sort((a, b) => (a.month < b.month ? 1 : -1));

  const models = [...modelTotals.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([name]) => name);

  return {
    cost: totalCost,
    messages: totalMessages,
    sessions: allSessions.size,
    files: raw.files,
    skippedFiles: raw.skippedFiles,
    sources: raw.sources,
    byMonth,
    models,
    modelTotals,
  };
}

function fmtMoney(n: number): string {
  return `$${n.toFixed(2)}`;
}

function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}

type Align = 'left' | 'right';

interface ColumnSpec {
  header: string;
  align: Align;
  dataColor: string;
  totalColor: string;
}

interface TableModel {
  columns: ColumnSpec[];
  rows: string[][]; // one entry per month, parallel to columns
  totalRow: string[];
}

const COL_GAP = '  ';

function pad(s: string, width: number, align: Align): string {
  const fill = ' '.repeat(Math.max(0, width - visibleWidth(s)));
  return align === 'left' ? s + fill : fill + s;
}

function buildTableModel(totals: Totals, showModels: boolean): TableModel {
  const models = showModels ? totals.models : [];

  const columns: ColumnSpec[] = [
    {header: 'Month', align: 'left', dataColor: 'accent', totalColor: 'accent'},
    {
      header: 'Cost',
      align: 'right',
      dataColor: 'warning',
      totalColor: 'warning',
    },
    ...models.map((model): ColumnSpec => ({
      header: model,
      align: 'right',
      dataColor: 'success',
      totalColor: 'success',
    })),
    {header: 'Messages', align: 'right', dataColor: 'dim', totalColor: 'muted'},
    {header: 'Sessions', align: 'right', dataColor: 'dim', totalColor: 'muted'},
  ];

  const modelCells = (lookup: Map<string, number>): string[] =>
    models.map((model) => {
      const cost = lookup.get(model) ?? 0;
      return cost > 0 ? fmtMoney(cost) : '-';
    });

  const rows = totals.byMonth.map((
    b,
  ) => [
    b.month,
    fmtMoney(b.cost),
    ...modelCells(b.modelCost),
    fmtInt(b.messages),
    fmtInt(b.sessions.size),
  ]);

  const totalRow = [
    'Total',
    fmtMoney(totals.cost),
    ...modelCells(totals.modelTotals),
    fmtInt(totals.messages),
    fmtInt(totals.sessions),
  ];

  return {columns, rows, totalRow};
}

function columnWidths(model: TableModel): number[] {
  return model.columns.map((col, i) => {
    let width = visibleWidth(col.header);
    for (const row of model.rows) {
      width = Math.max(width, visibleWidth(row[i]));
    }
    return Math.max(width, visibleWidth(model.totalRow[i]));
  });
}

function tableWidth(widths: number[]): number {
  return widths.reduce((a, b) => a + b, 0) +
    COL_GAP.length * Math.max(0, widths.length - 1);
}

function renderThemedTable(model: TableModel, theme: any): string[] {
  const widths = columnWidths(model);
  const rule = theme.fg('dim', '─'.repeat(tableWidth(widths)));
  const lines: string[] = [];

  lines.push(
    model.columns
      .map((col, i) => theme.fg('muted', pad(col.header, widths[i], col.align)))
      .join(COL_GAP),
  );
  lines.push(rule);

  for (const row of model.rows) {
    lines.push(
      model.columns
        .map((col, i) =>
          theme.fg(col.dataColor, pad(row[i], widths[i], col.align))
        )
        .join(COL_GAP),
    );
  }

  lines.push(rule);
  lines.push(
    model.columns
      .map((col, i) =>
        theme.bold(
          theme.fg(
            col.totalColor,
            pad(model.totalRow[i], widths[i], col.align),
          ),
        )
      )
      .join(COL_GAP),
  );

  return lines;
}

function renderPlainTable(model: TableModel): string[] {
  const widths = columnWidths(model);
  const rule = '─'.repeat(tableWidth(widths));
  const renderRow = (cells: string[]) =>
    cells
      .map((cell, i) => pad(cell, widths[i], model.columns[i].align))
      .join(COL_GAP);

  return [
    renderRow(model.columns.map((c) => c.header)),
    rule,
    ...model.rows.map(renderRow),
    rule,
    renderRow(model.totalRow),
  ];
}

class CostTableViewport {
  private offset = 0;
  private viewportWidth = 0;
  private maxOffset = 0;
  private readonly widths: number[];
  private readonly frozenWidth: number;
  private readonly scrollingWidth: number;
  private readonly columnStarts: number[];

  constructor(private readonly model: TableModel) {
    this.widths = columnWidths(model);
    this.frozenWidth = tableWidth(this.widths.slice(0, 2)) + COL_GAP.length;
    this.scrollingWidth = tableWidth(this.widths.slice(2));
    let start = 0;
    this.columnStarts = this.widths.slice(2).map((width) => {
      const result = start;
      start += width + COL_GAP.length;
      return result;
    });
  }

  render(width: number, theme: any): string[] {
    this.viewportWidth = Math.max(0, width - this.frozenWidth);
    this.maxOffset = Math.max(0, this.scrollingWidth - this.viewportWidth);
    this.offset = Math.min(this.offset, this.maxOffset);

    return renderThemedTable(this.model, theme).map((line) => {
      if (this.viewportWidth === 0) {
        return sliceByColumn(line, 0, width, true);
      }
      const frozen = sliceByColumn(line, 0, this.frozenWidth, true);
      const scrolling = sliceByColumn(
        line,
        this.frozenWidth + this.offset,
        this.viewportWidth,
        true,
      );
      return frozen + scrolling;
    });
  }

  get hint(): string {
    if (this.viewportWidth === 0) {
      return 'Widen the terminal to see the remaining columns.';
    }
    if (this.maxOffset === 0) {
      return '';
    }
    return `Left/Right: scroll | Home/End: jump | ${this.offset + 1}-${
      Math.min(this.scrollingWidth, this.offset + this.viewportWidth)
    } of ${this.scrollingWidth}`;
  }

  handleInput(data: string): boolean {
    if (this.viewportWidth === 0 || this.maxOffset === 0) {
      return false;
    }
    const previous = this.offset;
    if (matchesKey(data, 'home')) {
      this.offset = 0;
    } else if (matchesKey(data, 'end')) {
      this.offset = this.maxOffset;
    } else if (matchesKey(data, 'right')) {
      const next = this.columnStarts.find((start) => start > this.offset) ??
        this.maxOffset;
      // Page within columns wider than the viewport so no cells are skipped.
      this.offset = Math.min(
        next,
        this.offset + this.viewportWidth,
        this.maxOffset,
      );
    } else if (matchesKey(data, 'left')) {
      const previousColumn = this.columnStarts.findLast((start) =>
        start < this.offset
      ) ?? 0;
      this.offset = Math.max(
        previousColumn,
        this.offset - this.viewportWidth,
        0,
      );
    }
    return this.offset !== previous;
  }
}

function filterNote(filterTokens: string[]): string {
  return `Filtered to models matching: ${filterTokens.join(', ')}`;
}

function emptyMessage(filterTokens: string[]): string {
  return filterTokens.length > 0
    ? `No models matching ${filterTokens.join(', ')} found.`
    : 'No sessions with cost data found.';
}

function buildLines(
  totals: Totals,
  theme: any,
  showModels: boolean,
  filterTokens: string[],
  tableLines: string[],
  scrollHint: string,
): string[] {
  const lines: string[] = [];

  if (totals.byMonth.length === 0) {
    lines.push(theme.fg('muted', emptyMessage(filterTokens)));
    lines.push(
      theme.fg(
        'dim',
        `Scanned ${fmtInt(totals.files)} session file(s) in ${
          formatSources(totals.sources)
        }`,
      ),
    );
    return lines;
  }

  if (filterTokens.length > 0) {
    lines.push(theme.fg('muted', filterNote(filterTokens)));
    lines.push('');
  }
  lines.push(...tableLines);
  if (scrollHint) {
    lines.push(theme.fg('dim', scrollHint));
  }
  lines.push('');
  if (showModels && totals.models.length > 0) {
    lines.push(
      theme.fg(
        'dim',
        'Tip: pass `no-model-breakdown` to hide the per-model columns.',
      ),
    );
  }
  lines.push(
    theme.fg(
      'dim',
      `Scanned ${fmtInt(totals.files)} session file(s) in ${
        formatSources(totals.sources)
      }`,
    ) +
      (totals.skippedFiles > 0
        ? theme.fg('warning', `, skipped ${totals.skippedFiles}`)
        : ''),
  );

  return lines;
}

async function showTotals(
  totals: Totals,
  ctx: ExtensionCommandContext,
  showModels: boolean,
  filterTokens: string[],
): Promise<void> {
  if (!ctx.hasUI) {
    // Fallback for non-interactive modes: print plain text.
    const plain: string[] = ['Total Cost by Month'];
    if (totals.byMonth.length === 0) {
      plain.push(emptyMessage(filterTokens));
    } else {
      if (filterTokens.length > 0) {
        plain.push(filterNote(filterTokens));
      }
      plain.push(...renderPlainTable(buildTableModel(totals, showModels)));
    }
    plain.push('');
    plain.push(
      `Scanned ${fmtInt(totals.files)} session file(s) in ${
        formatSources(totals.sources)
      }` +
        (totals.skippedFiles > 0 ? `, skipped ${totals.skippedFiles}` : ''),
    );
    console.log(plain.join('\n'));
    return;
  }

  await queueDialog(ctx.ui, () =>
    ctx.ui.custom((tui, theme, _kb, done) => {
      const table = new CostTableViewport(buildTableModel(totals, showModels));
      return {
        render: (width: number) => {
          if (width <= 0) {
            return [];
          }
          const padding = Math.min(1, Math.floor((width - 1) / 2));
          const tableLines = table.render(width - padding * 2, theme);
          const container = new Container();
          const border = new DynamicBorder((s: string) =>
            theme.fg('accent', s)
          );
          container.addChild(border);
          container.addChild(
            new Text(
              theme.fg('accent', theme.bold('Total Cost by Month')),
              1,
              1,
            ),
          );
          for (
            const line of buildLines(
              totals,
              theme,
              showModels,
              filterTokens,
              tableLines,
              table.hint,
            )
          ) {
            container.addChild(new Text(line, 1, 0));
          }
          container.addChild(
            new Text(theme.fg('dim', 'Press Enter or Esc to close'), 1, 1),
          );
          container.addChild(border);
          return container.render(width);
        },
        invalidate: () => {},
        handleInput: (data: string) => {
          if (matchesKey(data, 'enter') || matchesKey(data, 'escape')) {
            done(undefined);
          } else if (table.handleInput(data)) {
            tui.requestRender();
          }
        },
      };
    }));
}

interface ParsedArgs {
  showModels: boolean;
  filterTokens: string[];
}

function parseArgs(args: string): ParsedArgs {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const isFlag = (token: string) =>
    token.toLowerCase() === NO_MODEL_BREAKDOWN_FLAG;
  return {
    showModels: !tokens.some(isFlag),
    filterTokens: tokens.filter((token) => !isFlag(token)),
  };
}

function makeModelFilter(filterTokens: string[]): ModelFilter | null {
  if (filterTokens.length === 0) {
    return null;
  }
  const needles = filterTokens.map((token) => token.toLowerCase());
  return (model) => {
    const name = model.toLowerCase();
    return needles.some((needle) => name.includes(needle));
  };
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand('total-cost', {
    description:
      'Show total LLM cost across saved parent and subagent sessions, by month and ' +
      'model. Pass a model-name substring (e.g. "claude") to filter to ' +
      'matching models, or `no-model-breakdown` for totals only',
    getArgumentCompletions: (prefix: string) => {
      const item = {
        value: NO_MODEL_BREAKDOWN_FLAG,
        label: NO_MODEL_BREAKDOWN_FLAG,
        description: 'Hide the per-model columns and show totals only',
      };
      return item.value.startsWith(prefix.trim()) ? [item] : [];
    },
    handler: async (args, ctx) => {
      const {showModels, filterTokens} = parseArgs(args);
      if (ctx.hasUI) {
        ctx.ui.notify('Computing total cost across sessions…', 'info');
      }
      let totals: Totals;
      try {
        const raw = await collectData();
        totals = summarize(raw, makeModelFilter(filterTokens));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (ctx.hasUI) {
          ctx.ui.notify(`Failed to compute totals: ${msg}`, 'error');
        } else {
          console.error(`Failed to compute totals: ${msg}`);
        }
        return;
      }
      await showTotals(totals, ctx, showModels, filterTokens);
    },
  });
}
