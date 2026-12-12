/**
 * What a chat keeps of a WhatsApp message (Cloud API webhook `messages[]` or `message_echoes[]`):
 * its kind, a readable text that always works as a fallback (lists, previews, old screens), and the
 * structured parts the chat draws (file, place, contact cards, pressed button, quoted message).
 * Files are not here: `media.id` is Meta's id, downloaded apart (whatsappMedia.service).
 */

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);

const LABELS = {
  image: 'Foto', audio: 'Audio', voice: 'Nota de voz', video: 'Video', document: 'Documento', sticker: 'Sticker',
  location: 'Ubicación', contacts: 'Contacto', order: 'Pedido', system: 'Aviso de WhatsApp', unsupported: 'Mensaje',
};
const ICONS = {
  image: '📷', voice: '🎤', audio: '🎧', video: '🎥', document: '📄', sticker: '🏷️', location: '📍', contacts: '👤', order: '🛒',
};

const clip = (value, max) => (value === undefined || value === null ? undefined : String(value).slice(0, max));

/** «📷 Foto», «🎤 Nota de voz»…: how a list or a quote names a message that is not text. */
export const messageLabel = (type, { voice = false } = {}) => {
  const key = type === 'audio' && voice ? 'voice' : type;
  return [ICONS[key], LABELS[key] || LABELS.unsupported].filter(Boolean).join(' ');
};

const mediaOf = (message) => {
  const raw = message[message.type] || {};
  const voice = message.type === 'audio' && Boolean(raw.voice);
  return {
    id: clip(raw.id, 200),
    mimeType: clip(raw.mime_type, 120),
    sha256: clip(raw.sha256, 120),
    filename: clip(raw.filename, 255),
    caption: clip(raw.caption, 4096),
    ...(voice ? { voice: true } : {}),
    ...(message.type === 'sticker' && raw.animated ? { animated: true } : {}),
    // Echoes of the WhatsApp Business app may carry a link instead of an id
    ...(raw.link ? { link: clip(raw.link, 2000) } : {}),
  };
};

const contactsOf = (list = []) => list.slice(0, 10).map((c) => ({
  name: clip(c.name?.formatted_name || [c.name?.first_name, c.name?.last_name].filter(Boolean).join(' '), 200) || undefined,
  phones: (c.phones || []).map((p) => clip(p.phone || p.wa_id, 40)).filter(Boolean).slice(0, 5),
  emails: (c.emails || []).map((e) => clip(e.email, 200)).filter(Boolean).slice(0, 5),
  org: clip(c.org?.company, 200),
}));

const interactiveOf = (message) => {
  if (message.type === 'button') {
    return { kind: 'button', title: clip(message.button?.text, 200), payload: clip(message.button?.payload, 500) };
  }
  const raw = message.interactive || {};
  if (raw.type === 'button_reply' || raw.button_reply) {
    return { kind: 'button_reply', title: clip(raw.button_reply?.title, 200), payload: clip(raw.button_reply?.id, 500) };
  }
  if (raw.type === 'list_reply' || raw.list_reply) {
    return { kind: 'list_reply', title: clip(raw.list_reply?.title, 200), description: clip(raw.list_reply?.description, 500), payload: clip(raw.list_reply?.id, 500) };
  }
  if (raw.type === 'nfm_reply' || raw.nfm_reply) {
    return { kind: 'nfm_reply', title: clip(raw.nfm_reply?.body || raw.nfm_reply?.name || 'Formulario enviado', 500) };
  }
  // An interactive message sent by the business (echo): its body is what the contact read
  return { kind: clip(raw.type || 'interactive', 40), title: clip(raw.body?.text || raw.header?.text, 1000) };
};

/**
 * The parts of a message for the chat. `type` is one of: text, image, video, audio, document, sticker,
 * location, contacts, button, interactive, reaction, order, template, system, unsupported.
 */
export const parseWhatsappMessage = (message = {}) => {
  const type = message.type || 'unsupported';
  const replyTo = clip(message.context?.id, 200);
  const base = { replyTo, ...(message.context?.forwarded || message.context?.frequently_forwarded ? { forwarded: true } : {}) };

  if (type === 'text') return { ...base, type, body: clip(message.text?.body, 4096) || '' };

  if (MEDIA_TYPES.has(type)) {
    const media = mediaOf(message);
    return { ...base, type, media, body: media.caption || messageLabel(type, media) };
  }

  if (type === 'location') {
    const raw = message.location || {};
    const location = {
      latitude: Number(raw.latitude), longitude: Number(raw.longitude),
      name: clip(raw.name, 300), address: clip(raw.address, 500), url: clip(raw.url, 2000),
    };
    const valid = Number.isFinite(location.latitude) && Number.isFinite(location.longitude);
    return { ...base, type, ...(valid ? { location } : {}), body: `${messageLabel('location')}${location.name ? `: ${location.name}` : ''}` };
  }

  if (type === 'contacts') {
    const contacts = contactsOf(message.contacts);
    const names = contacts.map((c) => c.name).filter(Boolean).join(', ');
    return { ...base, type, contacts, body: `${messageLabel('contacts')}${names ? `: ${names}` : ''}` };
  }

  if (type === 'button' || type === 'interactive') {
    const interactive = interactiveOf(message);
    return { ...base, type, interactive, body: interactive.title || 'Respuesta' };
  }

  if (type === 'reaction') {
    return { ...base, type, reaction: { messageId: clip(message.reaction?.message_id, 200), emoji: clip(message.reaction?.emoji, 16) || '' } };
  }

  if (type === 'order') {
    const items = message.order?.product_items || [];
    return { ...base, type, body: `${messageLabel('order')}: ${items.length} producto(s)${message.order?.text ? ` · ${clip(message.order.text, 500)}` : ''}` };
  }

  if (type === 'template') {
    // Echo of a template sent from another tool on the same number
    return { ...base, type, templateName: clip(message.template?.name, 200), templateLanguage: clip(message.template?.language?.code, 20), body: `Plantilla ${clip(message.template?.name, 200) || ''}`.trim() };
  }

  if (type === 'system') return { ...base, type, body: clip(message.system?.body, 1000) || LABELS.system };

  // unsupported, unknown or a kind WhatsApp adds later: say so instead of losing it
  const reason = message.errors?.[0]?.title || message.errors?.[0]?.message;
  return { ...base, type: 'unsupported', body: `Mensaje que Operix aún no muestra${reason ? ` (${clip(reason, 200)})` : ''}: ábrelo en la app de WhatsApp Business` };
};

/**
 * Adds to each message the one it answers (`replyTo` becomes { waMessageId, body, direction, type }),
 * from `quoted`: the chat's messages found by those ids. `idField` is where a message keeps Meta's id.
 */
export const withQuotedReplies = (messages, quoted, idField) => {
  const byId = new Map(quoted.map((m) => [m[idField], m]));
  return messages.map((m) => {
    if (!m.replyTo) return m;
    const q = byId.get(m.replyTo);
    return {
      ...m,
      replyTo: q
        ? { waMessageId: m.replyTo, body: q.media?.caption || q.body, direction: q.direction, type: q.type }
        : { waMessageId: m.replyTo },
    };
  });
};

/** The body parameters (as text, in order) and the header file link of a template send's components. */
export const templateSendParts = (components = []) => {
  const part = (type) => (components || []).find((c) => String(c.type).toLowerCase() === type);
  const params = (part('body')?.parameters || [])
    .map((p) => (p.type === 'text' ? String(p.text ?? '') : p.type === 'currency' ? String(p.currency?.fallback_value ?? '') : p.type === 'date_time' ? String(p.date_time?.fallback_value ?? '') : ''));
  const header = part('header')?.parameters?.[0];
  const file = header && ['image', 'document', 'video'].includes(header.type) ? header[header.type] : null;
  return {
    templateParams: params,
    ...(file?.link ? { media: { url: String(file.link).slice(0, 2000), filename: file.filename } } : {}),
  };
};

/**
 * A template as the contact read it: body with the parameters, header, footer and buttons. `templates`
 * are the account's templates from Meta; without the one sent, the text stays null (the chat shows body).
 */
export const renderTemplateMessage = (message, templates = [], language = 'es') => {
  const template = templates.find((t) => t.name === message.templateName && t.language === (message.templateLanguage || language))
    || templates.find((t) => t.name === message.templateName);
  if (!template) return { text: null };
  const part = (type) => (template.components || []).find((c) => c.type === type);
  const params = message.templateParams || [];
  const fill = (text) => String(text || '').replace(/\{\{(\d+)\}\}/g, (match, n) => params[Number(n) - 1] ?? match);
  const header = part('HEADER');
  return {
    text: fill(part('BODY')?.text),
    header: header ? { format: header.format, text: header.text, ...(message.media?.url ? { mediaUrl: message.media.url } : {}) } : null,
    footer: part('FOOTER')?.text || null,
    buttons: (part('BUTTONS')?.buttons || []).map((b) => b.text),
  };
};
