import { GRAPH_API_URL } from '../config/meta.js';
import { recordPlatformOutbound } from './platformInbox.service.js';
import { contactKey, recipientFields } from '../utils/whatsappIds.js';
import AppError from '../utils/AppError.js';
import { assertRecipientAllowed } from '../utils/recipientAllowlist.js';
import { stackForLog } from '../utils/logPrivacy.js';

// Meta's codes for too many calls or too many changes in a short time
const META_RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80007, 130429]);

/**
 * The error to answer with when Meta refuses a call about templates. Meta explains the reason in
 * error_user_title / error_user_msg (message alone often says only «Invalid parameter»). What Meta
 * refuses (4xx) is an answer the person can act on, never an internal error: 400, or 429 for its
 * rate limits; Meta failing on its side (5xx) is 502.
 */
export const metaError = (status, body, fallback, lead = 'Meta no aceptó el cambio') => {
  const error = body?.error || {};
  const detail = [error.error_user_title, error.error_user_msg].filter(Boolean).join(': ') || error.message || fallback;
  const message = `${lead}: ${detail}`;
  if (status === 429 || META_RATE_LIMIT_CODES.has(Number(error.code))) return new AppError(message, 429);
  if (status >= 400 && status < 500) return new AppError(message, 400);
  return new AppError(`WhatsApp (Meta) no respondió bien: ${detail}. Intenta de nuevo en unos minutos.`, 502);
};

/** A call that never reached Meta (timeout, network): 502 with what happened. */
const unreachable = (error) => (error instanceof AppError
  ? error
  : new AppError('No se pudo conectar con WhatsApp (Meta). Intenta de nuevo en unos minutos.', 502));

/** Meta's JSON answer, or an empty object when it did not send JSON (an outage page, a proxy error). */
const readJson = (response) => response.json().catch(() => ({}));

class WhatsAppService {
  getGraphUrl(config) {
    if (!config?.accessToken || !config?.phoneNumberId || !config?.wabaId) {
      throw new Error('WhatsApp no está configurado para esta empresa');
    }
    return {
      baseUrl: `${GRAPH_API_URL}/${config.phoneNumberId}`,
      wabaUrl: `${GRAPH_API_URL}/${config.wabaId}`,
      accessToken: config.accessToken,
    };
  }

  /**
   * Fetch every message template of the account with its status, quality and rejection reason
   */
  async getTemplates(config) {
    try {
      const { wabaUrl, accessToken } = this.getGraphUrl(config);
      // parameter_format says whether the variables go by name or by position: an edit must repeat it
      const fields = 'id,name,language,status,category,parameter_format,rejected_reason,quality_score,components';
      // Meta pages the list: follow it (a few pages at most) so no template goes missing
      const templates = [];
      let url = `${wabaUrl}/message_templates?fields=${fields}&limit=200`;
      for (let page = 0; url && page < 10; page += 1) {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${accessToken}`,
          },
          signal: AbortSignal.timeout(30000),
        });
        const data = await readJson(response);
        if (!response.ok) throw metaError(response.status, data, 'Error fetching WhatsApp templates', 'Meta no entregó las plantillas');
        templates.push(...(data.data || []));
        url = data.paging?.next || null;
      }
      return templates;
    } catch (error) {
      console.error('WhatsApp Service Error (getTemplates):', stackForLog(error));
      throw error;
    }
  }

  async createTemplate(config, data) {
    try {
      const { wabaUrl, accessToken } = this.getGraphUrl(config);
      const response = await fetch(`${wabaUrl}/message_templates`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(data),
      });

      const result = await readJson(response);
      if (!response.ok) throw metaError(response.status, result, 'Error creating WhatsApp template');

      return result;
    } catch (error) {
      console.error('WhatsApp Service Error (createTemplate):', stackForLog(error));
      throw error;
    }
  }

  /**
   * Edit a template (Meta allows it for rejected, paused or approved ones); it goes back to review
   */
  async editTemplate(config, templateId, data) {
    this.getGraphUrl(config);
    const response = await fetch(`${GRAPH_API_URL}/${templateId}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(30000),
    }).catch((error) => { throw unreachable(error); });
    const result = await readJson(response);
    if (!response.ok) {
      console.error('WhatsApp Service Error (editTemplate):', response.status, JSON.stringify(result.error || result));
      throw metaError(response.status, result, 'Error editing WhatsApp template');
    }
    return result;
  }

  async deleteTemplate(config, name) {
    try {
      const { wabaUrl, accessToken } = this.getGraphUrl(config);
      const response = await fetch(`${wabaUrl}/message_templates?name=${name}`, {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
        },
      });

      const result = await readJson(response);
      if (!response.ok) throw metaError(response.status, result, 'Error deleting WhatsApp template', 'Meta no borró la plantilla');

      return result;
    } catch (error) {
      console.error('WhatsApp Service Error (deleteTemplate):', stackForLog(error));
      throw error;
    }
  }

  /**
   * Send a text message to a customer
   */
  async sendTextMessage(config, to, text) {
    try {
      assertRecipientAllowed(to);
      const { baseUrl, accessToken } = this.getGraphUrl(config);
      const response = await fetch(`${baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          ...recipientFields(to),
          type: 'text',
          text: { preview_url: false, body: text },
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        const error = new Error(data.error?.message || 'Error sending WhatsApp message');
        if (config?.own === false) await recordPlatformOutbound(config, to, { type: 'text', body: text, error: error.message });
        throw error;
      }
      if (config?.own === false) await recordPlatformOutbound(config, to, { type: 'text', body: text, waMessageId: data?.messages?.[0]?.id });

      return data;
    } catch (error) {
      console.error('WhatsApp Service Error:', stackForLog(error));
      throw error;
    }
  }

  /**
   * Send a template message (required for initiating conversations)
   */
  async sendTemplateMessage(config, to, templateName, languageCode = 'es', components = []) {
    try {
      assertRecipientAllowed(to);
      const { baseUrl, accessToken } = this.getGraphUrl(config);
      const response = await fetch(`${baseUrl}/messages`, {
        method: 'POST',
        signal: AbortSignal.timeout(30000),
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          ...recipientFields(to),
          type: 'template',
          template: {
            name: templateName,
            language: { code: languageCode },
            components,
          },
        }),
      });

      const data = await response.json();
      const sent = { type: 'template', templateName, templateLanguage: languageCode, components };
      if (!response.ok) {
        const error = new Error(data.error?.message || 'Error sending WhatsApp template');
        // So the caller can tell Meta failing on its side (5xx, rate limit) from a refusal
        error.status = response.status;
        error.metaCode = data.error?.code;
        if (config?.own === false) await recordPlatformOutbound(config, to, { ...sent, error: error.message });
        throw error;
      }
      // Sends with an Operix number (own: false) go to its inbox in Administración › Plataforma
      if (config?.own === false) await recordPlatformOutbound(config, to, { ...sent, waMessageId: data?.messages?.[0]?.id });

      return data;
    } catch (error) {
      console.error('WhatsApp Service Error:', stackForLog(error));
      throw error;
    }
  }

  /**
   * Format phone number to E.164 without '+'
   */
  formatPhoneNumber(phone) {
    // Digits only, with 57 in front of a Colombian mobile; a BSUID (user with a username) stays as it came
    return contactKey(phone);
  }
}

export const whatsappService = new WhatsAppService();
