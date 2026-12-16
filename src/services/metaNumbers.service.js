import crypto from 'crypto';
import { GRAPH_API_URL } from '../config/meta.js';
import AppError from '../utils/AppError.js';

/**
 * Connecting and releasing a WhatsApp number on Meta, without saving anything in Operix.
 * Used by the projects (Configuración › WhatsApp e integraciones) and by the platform numbers
 * (Administración › Plataforma › WhatsApp de Operix).
 */

const bearer = (accessToken) => ({ Authorization: `Bearer ${accessToken}` });
const readJson = (response) => response.json().catch(() => ({}));

/** A 6-digit two-step verification PIN. */
export const randomPin = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

/**
 * Exchanges the Embedded Signup code, finds the WABA and the number, subscribes Operix's app to
 * the WABA webhooks and, in cloud mode, registers the number on the Cloud API with the PIN
 * (a random one when none is given). A coexistence number is already registered by the
 * WhatsApp Business app. `checkNumber(phoneNumberId)` runs once the number is known and before
 * anything changes on Meta; it throws to stop. Throws AppError: 400 when the code or the account cannot be read,
 * 502 when Meta does not register the number, 500 without META_APP_ID / META_APP_SECRET.
 */
export const connectMetaNumber = async ({ code, wabaId: passedWabaId, phoneNumberId: passedPhoneNumberId, mode = 'coexistence', pin: passedPin, checkNumber }) => {
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  if (!appId || !appSecret) {
    throw new AppError('META_APP_ID y META_APP_SECRET son requeridos en el servidor', 500);
  }

  let accessToken;
  if (String(code).startsWith('EA')) {
    accessToken = code;
  } else {
    const tokenRes = await fetch(
      `${GRAPH_API_URL}/oauth/access_token?${new URLSearchParams({ client_id: appId, client_secret: appSecret, code }).toString()}`,
    );
    const tokenData = await tokenRes.json();
    if (tokenData.error) {
      throw new AppError(`Error de autenticación: ${tokenData.error.message}`, 400);
    }
    accessToken = tokenData.access_token;
  }

  let wabaId = passedWabaId || '';
  let phoneNumberId = passedPhoneNumberId || '';
  let displayPhoneNumber = '';
  let verifiedName = '';

  // The signup usually sends both ids; otherwise they come from the token's scopes
  if (!wabaId || !phoneNumberId || wabaId === phoneNumberId) {
    try {
      const debugRes = await fetch(`${GRAPH_API_URL}/debug_token?input_token=${accessToken}&access_token=${appId}|${appSecret}`);
      const debugData = await debugRes.json();
      for (const scope of debugData.data?.granular_scopes || []) {
        if (scope.scope === 'whatsapp_business_management' && scope.target_ids?.length) wabaId = scope.target_ids[0];
        if (scope.scope === 'whatsapp_business_messaging' && scope.target_ids?.length) phoneNumberId = scope.target_ids[0];
      }
    } catch { /* falls back to the accounts of the token below */ }
  }

  if (!wabaId || !phoneNumberId || wabaId === phoneNumberId) {
    try {
      const wabaRes = await fetch(`${GRAPH_API_URL}/me?fields=whatsapp_business_accounts`, { headers: bearer(accessToken) });
      const wabaData = await wabaRes.json();
      const accounts = wabaData.whatsapp_business_accounts?.data || wabaData.data;
      if (accounts?.length) {
        if (!wabaId || wabaId === phoneNumberId) wabaId = accounts[0].id;
        const phoneRes = await fetch(`${GRAPH_API_URL}/${wabaId}/phone_numbers?fields=display_phone_number,verified_name,id`, { headers: bearer(accessToken) });
        const phoneData = await phoneRes.json();
        if (phoneData.data?.length) phoneNumberId = phoneData.data[0].id;
      }
    } catch { /* checked right below */ }
  }

  if (phoneNumberId) {
    try {
      const phoneRes = await fetch(`${GRAPH_API_URL}/${phoneNumberId}?fields=display_phone_number,verified_name`, { headers: bearer(accessToken) });
      const phoneData = await phoneRes.json();
      if (phoneData.display_phone_number) {
        displayPhoneNumber = phoneData.display_phone_number;
        verifiedName = phoneData.verified_name || '';
      }
    } catch { /* the number is saved without its display name */ }
  }

  if (!wabaId || !phoneNumberId) {
    throw new AppError('No se pudo identificar tu cuenta o número de WhatsApp.', 400);
  }
  await checkNumber?.(phoneNumberId);

  // Webhooks of the WABA reach Operix's app
  try {
    await fetch(`${GRAPH_API_URL}/${wabaId}/subscribed_apps`, { method: 'POST', headers: bearer(accessToken) });
  } catch { /* the number still sends; replies arrive once the subscription exists */ }

  let pin;
  if (mode === 'cloud') {
    pin = passedPin || randomPin();
    const registerRes = await fetch(`${GRAPH_API_URL}/${phoneNumberId}/register`, {
      method: 'POST',
      headers: { ...bearer(accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
    });
    const registerData = await readJson(registerRes);
    if (!registerRes.ok || registerData.error) {
      throw new AppError(`Meta no registró el número: ${registerData.error?.message || 'error desconocido'}`, 502);
    }
  }

  return { accessToken, wabaId, phoneNumberId, displayPhoneNumber, verifiedName, mode, pin };
};

/**
 * Checks a number given by hand (phone number ID, WABA ID and a system user token) before Operix
 * keeps it. Used when the Embedded Signup cannot pick the account, as with Operix SAS, which owns
 * Operix's Meta app. In order, every step stops with AppError 400 (or 502 when Meta is down):
 * 1. the token is valid, does not expire and has both WhatsApp permissions (GET /debug_token,
 *    skipped without META_APP_ID / META_APP_SECRET);
 * 2. the WABA lists the number (GET /{waba-id}/phone_numbers);
 * 3. with a PIN, the number is registered on the Cloud API (POST /{phone-number-id}/register);
 * 4. Operix's app is subscribed to the WABA webhooks (POST /{waba-id}/subscribed_apps).
 * Returns the same shape as connectMetaNumber.
 */
export const verifyManualNumber = async ({ accessToken, wabaId, phoneNumberId, mode = 'cloud', pin }) => {
  const call = async (url, options) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000), ...options })
      .catch(() => { throw new AppError('No se pudo conectar con WhatsApp (Meta). Intenta de nuevo en unos minutos.', 502); });
    return { res, data: await readJson(res) };
  };
  const failed = ({ res, data }) => !res.ok || Boolean(data.error);

  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  if (appId && appSecret) {
    const debug = await call(`${GRAPH_API_URL}/debug_token?${new URLSearchParams({ input_token: accessToken, access_token: `${appId}|${appSecret}` })}`);
    const info = debug.data.data || {};
    if (failed(debug) || !info.is_valid) {
      throw new AppError(`Meta no acepta el token: ${metaMessage(debug.data, info.error?.message || 'token inválido')}`, 400);
    }
    if (Number(info.expires_at) > 0) {
      throw new AppError('Ese token vence. Usa un token permanente de un usuario del sistema (Configuración del negocio › Usuarios del sistema).', 400);
    }
    const scopes = new Set(info.scopes || []);
    const missing = ['whatsapp_business_management', 'whatsapp_business_messaging'].filter((s) => !scopes.has(s));
    if (missing.length) throw new AppError(`Al token le faltan permisos: ${missing.join(', ')}.`, 400);
  }

  const list = await call(`${GRAPH_API_URL}/${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name`, { headers: bearer(accessToken) });
  if (failed(list)) {
    throw new AppError(`Meta no deja leer esa cuenta de WhatsApp (WABA) con ese token: ${metaMessage(list.data, 'error desconocido')}`, 400);
  }
  const phone = (list.data.data || []).find((p) => String(p.id) === String(phoneNumberId));
  if (!phone) throw new AppError('Ese número no está en esa cuenta de WhatsApp (WABA). Revisa los dos identificadores.', 400);

  if (pin) {
    const register = await call(`${GRAPH_API_URL}/${phoneNumberId}/register`, {
      method: 'POST',
      headers: { ...bearer(accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
    });
    if (failed(register)) throw new AppError(`Meta no registró el número: ${metaMessage(register.data, 'error desconocido')}`, 502);
  }

  const subscribe = await call(`${GRAPH_API_URL}/${wabaId}/subscribed_apps`, { method: 'POST', headers: bearer(accessToken) });
  if (failed(subscribe)) {
    throw new AppError(`Meta no suscribió la app de Operix a esa cuenta: ${metaMessage(subscribe.data, 'error desconocido')}`, 502);
  }

  return {
    accessToken, wabaId: String(wabaId), phoneNumberId: String(phoneNumberId),
    displayPhoneNumber: phone.display_phone_number || '', verifiedName: phone.verified_name || '', mode, pin,
  };
};

// Meta: «Account not registered» (the number is already off the Cloud API, e.g. a second try)
const NOT_REGISTERED_CODES = new Set([133010]);

const metaMessage = (data, fallback) => {
  const error = data?.error || {};
  return [error.error_user_title, error.error_user_msg].filter(Boolean).join(': ') || error.message || fallback;
};

/**
 * Releases a number from Operix's app on Meta.
 * - cloud: deregisters it from the Cloud API (POST /{phone-number-id}/deregister; Meta allows
 *   10 per number every 72 hours). A number that is already deregistered counts as done, so a
 *   second try works after a partial failure.
 * - coexistence: Meta does not deregister a number that is also in the WhatsApp Business app;
 *   the business disconnects it from the app (Settings › Account › Business Platform).
 * - unsubscribe: removes Operix's app from the WABA webhooks (DELETE /{waba-id}/subscribed_apps);
 *   only when no other Operix number is left in that WABA.
 * Throws AppError 502 with Meta's message on the first step that fails; nothing after it runs.
 */
export const releaseMetaNumber = async ({ accessToken, phoneNumberId, wabaId, mode, unsubscribe }) => {
  const steps = [];
  if (mode === 'cloud') {
    const res = await fetch(`${GRAPH_API_URL}/${phoneNumberId}/deregister`, { method: 'POST', headers: bearer(accessToken) })
      .catch(() => { throw new AppError('No se pudo conectar con WhatsApp (Meta). Intenta de nuevo en unos minutos.', 502); });
    const data = await readJson(res);
    if (!res.ok || data.error) {
      if (!NOT_REGISTERED_CODES.has(Number(data.error?.code))) {
        throw new AppError(`Meta no anuló el registro del número: ${metaMessage(data, 'error desconocido')}`, 502);
      }
      steps.push('already_deregistered');
    } else {
      steps.push('deregistered');
    }
  }
  if (unsubscribe) {
    const res = await fetch(`${GRAPH_API_URL}/${wabaId}/subscribed_apps`, { method: 'DELETE', headers: bearer(accessToken) })
      .catch(() => { throw new AppError('No se pudo conectar con WhatsApp (Meta). Intenta de nuevo en unos minutos.', 502); });
    const data = await readJson(res);
    if (!res.ok || data.error) {
      throw new AppError(`Meta no quitó la suscripción de la app de Operix: ${metaMessage(data, 'error desconocido')}`, 502);
    }
    steps.push('unsubscribed');
  }
  return { steps };
};

/**
 * What Meta says about a number today. Fields Meta does not return stay empty; a failing call
 * gives { error } instead of throwing (the panel shows it next to the number).
 */
export const fetchNumberStatus = async ({ accessToken, phoneNumberId, wabaId }) => {
  try {
    const fields = 'display_phone_number,verified_name,name_status,quality_rating,status';
    const res = await fetch(`${GRAPH_API_URL}/${phoneNumberId}?fields=${fields}`, { headers: bearer(accessToken), signal: AbortSignal.timeout(20000) });
    const data = await readJson(res);
    if (!res.ok || data.error) return { error: metaMessage(data, 'Meta no respondió') };
    const status = {
      displayPhone: data.display_phone_number,
      verifiedName: data.verified_name,
      nameStatus: data.name_status,
      qualityRating: data.quality_rating,
      status: data.status,
    };
    // The messaging limit field has changed names over time: asked apart so its absence never breaks the rest
    try {
      const limitRes = await fetch(`${GRAPH_API_URL}/${phoneNumberId}?fields=messaging_limit_tier`, { headers: bearer(accessToken), signal: AbortSignal.timeout(20000) });
      const limitData = await readJson(limitRes);
      if (limitRes.ok && limitData.messaging_limit_tier) status.messagingLimit = limitData.messaging_limit_tier;
    } catch { /* stays empty */ }
    if (wabaId) {
      try {
        const wabaRes = await fetch(`${GRAPH_API_URL}/${wabaId}?fields=name`, { headers: bearer(accessToken), signal: AbortSignal.timeout(20000) });
        const wabaData = await readJson(wabaRes);
        if (wabaRes.ok && wabaData.name) status.wabaName = wabaData.name;
      } catch { /* stays empty */ }
    }
    return status;
  } catch {
    return { error: 'No se pudo conectar con WhatsApp (Meta).' };
  }
};
