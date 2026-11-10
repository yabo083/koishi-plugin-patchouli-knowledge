/**
 * Patchouli Knowledge - LLMWiki 知识阅读器独立页面 (/patchouli)
 * 材质：有机未来主义（瓷白 / 肤白 #f7f5f0 生物膜 / 双倒角高光边 / 双生物荧光漫射 /
 *       葱绿 #0ea44f 主波长荧光 / 深海青 #0e8f86 / 琥珀孢子 #b8791e 作辅色）。
 * 结构：细胞膜脊柱 Rail（纯图标囊泡按键）+ 主视窗；说明文字全部收进 hover 浮层。
 * 交互：视口内自由拖拽、静置 5 秒收回呼吸胶囊、胶囊点击展开、两个核心页签全部就地切换，绝不跳转。
 * 红线：零 Emoji，100% 内联 SVG 矢量图标，零外部资源。
 */

import { organicMarkup, organicRuntime } from './organic-runtime';
import { organicStyles } from './organic-style';

const PREFIX = 'ptx';

export function renderLibraryHtml(basePath = '/patchouli'): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>LLMWiki 知识阅读器</title>
<style>
${organicStyles('', 'page', PREFIX)}
</style>
</head>
<body>
${organicMarkup(PREFIX)}

<script>
// 管理面鉴权引导：URL 上的 token 或已存令牌 → 换取 HttpOnly Cookie，并给同源 API 请求补 Authorization。
(() => {
  const base = ${JSON.stringify(basePath)};
  const key = 'patchouli.apiToken';
  try {
    const url = new URL(window.location.href);
    const fromQuery = url.searchParams.get('token');
    if (fromQuery) {
      window.localStorage.setItem(key, fromQuery);
      url.searchParams.delete('token');
      window.history.replaceState(null, '', url.toString());
    }
  } catch {}
  const saved = (() => { try { return window.localStorage.getItem(key); } catch { return null; } })();
  if (saved) {
    // 一次性换取 Cookie，之后的 XHR / img 请求不必再带头发
    void fetch(base + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ token: saved }),
    }).catch(() => undefined);
  }
  const rawFetch = window.fetch.bind(window);

  // 令牌输入浮层：只在 403 且本地没有可用令牌时出现，避免页面只剩「连接中断 / 读取失败」。
  let asking = false;
  const askToken = () => {
    if (asking) return;
    asking = true;
    const veil = document.createElement('div');
    veil.setAttribute('style', 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(6,10,18,.88);backdrop-filter:blur(4px);font:14px/1.7 -apple-system,"PingFang SC",system-ui,sans-serif;color:#e8edf7');
    const card = document.createElement('form');
    card.setAttribute('style', 'width:min(420px,86vw);padding:26px 24px;border-radius:16px;background:rgba(20,26,42,.96);border:1px solid rgba(255,255,255,.12);box-shadow:0 24px 60px rgba(0,0,0,.5)');
    card.innerHTML =
      '<div style="font-size:15px;font-weight:600;letter-spacing:.02em">需要访问令牌</div>' +
      '<div style="margin-top:8px;font-size:12px;line-height:1.8;color:rgba(232,237,247,.62)">' +
      '管理面已启用鉴权（所有 API 默认拒绝）。填入插件配置里的 <code>security.apiToken</code>；' +
      '服务器上的副本在 <code>/root/patchouli-api-token.txt</code>。</div>' +
      '<input name="token" autocomplete="off" spellcheck="false" placeholder="apiToken" ' +
      'style="margin-top:14px;width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);color:#e8edf7;font:13px/1.4 ui-monospace,monospace;outline:none">' +
      '<div data-err style="margin-top:8px;font-size:12px;color:#f08a7a;min-height:16px"></div>' +
      '<button type="submit" style="margin-top:6px;width:100%;padding:10px;border-radius:10px;border:0;background:#3f9d78;color:#06120d;font-size:13px;font-weight:600;cursor:pointer">进入</button>';
    veil.appendChild(card);
    document.body.appendChild(veil);
    const input = card.querySelector('input');
    const err = card.querySelector('[data-err]');
    if (input) input.focus();
    card.addEventListener('submit', async (event) => {
      event.preventDefault();
      const value = (input && input.value || '').trim();
      if (value === '') return;
      const res = await rawFetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ token: value }),
      }).catch(() => null);
      if (res === null || !res.ok) {
        if (err) err.textContent = '令牌无效（服务器返回 ' + (res ? res.status : '网络错误') + '）';
        return;
      }
      try { window.localStorage.setItem(key, value); } catch {}
      window.location.reload();
    });
  };

  window.fetch = (input, init) => {
    const target = typeof input === 'string' ? input : (input && input.url) || '';
    let token = null;
    try { token = window.localStorage.getItem(key); } catch {}
    const isApi = target.includes(base + '/api/');
    if (token && isApi) {
      const headers = new Headers((init && init.headers) || (typeof input === 'string' ? undefined : input.headers));
      if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + token);
      init = Object.assign({}, init, { headers });
    }
    const pending = rawFetch(input, init);
    if (!isApi) return pending;
    return pending.then((response) => {
      if (response.status === 403 && token === null) askToken();
      return response;
    });
  };
})();
${organicRuntime({ basePath, prefix: PREFIX, mode: 'page' })}
</script>
</body>
</html>`;
}
