/**
 * 轨 B 沙箱 iframe 引导文档与 CSP 构造器（纯函数，无 Electron / React 依赖）
 *
 * 主进程 `qingyu-widget://` 协议与渲染进程非 Electron 兜底共用此文档模板，
 * 保证安全边界（CSP / DOM 清洗 / postMessage 协议 / 主题变量 / 高度自适应）单一真源。
 */

export type WidgetSandboxMode = 'static' | 'dynamic'

export interface WidgetSandboxCspOptions {
  mode: WidgetSandboxMode
  allowRemoteImages: boolean
  /** static 模式下为引导脚本生成的随机 nonce；浏览器引擎级禁止任何卡内脚本与 on* 执行 */
  scriptNonce?: string
  /** HTTP 响应头允许包含 frame-ancestors；HTML <meta> 标签必须省略以免控制台告警 */
  includeFrameAncestors?: boolean
}

export interface WidgetThemePayload {
  mode: 'dark' | 'light'
  vars: Record<string, string>
}

export const WIDGET_PROTOCOL_SCHEME = 'qingyu-widget'
export const WIDGET_STATIC_URL = `${WIDGET_PROTOCOL_SCHEME}://frame/static.html`
export const WIDGET_DYNAMIC_URL = `${WIDGET_PROTOCOL_SCHEME}://frame/dynamic.html`

export const WIDGET_MIN_HEIGHT = 24
/** 足够容纳完整角色创建/重度 RPG 前端卡的自然展开高度，超出时框内自动允许垂直滚动 */
export const WIDGET_MAX_HEIGHT = 8000
export const WIDGET_MAX_FILL_LENGTH = 2000

/** 构造严格隔离沙箱 CSP */
export function buildWidgetSandboxCsp(opts: WidgetSandboxCspOptions): string {
  const scriptDirective =
    opts.mode === 'static' && opts.scriptNonce
      ? `script-src 'nonce-${opts.scriptNonce}'`
      : "script-src 'unsafe-inline'"

  const directives = [
    "default-src 'none'",
    scriptDirective,
    "style-src 'unsafe-inline'",
    `img-src ${opts.allowRemoteImages ? 'data: https:' : 'data:'}`,
    'font-src data:',
    "connect-src 'none'",
    "media-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ]

  if (opts.includeFrameAncestors) {
    directives.push("frame-ancestors 'self' file: http://localhost:5173")
  }

  return directives.join('; ')
}

/** 构造引导脚本源码（static 剥离全部脚本面，dynamic 在 null-origin 沙箱内允许卡内内联脚本） */
function buildBootstrapScript(mode: WidgetSandboxMode): string {
  const isDynamic = mode === 'dynamic'
  return `(function () {
  'use strict';
  var MODE = ${JSON.stringify(mode)};
  var IS_DYNAMIC = ${isDynamic ? 'true' : 'false'};
  var MAX_FILL_LEN = ${WIDGET_MAX_FILL_LENGTH};
  var boundToken = null;
  var lastHeight = 0;
  var resizeRaf = 0;
  var root = document.getElementById('qy-root');

  var FORBIDDEN_TAGS = IS_DYNAMIC
    ? { IFRAME: 1, OBJECT: 1, EMBED: 1, APPLET: 1, BASE: 1, META: 1, LINK: 1 }
    : { SCRIPT: 1, IFRAME: 1, OBJECT: 1, EMBED: 1, APPLET: 1, BASE: 1, META: 1, LINK: 1 };

  function isUnsafeUri(val) {
    if (!val) return false;
    var cleaned = String(val).replace(/[\\u0000-\\u0020]+/g, '').toLowerCase();
    return cleaned.indexOf('javascript:') === 0 || cleaned.indexOf('vbscript:') === 0;
  }

  function sanitizeTree(node) {
    if (!node || node.nodeType !== 1) return;
    var children = Array.prototype.slice.call(node.childNodes);
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.nodeType !== 1) continue;
      var tag = child.tagName ? child.tagName.toUpperCase() : '';
      if (FORBIDDEN_TAGS[tag]) {
        child.parentNode && child.parentNode.removeChild(child);
        continue;
      }
      var attrs = Array.prototype.slice.call(child.attributes || []);
      for (var j = 0; j < attrs.length; j++) {
        var attr = attrs[j];
        var name = attr.name.toLowerCase();
        if (!IS_DYNAMIC && name.indexOf('on') === 0) {
          child.removeAttribute(attr.name);
          continue;
        }
        if (name === 'srcdoc') {
          child.removeAttribute(attr.name);
          continue;
        }
        if (
          name === 'href' ||
          name === 'src' ||
          name === 'xlink:href' ||
          name === 'action' ||
          name === 'formaction'
        ) {
          if (isUnsafeUri(attr.value)) {
            child.removeAttribute(attr.name);
          }
        }
      }
      sanitizeTree(child);
    }
  }

  function applyTheme(theme) {
    if (!theme || typeof theme !== 'object') return;
    if (theme.mode === 'dark' || theme.mode === 'light') {
      document.documentElement.setAttribute('data-theme', theme.mode);
    }
    if (theme.vars && typeof theme.vars === 'object') {
      var keys = Object.keys(theme.vars);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf('--qy-') === 0 && typeof theme.vars[k] === 'string') {
          document.documentElement.style.setProperty(k, theme.vars[k]);
        }
      }
    }
  }

  function postResizeNow() {
    resizeRaf = 0;
    if (!boundToken || !root) return;
    var rect = root.getBoundingClientRect();
    var bodyPadY = 0;
    if (document.body && typeof window.getComputedStyle === 'function') {
      var bs = window.getComputedStyle(document.body);
      bodyPadY = (parseFloat(bs.paddingTop) || 0) + (parseFloat(bs.paddingBottom) || 0)
        + (parseFloat(bs.marginTop) || 0) + (parseFloat(bs.marginBottom) || 0);
    }
    var h = Math.ceil(Math.max(root.scrollHeight || 0, rect.height || 0) + bodyPadY + 2);
    if (h > 0 && Math.abs(h - lastHeight) >= 2) {
      lastHeight = h;
      window.parent.postMessage({ type: 'qy:resize', token: boundToken, height: h }, '*');
    }
  }

  function scheduleResize() {
    if (resizeRaf) return;
    resizeRaf = window.requestAnimationFrame(postResizeNow);
  }

  function fillDraft(text) {
    if (!boundToken) return false;
    var s = typeof text === 'string' ? text.trim() : '';
    if (!s) return false;
    if (s.length > MAX_FILL_LEN) s = s.slice(0, MAX_FILL_LEN);
    window.parent.postMessage({ type: 'qy:fill-draft', token: boundToken, text: s }, '*');
    return true;
  }

  function parseSlashFill(cmd) {
    if (typeof cmd !== 'string') return '';
    var trimmed = cmd.trim();
    var m = /^\\/(?:sendas|send|sys)\\b\\s*(?:name=[^\\s]+\\s+)?([\\s\\S]+)$/i.exec(trimmed);
    return m ? m[1].trim() : '';
  }

  if (IS_DYNAMIC) {
    try {
      Object.defineProperty(window, 'QingYuWidget', {
        value: Object.freeze({ fillDraft: fillDraft, mode: MODE }),
        writable: false,
        configurable: false,
      });
      var slashStub = function (cmd) {
        var fill = parseSlashFill(cmd);
        if (fill) fillDraft(fill);
        return Promise.resolve('');
      };
      window.triggerSlash = slashStub;
      window.STscript = slashStub;
    } catch (_) {}
  }

  function mountHtml(html) {
    if (!root) return;
    while (root.firstChild) root.removeChild(root.firstChild);
    var parser = new DOMParser();
    var doc = parser.parseFromString(String(html || ''), 'text/html');

    // 先清洗 head 与 body，保留卡片内联 <style>（DOMParser 会把前置 <style> 放入 head）
    sanitizeTree(doc.head);
    sanitizeTree(doc.body);

    var styles = doc.head ? Array.prototype.slice.call(doc.head.querySelectorAll('style')) : [];
    for (var s = 0; s < styles.length; s++) {
      root.appendChild(document.adoptNode(styles[s]));
    }

    var headScripts = IS_DYNAMIC && doc.head
      ? Array.prototype.slice.call(doc.head.querySelectorAll('script'))
      : [];
    for (var hs = 0; hs < headScripts.length; hs++) {
      if (!headScripts[hs].hasAttribute('src')) {
        root.appendChild(document.adoptNode(headScripts[hs]));
      }
    }

    var bodyNodes = doc.body ? Array.prototype.slice.call(doc.body.childNodes) : [];
    var pendingScripts = [];
    for (var i = 0; i < bodyNodes.length; i++) {
      var imported = document.adoptNode(bodyNodes[i]);
      root.appendChild(imported);
    }

    if (IS_DYNAMIC) {
      var scripts = Array.prototype.slice.call(root.querySelectorAll('script'));
      for (var k = 0; k < scripts.length; k++) {
        var oldScript = scripts[k];
        if (oldScript.hasAttribute('src')) {
          oldScript.parentNode && oldScript.parentNode.removeChild(oldScript);
          continue;
        }
        pendingScripts.push(oldScript);
      }
      for (var p = 0; p < pendingScripts.length; p++) {
        var target = pendingScripts[p];
        var next = document.createElement('script');
        next.textContent = target.textContent || '';
        if (target.parentNode) {
          target.parentNode.replaceChild(next, target);
        }
      }
      // 社区完整 HTML 卡常用 DOMContentLoaded / load 初始化，动态挂载后手动派发一次唤醒
      try { document.dispatchEvent(new Event('DOMContentLoaded')); } catch (_) {}
      try { window.dispatchEvent(new Event('load')); } catch (_) {}
    }

    scheduleResize();
    setTimeout(postResizeNow, 60);
    setTimeout(postResizeNow, 260);
  }

  root.addEventListener('click', function (e) {
    var target = e.target && e.target.closest ? e.target.closest('[data-qy-fill]') : null;
    if (target) {
      e.preventDefault();
      var payload = target.getAttribute('data-qy-fill') || target.textContent || '';
      fillDraft(payload);
      return;
    }
    var link = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (link) {
      e.preventDefault();
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    var ro = new ResizeObserver(function () {
      scheduleResize();
    });
    ro.observe(root);
  }
  if (typeof MutationObserver !== 'undefined') {
    var mo = new MutationObserver(function () {
      scheduleResize();
    });
    mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'open', 'hidden'] });
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'qy:init') {
      if (boundToken !== null) return;
      if (typeof data.token !== 'string' || !data.token) return;
      boundToken = data.token;
      applyTheme(data.theme);
      mountHtml(data.html);
      return;
    }
    if (data.type === 'qy:theme') {
      if (!boundToken || data.token !== boundToken) return;
      applyTheme(data.theme);
      scheduleResize();
    }
  });

  window.parent.postMessage({ type: 'qy:ready' }, '*');
})();`
}

export interface BuildSandboxDocumentOptions {
  mode: WidgetSandboxMode
  allowRemoteImages: boolean
  /** 仅 static 模式需要；为引导脚本绑定 CSP nonce */
  scriptNonce?: string
  /** 是否内嵌 <meta http-equiv="Content-Security-Policy">（供 srcDoc 兜底模式使用） */
  embedMetaCsp?: boolean
}

/** 生成隔离沙箱完整 HTML 文档 */
export function buildWidgetSandboxDocument(opts: BuildSandboxDocumentOptions): string {
  const cspMeta = opts.embedMetaCsp
    ? `<meta http-equiv="Content-Security-Policy" content="${buildWidgetSandboxCsp({
        mode: opts.mode,
        allowRemoteImages: opts.allowRemoteImages,
        scriptNonce: opts.scriptNonce,
        includeFrameAncestors: false,
      }).replace(/"/g, '&quot;')}">`
    : ''

  const nonceAttr = opts.mode === 'static' && opts.scriptNonce ? ` nonce="${opts.scriptNonce}"` : ''

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="referrer" content="no-referrer">
${cspMeta}
<style>
  :root {
    --qy-bg: #1a1625;
    --qy-bg-soft: #221d33;
    --qy-bg-card: #2a2440;
    --qy-border: #3d3458;
    --qy-text: #e8e0f0;
    --qy-text-soft: #a89db8;
    --qy-text-muted: #6b6280;
    --qy-accent: #d4a574;
    --qy-accent-soft: rgba(212, 165, 116, 0.15);
    --qy-danger: #c75450;
    --qy-success: #7ec97e;
  }
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    color: var(--qy-text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 14px;
    line-height: 1.5;
    overflow-x: auto;
    overflow-y: auto;
  }
  #qy-root {
    width: 100%;
    min-height: 1px;
  }
  img { max-width: 100%; height: auto; }
</style>
</head>
<body>
<div id="qy-root"></div>
<script${nonceAttr}>${buildBootstrapScript(opts.mode)}</script>
</body>
</html>`
}
