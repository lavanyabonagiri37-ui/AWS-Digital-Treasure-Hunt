import { config } from '../config.js';
import { AppError } from '../services/quizEngine.js';

/**
 * Dispatch a mobile OTP via configured SMS webhook provider (or in-memory test observer).
 * Checks HTTP response status, enforces request timeouts, and never logs OTPs or API secrets.
 */
export async function sendMobileOtpSms({
  toMobile,
  toEmail,
  fullName,
  participantCode,
  otpCode,
  onOtpDispatched = null,
  fetchImpl = fetch,
  webhookUrl = config.sms?.webhookUrl,
  apiKey = config.sms?.apiKey,
  timeoutMs = config.sms?.timeoutMs || 10_000,
}) {
  if (typeof onOtpDispatched === 'function') {
    onOtpDispatched({
      channel: 'MOBILE',
      toMobile,
      toEmail,
      participantCode,
      code: otpCode,
    });
  }

  if (webhookUrl) {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    let response;
    try {
      response = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          to: toMobile,
          message: `AWS Digital Treasure Hunt OTP for ${fullName} (${participantCode}): ${otpCode}. Valid for 15 minutes.`,
        }),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new AppError(
          504,
          'SMS_DELIVERY_TIMEOUT',
          'Mobile OTP delivery timed out while contacting the SMS gateway. Please try resending in a moment.'
        );
      }
      throw new AppError(
        502,
        'SMS_DELIVERY_FAILED',
        'Unable to reach the SMS gateway to deliver your Mobile OTP. Please try resending in a moment.'
      );
    }

    if (!response || !response.ok) {
      const status = response?.status || 502;
      throw new AppError(
        502,
        'SMS_DELIVERY_FAILED',
        `Mobile OTP delivery failed (SMS gateway returned HTTP ${status}). Please check your mobile number or try resending.`
      );
    }

    return { deliveredVia: 'sms-webhook' };
  }

  if (typeof onOtpDispatched === 'function') {
    return { deliveredVia: 'test-observer' };
  }

  throw new AppError(
    503,
    'SMS_NOT_CONFIGURED',
    'Mobile OTP SMS delivery service is not configured. Please contact the event organizer.'
  );
}
