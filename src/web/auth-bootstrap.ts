/**
 * 前端的令牌门禁（页面与 Console 浮窗共用）。
 *
 * 规则：**打开即门禁**——本地没有未过期的会话票据时，先弹模态、拿到会话才继续；
 * 之后每个 `/api` 请求都带 `Authorization: Bearer <sid>`，401 就重新弹。
 * 浏览器只持有短票据，长期 `apiToken` 永不落盘。
 *
 * 返回一段可直接内联进 `<script>` 的 JS 源码。
 */

/** localStorage 里会话票据与到期时间的键。 */
const SESSION_KEY = 'patchouli.session';
const EXPIRY_KEY = 'patchouli.expires';

export function authBootstrap(basePath: string): string {
  return `(() => {
  const base = ${JSON.stringify(basePath)};
  const SESSION_KEY = ${JSON.stringify(SESSION_KEY)};
  const EXPIRY_KEY = ${JSON.stringify(EXPIRY_KEY)};
  const read = (key) => { try { return window.localStorage.getItem(key); } catch { return null; } };
  const write = (key, value) => { try { window.localStorage.setItem(key, value); } catch {} };
  const clear = () => { try { window.localStorage.removeItem(SESSION_KEY); window.localStorage.removeItem(EXPIRY_KEY); } catch {} };

  const session = () => {
    const sid = read(SESSION_KEY);
    const exp = Number(read(EXPIRY_KEY) || '0');
    if (!sid) return null;
    if (!Number.isFinite(exp) || exp <= Date.now() + 30000) return null;
    return sid;
  };

  const OVERLAY_ID = 'ptx-auth-gate';
  let overlayOpen = false;

  const showGate = (message) => {
    if (overlayOpen) return;
    overlayOpen = true;
    const root = document.createElement('div');
    root.id = OVERLAY_ID;
    root.setAttribute('style', 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(5,9,16,.9);backdrop-filter:blur(6px);font:14px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei UI",system-ui,sans-serif;color:#e8edf7');
    const card = document.createElement('form');
    card.setAttribute('style', 'width:min(420px,88vw);padding:26px 24px;border-radius:16px;background:rgba(19,25,40,.97);border:1px solid rgba(255,255,255,.13);box-shadow:0 24px 70px rgba(0,0,0,.55)');
    card.innerHTML =
      '<div style="font-size:15px;font-weight:600;letter-spacing:.02em">需要访问密钥</div>' +
      '<div style="margin-top:8px;font-size:12px;line-height:1.85;color:rgba(232,237,247,.62)">管理面已启用鉴权。填入插件配置里的 <code>security.apiToken</code>；' +
      '服务器上的副本在 <code>/root/patchouli-api-token.txt</code>。只会换回短时会话票据，密钥本身不会留在浏览器。</div>' +
      '<input name="token" type="password" autocomplete="off" spellcheck="false" placeholder="apiToken" ' +
      'style="margin-top:14px;width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);color:#e8edf7;font:13px/1.4 ui-monospace,monospace;outline:none">' +
      '<div data-err style="margin-top:8px;font-size:12px;color:#f08a7a;min-height:16px">' + (message || '') + '</div>' +
      '<button type="submit" style="margin-top:6px;width:100%;padding:10px;border-radius:10px;border:0;background:#3f9d78;color:#06120d;font-size:13px;font-weight:600;cursor:pointer">进入</button>';
    root.appendChild(card);
    document.body.appendChild(root);
    const input = card.querySelector('input[type=password]');
    const err = card.querySelector('[data-err]');
    if (input) input.focus();
    card.addEventListener('submit', async (event) => {
      event.preventDefault();
      const value = (input && input.value || '').trim();
      if (value === '') return;
      const response = await rawFetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ token: value }),
      }).catch(() => null);
      if (response === null || !response.ok) {
        const status = response ? response.status : '网络错误';
        if (err) err.textContent = '密钥无效（服务器返回 ' + status + '）';
        return;
      }
      const payload = await response.json().catch(() => null);
      if (!payload || !payload.session) {
        if (err) err.textContent = '登录响应缺少会话票据';
        return;
      }
      write(SESSION_KEY, payload.session);
      write(EXPIRY_KEY, String(payload.expiresAt || 0));
      overlayOpen = false;
      root.remove();
      window.dispatchEvent(new CustomEvent('patchouli:auth', { detail: { session: payload.session } }));
      window.location.reload();
    });
  };

  const rawFetch = window.fetch.bind(window);

  // 每个 /api 请求自动带上会话票据；401 即视为过期/被吊销，重新门禁。
  window.fetch = (input, init) => {
    const target = typeof input === 'string' ? input : (input && input.url) || '';
    const isApi = target.includes(base + '/api/');
    const sid = session();
    if (sid && isApi) {
      const headers = new Headers((init && init.headers) || (typeof input === 'string' ? undefined : input.headers));
      if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + sid);
      init = Object.assign({}, init, { headers });
    }
    const pending = rawFetch(input, init);
    if (!isApi) return pending;
    return pending.then((response) => {
      if (response.status === 401) {
        clear();
        showGate('会话已过期，请重新输入。');
      }
      return response;
    });
  };

  /**
   * 门禁入口：独立页面在加载时调用，Console 组件在「打开悬浮窗」时调用。
   *
   * 无未过期票据 → 立即弹模态且不发起业务请求；有票据 → 先向 /session 确认，
   * 失效（服务端重启 / 被吊销）再弹。重复调用是幂等的。
   */
  const gate = () => {
    if (document.getElementById(OVERLAY_ID)) return;
    if (!session()) {
      showGate('');
      return;
    }
    void rawFetch(base + '/session', {
      headers: { Authorization: 'Bearer ' + session() },
      credentials: 'same-origin',
    })
      .then((response) => response.json())
      .then((state) => {
        if (!state || state.authenticated !== true) {
          clear();
          showGate('会话已失效，请重新输入。');
        } else if (state.expiresAt) {
          write(EXPIRY_KEY, String(state.expiresAt));
        }
      })
      .catch(() => undefined);
  };

  // 只暴露入口，不自动门禁：独立页面在脚本尾部调用，Console 组件在「打开悬浮窗」时调用。
  window.__ptxAuth = { gate, hasSession: () => session() !== null };
})();`;
}

/** 会话键名（测试与文档引用）。 */
export const AUTH_STORAGE_KEYS = { session: SESSION_KEY, expiry: EXPIRY_KEY } as const;
