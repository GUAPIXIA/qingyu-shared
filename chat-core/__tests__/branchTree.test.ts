import { describe, it, expect } from 'vitest'
import type { Message, SessionPreview } from '../../types'
import {
  buildBranchForest,
  buildBranchRailGraph,
  buildBranchesByMessageId,
  computeBranchComparison,
  layoutBranchForest,
  removeSessionCheckpoint,
  sanitizeBranchPreview,
  upsertSessionCheckpoint,
} from '../branchTree'

function makeSession(overrides: Partial<SessionPreview> = {}): SessionPreview {
  return {
    id: 's-root',
    characterId: 'c1',
    title: '主时间线',
    createdAt: 1000,
    updatedAt: 2000,
    memoryEnabled: false,
    memoryMode: 'manual',
    autoMemoryInterval: 10,
    memory: '',
    memoryUpdatedAt: 0,
    messageCount: 10,
    lastMessage: '她望向窗外的细雨。',
    ...overrides,
  }
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'm1',
    sessionId: 's-root',
    characterId: 'c1',
    role: 'assistant',
    content: '默认消息',
    images: [],
    isEditing: false,
    timestamp: 1000,
    ...overrides,
  }
}

describe('branchTree（可视化对话分支树纯函数引擎）', () => {
  it('sanitizeBranchPreview 剥离 <thought>、状态块与 HTML 前端卡，输出干净单行预览', () => {
    const raw = [
      '<thought>这是隐藏内心独白</thought>',
      '她将热红茶推到桌前。',
      '```status',
      '好感度: 80/100',
      '```',
      '<style>.a{color:red}</style><div class="a"><p>面板内容</p></div>',
    ].join('\n')
    expect(sanitizeBranchPreview(raw)).toBe('她将热红茶推到桌前。')
    expect(sanitizeBranchPreview('<style>.a{}</style><div class="a"><p>纯卡片</p></div>')).toBe(
      '（卡片 / 媒体内容）',
    )
    expect(sanitizeBranchPreview('甲'.repeat(80), 20)).toBe(`${'甲'.repeat(20)}…`)
  })

  it('buildBranchForest 构造多层森林、计算主干高亮路径、防环且对孤儿安全兜底', () => {
    const sessions: SessionPreview[] = [
      makeSession({ id: 'root-1', title: '主线', updatedAt: 1000, checkpoints: [{ id: 'cp1', messageId: 'm2', messageIndex: 2, label: '告白前', excerpt: '...', createdAt: 1 }] }),
      makeSession({ id: 'b-late', title: '支线B（10楼）', parentSessionId: 'root-1', branchFromIndex: 10, createdAt: 1200, updatedAt: 3000 }),
      makeSession({ id: 'b-early', title: '支线A（4楼）', parentSessionId: 'root-1', branchFromIndex: 4, createdAt: 1100, updatedAt: 2000 }),
      makeSession({ id: 'b-grand', title: '孙支线', parentSessionId: 'b-early', branchFromIndex: 8, createdAt: 1300, updatedAt: 4000 }),
      makeSession({ id: 'orphan', title: '孤儿支线', parentSessionId: 'deleted-parent', updatedAt: 500 }),
      // 刻意构造环：cyc-a <-> cyc-b
      makeSession({ id: 'cyc-a', title: '环A', parentSessionId: 'cyc-b', updatedAt: 200 }),
      makeSession({ id: 'cyc-b', title: '环B', parentSessionId: 'cyc-a', updatedAt: 100 }),
    ]

    const forest = buildBranchForest(sessions, 'b-grand')
    expect(forest.currentRootId).toBe('root-1')
    expect([...forest.activePathIds]).toEqual(['b-grand', 'b-early', 'root-1'])
    expect(forest.totalCheckpoints).toBe(1)

    // 活跃树根排在最前
    expect(forest.roots[0].id).toBe('root-1')
    // 子节点按 branchFromIndex 升序排列（4 楼在 10 楼之前）
    expect(forest.roots[0].children.map((c) => c.id)).toEqual(['b-early', 'b-late'])
    expect(forest.roots[0].descendantCount).toBe(3)
    expect(forest.nodeById.get('b-grand')?.depth).toBe(2)
    expect(forest.nodeById.get('b-late')?.isOnActivePath).toBe(false)

    // 孤儿与环节点全部安全降级为独立根，不会死循环或丢失节点
    expect(forest.nodeById.get('orphan')?.parentId).toBeNull()
    expect(forest.nodeById.get('cyc-a')?.parentId).toBeNull()
    expect(forest.nodeById.get('cyc-b')?.parentId).toBeNull()
    expect(forest.nodeById.size).toBe(sessions.length)
  })

  it('buildBranchesByMessageId 精准建立子分支与同点兄弟分支索引', () => {
    const sessions: SessionPreview[] = [
      makeSession({ id: 'root', title: '主线' }),
      makeSession({
        id: 'b1',
        title: '分支1',
        parentSessionId: 'root',
        branchFromMessageId: 'm2',
        branchFromOriginMessageId: 'orig-m2',
        branchFromIndex: 2,
      }),
      makeSession({
        id: 'b2',
        title: '分支2',
        parentSessionId: 'root',
        branchFromMessageId: 'm2',
        branchFromOriginMessageId: 'orig-m2',
        branchFromIndex: 2,
      }),
    ]

    // 在主线视图下：m2 关联 2 个子分支
    const rootMap = buildBranchesByMessageId(sessions, 'root', [
      { id: 'm1' },
      { id: 'm2', originMessageId: 'orig-m2' },
    ])
    expect(rootMap.get('m2')?.map((x) => `${x.relation}:${x.session.id}`)).toEqual([
      'child:b1',
      'child:b2',
    ])

    // 在分支 1 视图下：同源分叉点 m2-copy 关联兄弟分支 b2
    const b1Map = buildBranchesByMessageId(sessions, 'b1', [
      { id: 'm1-copy', originMessageId: 'orig-m1' },
      { id: 'm2-copy', originMessageId: 'orig-m2' },
    ])
    expect(b1Map.get('m2-copy')?.map((x) => `${x.relation}:${x.session.id}`)).toEqual([
      'sibling:b2',
    ])
  })

  it('layoutBranchForest 在 LR 与 TB 模式下均产生无重叠确定性坐标', () => {
    const sessions: SessionPreview[] = [
      makeSession({ id: 'r1', title: '主线' }),
      makeSession({
        id: 'c1',
        parentSessionId: 'r1',
        branchFromIndex: 3,
        checkpoints: [
          { id: 'cp1', messageId: 'm1', messageIndex: 1, label: '点1', excerpt: 'a', createdAt: 1 },
          { id: 'cp2', messageId: 'm2', messageIndex: 2, label: '点2', excerpt: 'b', createdAt: 2 },
        ],
      }),
      makeSession({ id: 'c2', parentSessionId: 'r1', branchFromIndex: 6 }),
      makeSession({ id: 'r2', title: '另一开局', updatedAt: 500 }),
    ]
    const forest = buildBranchForest(sessions, 'c1')

    for (const direction of ['LR', 'TB'] as const) {
      const { nodes, edges } = layoutBranchForest(forest.roots, { direction })
      expect(nodes).toHaveLength(4)
      expect(edges).toHaveLength(2)

      // 校验任意两节点矩形绝不重叠
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i]
          const b = nodes[j]
          const overlapX = a.x < b.x + b.width && a.x + a.width > b.x
          const overlapY = a.y < b.y + b.height && a.y + a.height > b.y
          expect(overlapX && overlapY).toBe(false)
        }
      }
    }
  })

  it('computeBranchComparison 通过 originMessageId 与前缀回退定位共同分叉点', () => {
    const left = [
      makeMessage({ id: 'l1', originMessageId: 'o1', content: '开场' }),
      makeMessage({ id: 'l2', originMessageId: 'o2', content: '抉择点' }),
      makeMessage({ id: 'l3', content: '选择左路' }),
    ]
    const right = [
      makeMessage({ id: 'r1', originMessageId: 'o1', content: '开场' }),
      makeMessage({ id: 'r2', originMessageId: 'o2', content: '抉择点' }),
      makeMessage({ id: 'r3', content: '选择右路' }),
      makeMessage({ id: 'r4', content: '右路结局' }),
    ]

    const cmp = computeBranchComparison(left, right)
    expect(cmp.commonCount).toBe(2)
    expect(cmp.forkPointMessage?.id).toBe('l2')
    expect(cmp.leftAfterFork.map((m) => m.content)).toEqual(['选择左路'])
    expect(cmp.rightAfterFork.map((m) => m.content)).toEqual(['选择右路', '右路结局'])

    const unrelated = computeBranchComparison(
      [makeMessage({ id: 'x1', content: '甲' })],
      [makeMessage({ id: 'y1', content: '乙' })],
    )
    expect(unrelated.commonCount).toBe(0)
    expect(unrelated.forkPointMessage).toBeNull()
  })

  it('upsertSessionCheckpoint 与 removeSessionCheckpoint 按楼层排序且同消息覆盖更新', () => {
    const list1 = upsertSessionCheckpoint([], {
      id: 'cp-a',
      messageId: 'm5',
      messageIndex: 5,
      label: '五楼',
      excerpt: '...',
      createdAt: 10,
    })
    const list2 = upsertSessionCheckpoint(list1, {
      id: 'cp-b',
      messageId: 'm2',
      messageIndex: 2,
      label: '二楼',
      excerpt: '...',
      createdAt: 20,
    })
    expect(list2.map((c) => c.messageIndex)).toEqual([2, 5])

    const list3 = upsertSessionCheckpoint(list2, {
      id: 'cp-a',
      messageId: 'm5',
      messageIndex: 5,
      label: '五楼改名',
      excerpt: '...',
      createdAt: 30,
    })
    expect(list3).toHaveLength(2)
    expect(list3[1].label).toBe('五楼改名')
    expect(removeSessionCheckpoint(list3, 'm2').map((c) => c.messageId)).toEqual(['m5'])
  })

  it('buildBranchRailGraph 从上至下排布时间线、复用已释放列，并精准高亮当前激活轨迹', () => {
    const sessions = [
      makeSession({
        id: 'root',
        title: '主线',
        messageCount: 20,
        checkpoints: [
          { id: 'cp-15', messageId: 'm15', messageIndex: 15, label: '密室摊牌', excerpt: '摊牌', createdAt: 10 },
        ],
      }),
      makeSession({
        id: 'b1',
        title: '支线 B1',
        parentSessionId: 'root',
        branchFromMessageId: 'm12',
        branchFromIndex: 12,
        branchFromPreview: '铜钥匙',
        messageCount: 16,
        updatedAt: 3000,
      }),
      makeSession({
        id: 'b1a',
        title: '孙支线 B1a',
        parentSessionId: 'b1',
        branchFromMessageId: 'b1-m14',
        branchFromIndex: 14,
        branchFromPreview: '仓库门前',
        messageCount: 18,
        updatedAt: 4000,
      }),
      makeSession({
        id: 'b2',
        title: '支线 B2',
        parentSessionId: 'root',
        branchFromMessageId: 'm6',
        branchFromIndex: 6,
        branchFromPreview: '初遇',
        messageCount: 10,
        updatedAt: 2500,
      }),
    ]

    // 当前位于 b1：从上至下，root(6楼分叉 → 12楼分叉) 及 b1(HEAD) 应亮起；root 在 12 楼之后的 cp-15 与 HEAD 不属于激活轨迹
    const forest = buildBranchForest(sessions, 'b1')
    const railTrees = buildBranchRailGraph(forest.roots, forest.activePathIds)
    expect(railTrees).toHaveLength(1)
    const tree = railTrees[0]
    expect(tree.maxLane).toBe(2)

    const idxById = new Map(tree.rows.map((r, i) => [r.id, i]))
    const rowById = new Map(tree.rows.map((r) => [r.id, r]))
    const rootFork6 = rowById.get('fork:root:6')!
    const b2Head = rowById.get('session:b2')!
    const rootFork12 = rowById.get('fork:root:12')!
    const b1Head = rowById.get('session:b1')!
    const b1aHead = rowById.get('session:b1a')!
    const rootCp15 = rowById.get('cp:root:cp-15')!
    const rootHead = rowById.get('session:root')!

    // 从上至下顺序：6楼分叉 < B2 < 12楼分叉 < B1a/B1 < 15楼存档 < 主线HEAD
    expect(idxById.get('fork:root:6')!).toBeLessThan(idxById.get('session:b2')!)
    expect(idxById.get('session:b2')!).toBeLessThan(idxById.get('fork:root:12')!)
    expect(idxById.get('fork:root:12')!).toBeLessThan(idxById.get('session:b1')!)
    expect(idxById.get('session:b1')!).toBeLessThan(idxById.get('cp:root:cp-15')!)
    expect(idxById.get('cp:root:cp-15')!).toBeLessThan(idxById.get('session:root')!)

    // 轨道列分配：主线 0，B2 占 1，下方 B1 复用已释放的 1，孙支线 B1a 占 2
    expect(rootHead.lane).toBe(0)
    expect(b2Head.lane).toBe(1)
    expect(b1Head.lane).toBe(1)
    expect(b1aHead.lane).toBe(2)

    // 激活轨迹精准切分（从顶部一直亮到 b1 分叉并沿 b1 到 HEAD，12楼之后主线未走部分不亮）
    expect(rootFork6.isNodeActive).toBe(true)
    expect(rootFork6.isBottomStemActive).toBe(true)
    expect(rootFork6.outgoingForks).toEqual([
      expect.objectContaining({ childBranchId: 'b2', toLane: 1, isActive: false }),
    ])
    expect(b2Head.isNodeActive).toBe(false)
    expect(rootFork12.isNodeActive).toBe(true)
    expect(rootFork12.isTopStemActive).toBe(true)
    expect(rootFork12.isBottomStemActive).toBe(false)
    expect(rootFork12.outgoingForks).toEqual([
      expect.objectContaining({ childBranchId: 'b1', toLane: 1, isActive: true }),
    ])
    expect(b1Head.isNodeActive).toBe(true)
    expect(b1Head.isTopStemActive).toBe(true)
    expect(b1aHead.isNodeActive).toBe(false)
    expect(rootCp15.isNodeActive).toBe(false)
    expect(rootHead.isNodeActive).toBe(false)
  })

  it('buildBranchRailGraph 支持同楼层多子分支从同一存档点分出，且末楼分叉直接挂在父 HEAD 下方不产生冗余行', () => {
    const sessions = [
      makeSession({
        id: 'root',
        title: '主线',
        messageCount: 10,
        checkpoints: [
          { id: 'cp-5', messageId: 'm5', messageIndex: 5, label: '关键抉择', excerpt: '选左还是右', createdAt: 10 },
        ],
      }),
      makeSession({
        id: 'left',
        title: '左路',
        parentSessionId: 'root',
        branchFromMessageId: 'm5',
        branchFromIndex: 5,
        messageCount: 8,
        updatedAt: 3000,
      }),
      makeSession({
        id: 'right',
        title: '右路',
        parentSessionId: 'root',
        branchFromMessageId: 'm5',
        branchFromIndex: 5,
        messageCount: 9,
        updatedAt: 4000,
      }),
      makeSession({
        id: 'tip-child',
        title: '续写分支',
        parentSessionId: 'root',
        branchFromMessageId: 'm10',
        branchFromIndex: 10,
        messageCount: 12,
        updatedAt: 5000,
      }),
    ]

    const forest = buildBranchForest(sessions, 'root')
    const [tree] = buildBranchRailGraph(forest.roots, forest.activePathIds)

    // 末楼分叉 tip-child 直接从 root HEAD 向下分出，不生成 fork:root:10
    expect(tree.rows.find((r) => r.id === 'fork:root:10')).toBeUndefined()
    const rootHead = tree.rows.find((r) => r.id === 'session:root')!
    expect(rootHead.outgoingForks.map((f) => f.childBranchId)).toEqual(['tip-child'])

    // 同楼层 left / right 占不同轨道列并同时从 cp-5 存档点分出
    const cp5 = tree.rows.find((r) => r.id === 'cp:root:cp-5')!
    expect(cp5.outgoingForks).toHaveLength(2)
    expect(new Set(cp5.outgoingForks.map((f) => f.toLane)).size).toBe(2)
  })
})
