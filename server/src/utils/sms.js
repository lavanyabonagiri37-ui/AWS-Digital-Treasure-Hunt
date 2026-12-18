import { config, resolveConfiguredSmsProvider } from '../config.js';
import { cleanEnvValue } from '../db/pgConnection.js';
import { AppError } from '../services/quizEngine.js';
import { splitMobileCountryAndNumber } from './crypto.js';

const tokenCache = new Map(); // cacheKey -> { token, expiresAt }
const MC_TOKEN_TTL_MS = 23 * 60 * 60 * 1000;

function maskPhoneForLog(countryCode, mobileNumber) {
  const num = String(mobileNumber || '');
  const tail = num.length >= 2 ? num.slice(-2) : '**';
  const stars = '*'.repeat(Math.max(4, num.length - 2));
  return `+${countryCode || '?'}${stars}${tail}`;
}

function sanitizeProviderMessage(raw) {
  if (!raw) return null;
  return String(raw).replace(/\d{4,}/g, '[REDACTED]').slice(0, 120);
}

async function safeParseJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Resolve a Message Central VerifyNow `authToken`.
 * Never conflates a console-generated `MESSAGECENTRAL_AUTH_TOKEN` with `MESSAGECENTRAL_AUTH_KEY` (Base64 password).
 */
async function resolveMessageCentralToken({
  mcConfig,
  fetchImpl,
  timeoutMs,
  forceRefresh = false,
}) {
  const { customerId, authToken, authKey, email, baseUrl } = mcConfig;

  if (!customerId) {
    throw new AppError(
      503,
      'SMS_CONFIG_INCOMPLETE',
      'Message Central customer ID (MESSAGECENTRAL_CUSTOMER_ID) is missing.'
    );
  }

  if (!forceRefresh && authToken) {
    return { token: authToken, source: 'configured_token' };
  }

  if (!authKey) {
    if (forceRefresh && authToken) {
      throw new AppError(
        502,
        'SMS_AUTH_FAILED',
        'Message Central VerifyNow rejected the configured Auth Token (401). Update MESSAGECENTRAL_AUTH_TOKEN or configure MESSAGECENTRAL_AUTH_KEY for automatic token refresh.'
      );
    }
    throw new AppError(
      503,
      'SMS_CONFIG_INCOMPLETE',
      'Message Central credentials are incomplete: set MESSAGECENTRAL_AUTH_TOKEN or MESSAGECENTRAL_AUTH_KEY alongside MESSAGECENTRAL_CUSTOMER_ID.'
    );
  }

  const cacheKey = `${baseUrl}:${customerId}`;
  const now = Date.now();
  const cached = tokenCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return { token: cached.token, source: 'cached_generated_token' };
  }

  const params = new URLSearchParams({
    customerId,
    key: authKey,
    scope: 'NEW',
    country: '91',
  });
  if (email) {
    params.set('email', email);
  }

  console.log(
    '[SMS_MC_TOKEN_START]',
    JSON.stringify({ provider: 'messagecentral', hasCustomerId: true, hasEmail: Boolean(email) })
  );

  let response;
  try {
    response = await fetchImpl(`${baseUrl}/auth/v1/authentication/token?${params.toString()}`, {
      method: 'GET',
      headers: { accept: '*/*' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    console.error(
      '[SMS_MC_TOKEN_ERROR]',
      JSON.stringify({
        code: isTimeout ? 'SMS_DELIVERY_TIMEOUT' : 'SMS_AUTH_FAILED',
        reason: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      })
    );
    if (isTimeout) {
      throw new AppError(
        504,
        'SMS_DELIVERY_TIMEOUT',
        'Timed out while authenticating with Message Central VerifyNow.'
      );
    }
    throw new AppError(
      502,
      'SMS_AUTH_FAILED',
      'Unable to reach Message Central authentication endpoint.'
    );
  }

  const payload = await safeParseJson(response);
  const generatedToken = payload?.token || payload?.data?.token || payload?.authToken;
  if (!response?.ok || !generatedToken) {
    console.error(
      '[SMS_MC_TOKEN_ERROR]',
      JSON.stringify({
        code: 'SMS_AUTH_FAILED',
        httpStatus: response?.status || 502,
        hasToken: Boolean(generatedToken),
        message: sanitizeProviderMessage(payload?.message),
      })
    );
    throw new AppError(
      502,
      'SMS_AUTH_FAILED',
      `Message Central authentication failed (HTTP ${response?.status || 502}). Check MESSAGECENTRAL_CUSTOMER_ID and MESSAGECENTRAL_AUTH_KEY.`
    );
  }

  console.log(
    '[SMS_MC_TOKEN_RESPONSE]',
    JSON.stringify({ httpStatus: response.status || 200, generated: true })
  );

  tokenCache.set(cacheKey, {
    token: String(generatedToken),
    expiresAt: now + MC_TOKEN_TTL_MS,
  });
  return { token: String(generatedToken), source: 'generated_token' };
}

async function sendViaMessageCentral({
  toMobile,
  mcConfig,
  fetchImpl,
  timeoutMs,
}) {
  const split = splitMobileCountryAndNumber(toMobile);
  if (!split) {
    console.error('[SMS_SEND_ERROR]', JSON.stringify({ provider: 'messagecentral', errorCode: 'INVALID_MOBILE_NUMBER' }));
    throw new AppError(400, 'INVALID_MOBILE_NUMBER', 'Valid mobile number with country code is required.');
  }

  const maskedMobile = maskPhoneForLog(split.countryCode, split.mobileNumber);
  const otpLength = Math.min(8, Math.max(4, Number(mcConfig.otpLength || 6)));
  const params = new URLSearchParams({
    countryCode: split.countryCode,
    flowType: 'SMS',
    mobileNumber: split.mobileNumber,
    otpLength: String(otpLength),
  });
  const sendUrl = `${mcConfig.baseUrl}/verification/v3/send?${params.toString()}`;

  let attempt = 0;
  let forceRefresh = false;

  while (attempt < 2) {
    attempt += 1;
    const { token, source: tokenSource } = await resolveMessageCentralToken({
      mcConfig,
      fetchImpl,
      timeoutMs,
      forceRefresh,
    });

    console.log(
      '[SMS_SEND_START]',
      JSON.stringify({
        provider: 'messagecentral',
        attempt,
        countryCode: split.countryCode,
        maskedMobile,
        otpLength,
        tokenSource,
        hasCustomerId: Boolean(mcConfig.customerId),
      })
    );

    let response;
    try {
      response = await fetchImpl(sendUrl, {
        method: 'POST',
        headers: {
          authToken: token,
          accept: '*/*',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      const errorCode = isTimeout ? 'SMS_DELIVERY_TIMEOUT' : 'SMS_DELIVERY_FAILED';
      console.error(
        '[SMS_SEND_ERROR]',
        JSON.stringify({
          provider: 'messagecentral',
          errorCode,
          reason: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
          maskedMobile,
        })
      );
      if (isTimeout) {
        throw new AppError(
          504,
          'SMS_DELIVERY_TIMEOUT',
          'Mobile OTP delivery timed out while contacting Message Central VerifyNow. Please try resending in a moment.'
        );
      }
      throw new AppError(
        502,
        'SMS_DELIVERY_FAILED',
        'Unable to reach Message Central VerifyNow to deliver your Mobile OTP.'
      );
    }

    const payload = await safeParseJson(response);
    const bodyCode = Number(payload?.responseCode ?? payload?.data?.responseCode ?? (response.ok ? 200 : response.status));
    const verificationId = payload?.data?.verificationId;
    const providerMsg = sanitizeProviderMessage(payload?.message || payload?.data?.errorMessage);
    const isAuthRejected =
      response.status === 401 ||
      response.status === 403 ||
      bodyCode === 401 ||
      bodyCode === 403 ||
      /invalid_token|expired_token|unauthorized/i.test(String(providerMsg || ''));

    console.log(
      '[SMS_SEND_RESPONSE]',
      JSON.stringify({
        provider: 'messagecentral',
        httpStatus: response.status,
        bodyCode,
        hasVerificationId: Boolean(verificationId),
        providerMessage: providerMsg,
        maskedMobile,
      })
    );

    if (isAuthRejected) {
      if (attempt === 1 && mcConfig.authKey) {
        forceRefresh = true;
        continue;
      }
      console.error(
        '[SMS_SEND_ERROR]',
        JSON.stringify({
          provider: 'messagecentral',
          errorCode: 'SMS_AUTH_FAILED',
          httpStatus: response.status,
          bodyCode,
          providerMessage: providerMsg,
        })
      );
      throw new AppError(
        502,
        'SMS_AUTH_FAILED',
        `Message Central VerifyNow rejected authentication credentials (HTTP ${response.status}).`
      );
    }

    if (bodyCode === 506) {
      console.error(
        '[SMS_SEND_ERROR]',
        JSON.stringify({
          provider: 'messagecentral',
          errorCode: 'SMS_REQUEST_ALREADY_EXISTS',
          httpStatus: response.status,
          bodyCode,
          maskedMobile,
        })
      );
      throw new AppError(
        429,
        'SMS_REQUEST_ALREADY_EXISTS',
        'A Mobile OTP request is already active for this number. Please wait 60 seconds or use the existing OTP.'
      );
    }

    if (bodyCode === 800) {
      console.error(
        '[SMS_SEND_ERROR]',
        JSON.stringify({
          provider: 'messagecentral',
          errorCode: 'SMS_RATE_LIMIT_REACHED',
          httpStatus: response.status,
          bodyCode,
          maskedMobile,
        })
      );
      throw new AppError(
        429,
        'SMS_RATE_LIMIT_REACHED',
        'Daily SMS OTP limit reached for this mobile number via Message Central. Please retry later or contact the organizer.'
      );
    }

    if (!response.ok || bodyCode !== 200 || !verificationId) {
      console.error(
        '[SMS_SEND_ERROR]',
        JSON.stringify({
          provider: 'messagecentral',
          errorCode: 'SMS_DELIVERY_FAILED',
          httpStatus: response.status,
          bodyCode,
          hasVerificationId: Boolean(verificationId),
          providerMessage: providerMsg,
          maskedMobile,
        })
      );
      throw new AppError(
        502,
        'SMS_DELIVERY_FAILED',
        `Mobile OTP delivery failed via Message Central (status ${bodyCode || response.status}). Please verify your mobile number or try resending.`
      );
    }

    return {
      deliveredVia: 'messagecentral-verifynow',
      verificationId: String(verificationId),
    };
  }

  throw new AppError(502, 'SMS_DELIVERY_FAILED', 'Mobile OTP delivery failed via Message Central.');
}

/**
 * Validate a participant-entered Mobile OTP against Message Central VerifyNow `/verification/v3/validateOtp`.
 * Never logs verificationId, authToken, or OTP code.
 */
export async function verifyMobileOtpSms({
  verificationId,
  code,
  fetchImpl = fetch,
  messageCentralConfig = config.sms?.messageCentral,
  timeoutMs = config.sms?.timeoutMs || 10_000,
}) {
  if (!verificationId || !code) {
    return { verified: false, reason: 'INVALID_OTP' };
  }

  const mcConfig = {
    customerId: cleanEnvValue(messageCentralConfig?.customerId),
    authToken: cleanEnvValue(messageCentralConfig?.authToken),
    authKey: cleanEnvValue(messageCentralConfig?.authKey),
    email: cleanEnvValue(messageCentralConfig?.email),
    otpLength: messageCentralConfig?.otpLength || 6,
    baseUrl: (cleanEnvValue(messageCentralConfig?.baseUrl) || 'https://cpaas.messagecentral.com').replace(/\/+$/, ''),
  };

  const params = new URLSearchParams({
    verificationId: String(verificationId),
    code: String(code).trim(),
  });
  const validateUrl = `${mcConfig.baseUrl}/verification/v3/validateOtp?${params.toString()}`;

  let attempt = 0;
  let forceRefresh = false;

  while (attempt < 2) {
    attempt += 1;
    const { token, source: tokenSource } = await resolveMessageCentralToken({
      mcConfig,
      fetchImpl,
      timeoutMs,
      forceRefresh,
    });

    console.log(
      '[SMS_VALIDATE_START]',
      JSON.stringify({ provider: 'messagecentral', attempt, tokenSource })
    );

    let response;
    try {
      response = await fetchImpl(validateUrl, {
        method: 'GET',
        headers: {
          authToken: token,
          accept: '*/*',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      console.error(
        '[SMS_VALIDATE_ERROR]',
        JSON.stringify({
          provider: 'messagecentral',
          errorCode: isTimeout ? 'SMS_DELIVERY_TIMEOUT' : 'SMS_VERIFICATION_FAILED',
          reason: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
        })
      );
      if (isTimeout) {
        throw new AppError(
          504,
          'SMS_DELIVERY_TIMEOUT',
          'Timed out while validating Mobile OTP with Message Central VerifyNow. Please retry.'
        );
      }
      throw new AppError(
        502,
        'SMS_VERIFICATION_FAILED',
        'Unable to reach Message Central VerifyNow to validate Mobile OTP. Please retry.'
      );
    }

    const payload = await safeParseJson(response);
    const topCode = Number(payload?.responseCode || 0);
    const innerCode = Number(payload?.data?.responseCode || 0);
    const statusText = String(payload?.data?.verificationStatus || '').toUpperCase();
    const msgText = String(payload?.message || payload?.data?.errorMessage || '').toUpperCase();

    console.log(
      '[SMS_VALIDATE_RESPONSE]',
      JSON.stringify({
        provider: 'messagecentral',
        httpStatus: response.status,
        topCode,
        innerCode,
        verificationStatus: statusText || null,
      })
    );

    if (response.status === 401 || response.status === 403 || topCode === 401 || topCode === 403) {
      if (attempt === 1 && mcConfig.authKey) {
        forceRefresh = true;
        continue;
      }
      console.error(
        '[SMS_VALIDATE_ERROR]',
        JSON.stringify({ provider: 'messagecentral', errorCode: 'SMS_AUTH_FAILED', httpStatus: response.status })
      );
      throw new AppError(
        502,
        'SMS_AUTH_FAILED',
        `Message Central VerifyNow rejected authentication credentials during OTP validation (HTTP ${response.status}).`
      );
    }

    if (response.ok && (topCode === 200 || innerCode === 200) && statusText === 'VERIFICATION_COMPLETED') {
      return { verified: true };
    }

    if (topCode === 705 || innerCode === 705 || statusText.includes('EXPIRED') || msgText.includes('EXPIRED')) {
      return { verified: false, reason: 'EXPIRED_OTP' };
    }

    if (
      topCode === 702 ||
      innerCode === 702 ||
      topCode === 700 ||
      innerCode === 700 ||
      topCode === 703 ||
      innerCode === 703 ||
      statusText.includes('WRONG') ||
      statusText.includes('FAILED') ||
      msgText.includes('WRONG_OTP') ||
      response.status === 400
    ) {
      return { verified: false, reason: 'INVALID_OTP' };
    }

    throw new AppError(
      502,
      'SMS_VERIFICATION_FAILED',
      `Unexpected Mobile OTP validation response from Message Central (HTTP ${response.status}).`
    );
  }

  throw new AppError(502, 'SMS_VERIFICATION_FAILED', 'Mobile OTP validation failed.');
}

/**
 * Dispatch a Mobile OTP via Message Central VerifyNow (preferred), Twilio SMS, or generic JSON webhook.
 * Never simulates SMS delivery in production and never logs OTPs, tokens, or API keys.
 */
export async function sendMobileOtpSms({
  toMobile,
  toEmail,
  fullName,
  participantCode,
  otpCode,
  onOtpDispatched = null,
  fetchImpl = fetch,
  provider = config.sms?.provider,
  messageCentralConfig = config.sms?.messageCentral,
  twilioAccountSid = config.sms?.twilioAccountSid,
  twilioAuthToken = config.sms?.twilioAuthToken,
  twilioFromNumber = config.sms?.twilioFromNumber,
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
    // In automated integration tests using an in-memory OTP observer without a custom fetch mock, never send live SMS
    if (fetchImpl === fetch) {
      return { deliveredVia: 'test-observer' };
    }
  }

  const resolvedProvider = resolveConfiguredSmsProvider({
    provider,
    messageCentral: messageCentralConfig,
    twilioAccountSid,
    twilioAuthToken,
    twilioFromNumber,
    webhookUrl,
  });

  // 1. Message Central VerifyNow V3
  if (resolvedProvider === 'messagecentral') {
    const mc = {
      customerId: cleanEnvValue(messageCentralConfig?.customerId),
      authToken: cleanEnvValue(messageCentralConfig?.authToken),
      authKey: cleanEnvValue(messageCentralConfig?.authKey),
      email: cleanEnvValue(messageCentralConfig?.email),
      otpLength: messageCentralConfig?.otpLength || 6,
      baseUrl: (cleanEnvValue(messageCentralConfig?.baseUrl) || 'https://cpaas.messagecentral.com').replace(/\/+$/, ''),
    };
    return sendViaMessageCentral({ toMobile, mcConfig: mc, fetchImpl, timeoutMs });
  }

  const smsMessage = `AWS Digital Treasure Hunt OTP for ${fullName} (${participantCode}): ${otpCode}. Valid for 15 minutes.`;

  // 2. Twilio Programmable SMS REST API
  if (resolvedProvider === 'twilio') {
    if (!twilioAccountSid || !twilioAuthToken || !twilioFromNumber) {
      throw new AppError(
        503,
        'SMS_CONFIG_INCOMPLETE',
        'Twilio SMS configuration is incomplete. TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER are all required.'
      );
    }

    const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilioAccountSid)}/Messages.json`;
    const basicAuth = Buffer.from(`${twilioAccountSid}:${twilioAuthToken}`).toString('base64');
    const bodyParams = new URLSearchParams({
      To: toMobile,
      From: twilioFromNumber,
      Body: smsMessage,
    });

    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${basicAuth}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
        body: bodyParams.toString(),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new AppError(
          504,
          'SMS_DELIVERY_TIMEOUT',
          'Mobile OTP delivery timed out while contacting Twilio SMS. Please try resending in a moment.'
        );
      }
      throw new AppError(
        502,
        'SMS_DELIVERY_FAILED',
        'Unable to reach Twilio SMS API to deliver your Mobile OTP. Please try resending in a moment.'
      );
    }

    if (!response || !response.ok) {
      const status = response?.status || 502;
      throw new AppError(
        502,
        'SMS_DELIVERY_FAILED',
        `Mobile OTP delivery failed via Twilio (HTTP ${status}). Verify your mobile number or try resending.`
      );
    }

    return { deliveredVia: 'twilio-sms' };
  }

  // 3. Generic HTTP JSON SMS Webhook fallback
  if (resolvedProvider === 'webhook' && webhookUrl) {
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
          message: smsMessage,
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

  throw new AppError(
    503,
    'SMS_NOT_CONFIGURED',
    'Mobile OTP SMS configuration is incomplete. Configure Message Central VerifyNow, Twilio, or SMS_WEBHOOK_URL.'
  );
}

export function clearMessageCentralTokenCache() {
  tokenCache.clear();
}
