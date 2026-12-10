/**
 * 可视化对话分支树与双支对比纯函数引擎（零 React / DOM / Electron 依赖）
 *
 * 职责：
 * 1. `sanitizeBranchPreview`：清洗 <thought>、前端美化卡、状态块与 Markdown 噪声，生成干净单行预览；
 * 2. `buildBranchForest`：将扁平 `SessionPreview[]` 构造成无环森林（孤儿自动兜底、计算主干高亮路径）；
 * 3. `buildBranchesByMessageId`：为当前会话的每条消息建立 O(1) 关联分支索引（气泡内分支胶囊用）；
 * 4. `layoutBranchForest`：确定性 Tidy Tree 坐标布局（横向 LR / 纵向 TB，零重型第三方布局依赖）；
 * 5. `computeBranchComparison`：基于 `originMessageId` + 前缀回退定位两条分支的最后共同祖先（LCA）与分叉后差异。
 */
import type { BranchColor, SessionCheckpoint } from '../types'
import { stripWidgetBlocksForTts } from './widgetExtractor'

/** 单聊 SessionPreview 与群聊 GroupSession 共用的最小分支会话结构 */
export interface BranchableSession {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
  lastMessage?: string
  memoryEnabled?: boolean
  memory?: string
  parentSessionId?: string | null
  rootSessionId?: string | null
  branchFromMessageId?: string | null
  branchFromOriginMessageId?: string | null
  branchFromIndex?: number
  branchFromPreview?: string
  branchNote?: string
  branchColor?: BranchColor
  checkpoints?: SessionCheckpoint[]
}

/** 单聊 Message 与群聊 GroupMessage 共用的最小对比消息结构 */
export interface BranchableMessage {
  id: string
  originMessageId?: string
  role?: 'user' | 'assistant' | 'system'
  characterId?: string
  content: string
  timestamp: number
}

export const BRANCH_COLORS: ReadonlyArray<BranchColor> = [
  'amber',
  'emerald',
  'ocean',
  'rose',
  'purple',
  'cyan',
]

export function isBranchColor(value: unknown): value is BranchColor {
  return typeof value === 'string' && (BRANCH_COLORS as readonly string[]).includes(value)
}

/** 清洗消息正文为单行可读预览（移除内心想法、状态块、前端 HTML 卡源码与多余空白） */
export function sanitizeBranchPreview(content: string | undefined | null, maxLen = 60): string {
  if (!content) return ''
  const withoutThought = content
    .replace(/<\s*(?:thought|think|thinking)\b[^>]*>[\s\S]*?<\s*\/\s*(?:thought|think|thinking)\s*>/gi, ' ')
    .replace(/<\s*(?:thought|think|thinking)\b[^>]*>[\s\S]*$/gi, ' ')
  const withoutWidgets = stripWidgetBlocksForTts(withoutThought)
  const plain = withoutWidgets
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (!plain) {
    return content.trim() ? '（卡片 / 媒体内容）' : ''
  }
  return plain.length > maxLen ? `${plain.slice(0, maxLen).trimEnd()}…` : plain
}

export interface BranchTreeNode<S extends BranchableSession = BranchableSession> {
  id: string
  session: S
  /** 解析后的有效父会话 ID（父会话缺失或形成环时自动回退为 null） */
  parentId: string | null
  /** 所在树的根会话 ID */
  rootId: string
  depth: number
  children: BranchTreeNode<S>[]
  /** 全部后代分支数（不含自身） */
  descendantCount: number
  /** 整个子树中最新的 updatedAt（供多棵根树排序） */
  subtreeLatestUpdatedAt: number
  isCurrent: boolean
  /** 是否位于「根 → 当前激活分支」的活跃主干路径上 */
  isOnActivePath: boolean
}

export interface BranchForest<S extends BranchableSession = BranchableSession> {
  roots: BranchTreeNode<S>[]
  nodeById: Map<string, BranchTreeNode<S>>
  activePathIds: Set<string>
  currentRootId: string | null
  /** 有子分支或有父分支的会话数（用于判断是否存在分支关系） */
  branchedSessionCount: number
  totalCheckpoints: number
}

/** 将扁平会话列表构造成安全无环的分支森林（单聊/群聊通用） */
export function buildBranchForest<S extends BranchableSession>(
  sessions: ReadonlyArray<S>,
  currentSessionId: string | null,
): BranchForest<S> {
  const sessionMap = new Map<string, S>()
  for (const s of sessions) sessionMap.set(s.id, s)

  // 1. 解析无环 parentId（防止手工修改磁盘文件形成 A->B->A 环）
  const resolvedParent = new Map<string, string | null>()
  for (const s of sessions) {
    const rawParent = s.parentSessionId ?? null
    if (!rawParent || rawParent === s.id || !sessionMap.has(rawParent)) {
      resolvedParent.set(s.id, null)
      continue
    }
    const visited = new Set<string>([s.id])
    let cursor: string | null = rawParent
    let cyclic = false
    while (cursor) {
      if (visited.has(cursor)) {
        cyclic = true
        break
      }
      visited.add(cursor)
      const next: string | null = sessionMap.get(cursor)?.parentSessionId ?? null
      cursor = next && sessionMap.has(next) ? next : null
    }
    resolvedParent.set(s.id, cyclic ? null : rawParent)
  }

  // 2. 初始化节点映射与父子挂载
  const nodeById = new Map<string, BranchTreeNode<S>>()
  let totalCheckpoints = 0
  for (const s of sessions) {
    totalCheckpoints += s.checkpoints?.length ?? 0
    nodeById.set(s.id, {
      id: s.id,
      session: s,
      parentId: resolvedParent.get(s.id) ?? null,
      rootId: s.id,
      depth: 0,
      children: [],
      descendantCount: 0,
      subtreeLatestUpdatedAt: s.updatedAt,
      isCurrent: s.id === currentSessionId,
      isOnActivePath: false,
    })
  }

  const roots: BranchTreeNode<S>[] = []
  for (const node of nodeById.values()) {
    if (node.parentId) {
      const parent = nodeById.get(node.parentId)
      if (parent) {
        parent.children.push(node)
        continue
      }
    }
    roots.push(node)
  }

  // 3. 递归计算 depth、rootId、descendantCount、subtreeLatestUpdatedAt，并稳定排序子节点
  const finalizeNode = (node: BranchTreeNode<S>, rootId: string, depth: number): void => {
    node.rootId = rootId
    node.depth = depth
    // 子节点按分叉楼层升序（更早的剧情分歧在上/左），同楼层按创建时间升序
    node.children.sort((a, b) => {
      const idxA = a.session.branchFromIndex ?? Number.MAX_SAFE_INTEGER
      const idxB = b.session.branchFromIndex ?? Number.MAX_SAFE_INTEGER
      if (idxA !== idxB) return idxA - idxB
      return a.session.createdAt - b.session.createdAt
    })
    let descendants = 0
    let latest = node.session.updatedAt
    for (const child of node.children) {
      finalizeNode(child, rootId, depth + 1)
      descendants += 1 + child.descendantCount
      if (child.subtreeLatestUpdatedAt > latest) latest = child.subtreeLatestUpdatedAt
    }
    node.descendantCount = descendants
    node.subtreeLatestUpdatedAt = latest
  }

  for (const root of roots) {
    finalizeNode(root, root.id, 0)
  }

  // 4. 计算当前激活主干路径（根 → 当前会话）
  const activePathIds = new Set<string>()
  let currentRootId: string | null = null
  if (currentSessionId && nodeById.has(currentSessionId)) {
    let cur: BranchTreeNode<S> | undefined = nodeById.get(currentSessionId)
    while (cur) {
      activePathIds.add(cur.id)
      cur.isOnActivePath = true
      currentRootId = cur.id
      cur = cur.parentId ? nodeById.get(cur.parentId) : undefined
    }
  }

  // 5. 根节点排序：当前所在时间线树排最前，其余按子树最近更新时间倒序
  roots.sort((a, b) => {
    const aActive = a.id === currentRootId ? 1 : 0
    const bActive = b.id === currentRootId ? 1 : 0
    if (aActive !== bActive) return bActive - aActive
    return b.subtreeLatestUpdatedAt - a.subtreeLatestUpdatedAt
  })

  let branchedSessionCount = 0
  for (const node of nodeById.values()) {
    if (node.parentId !== null || node.children.length > 0) branchedSessionCount++
  }

  return {
    roots,
    nodeById,
    activePathIds,
    currentRootId,
    branchedSessionCount,
    totalCheckpoints,
  }
}

export interface LinkedMessageBranch<S extends BranchableSession = BranchableSession> {
  session: S
  /** child = 直接从当前会话该楼层分叉出的子分支；sibling = 与当前分支在同一分叉点分道扬镳的兄弟分支 */
  relation: 'child' | 'sibling'
}

/**
 * 构建当前会话每条消息 ID → 关联分支列表的 O(1) 索引（供单聊/群聊气泡内渲染分支指示胶囊）。
 */
export function buildBranchesByMessageId<S extends BranchableSession>(
  sessions: ReadonlyArray<S>,
  currentSessionId: string | null,
  currentMessages: ReadonlyArray<Pick<BranchableMessage, 'id' | 'originMessageId'>>,
): Map<string, LinkedMessageBranch<S>[]> {
  const map = new Map<string, LinkedMessageBranch<S>[]>()
  if (!currentSessionId || currentMessages.length === 0) return map

  const currentSession = sessions.find((s) => s.id === currentSessionId)
  const msgIds = new Set(currentMessages.map((m) => m.id))
  const originToLocalId = new Map<string, string>()
  for (const m of currentMessages) {
    originToLocalId.set(m.originMessageId ?? m.id, m.id)
  }

  const pushLink = (msgId: string, item: LinkedMessageBranch<S>) => {
    const list = map.get(msgId)
    if (list) {
      if (!list.some((x) => x.session.id === item.session.id)) list.push(item)
    } else {
      map.set(msgId, [item])
    }
  }

  for (const s of sessions) {
    if (s.id === currentSessionId) continue

    // 1. 直接子分支：parentSessionId === currentSessionId
    if (s.parentSessionId === currentSessionId) {
      let anchorMsgId: string | null = null
      if (s.branchFromMessageId && msgIds.has(s.branchFromMessageId)) {
        anchorMsgId = s.branchFromMessageId
      } else if (s.branchFromOriginMessageId && originToLocalId.has(s.branchFromOriginMessageId)) {
        anchorMsgId = originToLocalId.get(s.branchFromOriginMessageId)!
      } else if (
        typeof s.branchFromIndex === 'number' &&
        s.branchFromIndex >= 1 &&
        s.branchFromIndex <= currentMessages.length
      ) {
        anchorMsgId = currentMessages[s.branchFromIndex - 1].id
      }
      if (anchorMsgId) {
        pushLink(anchorMsgId, { session: s, relation: 'child' })
      }
      continue
    }

    // 2. 同分叉点兄弟分支（当前处于子分支时，在自身分叉点楼层可一键跳到父线或同点兄弟线）
    if (
      currentSession?.parentSessionId &&
      s.parentSessionId === currentSession.parentSessionId &&
      currentSession.branchFromOriginMessageId &&
      s.branchFromOriginMessageId === currentSession.branchFromOriginMessageId
    ) {
      const localId = originToLocalId.get(currentSession.branchFromOriginMessageId)
      if (localId) {
        pushLink(localId, { session: s, relation: 'sibling' })
      }
    }
  }

  return map
}

export type BranchLayoutDirection = 'LR' | 'TB'

export interface LayoutBranchForestOptions {
  direction?: BranchLayoutDirection
  nodeWidth?: number
  baseNodeHeight?: number
  levelGap?: number
  siblingGap?: number
  treeGap?: number
}

export interface PositionedBranchNode {
  id: string
  node: BranchTreeNode
  x: number
  y: number
  width: number
  height: number
}

export interface PositionedBranchEdge {
  id: string
  source: string
  target: string
  isOnActivePath: boolean
  branchFromIndex?: number
  branchFromMessageId?: string | null
  branchFromPreview?: string
}

function estimateNodeHeight(node: BranchTreeNode, baseHeight: number): number {
  const cpCount = Math.min(3, node.session.checkpoints?.length ?? 0)
  const noteExtra = node.session.branchNote?.trim() ? 24 : 0
  const cpExtra = cpCount > 0 ? 18 + cpCount * 24 : 0
  return baseHeight + noteExtra + cpExtra
}

/**
 * 确定性分层 Tidy Tree 布局器（无第三方图布局依赖，节点绝不重叠）：
 * - LR（默认）：时间线从左向右展开，父节点垂直居中于所有子节点跨度；
 * - TB：从上向下展开，父节点水平居中于所有子节点跨度。
 */
export function layoutBranchForest(
  roots: ReadonlyArray<BranchTreeNode>,
  opts: LayoutBranchForestOptions = {},
): { nodes: PositionedBranchNode[]; edges: PositionedBranchEdge[] } {
  const direction = opts.direction ?? 'LR'
  const nodeWidth = opts.nodeWidth ?? 284
  const baseNodeHeight = opts.baseNodeHeight ?? 144
  const levelGap = opts.levelGap ?? (direction === 'LR' ? 148 : 96)
  const siblingGap = opts.siblingGap ?? 32
  const treeGap = opts.treeGap ?? 68

  const nodes: PositionedBranchNode[] = []
  const edges: PositionedBranchEdge[] = []

  // 第一遍：计算每棵子树在辅轴方向占用的总跨度（LR 为垂直高度，TB 为水平宽度）
  const spanMap = new Map<string, number>()
  const heightMap = new Map<string, number>()

  const measure = (node: BranchTreeNode): number => {
    const h = estimateNodeHeight(node, baseNodeHeight)
    heightMap.set(node.id, h)
    const ownSpan = direction === 'LR' ? h : nodeWidth
    if (node.children.length === 0) {
      spanMap.set(node.id, ownSpan)
      return ownSpan
    }
    let childrenSpan = 0
    for (let i = 0; i < node.children.length; i++) {
      if (i > 0) childrenSpan += siblingGap
      childrenSpan += measure(node.children[i])
    }
    const total = Math.max(ownSpan, childrenSpan)
    spanMap.set(node.id, total)
    return total
  }

  for (const root of roots) measure(root)

  // 第二遍：自顶向下分配精确 (x, y) 坐标
  const place = (node: BranchTreeNode, mainOffset: number, crossStart: number): void => {
    const h = heightMap.get(node.id) ?? baseNodeHeight
    const subtreeSpan = spanMap.get(node.id) ?? (direction === 'LR' ? h : nodeWidth)
    const ownSpan = direction === 'LR' ? h : nodeWidth
    const centeredCross = crossStart + (subtreeSpan - ownSpan) / 2

    const x = direction === 'LR' ? mainOffset : centeredCross
    const y = direction === 'LR' ? centeredCross : mainOffset
    nodes.push({ id: node.id, node, x, y, width: nodeWidth, height: h })

    if (node.children.length === 0) return

    let childrenTotal = 0
    for (let i = 0; i < node.children.length; i++) {
      if (i > 0) childrenTotal += siblingGap
      childrenTotal += spanMap.get(node.children[i].id) ?? ownSpan
    }

    let childCross = crossStart + (subtreeSpan - childrenTotal) / 2
    const nextMain = mainOffset + (direction === 'LR' ? nodeWidth : h) + levelGap

    for (const child of node.children) {
      edges.push({
        id: `e-${node.id}-${child.id}`,
        source: node.id,
        target: child.id,
        isOnActivePath: node.isOnActivePath && child.isOnActivePath,
        branchFromIndex: child.session.branchFromIndex,
        branchFromMessageId: child.session.branchFromMessageId,
        branchFromPreview: child.session.branchFromPreview,
      })
      const childSpan = spanMap.get(child.id) ?? ownSpan
      place(child, nextMain, childCross)
      childCross += childSpan + siblingGap
    }
  }

  let forestCrossCursor = 0
  for (let i = 0; i < roots.length; i++) {
    if (i > 0) forestCrossCursor += treeGap
    const root = roots[i]
    place(root, 0, forestCrossCursor)
    forestCrossCursor += spanMap.get(root.id) ?? (direction === 'LR' ? baseNodeHeight : nodeWidth)
  }

  return { nodes, edges }
}

export interface BranchComparisonResult<M extends BranchableMessage = BranchableMessage> {
  /** 共同前缀楼层数（0 表示两条独立时间线无共同历史） */
  commonCount: number
  /** 最后一条共同祖先消息（即分叉点消息） */
  forkPointMessage: M | null
  /** 左侧分支在分叉点之后的消息 */
  leftAfterFork: M[]
  /** 右侧分支在分叉点之后的消息 */
  rightAfterFork: M[]
}

/** 计算两条分支的共同分叉点（LCA）与各自后续剧情差异（单聊/群聊通用） */
export function computeBranchComparison<M extends BranchableMessage>(
  leftMessages: ReadonlyArray<M>,
  rightMessages: ReadonlyArray<M>,
): BranchComparisonResult<M> {
  const minLen = Math.min(leftMessages.length, rightMessages.length)
  let commonCount = 0

  for (let i = 0; i < minLen; i++) {
    const a = leftMessages[i]
    const b = rightMessages[i]
    const aOrigin = a.originMessageId ?? a.id
    const bOrigin = b.originMessageId ?? b.id
    const sameOrigin = aOrigin === bOrigin
    const sameLegacyContent =
      !a.originMessageId &&
      !b.originMessageId &&
      a.role === b.role &&
      a.characterId === b.characterId &&
      a.content === b.content
    if (sameOrigin || sameLegacyContent) {
      commonCount = i + 1
    } else {
      break
    }
  }

  return {
    commonCount,
    forkPointMessage: commonCount > 0 ? leftMessages[commonCount - 1] : null,
    leftAfterFork: leftMessages.slice(commonCount),
    rightAfterFork: rightMessages.slice(commonCount),
  }
}

/** 构造规范化的存档点列表（按楼层升序、同楼层覆盖更新、限最多 50 个） */
export function upsertSessionCheckpoint(
  existing: ReadonlyArray<SessionCheckpoint> | undefined,
  next: SessionCheckpoint,
): SessionCheckpoint[] {
  const list = (existing ?? []).filter((cp) => cp.messageId !== next.messageId && cp.id !== next.id)
  list.push(next)
  list.sort((a, b) => a.messageIndex - b.messageIndex || a.createdAt - b.createdAt)
  return list.slice(0, 50)
}

/** 移除指定消息或 ID 对应的存档点 */
export function removeSessionCheckpoint(
  existing: ReadonlyArray<SessionCheckpoint> | undefined,
  messageIdOrCheckpointId: string,
): SessionCheckpoint[] {
  return (existing ?? []).filter(
    (cp) => cp.messageId !== messageIdOrCheckpointId && cp.id !== messageIdOrCheckpointId,
  )
}

// ===================== Git-Graph 垂直轨道布局引擎 =====================

/** 轨道默认色序：0 紫罗兰（主干）、1 琥珀金、2 深海蓝、3 翠绿、4 蔷薇、5 青空 */
export const DEFAULT_RAIL_COLOR_ORDER: ReadonlyArray<BranchColor> = [
  'purple',
  'amber',
  'ocean',
  'emerald',
  'rose',
  'cyan',
]

export type BranchRailRowKind = 'session' | 'checkpoint' | 'fork'

export interface BranchRailPassThrough {
  branchId: string
  lane: number
  color: BranchColor
  isActive: boolean
}

export interface BranchRailOutgoingFork {
  childBranchId: string
  toLane: number
  color: BranchColor
  isActive: boolean
}

export interface BranchRailRow<S extends BranchableSession = BranchableSession> {
  /** 稳定 React key */
  id: string
  kind: BranchRailRowKind
  /** 该行归属的分支（节点所在轨道归属的会话） */
  branchId: string
  treeNode: BranchTreeNode<S>
  session: S
  /** 该节点所处的纵向轨道列（0 为主干最左列） */
  lane: number
  color: BranchColor
  /** 该节点本身是否处于当前激活主干轨迹上（根 → 当前分支；不含父分支在分叉点之后的未走支路） */
  isNodeActive: boolean
  /** 从当前行上边缘连到圆点的竖线 */
  hasTopStem: boolean
  isTopStemActive: boolean
  /** 从圆点连到当前行下边缘的竖线 */
  hasBottomStem: boolean
  isBottomStemActive: boolean
  /** 在本行左右两侧直通穿过的其他分支轨道 */
  passThroughLanes: BranchRailPassThrough[]
  /** 从本行圆点向右下方 45° 分叉出去的子分支折线 */
  outgoingForks: BranchRailOutgoingFork[]
  /** 对应的消息楼层（1-based）；session 行等于 messageCount */
  floor: number
  /** 点击跳转时的目标消息 ID（checkpoint / fork 行） */
  targetMessageId: string | null
  /** 若该行是存档点，则附带存档点对象 */
  checkpoint?: SessionCheckpoint
  /** 在本行分叉出去的直接子分支列表 */
  forkedChildren: BranchTreeNode<S>[]
  /** 清洗后的单行内容预览 */
  preview: string
}

export interface BranchRailTree<S extends BranchableSession = BranchableSession> {
  rootId: string
  rootTitle: string
  maxLane: number
  rows: BranchRailRow<S>[]
}

interface InternalBranchStop<S extends BranchableSession = BranchableSession> {
  id: string
  kind: BranchRailRowKind
  branchNode: BranchTreeNode<S>
  floor: number
  targetMessageId: string | null
  checkpoint?: SessionCheckpoint
  forkedChildren: BranchTreeNode<S>[]
  preview: string
}

function buildBranchStops<S extends BranchableSession>(node: BranchTreeNode<S>): InternalBranchStop<S>[] {
  const session = node.session
  const headFloor = Math.max(0, session.messageCount ?? 0)
  const headStop: InternalBranchStop<S> = {
    id: `session:${session.id}`,
    kind: 'session',
    branchNode: node,
    floor: headFloor,
    targetMessageId: null,
    forkedChildren: [],
    preview: sanitizeBranchPreview(session.lastMessage, 64),
  }

  // 按楼层收集内部停靠点（存档点优先，同楼层分叉合并进存档点；分叉在 HEAD 楼层或未知楼层直接挂在 HEAD 上）
  const interiorByFloor = new Map<number, InternalBranchStop<S>>()

  const checkpoints = [...(session.checkpoints ?? [])].sort(
    (a, b) => b.messageIndex - a.messageIndex || b.createdAt - a.createdAt,
  )
  for (const cp of checkpoints) {
    const floor = Math.max(1, cp.messageIndex)
    if (!interiorByFloor.has(floor)) {
      interiorByFloor.set(floor, {
        id: `cp:${session.id}:${cp.id}`,
        kind: 'checkpoint',
        branchNode: node,
        floor,
        targetMessageId: cp.messageId,
        checkpoint: cp,
        forkedChildren: [],
        preview: sanitizeBranchPreview(cp.excerpt, 64),
      })
    }
  }

  for (const child of node.children) {
    const forkFloor = child.session.branchFromIndex ?? 0
    // 若父分支尚未继续前进（forkFloor 等于或大于父分支当前总楼层，或缺少楼层号），直接汇入父 HEAD 圆点，避免多余重复行
    if (forkFloor <= 0 || (headFloor > 0 && forkFloor >= headFloor && !interiorByFloor.has(forkFloor))) {
      headStop.forkedChildren.push(child)
      continue
    }
    const existing = interiorByFloor.get(forkFloor)
    if (existing) {
      existing.forkedChildren.push(child)
      if (!existing.targetMessageId && child.session.branchFromMessageId) {
        existing.targetMessageId = child.session.branchFromMessageId
      }
      if (!existing.preview && child.session.branchFromPreview) {
        existing.preview = sanitizeBranchPreview(child.session.branchFromPreview, 64)
      }
    } else {
      interiorByFloor.set(forkFloor, {
        id: `fork:${session.id}:${forkFloor}`,
        kind: 'fork',
        branchNode: node,
        floor: forkFloor,
        targetMessageId: child.session.branchFromMessageId ?? null,
        forkedChildren: [child],
        preview: sanitizeBranchPreview(child.session.branchFromPreview, 64),
      })
    }
  }

  // 同一个停靠点上的子分支按创建时间升序（先分出的支线在前，与时间从上至下阅读方向一致）
  const sortChildrenAsc = (list: BranchTreeNode<S>[]) => {
    list.sort((a, b) => a.session.createdAt - b.session.createdAt || a.subtreeLatestUpdatedAt - b.subtreeLatestUpdatedAt)
  }
  sortChildrenAsc(headStop.forkedChildren)

  // 从上至下按楼层升序排列：早期存档点/分叉点在上，分支当前最新进度（HEAD）在最下方
  const interiorStops = Array.from(interiorByFloor.values()).sort((a, b) => a.floor - b.floor)
  for (const stop of interiorStops) {
    sortChildrenAsc(stop.forkedChildren)
  }

  return [...interiorStops, headStop]
}

/**
 * 将分支森林编译为「从上至下」的 Git-Graph 垂直轨道列表（单聊/群聊通用）：
 * - 剧情沿时间从上向下推进：早期存档点/分叉点在上，分支最新进度（HEAD）在下；
 * - 主干（root）固定在 Lane 0，切换分支时布局稳定不跳动；
 * - 任一子分支严格位于其父分叉点下方，从父圆点向右下方 45° 分出，数学保证零交叉；
 * - 已结束的轨道列自动给下方支线复用，保持紧凑；
 * - 精确标注「当前激活轨迹」（根起点 → 各级分叉点 → 当前分支 HEAD），父分支在分叉点之后未走的支路保持普通细线。
 */
export function buildBranchRailGraph<S extends BranchableSession>(
  roots: ReadonlyArray<BranchTreeNode<S>>,
  activePathIds: ReadonlySet<string>,
): BranchRailTree<S>[] {
  return roots.map((root) => {
    const stopsByBranch = new Map<string, InternalBranchStop<S>[]>()
    const collectStops = (node: BranchTreeNode<S>) => {
      stopsByBranch.set(node.id, buildBranchStops(node))
      for (const child of node.children) collectStops(child)
    }
    collectStops(root)

    // Pass 1：自上而下拓扑展开所有行，确保每条子分支严格位于其父分叉停靠点之后
    const emittedStops: InternalBranchStop<S>[] = []
    const branchStartRow = new Map<string, number>()
    const branchEndRow = new Map<string, number>()
    const branchNodeById = new Map<string, BranchTreeNode<S>>()
    const stopChildrenGroups = new Map<string, BranchTreeNode<S>[][]>()

    const emitSubtree = (node: BranchTreeNode<S>, parentForkRow: number | null) => {
      branchNodeById.set(node.id, node)
      if (parentForkRow !== null) {
        branchStartRow.set(node.id, parentForkRow)
      }
      const stops = stopsByBranch.get(node.id) ?? []
      const groups: BranchTreeNode<S>[][] = []
      for (const stop of stops) {
        const rowIndex = emittedStops.length
        emittedStops.push(stop)
        if (!branchStartRow.has(node.id)) {
          branchStartRow.set(node.id, rowIndex)
        }
        branchEndRow.set(node.id, rowIndex)
        if (stop.forkedChildren.length > 0) {
          groups.push(stop.forkedChildren)
          for (const child of stop.forkedChildren) {
            emitSubtree(child, rowIndex)
          }
        }
      }
      stopChildrenGroups.set(node.id, groups)
    }
    emitSubtree(root, null)

    // Pass 2：自顶向下分配无碰撞轨道列
    // 同停靠点多个子分支按逆序分配（最下方跨度最长的支线占内侧列，上方支线及其孙支线占外侧列），数学保证零交叉
    const laneByBranch = new Map<string, number>()
    const laneIntervals = new Map<number, Array<{ start: number; end: number }>>()
    const colorByBranch = new Map<string, BranchColor>()

    const isLaneFree = (lane: number, start: number, end: number, isChild: boolean): boolean => {
      const list = laneIntervals.get(lane)
      if (!list || list.length === 0) return true
      // 子分支在 start 行经由折线从父轨道分出，实际占据独立列区间为 [start + 1, end]
      const effStart = isChild ? Math.min(end, start + 1) : start
      for (const iv of list) {
        if (effStart <= iv.end && end >= iv.start) return false
      }
      return true
    }

    const occupyLane = (lane: number, start: number, end: number, isChild: boolean) => {
      const effStart = isChild ? Math.min(end, start + 1) : start
      const list = laneIntervals.get(lane)
      if (list) list.push({ start: effStart, end })
      else laneIntervals.set(lane, [{ start: effStart, end }])
    }

    let maxLane = 0
    const assignLanes = (node: BranchTreeNode<S>, minLane: number, isChild: boolean) => {
      const start = branchStartRow.get(node.id) ?? 0
      const end = branchEndRow.get(node.id) ?? start
      let lane = minLane
      while (!isLaneFree(lane, start, end, isChild)) {
        lane++
      }
      laneByBranch.set(node.id, lane)
      occupyLane(lane, start, end, isChild)
      if (lane > maxLane) maxLane = lane

      const explicitColor = node.session.branchColor
      const resolvedColor =
        explicitColor && isBranchColor(explicitColor)
          ? explicitColor
          : DEFAULT_RAIL_COLOR_ORDER[lane % DEFAULT_RAIL_COLOR_ORDER.length]
      colorByBranch.set(node.id, resolvedColor)

      const groups = stopChildrenGroups.get(node.id) ?? []
      for (const group of groups) {
        for (let i = group.length - 1; i >= 0; i--) {
          assignLanes(group[i]!, lane + 1, true)
        }
      }
    }
    assignLanes(root, 0, false)

    // Pass 3：精确计算激活轨迹上每条分支的「亮起终止行 activeBottomRow」
    // 当前分支从父分叉点起一直亮到 HEAD；各级祖先从顶部亮到激活子分支分出的那一行，之后未走支路保持普通细线
    const activeBottomRowByBranch = new Map<string, number>()
    for (const [branchId, node] of branchNodeById.entries()) {
      if (!activePathIds.has(branchId)) continue
      if (node.isCurrent) {
        activeBottomRowByBranch.set(branchId, branchEndRow.get(branchId) ?? 0)
      } else {
        const activeChild = node.children.find((c) => activePathIds.has(c.id))
        if (activeChild) {
          activeBottomRowByBranch.set(branchId, branchStartRow.get(activeChild.id) ?? (branchEndRow.get(branchId) ?? 0))
        } else {
          activeBottomRowByBranch.set(branchId, branchEndRow.get(branchId) ?? 0)
        }
      }
    }

    // Pass 4：为每一行拼装 SVG 轨道绘制指令
    const allBranches = Array.from(branchNodeById.keys())
    const rows: BranchRailRow<S>[] = emittedStops.map((stop, rowIndex) => {
      const branchId = stop.branchNode.id
      const lane = laneByBranch.get(branchId) ?? 0
      const color = colorByBranch.get(branchId) ?? 'purple'
      const start = branchStartRow.get(branchId) ?? rowIndex
      const end = branchEndRow.get(branchId) ?? rowIndex
      const activeBottom = activeBottomRowByBranch.get(branchId)

      const hasTopStem = rowIndex > start
      const hasBottomStem = rowIndex < end
      const isNodeActive = activeBottom !== undefined && rowIndex <= activeBottom
      const isTopStemActive = hasTopStem && activeBottom !== undefined && rowIndex <= activeBottom
      const isBottomStemActive = hasBottomStem && activeBottom !== undefined && rowIndex < activeBottom

      const passThroughLanes: BranchRailPassThrough[] = []
      for (const otherId of allBranches) {
        if (otherId === branchId) continue
        const oStart = branchStartRow.get(otherId) ?? 0
        const oEnd = branchEndRow.get(otherId) ?? 0
        if (oStart < rowIndex && oEnd > rowIndex) {
          const oActiveBottom = activeBottomRowByBranch.get(otherId)
          passThroughLanes.push({
            branchId: otherId,
            lane: laneByBranch.get(otherId) ?? 0,
            color: colorByBranch.get(otherId) ?? 'purple',
            isActive: oActiveBottom !== undefined && rowIndex < oActiveBottom,
          })
        }
      }
      passThroughLanes.sort((a, b) => a.lane - b.lane)

      const outgoingForks: BranchRailOutgoingFork[] = stop.forkedChildren
        .map((child) => ({
          childBranchId: child.id,
          toLane: laneByBranch.get(child.id) ?? lane + 1,
          color: colorByBranch.get(child.id) ?? 'amber',
          isActive: activePathIds.has(child.id),
        }))
        .sort((a, b) => a.toLane - b.toLane)

      return {
        id: stop.id,
        kind: stop.kind,
        branchId,
        treeNode: stop.branchNode,
        session: stop.branchNode.session,
        lane,
        color,
        isNodeActive,
        hasTopStem,
        isTopStemActive,
        hasBottomStem,
        isBottomStemActive,
        passThroughLanes,
        outgoingForks,
        floor: stop.floor,
        targetMessageId: stop.targetMessageId,
        checkpoint: stop.checkpoint,
        forkedChildren: stop.forkedChildren,
        preview: stop.preview,
      }
    })

    return {
      rootId: root.id,
      rootTitle: root.session.title,
      maxLane,
      rows,
    }
  })
}
