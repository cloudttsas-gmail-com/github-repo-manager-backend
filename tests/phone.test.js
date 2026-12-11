import { phoneE164, whatsappNumber, samePhone } from '../src/utils/phone.js';
import { teamPhone } from '../src/utils/teamPhone.js';
import { mobilePhone } from '../src/services/campaignAudience.service.js';
import { internationalPhone } from '../src/services/whatsappTemplates.service.js';

// Phone fields with their country code: the app sends E.164, older records keep working as +57

describe('phoneE164', () => {
  it('reads old Colombian numbers without their code as +57', () => {
    expect(phoneE164('3001234567')).toBe('+573001234567');
    expect(phoneE164('300 123 4567')).toBe('+573001234567');
    expect(phoneE164('573001234567')).toBe('+573001234567');
    expect(phoneE164('601 555 1234')).toBe('+576015551234');
  });

  it('keeps numbers written with their code', () => {
    expect(phoneE164('+573001234567')).toBe('+573001234567');
    expect(phoneE164('+1 305 555 1234')).toBe('+13055551234');
    expect(phoneE164('0034612345678')).toBe('+34612345678');
  });

  it('answers empty or unreadable', () => {
    expect(phoneE164('')).toBe('');
    expect(phoneE164(undefined)).toBe('');
    expect(phoneE164('12345')).toBeNull();
    expect(phoneE164('+12345')).toBeNull();
    expect(phoneE164('300 123 4567 / 310 765 4321')).toBeNull();
  });
});

describe('whatsappNumber', () => {
  it('takes Colombian mobiles, never landlines', () => {
    expect(whatsappNumber('3001234567')).toBe('+573001234567');
    expect(whatsappNumber('+57 300 123 4567')).toBe('+573001234567');
    expect(whatsappNumber('+576015551234')).toBeNull();
    expect(whatsappNumber('6015551234')).toBeNull();
  });

  it('takes another country with its code', () => {
    expect(whatsappNumber('+13055551234')).toBe('+13055551234');
    expect(whatsappNumber('+34612345678')).toBe('+34612345678');
    // As the superadmin form always took it: the code without «+»
    expect(whatsappNumber('13055551234')).toBe('+13055551234');
    expect(whatsappNumber('13055551234', { bareInternational: false })).toBeNull();
  });
});

describe('the callers', () => {
  it('team members are saved in E.164; empty clears it', () => {
    expect(teamPhone('3001234567')).toBe('+573001234567');
    expect(teamPhone('+1 305 555 1234')).toBe('+13055551234');
    expect(teamPhone('')).toBe('');
    expect(teamPhone('12345')).toBeNull();
  });

  it('buyers abroad get WhatsApp only when saved with their code', () => {
    expect(mobilePhone('3001234567')).toBe('+573001234567');
    expect(mobilePhone('+13055551234')).toBe('+13055551234');
    expect(mobilePhone('13055551234')).toBeNull();
    expect(mobilePhone('6015551234')).toBeNull();
  });

  it('the call button takes other countries with their code', () => {
    expect(internationalPhone('+13055551234')).toBe('+13055551234');
    expect(internationalPhone('6015551234')).toBe('+576015551234');
  });

  it('compares an old number with the same one in E.164', () => {
    expect(samePhone('3001234567', '+573001234567')).toBe(true);
    expect(samePhone('3001234567', '+13001234567')).toBe(false);
    expect(samePhone('', '')).toBe(true);
  });
});
