(function () {
  try {
    // Intercept Vite HMR WebSocket in AI Studio iframe environment where HMR is disabled
    if (typeof window !== 'undefined' && window.WebSocket) {
      var OriginalWebSocket = window.WebSocket;
      var MockWebSocket = function (url, protocols) {
        if (
          protocols === 'vite-hmr' ||
          (typeof url === 'string' && (url.includes('vite-hmr') || url.includes('/@vite')))
        ) {
          var target = new EventTarget();
          target.readyState = 1; // OPEN
          target.bufferedAmount = 0;
          target.extensions = '';
          target.protocol = 'vite-hmr';
          target.binaryType = 'blob';
          target.url = url;
          target.send = function () {};
          target.close = function () {};
          return target;
        }
        return new OriginalWebSocket(url, protocols);
      };
      MockWebSocket.prototype = OriginalWebSocket.prototype;
      MockWebSocket.CONNECTING = 0;
      MockWebSocket.OPEN = 1;
      MockWebSocket.CLOSING = 2;
      MockWebSocket.CLOSED = 3;
      window.WebSocket = MockWebSocket;
    }
  } catch (wsErr) {}

  try {
    var originalConsoleError = console.error;
    console.error = function () {
      var firstArg = arguments[0];
      var str = firstArg ? firstArg.message || String(firstArg) : '';
      if (
        str.includes('WebSocket closed without opened') ||
        str.includes('WebSocket') ||
        str.includes('vite-hmr')
      ) {
        return;
      }
      return originalConsoleError.apply(console, arguments);
    };
  } catch (cErr) {}

  try {
    var originalFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
    var customFetch = originalFetch;
    Object.defineProperty(window, 'fetch', {
      get: function () {
        return customFetch || originalFetch;
      },
      set: function (fn) {
        customFetch = fn;
      },
      configurable: true,
      enumerable: true,
    });
  } catch (e) {
    // Ignore if property is locked
  }

  window.addEventListener(
    'error',
    function (event) {
      var msg = event ? event.message || (event.error && event.error.message) || '' : '';
      if (
        msg.includes('fetch of #<Window>') ||
        msg.includes('WebSocket closed without opened') ||
        msg.includes('WebSocket') ||
        msg.includes('vite-hmr')
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return true;
      }
    },
    true
  );

  window.addEventListener(
    'unhandledrejection',
    function (event) {
      var reason = event ? (event.reason ? event.reason.message || String(event.reason) : '') : '';
      if (
        reason.includes('WebSocket closed without opened') ||
        reason.includes('WebSocket') ||
        reason.includes('vite-hmr')
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true
  );
})();
