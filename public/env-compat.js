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

  var isThirdPartyExtensionError = function (msg, filename, stack) {
    var m = String(msg || '');
    var f = String(filename || '');
    var s = String(stack || '');
    return (
      f.indexOf('chrome-extension://') === 0 ||
      f.indexOf('moz-extension://') === 0 ||
      f.indexOf('safari-extension://') === 0 ||
      f.indexOf('safari-web-extension://') === 0 ||
      s.indexOf('chrome-extension://') !== -1 ||
      s.indexOf('moz-extension://') !== -1 ||
      s.indexOf('safari-extension://') !== -1 ||
      m.indexOf('fetch of #<Window>') !== -1 ||
      (m.indexOf('Cannot set property fetch') !== -1 && m.indexOf('only a getter') !== -1)
    );
  };

  try {
    var originalFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : (typeof fetch === 'function' ? fetch.bind(window) : null);
    var customFetch = originalFetch;
    
    try {
      Object.defineProperty(window, 'fetch', {
        get: function () {
          return typeof customFetch === 'function' ? customFetch : originalFetch;
        },
        set: function (fn) {
          try {
            if (typeof fn === 'function') {
              customFetch = fn;
            }
          } catch (e) {}
        },
        configurable: true,
        enumerable: true,
      });
    } catch (winFetchErr) {}

    if (typeof Window !== 'undefined' && Window.prototype) {
      try {
        var protoFetchDesc = Object.getOwnPropertyDescriptor(Window.prototype, 'fetch');
        var protoGetter = protoFetchDesc && protoFetchDesc.get ? protoFetchDesc.get : null;
        Object.defineProperty(Window.prototype, 'fetch', {
          get: function () {
            try {
              return typeof customFetch === 'function' ? customFetch : (protoGetter ? protoGetter.call(this) : originalFetch);
            } catch (err) {
              return originalFetch;
            }
          },
          set: function (fn) {
            try {
              if (typeof fn === 'function') {
                customFetch = fn;
              }
            } catch (e) {}
          },
          configurable: true,
          enumerable: protoFetchDesc ? protoFetchDesc.enumerable !== false : true,
        });
      } catch (protoFetchErr) {}
    }
  } catch (e) {
    // Ignore if property is locked by browser environment
  }

  try {
    var prevOnError = typeof window.onerror === 'function' ? window.onerror : null;
    window.onerror = function (message, source, lineno, colno, error) {
      var errStack = error && error.stack ? error.stack : '';
      if (isThirdPartyExtensionError(message, source, errStack)) {
        return true;
      }
      if (prevOnError) {
        return prevOnError.apply(this, arguments);
      }
      return false;
    };
  } catch (onErrSetupErr) {}

  window.addEventListener(
    'error',
    function (event) {
      var msg = event ? event.message || (event.error && event.error.message) || '' : '';
      var filename = event ? event.filename || '' : '';
      var stack = event && event.error && event.error.stack ? event.error.stack : '';
      if (
        isThirdPartyExtensionError(msg, filename, stack) ||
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
      var reasonObj = event ? event.reason : null;
      var reason = reasonObj ? reasonObj.message || String(reasonObj) : '';
      var stack = reasonObj && reasonObj.stack ? reasonObj.stack : '';
      if (
        isThirdPartyExtensionError(reason, '', stack) ||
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
