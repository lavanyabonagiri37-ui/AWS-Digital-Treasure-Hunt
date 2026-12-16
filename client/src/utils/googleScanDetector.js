const SCAN_IFRAME_URL_PATTERN =
  /(lens\.google\.com|google\.com\/search|ogs\.google\.com)/i;

const EXTENSION_URL_PATTERN =
  /(chrome-extension:\/\/|moz-extension:\/\/|edge-extension:\/\/|safari-web-extension:\/\/)/i;

const EXTENSION_SCAN_KEYWORD_PATTERN =
  /(lens|scan|ocr|search|capture|snip|sider|monica|gpt|gemini|perplexity|copilot|solver|cheat|answer)/i;

const SCAN_SIGNATURE_PATTERN =
  /(google[-_ ]?lens|glens|lens[-_ ]?overlay|circle[-_ ]?to[-_ ]?search|google[-_ ]?assistant|screen[-_ ]?scan|ocr[-_ ]?overlay|screenshot[-_ ]?overlay|capture[-_ ]?overlay|sider[-_ ]?(root|panel|sidebar)|monica[-_ ]?(root|panel|sidebar)|chatgpt[-_ ]?(sidebar|overlay)|gemini[-_ ]?(overlay|sidebar)|perplexity[-_ ]?(sidebar|overlay)|quiz[-_ ]?solver)/i;

const KNOWN_HARMLESS_ROOT_IDS = new Set(['root', 'vite-error-overlay']);

/**
 * Match a normalized DOM element descriptor against Google Lens, Circle to Search,
 * browser extension scanners, and injected high-z-index capture overlays.
 * Avoids flagging normal in-app UI or passive accessibility/password-manager helpers.
 */
export function matchScanDomElement(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') return null;

  const id = String(descriptor.id || '');
  if (KNOWN_HARMLESS_ROOT_IDS.has(id)) return null;

  const tagName = String(descriptor.tagName || '').toUpperCase();
  const className = String(descriptor.className || '');
  const src = String(descriptor.src || '');
  const href = String(descriptor.href || '');
  const ariaLabel = String(descriptor.ariaLabel || '');
  const dataSummary = String(descriptor.dataSummary || '');
  const combinedText = `${tagName} ${id} ${className} ${ariaLabel} ${dataSummary}`;

  // Inside #root, only inspect embedded frames/scripts to avoid false positives on quiz UI text/classes
  if (descriptor.isOutsideRoot === false && tagName !== 'IFRAME' && tagName !== 'SCRIPT' && tagName !== 'WEBVIEW') {
    return null;
  }

  if (SCAN_IFRAME_URL_PATTERN.test(src) || SCAN_IFRAME_URL_PATTERN.test(href)) {
    return {
      signal: 'EXTENSION_OR_GOOGLE_IFRAME',
      reason: 'Injected Google scan or search frame detected on quiz screen.',
      matchedPattern: src || href,
    };
  }

  // Flag extension frames only when paired with scan/AI/OCR indicators or large interactive overlay geometry
  if (EXTENSION_URL_PATTERN.test(src) || EXTENSION_URL_PATTERN.test(href)) {
    const isLargeVisibleOverlay =
      Boolean(descriptor.coversViewport) ||
      (Number(descriptor.width) >= 240 && Number(descriptor.height) >= 180 && descriptor.pointerEvents !== 'none');

    if (EXTENSION_SCAN_KEYWORD_PATTERN.test(combinedText) || isLargeVisibleOverlay) {
      return {
        signal: 'EXTENSION_OR_GOOGLE_IFRAME',
        reason: 'Injected browser-extension scan or AI overlay frame detected on quiz screen.',
        matchedPattern: src || href,
      };
    }
    return null;
  }

  const sigMatch = combinedText.match(SCAN_SIGNATURE_PATTERN);
  if (sigMatch) {
    return {
      signal: 'SCANNER_DOM_SIGNATURE',
      reason: 'Screen-scan, Google Lens, or AI solver overlay element detected.',
      matchedPattern: sigMatch[0],
    };
  }

  // Unexpected interactive full-viewport fixed overlay injected outside #root (excludes passive accessibility/aria-live layers)
  const isVisibleInteractiveOverlay =
    descriptor.pointerEvents !== 'none' &&
    descriptor.visibility !== 'hidden' &&
    descriptor.display !== 'none' &&
    descriptor.ariaHidden !== 'true';

  if (
    descriptor.isOutsideRoot &&
    descriptor.position === 'fixed' &&
    Number(descriptor.zIndex) >= 10000 &&
    descriptor.coversViewport &&
    isVisibleInteractiveOverlay
  ) {
    return {
      signal: 'INJECTED_FULLSCREEN_OVERLAY',
      reason: 'Unauthorized full-screen capture/scan overlay injected over the quiz.',
      matchedPattern: `${tagName}#${id || 'overlay'}(z:${descriptor.zIndex})`,
    };
  }

  return null;
}

/**
 * Extract a plain descriptor from a live DOM Node in the browser.
 */
export function extractDomDescriptor(node) {
  if (!node || node.nodeType !== 1) return null;

  const rootEl = typeof document !== 'undefined' ? document.getElementById('root') : null;
  const isOutsideRoot = rootEl ? !rootEl.contains(node) && node !== rootEl : true;
  const tagName = (node.tagName || '').toUpperCase();

  let dataSummary = '';
  if (isOutsideRoot && node.attributes) {
    const parts = [];
    for (let i = 0; i < node.attributes.length; i += 1) {
      const attr = node.attributes[i];
      if (attr.name.startsWith('data-')) {
        parts.push(`${attr.name}=${attr.value}`);
      }
    }
    dataSummary = parts.join(' ');
  }

  let position = node.style?.position || '';
  let zIndex = Number.parseInt(node.style?.zIndex || '0', 10) || 0;
  let pointerEvents = node.style?.pointerEvents || '';
  let visibility = node.style?.visibility || '';
  let display = node.style?.display || '';
  let width = 0;
  let height = 0;
  let coversViewport = false;

  if (isOutsideRoot || tagName === 'IFRAME' || tagName === 'WEBVIEW') {
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const computed = window.getComputedStyle(node);
      position = computed.position || position;
      zIndex = Number.parseInt(computed.zIndex || '0', 10) || zIndex;
      pointerEvents = computed.pointerEvents || pointerEvents;
      visibility = computed.visibility || visibility;
      display = computed.display || display;
    }

    if (typeof node.getBoundingClientRect === 'function' && typeof window !== 'undefined') {
      const rect = node.getBoundingClientRect();
      width = rect.width;
      height = rect.height;
      coversViewport =
        rect.width >= window.innerWidth * 0.7 &&
        rect.height >= window.innerHeight * 0.7;
    }
  }

  return {
    tagName,
    id: node.id || '',
    className: typeof node.className === 'string' ? node.className : '',
    src: node.getAttribute?.('src') || '',
    href: node.getAttribute?.('href') || '',
    ariaLabel: node.getAttribute?.('aria-label') || '',
    ariaHidden: node.getAttribute?.('aria-hidden') || '',
    dataSummary,
    isOutsideRoot,
    position,
    zIndex,
    pointerEvents,
    visibility,
    display,
    width,
    height,
    coversViewport,
  };
}

/**
 * Detect when Chrome/Edge opens a Side Panel (e.g., Google Lens / Search / AI sidebar)
 * alongside the quiz without changing browser zoom or window outer dimensions.
 */
export function detectSidePanelScan(prev, next) {
  if (!prev || !next) return null;

  const prevDpr = prev.devicePixelRatio || 1;
  const nextDpr = next.devicePixelRatio || 1;
  // Ignore browser page zoom changes (which alter devicePixelRatio & innerWidth simultaneously)
  if (Math.abs(nextDpr - prevDpr) > 0.01) {
    return null;
  }

  const outerWidthDelta = Math.abs((next.outerWidth || 0) - (prev.outerWidth || 0));
  const innerHeightDelta = Math.abs((next.innerHeight || 0) - (prev.innerHeight || 0));
  const maxAllowedHeightDrift = Math.min(60, Math.max(24, (prev.innerHeight || 0) * 0.06));
  const innerWidthShrink = (prev.innerWidth || 0) - (next.innerWidth || 0);
  const chromeChromeMargin = (next.outerWidth || 0) - (next.innerWidth || 0);

  if (
    outerWidthDelta < 40 &&
    innerHeightDelta <= maxAllowedHeightDrift &&
    innerWidthShrink >= 220 &&
    chromeChromeMargin >= 240
  ) {
    return {
      signal: 'CHROME_SIDE_PANEL_SCAN',
      innerWidthShrink,
      panelGapPx: chromeChromeMargin,
      prevInnerWidth: prev.innerWidth,
      nextInnerWidth: next.innerWidth,
    };
  }

  return null;
}

/**
 * Identify keyboard shortcuts commonly bound to Google Lens, browser capture, or screen scanning.
 */
export function isScanShortcut(event) {
  if (!event) return null;
  const key = String(event.key || '').toLowerCase();
  const code = String(event.code || '').toLowerCase();
  const ctrlOrMeta = Boolean(event.ctrlKey || event.metaKey);

  if (key === 'printscreen' || code === 'printscreen' || event.keyCode === 44) {
    return {
      eventType: 'SCREENSHOT_ATTEMPT',
      signal: 'PRINTSCREEN_KEY',
      reason: 'PrintScreen attempt detected and recorded in security logs.',
    };
  }

  // Browser print / save-to-PDF capture shortcut (Ctrl+P / Cmd+P)
  if (ctrlOrMeta && key === 'p') {
    return {
      eventType: 'SCREENSHOT_ATTEMPT',
      signal: 'PRINT_SHORTCUT',
      reason: 'Browser print/capture shortcut (Ctrl/Cmd+P) detected and recorded in security logs.',
    };
  }

  // Windows Snipping Tool (Win+Shift+S) or Edge/Chrome Web Capture (Ctrl+Shift+S)
  if (ctrlOrMeta && event.shiftKey && key === 's') {
    return {
      eventType: 'SCREENSHOT_ATTEMPT',
      signal: event.metaKey ? 'OS_SNIP_SHORTCUT' : 'BROWSER_WEB_CAPTURE_SHORTCUT',
      reason: event.metaKey
        ? 'OS screen-snipping shortcut detected and logged.'
        : 'Browser screen-capture shortcut (Ctrl+Shift+S) detected and logged.',
    };
  }

  // macOS screenshot / screen-scan shortcuts (Cmd+Shift+3 / 4 / 5)
  if (event.metaKey && event.shiftKey && (key === '3' || key === '4' || key === '5')) {
    return {
      eventType: 'SCREENSHOT_ATTEMPT',
      signal: 'MACOS_CAPTURE_SHORTCUT',
      reason: 'Screen capture shortcut detected and logged.',
    };
  }

  // Google Lens / Assistant / Chromebook Search & capture extension shortcuts
  if (
    key === 'launchassistant' ||
    (event.altKey && event.shiftKey && key === 'g') ||
    (ctrlOrMeta && event.shiftKey && key === 'x')
  ) {
    return {
      eventType: 'GOOGLE_SCAN_ATTEMPT',
      signal: 'SCAN_HOTKEY',
      reason: 'Screen-scan / Google Lens hotkey detected and logged.',
    };
  }

  return null;
}

/**
 * Detect forced multi-word text selection inside the protected quiz container
 * (used by OCR / Search-Google extensions) while avoiding flagging short single-word assistive highlights.
 */
export function isSuspiciousTextExtraction(selectedText) {
  if (typeof selectedText !== 'string') return false;
  const compact = selectedText.replace(/\s+/g, ' ').trim();
  if (compact.length < 12) return false;
  const wordCount = compact.split(' ').filter(Boolean).length;
  return wordCount >= 2 || compact.length >= 20;
}
