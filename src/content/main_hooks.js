/* ============================================================
 * main_hooks.js —— MAIN world：hook fetch / XHR / history
 *
 * 铁律：
 *   1. 绝不影响页面原有行为 —— 所有逻辑 try/catch，异常一律吞掉
 *   2. 绝不消费原始响应体 —— 必须 res.clone()
 *   3. 保留函数名特征，避免被反 hook 检测
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var M = VSD.M || {};
  var Model = VSD.model || {};
  var Registry = VSD.registry;

  if (!Registry) { U.err('main_hooks: registry 未加载'); return; }

  /** 解析并上报：API 响应 → MediaItem[] → 桥 → ISOLATED */
  function handleApi(url, json, requestBody) {
    try {
      var items = Registry.parseApi(url, json, requestBody) || [];
      var slim = items.map(Model.slim).filter(Boolean);
      if (slim.length) {
        VSD.emit(M.SCANNED, {
          items: slim, reason: 'api',
          apiUrl: String(url || '').slice(0, 400), apiCount: slim.length
        });
        return;
      }

      // 接口拦到了却一条都没解析出来 —— 必须留痕：
      // 否则诊断里 "apiHits=0" 分不清是「hook 没打到」还是「字段对不上」。
      var keys = [];
      try {
        if (json && json.aweme_detail && typeof json.aweme_detail === 'object') {
          keys.push('aweme_detail=[' + Object.keys(json.aweme_detail).slice(0, 40).join(',') + ']');
        }
        keys = keys.concat(Object.keys(json || {}).slice(0, 24));
      } catch (e) {}
      VSD.emit(M.SCANNED, {
        items: [],
        reason: 'api-miss',
        apiUrl: String(url || '').slice(0, 400),
        apiKeys: keys
      });
    } catch (e) {
      U.err('main_hooks.handleApi', e);
    }
  }

  function urlOf(input) {
    if (typeof input === 'string') return input;
    if (input && input.url) return input.url;
    return '';
  }

  /* ---------- fetch ---------- */
  function installFetchHook() {
    var orig = root.fetch;
    if (typeof orig !== 'function') return;

    root.fetch = function () {
      var url = urlOf(arguments[0]);

      // 必须在闭包外层捕获：Promise 回调里的 arguments 指向的是回调函数自己
      var rb = null;
      try {
        rb = (arguments[1] && typeof arguments[1].body === 'string') ? arguments[1].body : null;
      } catch (e) {}

      var inspect = false;
      try { inspect = Registry.shouldInspect(url); } catch (e) {}

      var p;
      try {
        p = orig.apply(this, arguments);
      } catch (e) {
        throw e;   // 同步异常原样抛出，不改变页面行为
      }

      if (inspect) {
        try {
          Promise.resolve(p).then(function (res) {
            try {
              if (!res || !res.ok) return;
              var ct = res.headers && res.headers.get ? res.headers.get('content-type') : '';
              // content-type 只是提示：抖音搜索等接口有过 text/plain 返回 JSON 的情况，
              // 只排除明确的二进制类型，其余都尝试解析（json() 失败会静默丢弃）
              if (ct && /^(video|audio|image)\/|octet-stream|application\/zip|font\//i.test(ct)) return;
              // 必须 clone：原 response 还要给页面用
              res.clone().json().then(function (json) {
                handleApi(url, json, rb);
              }).catch(function () {});
            } catch (e) {}
          }).catch(function () {});
        } catch (e) {}
      }

      return p;
    };

    // 保留函数名特征
    try { Object.defineProperty(root.fetch, 'name', { value: 'fetch' }); } catch (e) {}
    try { root.fetch.toString = function () { return 'function fetch() { [native code] }'; }; } catch (e) {}
  }

  /* ---------- XMLHttpRequest ---------- */
  function installXhrHook() {
    var X = root.XMLHttpRequest;
    if (!X || !X.prototype) return;

    var origOpen = X.prototype.open;
    var origSend = X.prototype.send;

    X.prototype.open = function (method, url) {
      try {
        this.__vsd_url = String(url || '');
        this.__vsd_method = String(method || '').toUpperCase();
      } catch (e) {}
      return origOpen.apply(this, arguments);
    };

    X.prototype.send = function (body) {
      try {
        var url = this.__vsd_url || '';
        if (Registry.shouldInspect(url)) {
          var rb = typeof body === 'string' ? body : null;
          var self = this;
          this.addEventListener('loadend', function () {
            try {
              if (self.status !== 200) return;
              var rt = self.responseType || '';
              var t = '';
              if (rt === '' || rt === 'text') {
                t = self.responseText || '';
              } else if (rt === 'json') {
                // 抖音等站点常用 responseType='json'，之前只读 responseText 会整条漏掉
                var rj = self.response;
                if (rj && typeof rj === 'object') { handleApi(url, rj, rb); return; }
                return;
              } else if (rt === 'arraybuffer') {
                try {
                  var ab = self.response;
                  if (!ab || !ab.byteLength || ab.byteLength > 8 * 1024 * 1024) return;
                  t = new TextDecoder('utf-8').decode(new Uint8Array(ab));
                } catch (e) { return; }
              } else {
                return;   // blob / document 等读不了
              }
              if (t.length < 2 || t[0] !== '{') return;
              var json = JSON.parse(t);
              handleApi(url, json, rb);
            } catch (e) {}
          });
        }
      } catch (e) {}

      return origSend.apply(this, arguments);
    };

    try { Object.defineProperty(X.prototype.open, 'name', { value: 'open' }); } catch (e) {}
    try { Object.defineProperty(X.prototype.send, 'name', { value: 'send' }); } catch (e) {}
  }

  /* ---------- history（SPA 路由即时感知） ---------- */
  function installHistoryHook() {
    try {
      ['pushState', 'replaceState'].forEach(function (k) {
        var orig = root.history[k];
        if (typeof orig !== 'function') return;
        root.history[k] = function () {
          var r = orig.apply(this, arguments);
          try {
            // 桥消息：ISOLATED 收得到（window 事件跨 world 不互通）
            VSD.emit(M.ROUTE_CHANGED, { href: root.location.href });
            // MAIN 自己重置兜底扫描
            if (VSD.scan) VSD.scan.reset();
          } catch (e) {}
          return r;
        };
        try { Object.defineProperty(root.history[k], 'name', { value: k }); } catch (e) {}
      });
    } catch (e) {}
  }

  VSD.hooks = {
    install: function () {
      installFetchHook();
      installXhrHook();
      installHistoryHook();
      U.log('hooks 已安装');
    },
    handleApi: handleApi
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
