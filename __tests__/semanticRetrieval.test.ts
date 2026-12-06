import { describe, expect, it } from 'vitest'
import {
  expandEntryChunks,
  aggregateEntryScores,
  rankEntryAggregates,
  chunkItemId,
  entryKey,
} from '../chat-core/semanticRetrieval'
import { topKSimilarNormalized, l2Normalize } from '../chat-core/vector'

describe('semanticRetrieval：chunk 展开 + 条目 max 聚合', () => {
  it('id 约定与键拼接', () => {
    expect(chunkItemId('lb1', 'e1', 2)).toBe('lb1:e1#2')
    expect(entryKey('lb1', 'e1')).toBe('lb1:e1')
  })

  it('展开条目 chunk，空向量条目跳过', () => {
    const { items, meta } = expandEntryChunks('lb1', ['a', 'empty'], { a: [[1, 0], [0, 1]], empty: [] })
    expect(items.map((i) => i.id)).toEqual(['lb1:a#0', 'lb1:a#1'])
    expect(meta.get('lb1:a#1')).toEqual({ lbId: 'lb1', entryId: 'a', chunkIndex: 1, chunkCount: 2 })
  })

  it('多主题条目：查询命中第二 chunk → 条目分取 max，bestChunkIndex=1', () => {
    const { items, meta } = expandEntryChunks('lb1', ['multi'], { multi: [[1, 0, 0], [0, 0, 1]] })
    const hits = topKSimilarNormalized(l2Normalize([0, 0, 1]), items, 8, 0)
    const ranked = rankEntryAggregates(aggregateEntryScores([hits], meta))
    expect(ranked).toHaveLength(1)
    expect(ranked[0]).toMatchObject({ entryId: 'multi', bestChunkIndex: 1, chunkCount: 2 })
    expect(ranked[0].score).toBeCloseTo(1)
  })

  it('双查询按条目 max 融合且不重复', () => {
    const { items, meta } = expandEntryChunks('lb1', ['multi'], { multi: [[1, 0, 0], [0, 1, 0]] })
    const h1 = topKSimilarNormalized(l2Normalize([1, 0, 0]), items, 8, 0)
    const h2 = topKSimilarNormalized(l2Normalize([0, 1, 0]), items, 8, 0)
    const ranked = rankEntryAggregates(aggregateEntryScores([h1, h2], meta))
    expect(ranked).toHaveLength(1)
    expect(ranked[0].score).toBeCloseTo(1)
  })

  it('多条目按分降序，阈值过滤生效', () => {
    const { items, meta } = expandEntryChunks('lb2', ['a', 'b'], { a: [[1, 0]], b: [[0, 1]] })
    const hits = topKSimilarNormalized(l2Normalize([1, 0]), items, 8, 0.5)
    const ranked = rankEntryAggregates(aggregateEntryScores([hits], meta))
    expect(ranked.map((r) => r.entryId)).toEqual(['a'])
  })

  it('跨书聚合：id 含 lbId 前缀不碰撞', () => {
    const a = expandEntryChunks('lb1', ['x'], { x: [[1, 0]] })
    const b = expandEntryChunks('lb2', ['x'], { x: [[1, 0]] })
    const meta = new Map([...a.meta, ...b.meta])
    const hits = topKSimilarNormalized(l2Normalize([1, 0]), [...a.items, ...b.items], 8, 0)
    const ranked = rankEntryAggregates(aggregateEntryScores([hits], meta))
    expect(ranked.map((r) => `${r.lbId}:${r.entryId}`).sort()).toEqual(['lb1:x', 'lb2:x'])
  })
})