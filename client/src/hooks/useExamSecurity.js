import { useEffect, useRef, useState } from 'react';
import { apiFetch, getOrCreateTabId } from '../api/client.js';
import {
  detectSidePanelScan,
  extractDomDescriptor,
  isScanShortcut,
  isSuspiciousTextExtraction,
  matchScanDomElement,
} from '../utils/googleScanDetector.js';

export function useExamSecurity({ active, onViolationUpdate, onTerminated }) {
  const [warningToast, setWarningToast] = useState(null);
  const [concurrentTabBlocked, setConcurrentTabBlocked] = useState(false);
  const lastFocusStrikeRef = useRef(0);
  const lastEventThrottleRef = useRef(new Map());

  const onViolationUpdateRef = useRef(onViolationUpdate);
  const onTerminatedRef = useRef(onTerminated);
  onViolationUpdateRef.current = onViolationUpdate;
  onTerminatedRef.current = onTerminated;

  useEffect(() => {
    if (!active) return undefined;

    const tabId = getOrCreateTabId();
    const channel = typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel('aws_treasure_hunt_tab_lock')
      : null;

    async function reportEvent(eventType, details = {}, friendlyReason = null) {
      const now = Date.now();
      const isFocusStrike = eventType === 'TAB_SWITCH' || eventType === 'WINDOW_BLUR';

      if (isFocusStrike) {
        if (now - lastFocusStrikeRef.current < 350) {
          return;
        }
        lastFocusStrikeRef.current = now;
      } else {
        const minGap = eventType === 'SCREENSHOT_ATTEMPT' ? 500 : 300;
        const lastAt = lastEventThrottleRef.current.get(eventType) || 0;
        if (now - lastAt < minGap) return;
        lastEventThrottleRef.current.set(eventType, now);
      }

      try {
        const res = await apiFetch('/api/quiz/security-event', {
          method: 'POST',
          includeTabId: true,
          keepalive: true,
          body: { eventType, details },
        });

        if (typeof res.violationCount === 'number') {
          onViolationUpdateRef.current?.(res.violationCount, res.maxViolations);
        }

        if (res.terminated) {
          onTerminatedRef.current?.(res);
          return;
        }

        if (isFocusStrike) {
          setWarningToast({
            level: res.violationCount >= 2 ? 'danger' : 'warning',
            title:
              res.violationCount === 1
                ? 'Security Warning #1: Focus Loss Detected'
                : `Security Warning #${res.violationCount}: Repeated Tab/Focus Violation`,
            message:
              friendlyReason ||
              `Switching tabs or leaving the quiz window is logged (${res.violationCount}/${res.maxViolations} violations). Reaching ${res.maxViolations} violations terminates your attempt.`,
          });
        } else if (eventType === 'SCREENSHOT_ATTEMPT') {
          setWarningToast({
            level: 'danger',
            title: `Screenshot / Capture Attempt Detected (${res.violationCount}/${res.maxViolations})`,
            message: `${friendlyReason || 'Screenshot or screen capture attempt logged.'} Reaching ${res.maxViolations} violations immediately exits the exam.`,
          });
        } else if (eventType === 'GOOGLE_SCAN_ATTEMPT') {
          setWarningToast({
            level: 'danger',
            title: `Google Scan / Screen Scan Detected (${res.violationCount}/${res.maxViolations})`,
            message: `${friendlyReason || 'Google Lens, Circle to Search, or screen-scan activity detected.'} Reaching ${res.maxViolations} violations immediately exits the exam.`,
          });
        } else if (friendlyReason) {
          setWarningToast({
            level: res.violationCount >= 2 ? 'danger' : 'warning',
            title: `Security Violation (${res.violationCount}/${res.maxViolations})`,
            message: `${friendlyReason} Reaching ${res.maxViolations} violations immediately exits the exam.`,
          });
        }
      } catch {
        // Ignore transient network errors when logging client events; server remains authoritative
      }
    }

    // 1. BroadcastChannel concurrent tab detector
    if (channel) {
      channel.onmessage = (ev) => {
        const data = ev.data;
        if (!data || data.tabId === tabId) return;
        if (data.type === 'ACTIVE_QUIZ_CLAIM') {
          channel.postMessage({ type: 'ACTIVE_QUIZ_ACK', tabId });
        } else if (data.type === 'ACTIVE_QUIZ_ACK') {
          setConcurrentTabBlocked(true);
          reportEvent(
            'CONCURRENT_TAB',
            { conflictingTabId: data.tabId },
            'Quiz is already open in another browser tab.'
          );
        }
      };
      channel.postMessage({ type: 'ACTIVE_QUIZ_CLAIM', tabId });
    }

    // 2. Tab visibility, window focus & OS overlay / Circle-to-Search monitoring
    let blurTimer = null;
    let lastPointerCancelAt = 0;

    const handlePointerCancel = () => {
      lastPointerCancelAt = Date.now();
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        reportEvent(
          'TAB_SWITCH',
          { visibilityState: document.visibilityState },
          'Tab switch detected! Your exam attempt has been immediately terminated.'
        );
      }
    };

    const handleWindowBlur = () => {
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        if (!document.hasFocus() && !document.hidden) {
          const isGestureOverlay = Date.now() - lastPointerCancelAt < 700;
          if (isGestureOverlay) {
            reportEvent(
              'GOOGLE_SCAN_ATTEMPT',
              { signal: 'OS_OVERLAY_CIRCLE_TO_SEARCH', visibilityState: document.visibilityState },
              'Screen overlay / Circle-to-Search gesture intercept detected over the quiz window.'
            );
          } else {
            reportEvent(
              'WINDOW_BLUR',
              { reason: 'window_lost_focus' },
              'Browser window lost focus during an active challenge.'
            );
          }
        }
      }, 120);
    };

    const handleWindowFocus = () => {
      clearTimeout(blurTimer);
    };

    // 3. Copy / cut / paste / context menu / drag / forced text selection restrictions
    const handleCopy = (e) => {
      e.preventDefault();
      reportEvent('COPY_ATTEMPT', {}, 'Copying quiz content is disabled and logged.');
    };
    const handleCut = (e) => {
      e.preventDefault();
      reportEvent('CUT_ATTEMPT', {}, 'Cutting quiz content is disabled and logged.');
    };
    const handlePaste = (e) => {
      e.preventDefault();
      reportEvent('PASTE_ATTEMPT', {}, 'Pasting is disabled during the quiz.');
    };
    const handleContextMenu = (e) => {
      e.preventDefault();
      reportEvent('CONTEXT_MENU', {}, 'Right-click context menu is disabled during the quiz.');
    };
    const handleDragStart = (e) => {
      e.preventDefault();
      reportEvent(
        'GOOGLE_SCAN_ATTEMPT',
        { signal: 'DRAG_TO_SEARCH' },
        'Dragging quiz text to search or scan is disabled and logged.'
      );
    };
    const handleSelectionChange = () => {
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed) return;
      const text = sel.toString();
      if (!isSuspiciousTextExtraction(text)) return;

      const protectedRoot = document.querySelector('.quiz-protected');
      const anchor = sel.anchorNode;
      if (protectedRoot && anchor && !protectedRoot.contains(anchor)) return;

      const anchorEl = anchor?.nodeType === 1 ? anchor : anchor?.parentElement;
      if (anchorEl && anchorEl.closest('input, textarea, [contenteditable="true"]')) return;

      sel.removeAllRanges();
      reportEvent(
        'GOOGLE_SCAN_ATTEMPT',
        { signal: 'FORCED_TEXT_SELECTION', selectedLength: text.trim().length },
        'Unauthorized text selection/OCR extraction detected during the quiz.'
      );
    };

    // 4. Restricted keyboard shortcuts, capture & Google Lens hotkeys
    const handleKeyDown = (e) => {
      const key = String(e.key || '').toLowerCase();
      const ctrlOrMeta = e.ctrlKey || e.metaKey;

      const scanShortcut = isScanShortcut(e);
      if (scanShortcut) {
        e.preventDefault();
        reportEvent(
          scanShortcut.eventType,
          { signal: scanShortcut.signal, key: e.key, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey },
          scanShortcut.reason
        );
        return;
      }

      if (ctrlOrMeta && key === 'p') {
        e.preventDefault();
        reportEvent('PRINT_ATTEMPT', { key: 'Ctrl/Cmd+P' }, 'Printing the quiz screen is blocked and logged.');
        return;
      }

      if (ctrlOrMeta && (key === 'c' || key === 'x' || key === 'v' || key === 's' || key === 'u')) {
        e.preventDefault();
        const type = key === 'v' ? 'PASTE_ATTEMPT' : key === 'x' ? 'CUT_ATTEMPT' : 'COPY_ATTEMPT';
        reportEvent(type, { shortcut: `Ctrl/Cmd+${key.toUpperCase()}` }, 'Keyboard shortcut blocked and logged.');
        return;
      }

      if (
        e.key === 'F12' ||
        (ctrlOrMeta && e.shiftKey && (key === 'i' || key === 'j' || key === 'c'))
      ) {
        e.preventDefault();
        reportEvent('DEVTOOLS_SHORTCUT', { key: e.key, shift: e.shiftKey }, 'Restricted browser shortcut detected and logged.');
      }
    };

    const handleKeyUp = (e) => {
      const key = String(e.key || '').toLowerCase();
      const code = String(e.code || '').toLowerCase();
      if (key === 'printscreen' || code === 'printscreen' || e.keyCode === 44) {
        reportEvent(
          'SCREENSHOT_ATTEMPT',
          { signal: 'PRINTSCREEN_KEYUP', key: e.key || 'PrintScreen' },
          'PrintScreen key detected and recorded in security logs.'
        );
      }
    };

    const handleBeforePrint = () => {
      reportEvent('PRINT_ATTEMPT', { trigger: 'beforeprint' }, 'Printing or print-scanning the quiz screen is blocked and logged.');
    };

    // 5. Chrome/Edge Side Panel (Google Lens / Search / AI sidebar) viewport shrink detector
    let viewportMetrics = {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      outerWidth: window.outerWidth,
      devicePixelRatio: window.devicePixelRatio || 1,
    };

    const handleViewportResize = () => {
      const nextMetrics = {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        outerWidth: window.outerWidth,
        devicePixelRatio: window.devicePixelRatio || 1,
      };
      const panelScan = detectSidePanelScan(viewportMetrics, nextMetrics);
      viewportMetrics = nextMetrics;
      if (panelScan) {
        reportEvent(
          'GOOGLE_SCAN_ATTEMPT',
          panelScan,
          'Browser Side Panel (Google Lens / Search / AI sidebar) opened during active challenge.'
        );
      }
    };

    // 6. DOM & Extension Scan Overlay Observer (Google Lens, OCR & AI solver extensions)
    const inspectedNodes = new WeakSet();
    const rootEl = document.getElementById('root');
    const inspectNodeTree = (rootNode) => {
      if (!rootNode || rootNode.nodeType !== 1 || inspectedNodes.has(rootNode)) return;
      inspectedNodes.add(rootNode);

      const isInsideRoot = Boolean(rootEl && (rootEl === rootNode || rootEl.contains(rootNode)));
      const tag = (rootNode.tagName || '').toUpperCase();
      if (isInsideRoot && tag !== 'IFRAME' && tag !== 'SCRIPT' && tag !== 'WEBVIEW') {
        return;
      }

      const descriptor = extractDomDescriptor(rootNode);
      const match = matchScanDomElement(descriptor);
      if (match) {
        reportEvent(
          'GOOGLE_SCAN_ATTEMPT',
          {
            signal: match.signal,
            matchedPattern: match.matchedPattern,
            tagName: descriptor.tagName,
            elementId: descriptor.id || undefined,
          },
          match.reason
        );
        return;
      }

      if (descriptor?.isOutsideRoot && typeof rootNode.querySelectorAll === 'function') {
        const descendants = rootNode.querySelectorAll('iframe, canvas, div, section');
        const cap = Math.min(descendants.length, 20);
        for (let i = 0; i < cap; i += 1) {
          const child = descendants[i];
          if (inspectedNodes.has(child)) continue;
          inspectedNodes.add(child);
          const childDesc = extractDomDescriptor(child);
          const childMatch = matchScanDomElement(childDesc);
          if (childMatch) {
            reportEvent(
              'GOOGLE_SCAN_ATTEMPT',
              {
                signal: childMatch.signal,
                matchedPattern: childMatch.matchedPattern,
                tagName: childDesc.tagName,
              },
              childMatch.reason
            );
            break;
          }
        }
      }
    };

    // Initial scan for extensions already injected prior to quiz start
    if (document.body) {
      for (const child of document.body.children) {
        if (child.id !== 'root') inspectNodeTree(child);
      }
    }

    const domObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver((mutations) => {
            for (const m of mutations) {
              for (const added of m.addedNodes) {
                if (added.nodeType === 1) {
                  inspectNodeTree(added);
                }
              }
            }
          })
        : null;

    domObserver?.observe(document.documentElement, { childList: true, subtree: true });

    // 7. Monitor Web Display Capture API (getDisplayMedia)
    let originalGetDisplayMedia = null;
    const mediaDevices = navigator?.mediaDevices;
    if (mediaDevices && typeof mediaDevices.getDisplayMedia === 'function') {
      try {
        originalGetDisplayMedia = mediaDevices.getDisplayMedia.bind(mediaDevices);
        mediaDevices.getDisplayMedia = function monitoredGetDisplayMedia(...args) {
          reportEvent(
            'SCREENSHOT_ATTEMPT',
            { signal: 'DISPLAY_CAPTURE_API' },
            'Browser screen-capture API (getDisplayMedia) detected during the quiz.'
          );
          return originalGetDisplayMedia(...args);
        };
      } catch {
        originalGetDisplayMedia = null;
      }
    }

    // 8. Navigation protection (beforeunload + history back button lock)
    const handleBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = 'Your AWS Digital Treasure Hunt attempt is active and timer continues on the server.';
      return e.returnValue;
    };

    window.history.pushState({ quizLocked: true }, '', window.location.href);
    const handlePopState = () => {
      window.history.pushState({ quizLocked: true }, '', window.location.href);
      reportEvent(
        'NAVIGATION_ATTEMPT',
        { action: 'browser_back' },
        'Back navigation is disabled during the Treasure Hunt.'
      );
    };

    const handlePageHide = () => {
      if (navigator.sendBeacon) {
        const blob = new Blob([JSON.stringify({ tabId })], { type: 'application/json' });
        navigator.sendBeacon('/api/quiz/release-tab', blob);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('pointercancel', handlePointerCancel, true);
    document.addEventListener('touchcancel', handlePointerCancel, true);
    document.addEventListener('selectionchange', handleSelectionChange);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('resize', handleViewportResize);
    window.visualViewport?.addEventListener('resize', handleViewportResize);
    window.addEventListener('beforeprint', handleBeforePrint);
    document.addEventListener('copy', handleCopy);
    document.addEventListener('cut', handleCut);
    document.addEventListener('paste', handlePaste);
    document.addEventListener('contextmenu', handleContextMenu);
    document.addEventListener('dragstart', handleDragStart);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('popstate', handlePopState);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      clearTimeout(blurTimer);
      channel?.close();
      domObserver?.disconnect();
      if (mediaDevices && originalGetDisplayMedia) {
        try {
          mediaDevices.getDisplayMedia = originalGetDisplayMedia;
        } catch {
          // Ignore non-writable prototype properties
        }
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('pointercancel', handlePointerCancel, true);
      document.removeEventListener('touchcancel', handlePointerCancel, true);
      document.removeEventListener('selectionchange', handleSelectionChange);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('resize', handleViewportResize);
      window.visualViewport?.removeEventListener('resize', handleViewportResize);
      window.removeEventListener('beforeprint', handleBeforePrint);
      document.removeEventListener('copy', handleCopy);
      document.removeEventListener('cut', handleCut);
      document.removeEventListener('paste', handlePaste);
      document.removeEventListener('contextmenu', handleContextMenu);
      document.removeEventListener('dragstart', handleDragStart);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [active]);

  return {
    warningToast,
    dismissWarning: () => setWarningToast(null),
    concurrentTabBlocked,
  };
}
