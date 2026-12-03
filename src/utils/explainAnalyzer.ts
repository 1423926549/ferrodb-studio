import type { CellValue, DbDriver, QueryColumnMeta } from '../types/ferro';

export type ExplainRowSeverity = 'danger' | 'warning' | 'good' | 'neutral';

export interface ExplainFinding {
  severity: ExplainRowSeverity;
  label: string;
  detail: string;
  rowIndex: number;
}

export interface ExplainAnalysis {
  isExplain: boolean;
  overall: ExplainRowSeverity;
  summaryText: string;
  totalEstimatedRows: number | null;
  findings: ExplainFinding[];
  rowSeverities: ExplainRowSeverity[];
}

function cellToText(cell: CellValue): string {
  if (cell === null || cell === undefined) return '';
  if (typeof cell === 'object') return JSON.stringify(cell);
  return String(cell);
}

function severityRank(s: ExplainRowSeverity): number {
  switch (s) {
    case 'danger':
      return 3;
    case 'warning':
      return 2;
    case 'good':
      return 1;
    default:
      return 0;
  }
}

function maxSeverity(a: ExplainRowSeverity, b: ExplainRowSeverity): ExplainRowSeverity {
  return severityRank(a) >= severityRank(b) ? a : b;
}

/**
 * Analyzes EXPLAIN output across MySQL, PostgreSQL, SQLite, MSSQL, and Oracle
 * to surface full-table scans, temporary sorts, and index hits.
 */
export function analyzeExplainResult(
  driver: DbDriver,
  cols: QueryColumnMeta[],
  rows: CellValue[][],
  forceExplain = false,
): ExplainAnalysis | null {
  if (cols.length === 0 || rows.length === 0) return null;

  const colNamesLower = cols.map((c) => c.name.toLowerCase());
  const looksLikeMysqlExplain =
    driver === 'mysql' &&
    colNamesLower.includes('select_type') &&
    colNamesLower.includes('type');
  const looksLikePgPlan =
    driver === 'postgres' &&
    colNamesLower.length === 1 &&
    (colNamesLower[0] === 'query plan' || forceExplain);
  const looksLikeSqlitePlan =
    driver === 'sqlite' &&
    colNamesLower.includes('detail') &&
    (colNamesLower.includes('parent') || forceExplain);
  const looksLikeMssqlOrOracle =
    (driver === 'mssql' || driver === 'oracle') && forceExplain;

  if (
    !forceExplain &&
    !looksLikeMysqlExplain &&
    !looksLikePgPlan &&
    !looksLikeSqlitePlan &&
    !looksLikeMssqlOrOracle
  ) {
    return null;
  }

  const rowSeverities: ExplainRowSeverity[] = rows.map(() => 'neutral');
  const findings: ExplainFinding[] = [];
  let overall: ExplainRowSeverity = 'neutral';
  let totalEstimatedRows: number | null = null;

  if (driver === 'mysql' && colNamesLower.includes('type')) {
    const typeIdx = colNamesLower.indexOf('type');
    const extraIdx = colNamesLower.indexOf('extra');
    const tableIdx = colNamesLower.indexOf('table');
    const rowsIdx = colNamesLower.indexOf('rows');
    let estSum = 0;
    let hasEst = false;

    rows.forEach((r, idx) => {
      const scanType = cellToText(r[typeIdx]).trim().toLowerCase();
      const extra = extraIdx >= 0 ? cellToText(r[extraIdx]) : '';
      const tblName = tableIdx >= 0 ? cellToText(r[tableIdx]) : `#${idx + 1}`;
      if (rowsIdx >= 0 && r[rowsIdx] !== null && r[rowsIdx] !== undefined) {
        const n = Number(r[rowsIdx]);
        if (Number.isFinite(n)) {
          estSum += n;
          hasEst = true;
        }
      }

      let sev: ExplainRowSeverity = 'neutral';
      if (scanType === 'all') {
        sev = 'danger';
        findings.push({
          severity: 'danger',
          label: `全表扫描 (type=ALL · ${tblName})`,
          detail: '建议在过滤/连接字段上建立或命中索引',
          rowIndex: idx,
        });
      } else if (scanType === 'index') {
        sev = 'warning';
        findings.push({
          severity: 'warning',
          label: `全索引扫描 (type=index · ${tblName})`,
          detail: '扫描了整棵索引树，注意覆盖或范围裁剪',
          rowIndex: idx,
        });
      } else if (
        scanType === 'const' ||
        scanType === 'eq_ref' ||
        scanType === 'ref' ||
        scanType === 'range' ||
        scanType === 'system'
      ) {
        sev = 'good';
      }

      const extraLower = extra.toLowerCase();
      if (extraLower.includes('using temporary') || extraLower.includes('using filesort')) {
        const extraTag = extraLower.includes('using temporary') ? 'Using temporary' : 'Using filesort';
        sev = maxSeverity(sev, 'warning');
        findings.push({
          severity: 'warning',
          label: `${extraTag} (${tblName})`,
          detail: '存在临时表或外部文件排序开销',
          rowIndex: idx,
        });
      } else if (extraLower.includes('using index') && sev === 'neutral') {
        sev = 'good';
      }

      rowSeverities[idx] = sev;
      overall = maxSeverity(overall, sev);
    });

    if (hasEst) totalEstimatedRows = estSum;
  } else if (driver === 'postgres') {
    let seqCount = 0;
    let maxCostRows: number | null = null;

    rows.forEach((r, idx) => {
      const line = cellToText(r[0]);
      const lower = line.toLowerCase();
      const rowsMatch = line.match(/rows=(\d+)/);
      if (rowsMatch && maxCostRows === null) {
        const topRows = Number(rowsMatch[1]);
        if (Number.isFinite(topRows)) maxCostRows = topRows;
      }

      let sev: ExplainRowSeverity = 'neutral';
      if (lower.includes('seq scan')) {
        sev = 'danger';
        seqCount += 1;
        findings.push({
          severity: 'danger',
          label: `Seq Scan (${line.trim().slice(0, 42)})`,
          detail: '触发全表顺序扫描',
          rowIndex: idx,
        });
      } else if (
        lower.includes('index only scan') ||
        lower.includes('index scan') ||
        lower.includes('bitmap index scan')
      ) {
        sev = 'good';
      } else if (lower.includes('sort') || lower.includes('materialize')) {
        sev = 'warning';
        findings.push({
          severity: 'warning',
          label: lower.includes('sort') ? 'Sort 节点' : 'Materialize 节点',
          detail: line.trim().slice(0, 64),
          rowIndex: idx,
        });
      }

      rowSeverities[idx] = sev;
      overall = maxSeverity(overall, sev);
    });
    if (seqCount === 0 && overall === 'neutral' && rows.length > 0) {
      overall = 'good';
    }
    totalEstimatedRows = maxCostRows;
  } else if (driver === 'sqlite') {
    const detailIdx = Math.max(0, colNamesLower.indexOf('detail'));
    rows.forEach((r, idx) => {
      const detail = cellToText(r[detailIdx]);
      const upper = detail.toUpperCase();
      let sev: ExplainRowSeverity = 'neutral';

      if (
        upper.includes('SCAN ') &&
        !upper.includes('USING INDEX') &&
        !upper.includes('COVERING INDEX')
      ) {
        sev = 'danger';
        findings.push({
          severity: 'danger',
          label: `全表扫描 (${detail.slice(0, 48)})`,
          detail: 'SQLite 未命中索引，全表逐行扫描',
          rowIndex: idx,
        });
      } else if (upper.includes('SEARCH ') || upper.includes('USING COVERING INDEX')) {
        sev = 'good';
      }

      if (upper.includes('USE TEMP B-TREE')) {
        sev = maxSeverity(sev, 'warning');
        findings.push({
          severity: 'warning',
          label: '临时 B-Tree 排序',
          detail: detail.slice(0, 64),
          rowIndex: idx,
        });
      }

      rowSeverities[idx] = sev;
      overall = maxSeverity(overall, sev);
    });
  } else {
    // MSSQL / Oracle plan text scan
    rows.forEach((r, idx) => {
      const text = r.map(cellToText).join(' ');
      const upper = text.toUpperCase();
      let sev: ExplainRowSeverity = 'neutral';
      if (
        upper.includes('TABLE ACCESS FULL') ||
        upper.includes('TABLE SCAN') ||
        upper.includes('CLUSTERED INDEX SCAN')
      ) {
        sev = 'danger';
        findings.push({
          severity: 'danger',
          label: '全表/全聚集扫描',
          detail: text.trim().slice(0, 64),
          rowIndex: idx,
        });
      } else if (
        upper.includes('INDEX SEEK') ||
        upper.includes('INDEX UNIQUE SCAN') ||
        upper.includes('INDEX RANGE SCAN')
      ) {
        sev = 'good';
      } else if (upper.includes('SORT') || upper.includes('HASH')) {
        sev = 'warning';
      }
      rowSeverities[idx] = sev;
      overall = maxSeverity(overall, sev);
    });
  }

  const dangerCnt = findings.filter((f) => f.severity === 'danger').length;
  const warnCnt = findings.filter((f) => f.severity === 'warning').length;
  const summaryText =
    dangerCnt > 0
      ? `发现 ${dangerCnt} 处高风险扫描${warnCnt > 0 ? `、${warnCnt} 处排序/开销提醒` : ''}`
      : warnCnt > 0
        ? `无全表扫描，发现 ${warnCnt} 处排序或全索引扫描提醒`
        : '索引命中良好，未检测到全表扫描';

  return {
    isExplain: true,
    overall: overall === 'neutral' ? 'good' : overall,
    summaryText,
    totalEstimatedRows,
    findings: findings.slice(0, 8),
    rowSeverities,
  };
}
