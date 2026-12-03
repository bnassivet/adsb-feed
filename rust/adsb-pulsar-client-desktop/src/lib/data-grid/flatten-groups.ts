/**
 * Turns grouped, filtered and sorted rows into the flat list a virtualizer renders:
 * one header per group, followed by that group's rows unless the group is collapsed.
 */

export interface GroupInfo {
  id: string;
  /** Rows the group holds before filtering. A group with none is left out entirely. */
  total: number;
}

export interface GroupEntry<T> {
  groupId: string;
  key: string;
  item: T;
}

export type FlatRow<T> =
  | { kind: "group"; id: string; shown: number; total: number; collapsed: boolean }
  | { kind: "data"; groupId: string; key: string; item: T };

export interface Flattened<T> {
  rows: FlatRow<T>[];
  /**
   * Keys of every row that passes the filters, in display order, collapsed groups
   * included. Shift-click range selection runs over this.
   */
  order: string[];
}

/**
 * `entries` may arrive in any group order (they are sorted across all groups); the
 * order within each group is kept.
 */
export function flattenGroups<T>(
  groups: readonly GroupInfo[],
  entries: readonly GroupEntry<T>[],
  collapsed: ReadonlySet<string>,
): Flattened<T> {
  const byGroup = new Map<string, GroupEntry<T>[]>();
  for (const g of groups) byGroup.set(g.id, []);
  for (const e of entries) byGroup.get(e.groupId)?.push(e);

  const rows: FlatRow<T>[] = [];
  const order: string[] = [];
  for (const g of groups) {
    if (g.total === 0) continue;
    const members = byGroup.get(g.id) ?? [];
    const isCollapsed = collapsed.has(g.id);
    rows.push({ kind: "group", id: g.id, shown: members.length, total: g.total, collapsed: isCollapsed });
    for (const e of members) {
      order.push(e.key);
      if (!isCollapsed) rows.push({ kind: "data", groupId: e.groupId, key: e.key, item: e.item });
    }
  }
  return { rows, order };
}
