/**
 * Per-app Server-Sent Events (SSE) hub for instant exam start/end broadcasts
 * and live waiting-room participant presence tracking.
 */
export function createExamEventsHub() {
  const studentClients = new Map(); // res -> { participantId, connectedAt }
  const adminClients = new Set(); // Set<res>

  function writeSseEvent(res, eventName, data) {
    try {
      if (res.writableEnded || res.destroyed) return false;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  function initSseHeaders(res) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
  }

  function getConnectedParticipantIds() {
    const ids = new Set();
    for (const meta of studentClients.values()) {
      if (meta?.participantId) ids.add(meta.participantId);
    }
    return ids;
  }

  function notifyAdminPresence() {
    const connectedIds = Array.from(getConnectedParticipantIds());
    const payload = {
      connectedWaitingCount: connectedIds.length,
      connectedParticipantIds: connectedIds,
      serverNowMs: Date.now(),
    };
    for (const adminRes of adminClients) {
      if (!writeSseEvent(adminRes, 'presence_update', payload)) {
        adminClients.delete(adminRes);
      }
    }
  }

  function registerStudentClient(req, res, participantId, initialSnapshot) {
    initSseHeaders(res);
    studentClients.set(res, { participantId, connectedAt: Date.now() });
    writeSseEvent(res, 'exam_state', initialSnapshot);
    notifyAdminPresence();

    const keepAlive = setInterval(() => {
      try {
        if (res.writableEnded || res.destroyed) {
          clearInterval(keepAlive);
          studentClients.delete(res);
          return;
        }
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepAlive);
        studentClients.delete(res);
      }
    }, 25_000);
    keepAlive.unref?.();

    const cleanup = () => {
      clearInterval(keepAlive);
      if (studentClients.delete(res)) {
        notifyAdminPresence();
      }
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  function registerAdminClient(req, res, initialSnapshot) {
    initSseHeaders(res);
    adminClients.add(res);
    writeSseEvent(res, 'exam_state', {
      ...initialSnapshot,
      connectedWaitingCount: getConnectedParticipantIds().size,
      connectedParticipantIds: Array.from(getConnectedParticipantIds()),
    });

    const keepAlive = setInterval(() => {
      try {
        if (res.writableEnded || res.destroyed) {
          clearInterval(keepAlive);
          adminClients.delete(res);
          return;
        }
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepAlive);
        adminClients.delete(res);
      }
    }, 25_000);
    keepAlive.unref?.();

    const cleanup = () => {
      clearInterval(keepAlive);
      adminClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  function broadcastExamStarted(payload) {
    const data = { ...payload, serverNowMs: Date.now() };
    for (const res of studentClients.keys()) {
      if (!writeSseEvent(res, 'exam_started', data)) {
        studentClients.delete(res);
      }
    }
    for (const adminRes of adminClients) {
      if (!writeSseEvent(adminRes, 'exam_started', data)) {
        adminClients.delete(adminRes);
      }
    }
  }

  function broadcastExamEnded(payload) {
    const data = { ...payload, serverNowMs: Date.now() };
    for (const res of studentClients.keys()) {
      if (!writeSseEvent(res, 'exam_ended', data)) {
        studentClients.delete(res);
      }
    }
    for (const adminRes of adminClients) {
      if (!writeSseEvent(adminRes, 'exam_ended', data)) {
        adminClients.delete(adminRes);
      }
    }
  }

  function broadcastExamState(payload) {
    const data = { ...payload, serverNowMs: Date.now() };
    for (const res of studentClients.keys()) {
      if (!writeSseEvent(res, 'exam_state', data)) {
        studentClients.delete(res);
      }
    }
    for (const adminRes of adminClients) {
      if (!writeSseEvent(adminRes, 'exam_state', data)) {
        adminClients.delete(adminRes);
      }
    }
  }

  function closeAll() {
    for (const res of studentClients.keys()) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    studentClients.clear();
    for (const res of adminClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    adminClients.clear();
  }

  return {
    registerStudentClient,
    registerAdminClient,
    getConnectedParticipantIds,
    notifyAdminPresence,
    broadcastExamStarted,
    broadcastExamEnded,
    broadcastExamState,
    closeAll,
  };
}
