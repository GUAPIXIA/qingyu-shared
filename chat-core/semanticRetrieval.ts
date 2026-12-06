/**
 * 语义检索的 chunk 展开与条目级聚合（语义检索质量优化方案·改动 A/B 的共用纯函数）。
 *
 * v2 索引一条目存多个 chunk 向量；检索时把 chunk 展开为候选项，逐查询取 topK，
 * 再按条目取 max 分聚合（多主题长条目不再被质心稀释）。双查询（窗口 + 末条用户消息）
 * 的命中也在这里按条目 max 融合。
 *
 * 生产检索 IPC（electron/ipc/embedding.ts）与离线评测脚本（scripts/eval-retrieval.ts）
 * 共用本模块，保证「评测口径 == 生产口径」，禁止另抄一份聚合逻辑。
 * 跨端：Android SemanticRetrieval 镜像同一算法，golden fixture 锁定。
 */

import type { SimilarityHit, VectorItem } from './vector'

/** chunk 候选项 id 约定：`${lbId}:${entryId}#${chunkIndex}`。 */
export interface SemanticEntryChunkMeta {
  lbId: string
  entryId: string
  chunkIndex: number
  chunkCount: number
}

/** 条目级聚合结果（key = `${lbId}:${entryId}`）。 */
export interface EntryScoreAggregate {
  lbId: string
  entryId: string
  score: number
  bestChunkIndex: number
  chunkCount: number
}

export function chunkItemId(lbId: string, entryId: string, chunkIndex: number): string {
  return `${lbId}:${entryId}#${chunkIndex}`
}

export function entryKey(lbId: string, entryId: string): string {
  return `${lbId}:${entryId}`
}

/**
 * 把若干条目的 chunk 向量展开为检索候选项。
 * @param entryIds 已通过语义资格 + stale 过滤的条目 id（调用方负责过滤）
 * @param vectors 条目 id → chunk 向量数组（已归一化）
 */
export function expandEntryChunks(
  lbId: string,
  entryIds: string[],
  vectors: Record<string, number[][]>,
): { items: VectorItem<string>[]; meta: Map<string, SemanticEntryChunkMeta> } {
  const items: VectorItem<string>[] = []
  const meta = new Map<string, SemanticEntryChunkMeta>()
  for (const entryId of entryIds) {
    const chunks = vectors[entryId]
    if (!Array.isArray(chunks) || chunks.length === 0) continue
    chunks.forEach((vector, chunkIndex) => {
      const id = chunkItemId(lbId, entryId, chunkIndex)
      items.push({ id, vector })
      meta.set(id, { lbId, entryId, chunkIndex, chunkCount: chunks.length })
    })
  }
  return { items, meta }
}

/**
 * 多查询 × 多 chunk 的命中按条目取 max 聚合。
 * 同一条目被多个 chunk / 多个查询命中时取最高分，bestChunkIndex 指向最佳切片。
 * 合并多个世界书时传入各自的 meta（id 含 lbId 前缀，天然不碰撞）。
 */
export function aggregateEntryScores(
  hitLists: SimilarityHit<string>[][],
  meta: Map<string, SemanticEntryChunkMeta>,
): Map<string, EntryScoreAggregate> {
  const best = new Map<string, EntryScoreAggregate>()
  for (const hits of hitLists) {
    for (const hit of hits) {
      const m = meta.get(hit.id)
      if (!m) continue
      const key = entryKey(m.lbId, m.entryId)
      const previous = best.get(key)
      if (!previous || hit.score > previous.score) {
        best.set(key, {
          lbId: m.lbId,
          entryId: m.entryId,
          score: hit.score,
          bestChunkIndex: m.chunkIndex,
          chunkCount: m.chunkCount,
        })
      }
    }
  }
  return best
}

/** 聚合结果按分数降序排序（同分保持插入顺序，与生产全局排序一致）。 */
export function rankEntryAggregates(aggregates: Map<string, EntryScoreAggregate>): EntryScoreAggregate[] {
  return [...aggregates.values()].sort((a, b) => b.score - a.score)
}