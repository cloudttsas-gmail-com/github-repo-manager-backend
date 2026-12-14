import { jest } from '@jest/globals';
import { isRecipientAllowed, RECIPIENT_NOT_ALLOWED } from '../src/utils/recipientAllowlist.js';
import { whatsappService } from '../src/services/whatsapp.service.js';

describe('recipientAllowlist', () => {
  it('allows everyone when the variable is unset, empty or blank', () => {
    expect(isRecipientAllowed('573001112233', {})).toBe(true);
    expect(isRecipientAllowed('573001112233', { WHATSAPP_ALLOWED_RECIPIENTS: '' })).toBe(true);
    expect(isRecipientAllowed('573001112233', { WHATSAPP_ALLOWED_RECIPIENTS: '   ' })).toBe(true);
  });

  it('matches on the last 10 digits', () => {
    const env = { WHATSAPP_ALLOWED_RECIPIENTS: '3177822100' };
    expect(isRecipientAllowed('573177822100', env)).toBe(true);
    expect(isRecipientAllowed('+57 317 782 2100', env)).toBe(true);
  });

  it('blocks numbers not on the list and trims entries', () => {
    const env = { WHATSAPP_ALLOWED_RECIPIENTS: '3177822100, 3110000000' };
    expect(isRecipientAllowed('+57 300 000 0001', env)).toBe(false);
    expect(isRecipientAllowed('573110000000', env)).toBe(true);
  });

  describe('WhatsApp service guard', () => {
    const config = { phoneNumberId: '1', accessToken: 't', wabaId: 'w' };
    let originalFetch;
    beforeEach(() => {
      originalFetch = global.fetch;
      global.fetch = jest.fn();
      process.env.WHATSAPP_ALLOWED_RECIPIENTS = '3177822100';
    });
    afterEach(() => {
      global.fetch = originalFetch;
      delete process.env.WHATSAPP_ALLOWED_RECIPIENTS;
    });

    it('sendTemplateMessage rejects a blocked number without calling fetch', async () => {
      await expect(whatsappService.sendTemplateMessage(config, '573000000001', 'x')).rejects.toMatchObject({
        code: RECIPIENT_NOT_ALLOWED,
        message: 'Número no permitido en el ambiente de pruebas',
      });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('sendTextMessage rejects a blocked number without calling fetch', async () => {
      await expect(whatsappService.sendTextMessage(config, '573000000001', 'hi')).rejects.toMatchObject({ code: RECIPIENT_NOT_ALLOWED });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('sends to an allowed number', async () => {
      global.fetch.mockResolvedValue({ ok: true, json: async () => ({ messages: [{ id: 'w1' }] }) });
      await whatsappService.sendTemplateMessage(config, '573177822100', 'x');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });
});
