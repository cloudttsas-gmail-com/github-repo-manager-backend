import { describeWebhookStatus } from '../src/controllers/whatsapp.controller.js';

describe('describeWebhookStatus', () => {
  it('keeps a plain line for statuses that did not fail', () => {
    expect(describeWebhookStatus({ id: 'wamid.1', status: 'delivered', recipient_id: '573001234567' }))
      .toBe('[WHATSAPP WEBHOOK] status delivered');
  });

  it('adds Meta code, title and details when a message failed', () => {
    const line = describeWebhookStatus({
      id: 'wamid.2',
      status: 'failed',
      recipient_id: '573001234567',
      errors: [{
        code: 131042,
        title: 'Business eligibility payment issue',
        message: 'Business eligibility payment issue',
        error_data: { details: 'Message failed to send because there were one or more errors related to your payment method.' },
      }],
    });
    expect(line).toBe('[WHATSAPP WEBHOOK] status failed wamid.2: (#131042) Business eligibility payment issue. Message failed to send because there were one or more errors related to your payment method.');
    expect(line).not.toContain('573001234567');
  });

  it('says so when Meta sends a failure without errors', () => {
    expect(describeWebhookStatus({ id: 'wamid.3', status: 'failed' }))
      .toBe('[WHATSAPP WEBHOOK] status failed wamid.3: Meta did not say why');
  });
});
