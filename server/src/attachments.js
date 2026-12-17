// Adjuntos de encargos: lista blanca de tipos, límites y nombres seguros.
// Los ficheros viven en un volumen (ATTACHMENTS_DIR) con nombre aleatorio;
// en BD solo metadatos. Nada se sirve sin sesión del panel o token del
// agente destinatario.

export const MAX_ATTACHMENTS_PER_TASK = 10;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MB por fichero
export const MAX_TASK_ATTACHMENT_BYTES = 100 * 1024 * 1024; // 100 MB por encargo

// Extensión -> tipos MIME admitidos. Sin html/svg/ejecutables: un adjunto
// nunca debe poder ejecutarse en el navegador del panel.
export const ALLOWED_TYPES = {
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
  bmp: ['image/bmp', 'image/x-ms-bmp'],
  avif: ['image/avif'],
  heic: ['image/heic'],
  heif: ['image/heif'],
  pdf: ['application/pdf'],
  txt: ['text/plain'],
  md: ['text/markdown', 'text/plain'],
  csv: ['text/csv', 'text/plain'],
  json: ['application/json', 'text/plain'],
  doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xls: ['application/vnd.ms-excel'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ppt: ['application/vnd.ms-powerpoint'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  odt: ['application/vnd.oasis.opendocument.text'],
  ods: ['application/vnd.oasis.opendocument.spreadsheet'],
  odp: ['application/vnd.oasis.opendocument.presentation'],
  zip: ['application/zip', 'application/x-zip-compressed'],
  mp3: ['audio/mpeg'],
  wav: ['audio/wav', 'audio/x-wav'],
  m4a: ['audio/mp4', 'audio/x-m4a'],
  ogg: ['audio/ogg'],
  opus: ['audio/opus', 'audio/ogg'],
  webm: ['video/webm', 'audio/webm'],
  mp4: ['video/mp4'],
  mov: ['video/quicktime'],
};

export const IMAGE_EXTENSIONS = new Set(
  ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'heic', 'heif'],
);

export function extensionOf(filename) {
  const match = /\.([a-z0-9]{1,10})$/i.exec(String(filename || '').trim());
  return match ? match[1].toLowerCase() : '';
}

// Nombre original saneado para guardar en BD y devolver al descargar:
// sin rutas, sin caracteres de control, con longitud acotada.
export function sanitizeFilename(raw) {
  let name = String(raw || '').replaceAll('\\', '/').split('/').pop() || '';
  try { name = decodeURIComponent(name); } catch { /* se queda como vino */ }
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  name = name.replace(/^\.+/, '');
  if (!name) name = 'adjunto';
  if (name.length > 180) {
    const ext = extensionOf(name);
    const keep = ext ? 180 - ext.length - 1 : 180;
    name = name.slice(0, keep) + (ext ? `.${ext}` : '');
  }
  return name;
}

// Valida extensión y MIME declarado. Devuelve { extension, mimeType } o
// { error, message } con explicación en llano para el panel.
export function validateAttachmentType(filename, declaredMime) {
  const extension = extensionOf(filename);
  const allowed = ALLOWED_TYPES[extension];
  if (!allowed) {
    return {
      error: 'tipo_no_admitido',
      message: `«${filename}»: ese tipo de fichero no se admite. `
        + 'Se pueden adjuntar fotos, PDF, documentos, hojas de cálculo, '
        + 'texto, ZIP, audios y vídeos comunes.',
    };
  }
  const mime = String(declaredMime || '').split(';')[0].trim().toLowerCase();
  if (mime && mime !== 'application/octet-stream' && !allowed.includes(mime)) {
    return {
      error: 'tipo_no_admitido',
      message: `«${filename}»: el contenido no coincide con su extensión (.${extension}).`,
    };
  }
  return { extension, mimeType: allowed[0] };
}

export function isImageAttachment(attachment) {
  return IMAGE_EXTENSIONS.has(extensionOf(attachment?.original_name || attachment?.originalName || ''));
}

// Cabecera de descarga segura con el nombre original.
export function contentDisposition(filename, inline) {
  const safe = sanitizeFilename(filename).replaceAll('"', "'");
  const encoded = encodeURIComponent(safe);
  return `${inline ? 'inline' : 'attachment'}; filename="${safe}"; filename*=UTF-8''${encoded}`;
}
